import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { buildImage, createInternalNetwork, removeBuild, removeContainer, removeNetwork, spawnExec } from '../src/sandbox/docker.js'
import { OTEL_PREFIX, nodeAttachDockerfile, otlpEnv, planAttach } from '../src/sandbox/attach.js'
import { browserDockerfile, planImage, withBuildStep } from '../src/sandbox/runtime.js'
import { POSTGRES_IMAGE } from '../src/sandbox/seeded-postgres.js'
import { makeGraph } from '../src/graph.js'
import { runReconOracles } from '../src/sandbox/recon-oracle-run.js'
import { readSink, startSink } from '../src/sandbox/sink.js'

// The two layers NEAT builds for itself, built for real (neat#2375): Dockerfile text alone can't
// show that npm accepts the fetch flags or that the preload loads. The browser base must give a
// Chromium the unprivileged user can launch offline. The attach layer, FROM a planned image of a
// pnpm workspace, must load otel-node from outside the app's tree and still trace the app's own
// libraries: an HTTP server span and a pg span reach the sink. Opt in with NEAT_DOCKER_E2E=1; it
// needs network for the builds. docker-tests.yml and the release checks run it. NEAT_E2E_OTEL_NODE_TGZ (below)
// runs the attach layers with a local otel-node build instead of the published pin.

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
// Test-only: NEAT_E2E_OTEL_NODE_TGZ names a local otel-node tarball (an unpublished build under review).
// An attach layer then installs it in place of `@neat.is/otel-node@<pinned version>` from npm: the
// tarball is COPYed into that build's own context, and the install keeps its flags and --prefix, so
// the layer is the sandbox's own in every other respect. The layer then fails to build unless the
// otel-node it installed is the tarball's version, and a layer with no install line to replace throws.
// The tarball's own @neat.is/* dependencies still come from npm, so one that names an unpublished
// version fails the layer's install. Never read outside this file: the product
// installs only the pinned, published version (recon-oracles.md).
const OTEL_NODE_TGZ = process.env.NEAT_E2E_OTEL_NODE_TGZ
const ATTACH_INSTALL = /@neat\.is\/otel-node@\S+/
async function withLocalOtelNode(dockerfile: string, contextDir: string): Promise<string> {
  if (!OTEL_NODE_TGZ || !dockerfile.includes(OTEL_PREFIX)) return dockerfile
  // An attach layer whose install line no longer has the expected shape would quietly test the npm pin.
  if (!ATTACH_INSTALL.test(dockerfile)) throw new Error('NEAT_E2E_OTEL_NODE_TGZ is set, but the attach layer has no @neat.is/otel-node@<version> install to replace')
  const read = spawnSync('tar', ['-xOzf', OTEL_NODE_TGZ, 'package/package.json'], { encoding: 'utf8' })
  if (read.status !== 0) throw new Error(`NEAT_E2E_OTEL_NODE_TGZ is not an npm package tarball: ${read.stderr}`)
  const version = (JSON.parse(read.stdout) as { version: string }).version
  await fs.copyFile(OTEL_NODE_TGZ, path.join(contextDir, 'neat-otel-node.tgz'))
  const [from, ...rest] = dockerfile.split('\n')
  // The positive control: the layer fails to build unless the otel-node it installed is the tarball's.
  const check = `RUN node -e "const v = require('${OTEL_PREFIX}/node_modules/@neat.is/otel-node/package.json').version; console.log('neat-e2e: otel-node ' + v); if (v !== '${version}') process.exit(1)"`
  return [from, 'COPY --chown=node:node neat-otel-node.tgz /tmp/neat-otel-node.tgz', ...rest, check].join('\n').replace(ATTACH_INSTALL, '/tmp/neat-otel-node.tgz')
}

