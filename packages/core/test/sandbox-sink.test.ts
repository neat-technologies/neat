import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import type { Exec } from '../src/sandbox/docker.js'
import { readSink, sinkRunArgs, SINK_ALIAS, SINK_SCRIPT } from '../src/sandbox/sink.js'
import { OTEL_NODE_VERSION, otlpEnv, ownPreloadOf, planAttach, startCarriesPreload } from '../src/sandbox/attach.js'
import { oracleTraffic, rootServiceName } from '../src/sandbox/recon-oracle-run.js'
import { readSinkBodies } from '../src/sandbox/recon-scratch.js'

// neat-sink (recon-oracles.md section 2): the real script, run with the local Node, and the
// pieces that put it beside a booted app.

const procs: ChildProcess[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const p of procs.splice(0)) p.kill()
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

async function sink(cap: number): Promise<{ dir: string; url: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sink-test-'))
  dirs.push(dir)
  // Port 0: the sink binds a free port and names it once it listens, so the test never
  // races its startup or another process for a port it guessed.
  const p = spawn(process.execPath, ['-e', SINK_SCRIPT, dir, String(cap), '0'], { stdio: ['ignore', 'pipe', 'ignore'] })
  procs.push(p)
  const port = await new Promise<number>((resolve, reject) => {
    let out = ''
    p.stdout!.on('data', (c: Buffer) => {
      out += c.toString('utf8')
      const m = /neat-sink listening on (\d+)\n/.exec(out)
      if (m) resolve(Number(m[1]))
    })
    p.once('exit', (code) => reject(new Error(`sink exited (${code}) before it listened`)))
  })
  return { dir, url: `http://127.0.0.1:${port}` }
}
const post = (url: string, body: string) => fetch(`${url}/v1/traces`, { method: 'POST', body, headers: { 'content-type': 'application/json' } })

describe('the sink script', () => {
  it('stores each OTLP/JSON body as one line, answers 404 elsewhere, and starts with the flag at 0', async () => {
    const { dir, url } = await sink(1_000_000)
    expect((await fetch(`${url}/other`, { method: 'POST' })).status).toBe(404)
    expect((await post(url, '{\n "resourceSpans": []\n}')).status).toBe(200)
    await post(url, 'not json')
    const text = await fs.readFile(path.join(dir, 'spans.ndjson'), 'utf8')
    expect(readSinkBodies(text)).toEqual({ bodies: [{ resourceSpans: [] }], malformed: 0 })
    expect(await fs.readFile(path.join(dir, 'truncated'), 'utf8')).toBe('0')
  })

  it('stops storing past its cap and sets the flag out of band, which no body can set', async () => {
    const { dir, url } = await sink(60)
    await post(url, '{"neatSinkTruncated":true}')
    expect(await fs.readFile(path.join(dir, 'truncated'), 'utf8')).toBe('0')
    await post(url, JSON.stringify({ resourceSpans: [{ pad: 'x'.repeat(100) }] }))
    expect(await fs.readFile(path.join(dir, 'truncated'), 'utf8')).toBe('1')
    expect(readSinkBodies(await fs.readFile(path.join(dir, 'spans.ndjson'), 'utf8')).bodies).toHaveLength(1)
  })
})

