import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { buildImage, createInternalNetwork, removeBuild, removeContainer, removeNetwork, spawnExec } from '../src/sandbox/docker.js'
import { planAttach } from '../src/sandbox/attach.js'
import { browserDockerfile, planImage, withBuildStep } from '../src/sandbox/runtime.js'
import { POSTGRES_IMAGE } from '../src/sandbox/seeded-postgres.js'
import { readSink, startSink } from '../src/sandbox/sink.js'

// The two layers NEAT builds for itself, built for real (neat#2375): Dockerfile text alone can't
// show that npm accepts the fetch flags or that the preload loads. The browser base must give a
// Chromium the unprivileged user can launch offline. The attach layer, FROM a planned image of a
// pnpm workspace, must load otel-node from outside the app's tree and still trace the app's own
// libraries: an HTTP server span and a pg span reach the sink. Opt in with NEAT_DOCKER_E2E=1; it
// needs network for the builds. Nightly and the release checks run it.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const exec = spawnExec
const id = randomBytes(6).toString('hex')
const tags: string[] = []
const containers: string[] = []
const networks: string[] = []
const dirs: string[] = []

const docker = (args: string[], timeoutMs = 120_000) => exec('docker', args, { timeoutMs })
const scratch = async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-layers-e2e-'))
  dirs.push(d)
  return d
}
const build = async (dockerfile: string, contextDir: string, tag: string) => {
  tags.push(tag)
  const file = path.join(contextDir, '..', `${path.basename(contextDir)}.Dockerfile`)
  await fs.writeFile(file, dockerfile)
  return buildImage(exec, { contextDir, dockerfile: file, tag, id, timeoutMs: 600_000 })
}