const build = async (dockerfile: string, contextDir: string, tag: string) => {
  tags.push(tag)
  const file = path.join(contextDir, '..', `${path.basename(contextDir)}.Dockerfile`)
  await fs.writeFile(file, await withLocalOtelNode(dockerfile, contextDir))
  return buildImage(exec, { contextDir, dockerfile: file, tag, id, timeoutMs: 600_000 })
}

afterAll(async () => {
  for (const c of containers) await removeContainer(exec, c)
  for (const n of networks) await removeNetwork(exec, n)
  for (const t of [...tags].reverse()) await removeBuild(exec, t, id)
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
  // Removing every image takes about 10 seconds, which is vitest's default limit for a hook.
}, 120_000)

describe.skipIf(!run)('the layers NEAT builds for itself, in real Docker', () => {
  // Node 26 with an older Playwright is the pair whose own install never ends (neat#2504).
  it.each([['22', '1.63.0'], ['26', '1.58.2']])('gives the unprivileged user a Chromium that launches with no network, on Node %s with Playwright %s', async (node, version) => {
    const root = await scratch()
    const empty = path.join(root, 'empty')
    await fs.mkdir(empty)
    const base = `neat-e2e-${id}-browsers-${node}`
    const b = await build(browserDockerfile(`node:${node}-slim`, { browsers: ['chromium'], version, why: null }), empty, base)
    expect(b.code, b.stderr).toBe(0)
    // What the tests image adds on top: the repo's own install, as node, of the same version.
    const app = path.join(root, 'app')
    await fs.mkdir(app)
    const testsImage = `neat-e2e-${id}-tests-${node}`
    const t = await build(`FROM ${base}\nRUN mkdir /app && chown node:node /app\nWORKDIR /app\nUSER node\nRUN npm install --no-audit --no-fund playwright-core@${version}\n`, app, testsImage)
    expect(t.code, t.stderr).toBe(0)
    const launched = await docker(['run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', testsImage, 'node', '-e',
      "require('playwright-core').chromium.launch().then(async (b) => { const p = await b.newPage(); await p.setContent('<p>ok</p>'); console.log('launched', await p.textContent('p')); await b.close() })"], 180_000)
    expect(launched.stdout + launched.stderr).toContain('launched ok')
    const owner = await docker(['run', '--rm', base, 'sh', '-c', 'test ! -e /opt/neat-playwright && test ! -e /opt/neat-node && echo tool-removed'])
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
    const o = await build(attach.dockerfile!, layer, attached)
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
    const o = await build(attach.dockerfile!, layer, `${appImage}-otel`)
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

  it.each(['one app', 'a compose topology'])('judges %s that exits only under the Python wrapper by booting it again without, never as the exit of the repo', async (shape) => {
    const compose = shape !== 'one app'
    const checkout = async (more = '') => {
      const dir = await scratch()
      await fs.mkdir(path.join(dir, '.neat'))
      await fs.writeFile(path.join(dir, 'requirements.txt'), '')
      await fs.writeFile(path.join(dir, 'main.py'), `import sys
if 'opentelemetry' in sys.modules: sys.exit(3)
${more}
from http.server import HTTPServer, BaseHTTPRequestHandler
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
HTTPServer(('0.0.0.0', 3000), H).serve_forever()
`)
      if (compose) await fs.writeFile(path.join(dir, 'compose.yaml'), 'services:\n  shop:\n    build: .\n    command: python main.py\n    expose: ["3000"]\n')
      await fs.writeFile(path.join(dir, '.neat/qa.json'), JSON.stringify({ ...(compose ? {} : { app: { start: 'python main.py' } }), steps: [{ name: 'home', request: { path: '/' } }] }))
      return dir
    }
    const oracles = async (baseDir: string, headDir: string) => (await runReconOracles({ baseDir, headDir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }))['recon-errors']
    const base = await checkout()
    const unattached = await oracles(base, base)
    expect(unattached.reason, unattached.detail).not.toBe('service-exited')
    expect(JSON.stringify(unattached)).toContain('it did not start with neat-otel attached')
    // Control: one that exits by itself still reads as the repo's.
    const own = await checkout('sys.exit(3)')
    expect(await oracles(own, own)).toMatchObject({ status: 'unknown', reason: 'service-exited' })
  }, 900_000)

  it("traces an ES-module app's own imports through the attach layer: its queries and its routes (neat#2397)", async () => {
    const root = await scratch()
    const repo = path.join(root, 'esm')
    await fs.mkdir(repo)
    await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'esm-shop', private: true, type: 'module', scripts: { start: 'node server.js' }, dependencies: { express: '4.21.2', pg: '8.13.1' } }))
    await fs.writeFile(path.join(repo, 'server.js'), [
      "import express from 'express'",
      "import pg from 'pg'",
      'const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })',
      'const app = express()',
      "app.get('/orders/:id', async (req, res) => {",
      '  try { const r = await pool.query("select $1::int as n", [req.params.id]); res.json(r.rows[0]) }',
      '  catch (e) { res.status(500).end() }',
      '})',
      'app.listen(Number(process.env.PORT))',
      '',
    ].join('\n'))
    const lock = spawnSync('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund'], { cwd: repo, stdio: 'pipe' })
    expect(lock.status, String(lock.stderr)).toBe(0)
    const planned = await planImage(repo)
    if (!planned.ok) throw new Error(planned.reason)
    const appImage = `neat-e2e-${id}-esm`
    const a = await build(planned.plan.dockerfile, repo, appImage)
    expect(a.code, a.stderr).toBe(0)
    const layer = path.join(root, 'attach')
    await fs.mkdir(layer)
    const attached = `${appImage}-otel`
    const o = await build(nodeAttachDockerfile(appImage), layer, attached)
    expect(o.code, o.stderr).toBe(0)

    const network = `neat-e2e-esmnet-${id}`
    expect(await createInternalNetwork(exec, network)).toBe(true)
    networks.push(network)
    const sink = await startSink(exec, network, `${id}e`)
    expect(sink).not.toBeNull()
    containers.push(sink!)
    const db = `neat-e2e-esmdb-${id}`
    containers.push(db)
    expect((await docker(['run', '--detach', '--name', db, '--network', network, '--network-alias', 'db', '-e', 'POSTGRES_PASSWORD=neat', POSTGRES_IMAGE], 300_000)).code).toBe(0)
    const appName = `neat-e2e-esmapp-${id}`
    containers.push(appName)
    const env = { ...otlpEnv('esm-shop'), PORT: '3000', DATABASE_URL: 'postgres://postgres:neat@db:5432/postgres' }
    const started = await docker(['run', '--detach', '--name', appName, '--network', network, '--network-alias', 'app', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), attached, 'node', 'server.js'])
    expect(started.code, started.stderr).toBe(0)
    let answer = ''
    for (let i = 0; i < 60 && !answer.includes('"n":1'); i++) {
      const r = await docker(['run', '--rm', '--network', network, 'node:22-slim', 'node', '-e', "fetch('http://app:3000/orders/1').then((r) => r.text()).then((t) => console.log(t)).catch((e) => console.log('ERR', e.message))"])
      answer = r.stdout
      if (!answer.includes('"n":1')) await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    expect(answer).toContain('"n":1')
    await new Promise((resolve) => setTimeout(resolve, 3000))
    const read = await readSink(exec, sink!, root)
    expect(read).not.toBeNull()
    const names: string[] = []
    const routes: string[] = []
    for (const line of read!.text.split('\n').filter(Boolean)) {
      for (const rs of JSON.parse(line).resourceSpans ?? []) {
        for (const ss of rs.scopeSpans ?? []) {
          for (const sp of ss.spans ?? []) {
            names.push(String(sp.name))
            for (const at of sp.attributes ?? []) if (at.key === 'http.route') routes.push(String(at.value?.stringValue))
          }
        }
      }
    }
    // Under --require alone, an ES-module app shows neither: no query span and no route.
    expect(names.some((n) => n.startsWith('pg.query'))).toBe(true)
    expect(routes).toContain('/orders/:id')
  }, 900_000)

  // An app whose own otel-node is older than 0.13.12, loaded by its own --import beside the attach layer
  // (neat#2448): it boots and answers, and its swallowed database error still reaches the sink as an
  // errored pg span. What it loses is its framework spans: no route, the trade-off the oracles guard.
  it("boots an ES-module app that loads its own 0.13.10 beside the attach layer, and still sees its database error (neat#2448)", async () => {
    const root = await scratch()
    const repo = path.join(root, 'old-own')
    await fs.mkdir(repo)
    await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'old-shop', private: true, type: 'module', scripts: { start: 'node --import @neat.is/otel-node/register server.js' }, dependencies: { express: '4.21.2', pg: '8.13.1', '@neat.is/otel-node': '0.13.10' } }))
    await fs.writeFile(path.join(repo, 'server.js'), [
      // A per-run line keeps the build context unique, so an earlier build that was cut off
      // mid-install can't hand this run a cached layer with an empty node_modules (neat#2451).
      `// run ${id}`,
      "import express from 'express'",
      "import pg from 'pg'",
      'const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })',
      'const app = express()',
      "app.get('/orders/:id', async (req, res) => {",
      '  try { await pool.query("select * from no_such_table") } catch (e) { /* swallowed */ }',
      '  res.json({ id: req.params.id })',
      '})',
      'app.listen(Number(process.env.PORT))',
      '',
    ].join('\n'))
    const lock = spawnSync('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund'], { cwd: repo, stdio: 'pipe' })
    expect(lock.status, String(lock.stderr)).toBe(0)
    const planned = await planImage(repo)
    if (!planned.ok) throw new Error(planned.reason)
    const appImage = `neat-e2e-${id}-old-own`
    expect((await build(planned.plan.dockerfile, repo, appImage)).code).toBe(0)
    const layer = path.join(root, 'attach')
    await fs.mkdir(layer)
    const attached = `${appImage}-otel`
    expect((await build(nodeAttachDockerfile(appImage), layer, attached)).code).toBe(0)

    const network = `neat-e2e-oldnet-${id}`
    expect(await createInternalNetwork(exec, network)).toBe(true)
    networks.push(network)
    const sink = await startSink(exec, network, `${id}o`)
    containers.push(sink!)
    const db = `neat-e2e-olddb-${id}`
    containers.push(db)
    expect((await docker(['run', '--detach', '--name', db, '--network', network, '--network-alias', 'db', '-e', 'POSTGRES_PASSWORD=neat', POSTGRES_IMAGE], 300_000)).code).toBe(0)
    const appName = `neat-e2e-oldapp-${id}`
    containers.push(appName)
    const env = { ...otlpEnv('old-shop'), PORT: '3000', DATABASE_URL: 'postgres://postgres:neat@db:5432/postgres' }
    const started = await docker(['run', '--detach', '--name', appName, '--network', network, '--network-alias', 'app', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), attached, 'npm', 'start'])
    expect(started.code, started.stderr).toBe(0)
    let answer = ''
    for (let i = 0; i < 60 && !answer.includes('"id":"1"'); i++) {
      answer = (await docker(['run', '--rm', '--network', network, 'node:22-slim', 'node', '-e', "fetch('http://app:3000/orders/1').then((r) => r.text()).then((t) => console.log(t)).catch((e) => console.log('ERR', e.message))"])).stdout
      if (!answer.includes('"id":"1"')) await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    const logs = await docker(['logs', appName])
    expect(answer, logs.stdout + logs.stderr).toContain('"id":"1"')
    expect(logs.stdout + logs.stderr).not.toContain('ERR_INVALID_RETURN_PROPERTY_VALUE')
    await new Promise((resolve) => setTimeout(resolve, 3000))
    const read = await readSink(exec, sink!, root)
    let failedQuery = false
    let server = 0
    const routes: string[] = []
    for (const line of (read?.text ?? '').split('\n').filter(Boolean)) {
      for (const rs of JSON.parse(line).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const sp of ss.spans ?? []) {
        if (String(sp.name).startsWith('pg.query') && sp.status?.code === 2) failedQuery = true
        if (sp.kind === 2) server++
        for (const at of sp.attributes ?? []) if (at.key === 'http.route') routes.push(String(at.value?.stringValue))
      }
    }
    expect(failedQuery, 'the swallowed database error is still an errored pg span').toBe(true)
    expect(server).toBe(1)
    // The measured trade-off: beside a copy this old, the framework spans are lost.
    expect(routes).toEqual([])
  }, 900_000)

  // The control that must fail: two copies WITHOUT the one-copy check (published 0.13.10, at two
  // paths, both on the older loader-hook library) loaded by --import crash an ES-module app at boot.
  // It proves this harness sees a crash as a crash: a run that only times out (124) does not count.
  it('sees two unguarded otel-node copies crash an ES-module app at boot, and tells that apart from a timeout', async () => {
    const root = await scratch()
    const ctx = path.join(root, 'two-old')
    await fs.mkdir(ctx)
    await fs.writeFile(path.join(ctx, 'server.mjs'), "import http from 'node:http'\nhttp.createServer((q, r) => r.end('ok')).listen(3000, () => console.log('listening'))\n")
    const image = `neat-e2e-${id}-two-old`
    const dockerfile = [
      'FROM node:22-slim',
      'WORKDIR /app',
      'COPY server.mjs /app/server.mjs',
      'RUN mkdir -p /opt/a /opt/b && cd /opt/a && npm init -y >/dev/null && npm i --no-audit --no-fund @neat.is/otel-node@0.13.10 && cd /opt/b && npm init -y >/dev/null && npm i --no-audit --no-fund @neat.is/otel-node@0.13.10',
    ].join('\n')
    expect((await build(dockerfile, ctx, image)).code).toBe(0)
    const twoOld = await docker(['run', '--rm', '-e', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:1/v1/traces', image, 'sh', '-c',
      'timeout 20 node --import /opt/a/node_modules/@neat.is/otel-node/register.mjs --import /opt/b/node_modules/@neat.is/otel-node/register.mjs server.mjs'], 120_000)
    const output = String(twoOld.stdout) + String(twoOld.stderr)
    expect(twoOld.code, output).not.toBe(0)
    expect(twoOld.code, output).not.toBe(124)
    expect(output).toContain('ERR_INVALID_RETURN_PROPERTY_VALUE')
    expect(output).not.toContain('listening')
  }, 900_000)

  // Four starts the 0.13.12 release check found crashing (#2429): each an ES-module app's scripts
  // BEFORE NEAT set it up, which this tree's own `neat init --apply` then rewrites, and the start a
  // sandbox runs for it. Each must boot with no second preload and send spans; with the sandbox's
  // preload added on top as well, it must still answer and export each request once.
  const INIT_CASES: Array<{ name: string; scripts: Record<string, string>; command: string; explicit: boolean; placed: string }> = [
    { name: 'an explicit npm run start:prod', scripts: { build: 'echo built', 'start:prod': 'node dist/index.js' }, command: 'npm run start:prod', explicit: true, placed: 'start:prod' },
    { name: 'a start that chains a build and npm run start:prod', scripts: { build: 'echo built', 'start:prod': 'node dist/index.js', start: 'npm run build && npm run start:prod' }, command: 'npm start', explicit: false, placed: 'start:prod' },
    { name: 'a start that sets NODE_ENV and runs start:prod', scripts: { 'start:prod': 'node dist/index.js', start: 'NODE_ENV=production npm run start:prod' }, command: 'npm start', explicit: false, placed: 'start:prod' },
    { name: 'an explicit npm start over a start that carries it', scripts: { start: 'node dist/index.js' }, command: 'npm start', explicit: true, placed: 'start' },
  ]
  const CLI = path.resolve(__dirname, '..', 'dist', 'cli.cjs')

  for (const c of INIT_CASES) {
    it(`boots an app NEAT set up, started by ${c.name}, with no second preload, and sees its routes (#2419)`, async () => {
      const root = await scratch()
      const repo = path.join(root, 'app')
      await fs.mkdir(path.join(repo, 'dist'), { recursive: true })
      await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'shop', private: true, type: 'module', scripts: c.scripts, dependencies: { express: '4.21.2' } }))
      const server = "import express from 'express'\nconst app = express()\napp.get('/orders/:id', (req, res) => res.json({ id: req.params.id }))\napp.listen(Number(process.env.PORT))\n"
      await fs.writeFile(path.join(repo, 'dist', 'index.js'), server)
      await fs.mkdir(path.join(repo, 'src'))
      await fs.writeFile(path.join(repo, 'src', 'index.js'), server)
      expect(spawnSync('git', ['init', '-q'], { cwd: repo }).status).toBe(0)
      // This tree's own `neat init --apply` sets the app up, as a user would.
      // The index check is off: the tree's own otel-node version may not be published yet.
      const init = spawnSync(process.execPath, [CLI, 'init', '.', '--apply'], { cwd: repo, stdio: 'pipe', env: { ...process.env, NEAT_HOME: path.join(root, 'home'), NEAT_INDEX_CHECK: 'off' }, timeout: 120_000 })
      expect(init.status, String(init.stdout) + String(init.stderr)).toBe(0)
      const scripts = (JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
      expect(scripts[c.placed]).toMatch(/@neat\.is\/otel-node\/register/)
      // The app installs this tree's own otel-node, packed, in place of the range init wrote, which may
      // name a version not yet on npm.
      const pack = spawnSync('npm', ['pack', '--silent', '--pack-destination', repo], { cwd: path.resolve(__dirname, '..', '..', 'otel-node'), stdio: 'pipe' })
      expect(pack.status, String(pack.stderr)).toBe(0)
      const tgz = String(pack.stdout).trim().split('\n').pop()!
      const manifest = JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
      expect(manifest.dependencies['@neat.is/otel-node']).toBeDefined()
      manifest.dependencies['@neat.is/otel-node'] = `file:./${tgz}`
      await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify(manifest))
      expect(spawnSync('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund'], { cwd: repo, stdio: 'pipe' }).status).toBe(0)

      const planned = await planImage(repo)
      if (!planned.ok) throw new Error(planned.reason)
      const image = `neat-e2e-${id}-init-${INIT_CASES.indexOf(c)}`
      expect((await build(planned.plan.dockerfile, repo, image)).code).toBe(0)

      const network = `neat-e2e-initnet-${id}-${INIT_CASES.indexOf(c)}`
      expect(await createInternalNetwork(exec, network)).toBe(true)
      networks.push(network)
      const sink = await startSink(exec, network, `${id}i${INIT_CASES.indexOf(c)}`)
      containers.push(sink!)
      const appName = `neat-e2e-initapp-${id}-${INIT_CASES.indexOf(c)}`
      containers.push(appName)
      // The app's own preload alone first: only where to send the spans.
      const { NODE_OPTIONS: _sandboxPreload, ...ownOnly } = otlpEnv('shop')
      const env = { ...ownOnly, PORT: '3000' }
      const started = await docker(['run', '--detach', '--name', appName, '--network', network, '--network-alias', 'app', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), image, 'sh', '-c', c.command])
      expect(started.code, started.stderr).toBe(0)
      let answer = ''
      for (let i = 0; i < 40 && !answer.includes('"id":"7"'); i++) {
        answer = (await docker(['run', '--rm', '--network', network, 'node:22-slim', 'node', '-e', "fetch('http://app:3000/orders/7').then((r) => r.text()).then((t) => console.log(t)).catch((e) => console.log('ERR', e.message))"])).stdout
        if (!answer.includes('"id":"7"')) await new Promise((resolve) => setTimeout(resolve, 1500))
      }
      expect(answer, (await docker(['logs', appName])).stderr).toContain('"id":"7"')
      await new Promise((resolve) => setTimeout(resolve, 3000))
      const read = await readSink(exec, sink!, root)
      const routes: string[] = []
      for (const line of (read?.text ?? '').split('\n').filter(Boolean)) {
        for (const rs of JSON.parse(line).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const sp of ss.spans ?? []) for (const at of sp.attributes ?? []) if (at.key === 'http.route') routes.push(String(at.value?.stringValue))
      }
      expect(routes).toContain('/orders/:id')

      // With the sandbox's own preload added on top as well, the app still answers, and each request
      // it serves is exported exactly once: the first copy to load runs, the other steps aside
      // (sdk-install.md, One copy per process). A run that only times out is not a boot: the
      // request below must be answered.
      const layerDir = path.join(root, 'attach')
      await fs.mkdir(layerDir)
      const doubled = `${image}-otel`
      expect((await build(nodeAttachDockerfile(image), layerDir, doubled)).code).toBe(0)
      // Server spans for the route so far: the request above, answered once.
      const serverSpans = async () => {
        let n = 0
        for (const line of ((await readSink(exec, sink!, root))?.text ?? '').split('\n').filter(Boolean)) {
          for (const rs of JSON.parse(line).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const sp of ss.spans ?? []) {
            if (sp.kind === 2 && (sp.attributes ?? []).some((at: { key: string; value?: { stringValue?: string } }) => at.key === 'http.route' && at.value?.stringValue === '/orders/:id')) n++
          }
        }
        return n
      }
      // Read a count only once it has stopped moving: three reads in a row, 1 s apart (well past the
      // 200 ms batch delay), give the same number. A span still in flight can't land in the delta.
      const settled = async () => {
        let last = -1
        let same = 0
        for (let i = 0; i < 30 && same < 2; i++) {
          const n = await serverSpans()
          same = n === last ? same + 1 : 0
          last = n
          await new Promise((resolve) => setTimeout(resolve, 1000))
        }
        // A sink that never settles can't pass on its last reading.
        if (same < 2) throw new Error(`server-span count never settled at the sink (last read ${last})`)
        return last
      }
      const before = await settled()
      expect(before, 'the single app answered once, so it exported one server span for the route').toBe(1)
      const doubledName = `${appName}-doubled`
      containers.push(doubledName)
      const doubledRun = await docker(['run', '--detach', '--name', doubledName, '--network', network, '--network-alias', 'app2', ...Object.entries({ ...otlpEnv('shop'), PORT: '3001' }).flatMap(([k, v]) => ['-e', `${k}=${v}`]), doubled, 'sh', '-c', c.command])
      expect(doubledRun.code, doubledRun.stderr).toBe(0)
      let doubledAnswer = ''
      for (let i = 0; i < 40 && !doubledAnswer.includes('"id":"9"'); i++) {
        doubledAnswer = (await docker(['run', '--rm', '--network', network, 'node:22-slim', 'node', '-e', "fetch('http://app2:3001/orders/9').then((r) => r.text()).then((t) => console.log(t)).catch((e) => console.log('ERR', e.message))"])).stdout
        if (!doubledAnswer.includes('"id":"9"')) await new Promise((resolve) => setTimeout(resolve, 1500))
      }
      expect(doubledAnswer, (await docker(['logs', doubledName])).stderr).toContain('"id":"9"')
      await new Promise((resolve) => setTimeout(resolve, 3000))
      // The privacy strip templates the server span's path to its route, so the doubled app's request is
      // told apart by count: exactly one more server span for the route than before it was asked.
      const served = (await settled()) - before
      expect(served).toBe(1)
    }, 900_000)
  }
})