describe('the sink container', () => {
  it('sits on the run network under its alias, with the stub budget, unprivileged and unpublished', () => {
    const args = sinkRunArgs({ name: 'neat-sink-x', network: 'net-x', id: 'x' })
    expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 4)).toEqual(['--network', 'net-x', '--network-alias', SINK_ALIAS])
    expect(args).toEqual(expect.arrayContaining(['--memory', '256m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']))
    expect(args.some((a) => a === '-p' || a === '--publish')).toBe(false)
  })

  it('reads back as unreadable, never as not truncated, when the flag file cannot be copied', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sink-read-'))
    dirs.push(scratch)
    const running = (args: string[]) => args[0] === 'inspect' ? { code: 0, timedOut: false, stdout: 'true false\n', stderr: '', durationMs: 1 } : null
    const exec: Exec = async (_cmd, args) => {
      const r = running(args)
      if (r) return r
      const dest = args[2]!
      if (args[1]!.endsWith('/truncated')) return { code: 1, timedOut: false, stdout: '', stderr: '', durationMs: 1 }
      await fs.writeFile(dest, '{"resourceSpans":[]}\n')
      return { code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }
    }
    expect(await readSink(exec, 'neat-sink-x', scratch)).toBeNull()
    const ok: Exec = async (_cmd, args) => {
      const r = running(args)
      if (r) return r
      await fs.writeFile(args[2]!, args[1]!.endsWith('/truncated') ? '1' : '{"resourceSpans":[]}\n')
      return { code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }
    }
    expect(await readSink(ok, 'neat-sink-x', scratch)).toEqual({ text: '{"resourceSpans":[]}\n', truncated: true })
  })

  it('reads back as unreadable when the sink died during the run, whatever its files say', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sink-dead-'))
    dirs.push(scratch)
    for (const state of ['false false', 'false true', 'true true']) {
      const copies: string[] = []
      const exec: Exec = async (_cmd, args) => {
        if (args[0] === 'inspect') return { code: 0, timedOut: false, stdout: `${state}\n`, stderr: '', durationMs: 1 }
        copies.push(args[1]!)
        await fs.writeFile(args[2]!, args[1]!.endsWith('/truncated') ? '0' : '{"resourceSpans":[]}\n')
        return { code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }
      }
      expect(await readSink(exec, 'neat-sink-x', scratch)).toBeNull()
      expect(copies).toEqual([])
    }
  })
})