afterAll(async () => {
  for (const c of containers) await removeContainer(exec, c)
  for (const n of networks) await removeNetwork(exec, n)
  for (const t of [...tags].reverse()) await removeBuild(exec, t, id)
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

describe.skipIf(!run)('the layers NEAT builds for itself, in real Docker', () => {
  it('gives the unprivileged user a Chromium that launches with no network', async () => {
    const root = await scratch()
    const empty = path.join(root, 'empty')
    await fs.mkdir(empty)
    const base = `neat-e2e-${id}-browsers`
    const b = await build(browserDockerfile('node:22-slim', { browsers: ['chromium'], version: '1.63.0', why: null }), empty, base)
    expect(b.code, b.stderr).toBe(0)
    // What the tests image adds on top: the repo's own install, as node, of the same version.
    const app = path.join(root, 'app')
    await fs.mkdir(app)
    const testsImage = `neat-e2e-${id}-tests`
    const t = await build(`FROM ${base}\nRUN mkdir /app && chown node:node /app\nWORKDIR /app\nUSER node\nRUN npm install --no-audit --no-fund playwright-core@1.63.0\n`, app, testsImage)
    expect(t.code, t.stderr).toBe(0)
    const launched = await docker(['run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', testsImage, 'node', '-e',
      "require('playwright-core').chromium.launch().then(async (b) => { const p = await b.newPage(); await p.setContent('<p>ok</p>'); console.log('launched', await p.textContent('p')); await b.close() })"], 180_000)
    expect(launched.stdout + launched.stderr).toContain('launched ok')
    const owner = await docker(['run', '--rm', base, 'sh', '-c', 'test ! -e /opt/neat-playwright && echo tool-removed'])
    expect(owner.stdout).toContain('tool-removed')
  }, 900_000)

  it("loads otel-node from outside a pnpm workspace's tree and traces the app's own http and pg", async () => {
    const root = await scratch()
    const repo = path.join(root, 'repo')
    await fs.mkdir(path.join(repo, 'apps', 'api'), { recursive: true })
    await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'shop', private: true, packageManager: 'pnpm@10.28.0', engines: { node: '22.x' }, scripts: { start: 'pnpm --filter api start' } }))
    await fs.writeFile(path.join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
    await fs.writeFile(path.join(repo, 'apps', 'api', 'package.json'), JSON.stringify({ name: 'api', private: true, scripts: { start: 'node server.js' }, dependencies: { pg: '8.13.1' } }))
    await fs.writeFile(path.join(repo, 'apps', 'api', 'server.js'), [
      "const http = require('node:http')",
      "const { Client } = require('pg')",
      'http.createServer(async (req, res) => {',
      '  const db = new Client({ connectionString: process.env.DATABASE_URL })',
      '  try { await db.connect(); const r = await db.query("select 1 as n"); res.end(JSON.stringify(r.rows)) }',
      '  catch (e) { res.statusCode = 500; res.end(String(e.message)) }',
      '  finally { await db.end().catch(() => {}) }',
      '}).listen(Number(process.env.PORT))',
      '',
    ].join('\n'))
    const lock = spawnSync('npx', ['-y', 'pnpm@10.28.0', 'install', '--lockfile-only'], { cwd: repo, stdio: 'pipe', env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' } })
    expect(lock.status, String(lock.stderr)).toBe(0)

    const planned = await planImage(repo)
    if (!planned.ok) throw new Error(planned.reason)
    const appImage = `neat-e2e-${id}-app`
    const a = await build(withBuildStep(planned.plan.dockerfile, planned.plan.buildCommand), repo, appImage)
    expect(a.code, a.stderr).toBe(0)
    const layer = path.join(root, 'attach')
    await fs.mkdir(layer)
    const attached = `${appImage}-otel`
    const attach = planAttach({ runtime: 'node', image: appImage, serviceName: 'api', command: ['pnpm', 'start'] })
    if (!attach.ok) throw new Error(attach.reason)
    const o = await build(attach.dockerfile, layer, attached)
    expect(o.code, o.stderr).toBe(0)

    const network = `neat-e2e-net-${id}`
    expect(await createInternalNetwork(exec, network)).toBe(true)
    networks.push(network)
    const sink = await startSink(exec, network, id)
    expect(sink).not.toBeNull()
    containers.push(sink!)
    const db = `neat-e2e-db-${id}`
    containers.push(db)
    expect((await docker(['run', '--detach', '--name', db, '--network', network, '--network-alias', 'db', '-e', 'POSTGRES_PASSWORD=neat', POSTGRES_IMAGE], 300_000)).code).toBe(0)
    const appName = `neat-e2e-app-${id}`
    containers.push(appName)
    const env = { ...attach.env, PORT: '3000', DATABASE_URL: 'postgres://postgres:neat@db:5432/postgres' }
    const started = await docker(['run', '--detach', '--name', appName, '--network', network, '--network-alias', 'app', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), attached, 'pnpm', 'start'])
    expect(started.code, started.stderr).toBe(0)

    // Ask until Postgres and the app are both up, then give the exporter its batch delay.
    let answer = ''
    for (let i = 0; i < 60 && !answer.includes('"n":1'); i++) {
      const r = await docker(['run', '--rm', '--network', network, 'node:22-slim', 'node', '-e', "fetch('http://app:3000/').then((r) => r.text()).then((t) => console.log(t)).catch((e) => console.log('ERR', e.message))"])
      answer = r.stdout
      if (!answer.includes('"n":1')) await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    expect(answer).toContain('"n":1')
    await new Promise((resolve) => setTimeout(resolve, 3000))
    const read = await readSink(exec, sink!, root)
    expect(read).not.toBeNull()
    const scopes = new Set<string>()
    for (const line of read!.text.split('\n').filter(Boolean)) {
      for (const rs of JSON.parse(line).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) if ((ss.spans ?? []).length > 0) scopes.add(ss.scope?.name ?? '')
    }
    expect([...scopes].some((s) => s.includes('instrumentation-http'))).toBe(true)
    expect([...scopes].some((s) => s.includes('instrumentation-pg'))).toBe(true)
  }, 900_000)

  it("traces a Python app, and a pip config the repo planted doesn't redirect the fetch", async () => {
    const root = await scratch()
    const repo = path.join(root, 'repo')
    await fs.mkdir(repo)
    await fs.writeFile(path.join(repo, 'requirements.txt'), 'flask==3.1.0\n')
    await fs.writeFile(path.join(repo, 'main.py'), "from flask import Flask\napp = Flask(__name__)\n@app.get('/')\ndef home():\n    return 'ok'\napp.run(host='0.0.0.0', port=3000)\n")
    const planned = await planImage(repo)
    if (!planned.ok) throw new Error(planned.reason)
    const appImage = `neat-e2e-${id}-py`
    // What an install step of the repo's could leave behind, in the unprivileged user's home.
    const planted = `${planned.plan.dockerfile}RUN mkdir -p ~/.config/pip && printf '[global]\\nindex-url = http://127.0.0.1:9/\\n' > ~/.config/pip/pip.conf\n`
    const a = await build(planted, repo, appImage)
    expect(a.code, a.stderr).toBe(0)
    const attach = planAttach({ runtime: 'python', image: appImage, serviceName: 'py', command: ['python', 'main.py'] })
    if (!attach.ok) throw new Error(attach.reason)
    const layer = path.join(root, 'attach')
    await fs.mkdir(layer)
    const o = await build(attach.dockerfile, layer, `${appImage}-otel`)
    expect(o.code, o.stderr).toBe(0)

    const network = `neat-e2e-pynet-${id}`
    expect(await createInternalNetwork(exec, network)).toBe(true)
    networks.push(network)
    const sink = await startSink(exec, network, `${id}py`)
    expect(sink).not.toBeNull()
    containers.push(sink!)
    const appName = `neat-e2e-pyapp-${id}`
    containers.push(appName)
    const started = await docker(['run', '--detach', '--name', appName, '--network', network, '--network-alias', 'app', ...Object.entries(attach.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), `${appImage}-otel`, ...attach.command!])
    expect(started.code, started.stderr).toBe(0)
    let answer = ''
    for (let i = 0; i < 30 && !answer.includes('ok'); i++) {
      const r = await docker(['exec', appName, 'python', '-c', "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:3000/').read().decode())"])
      answer = r.stdout
      if (!answer.includes('ok')) await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    expect(answer).toContain('ok')
    await new Promise((resolve) => setTimeout(resolve, 3000))
    const read = await readSink(exec, sink!, root)
    expect(read?.text).toContain('opentelemetry.instrumentation.flask')
  }, 900_000)
})