describe('attaching a planned Node image', () => {
  it('installs the pinned otel-node as node in its own directory FROM the planned image, never the app tree and never as root, and sets only the section 2 variables', () => {
    expect(planAttach({ runtime: 'node', image: 'img:1', serviceName: 'shop', command: ['npm', 'start'] })).toEqual({
      ok: true,
      optional: false,
      dockerfile: `FROM img:1\nRUN test ! -e /home/node/.neat-otel && mkdir -m 0755 /home/node/.neat-otel && cd /home/node/.neat-otel && : > /home/node/.neat-otel/.npm-globalconfig && npm install --no-save --no-package-lock --no-audit --no-fund --prefix /home/node/.neat-otel --userconfig=/dev/null --globalconfig=/home/node/.neat-otel/.npm-globalconfig --registry=https://registry.npmjs.org/ --@neat.is:registry=https://registry.npmjs.org/ --strict-ssl=true --proxy=null --https-proxy=null @neat.is/otel-node@${OTEL_NODE_VERSION}\n`,
      env: {
        NODE_OPTIONS: '--import /home/node/.neat-otel/node_modules/@neat.is/otel-node/register.mjs',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://neat-sink:4318',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
        OTEL_SERVICE_NAME: 'shop',
        OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment.name=recon',
        OTEL_BSP_SCHEDULE_DELAY: '200',
      },
    })
  })

  it("keeps the otel-node contract the sandbox loads by path: ./register.mjs published, an endpoint always set (neat#2375, neat#2397)", async () => {
    // The attach layer requires register.cjs by its path inside the package, so the package must
    // keep publishing it there, and must start its SDK when it is given an endpoint, which the
    // sandbox always gives. A change to either breaks every Recon run's runtime conditions.
    const pkg = JSON.parse(await fs.readFile(path.resolve(__dirname, '../../otel-node/package.json'), 'utf8')) as { exports: Record<string, { require?: string; import?: string }>; files: string[] }
    expect((pkg.exports['./register'] as { import?: string } | undefined)?.import).toBe('./register.mjs')
    expect(pkg.files).toContain('register.mjs')
    const attach = planAttach({ runtime: 'node', image: 'img', serviceName: null, command: ['npm', 'start'] })
    if (!attach.ok) throw new Error(attach.reason)
    const { env } = attach
    expect(env.NODE_OPTIONS).toBe('--import /home/node/.neat-otel/node_modules/@neat.is/otel-node/register.mjs')
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toMatch(/^http:\/\/\S+:\d+$/)
    expect(attach.dockerfile).toContain(`@neat.is/otel-node@${OTEL_NODE_VERSION}`)
  })

  it("adds no preload of its own when the start or ANY package script names NEAT's, so real starts never get two (neat#2397)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-own-preload-'))
    try {
      const pkg = (scripts: Record<string, string>) => fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts }))
      const prod = { 'start:prod': 'node --require @neat.is/otel-node/register dist/index.js' }
      // The four starts the release check found crashing (#2429): each a real `neat init --apply` shape.
      await pkg({ ...prod, build: 'tsc' })
      expect(await startCarriesPreload(dir, { command: ['npm run start:prod'] })).toBe(true)
      await pkg({ ...prod, build: 'tsc', start: 'npm run build && npm run start:prod' })
      expect(await startCarriesPreload(dir)).toBe(true)
      await pkg({ ...prod, start: 'NODE_ENV=production npm run start:prod' })
      expect(await startCarriesPreload(dir)).toBe(true)
      await pkg({ start: 'node --require @neat.is/otel-node/register server.js' })
      expect(await startCarriesPreload(dir, { command: ['npm start'] })).toBe(true)
      // Named in a script: the scripts are kept, for a side that then has no spans.
      await pkg({ ...prod, start: 'node server.js' })
      expect(await ownPreloadOf(dir)).toEqual({ carries: true, scripts: ['start:prod'] })
      // Named by the start itself: nothing to explain.
      expect(await ownPreloadOf(dir, { env: { NODE_OPTIONS: '--import @neat.is/otel-node/register' } })).toEqual({ carries: true, scripts: [] })
      await pkg({ start: 'node --require ./node_modules/@neat.is/otel-node/register.cjs dist/main.js' })
      expect(await startCarriesPreload(dir)).toBe(true)
      // A workspace root whose start runs a member's, with the preload in the member (where init puts it).
      await fs.mkdir(path.join(dir, 'apps', 'api'), { recursive: true })
      await fs.writeFile(path.join(dir, 'apps', 'api', 'package.json'), JSON.stringify({ name: 'api', scripts: { start: 'node --import @neat.is/otel-node/register dist/main.js' } }))
      await fs.writeFile(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
      for (const rootStart of ['pnpm --filter api start', 'npm run start -w api', 'turbo run start']) {
        await pkg({ start: rootStart })
        expect(await ownPreloadOf(dir), rootStart).toEqual({ carries: true, scripts: ['apps/api:start'] })
      }
      await fs.rm(path.join(dir, 'pnpm-workspace.yaml'))
      await fs.rm(path.join(dir, 'apps'), { recursive: true })
      // No preload anywhere: the sandbox adds its own.
      await pkg({ start: 'node server.js', build: 'tsc' })
      expect(await ownPreloadOf(dir)).toEqual({ carries: false, scripts: [] })
      expect(planAttach({ runtime: 'node', image: 'img', serviceName: 'svc', command: ['npm', 'start'], ownPreload: true })).toMatchObject({ ok: true, dockerfile: null })
      expect(otlpEnv('svc', { ownPreload: true })).not.toHaveProperty('NODE_OPTIONS')
      expect(otlpEnv('svc', { ownPreload: true }).OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://neat-sink:4318')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('names the root service, else the only one', () => {
    const g = makeGraph()
    g.addNode('service:a', { id: 'service:a', type: 'ServiceNode', name: 'a', repoPath: 'svc/a' } as never)
    expect(rootServiceName(g)).toBe('a')
    g.addNode('service:root', { id: 'service:root', type: 'ServiceNode', name: 'root', repoPath: '' } as never)
    expect(rootServiceName(g)).toBe('root')
  })
})

describe('the traffic', () => {
  it('is the QA steps on both sides when no route is extracted, and nothing at all with neither', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-oracle-base-'))
    const head = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-oracle-head-'))
    dirs.push(base, head)
    const ctx = { baseDir: base, headDir: head, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
    expect(await oracleTraffic(ctx, {})).toEqual([])
    await fs.mkdir(path.join(head, '.neat'))
    await fs.writeFile(path.join(head, '.neat', 'qa.json'), JSON.stringify({ steps: [{ name: 'home', request: { path: '/' } }, { name: 'out', request: { path: '/logout' } }] }))
    expect(await oracleTraffic(ctx, {})).toEqual([{ method: 'GET', path: '/' }])
    // A step naming a compose service carries it, so the compose path sends it there.
    await fs.writeFile(path.join(head, '.neat', 'qa.json'), JSON.stringify({ steps: [{ name: 'charge', service: 'billing', request: { path: '/charge' } }] }))
    expect(await oracleTraffic(ctx, {})).toEqual([{ method: 'GET', path: '/charge', service: 'billing' }])
  })
})
