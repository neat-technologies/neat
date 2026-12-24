import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import type { Exec } from '../src/sandbox/docker.js'
import { readSink, sinkRunArgs, SINK_ALIAS, SINK_SCRIPT } from '../src/sandbox/sink.js'
import { attachDockerfile, oracleTraffic, otlpEnv, rootServiceName, OTEL_NODE_VERSION } from '../src/sandbox/recon-oracle-run.js'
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
    expect(attachDockerfile('img:1')).toBe(
      `FROM img:1\nRUN test ! -e /home/node/.neat-otel && mkdir -m 0755 /home/node/.neat-otel && cd /home/node/.neat-otel && : > /home/node/.neat-otel/.npm-globalconfig && npm install --no-save --no-package-lock --no-audit --no-fund --prefix /home/node/.neat-otel --userconfig=/dev/null --globalconfig=/home/node/.neat-otel/.npm-globalconfig --registry=https://registry.npmjs.org/ --@neat.is:registry=https://registry.npmjs.org/ --strict-ssl=true --proxy=null --https-proxy=null @neat.is/otel-node@${OTEL_NODE_VERSION}\n`,
    )
    expect(attachDockerfile('img:1')).not.toContain('USER root')
    expect(otlpEnv('shop')).toEqual({
      NODE_OPTIONS: '--import /home/node/.neat-otel/node_modules/@neat.is/otel-node/register.mjs',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://neat-sink:4318',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_SERVICE_NAME: 'shop',
      OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment.name=recon',
      OTEL_BSP_SCHEDULE_DELAY: '200',
    })
  })

  it("keeps the otel-node contract the sandbox loads by path: ./register.mjs published, an endpoint always set (neat#2375, neat#2397)", async () => {
    // The attach layer requires register.cjs by its path inside the package, so the package must
    // keep publishing it there, and must start its SDK when it is given an endpoint, which the
    // sandbox always gives. A change to either breaks every Recon run's runtime conditions.
    const pkg = JSON.parse(await fs.readFile(path.resolve(__dirname, '../../otel-node/package.json'), 'utf8')) as { exports: Record<string, { require?: string; import?: string }>; files: string[] }
    expect((pkg.exports['./register'] as { import?: string } | undefined)?.import).toBe('./register.mjs')
    expect(pkg.files).toContain('register.mjs')
    const env = otlpEnv(null)
    expect(env.NODE_OPTIONS).toBe('--import /home/node/.neat-otel/node_modules/@neat.is/otel-node/register.mjs')
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toMatch(/^http:\/\/\S+:\d+$/)
    expect(attachDockerfile('img')).toContain(`@neat.is/otel-node@${OTEL_NODE_VERSION}`)
  })

  it("attaches to an app that loads its own otel-node, and skips only when that package's locked copy is below 0.13.12 (neat#2448)", async () => {
    const { ownPreloadOf, startCarriesPreload } = await import('../src/sandbox/recon-oracle-run.js')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-own-preload-'))
    try {
      const pkg = (scripts: Record<string, string>) => fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', scripts, dependencies: { '@neat.is/otel-node': '*' } }))
      const npmLock = (version: string) =>
        fs.writeFile(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'shop' }, 'node_modules/@neat.is/otel-node': { version } } }))
      const prod = { 'start:prod': 'node --require @neat.is/otel-node/register dist/index.js' }
      const starts: Array<[Record<string, string>, { command?: string[] }]> = [
        // The four starts the release check found crashing (#2429): each a real `neat init --apply` shape.
        [{ ...prod, build: 'tsc' }, { command: ['npm run start:prod'] }],
        [{ ...prod, build: 'tsc', start: 'npm run build && npm run start:prod' }, {}],
        [{ ...prod, start: 'NODE_ENV=production npm run start:prod' }, {}],
        [{ start: 'node --require @neat.is/otel-node/register server.js' }, { command: ['npm start'] }],
      ]
      for (const [scripts, start] of starts) {
        await pkg(scripts)
        // No lockfile: the install resolves the highest version in range, which shares the claim.
        await fs.rm(path.join(dir, 'package-lock.json'), { force: true })
        expect(await startCarriesPreload(dir, start)).toBe(false)
        await npmLock('0.14.1')
        expect(await startCarriesPreload(dir, start)).toBe(false)
        await npmLock('0.13.12')
        expect(await startCarriesPreload(dir, start)).toBe(false)
        // Too old to share the claim: an ES-module app would lose its routes, so the sandbox stays off.
        await npmLock('0.13.10')
        expect(await startCarriesPreload(dir, start)).toBe(true)
      }
      // Named in a script, with an old copy: the scripts are kept, for a side that then has no spans.
      await pkg({ ...prod, start: 'node server.js' })
      expect(await ownPreloadOf(dir)).toEqual({ carries: true, scripts: ['start:prod'] })
      // Named by the start itself: nothing to explain.
      expect(await ownPreloadOf(dir, { env: { NODE_OPTIONS: '--import @neat.is/otel-node/register' } })).toEqual({ carries: true, scripts: [] })
      // A lockfile that can't be parsed says nothing, so the sandbox attaches.
      await fs.writeFile(path.join(dir, 'package-lock.json'), '{ not json')
      expect(await ownPreloadOf(dir)).toEqual({ carries: false, scripts: [] })
      await fs.rm(path.join(dir, 'package-lock.json'))
      // No preload anywhere: the sandbox adds its own.
      await pkg({ start: 'node server.js', build: 'tsc' })
      await npmLock('0.13.10')
      expect(await ownPreloadOf(dir)).toEqual({ carries: false, scripts: [] })
      await fs.rm(path.join(dir, 'package-lock.json'))
      expect(otlpEnv('svc', { ownPreload: true })).not.toHaveProperty('NODE_OPTIONS')
      expect(otlpEnv('svc', { ownPreload: true }).OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://neat-sink:4318')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('in a workspace, counts only the copy of the member whose script names the preload (neat#2448)', async () => {
    const { ownPreloadOf } = await import('../src/sandbox/recon-oracle-run.js')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-own-preload-ws-'))
    try {
      // The root start runs the web member, which carries no preload; the worker carries NEAT's.
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'mono', private: true, scripts: { start: 'pnpm --filter web start' } }))
      await fs.writeFile(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
      await fs.mkdir(path.join(dir, 'apps', 'web'), { recursive: true })
      await fs.mkdir(path.join(dir, 'apps', 'worker'), { recursive: true })
      await fs.writeFile(path.join(dir, 'apps', 'web', 'package.json'), JSON.stringify({ name: 'web', scripts: { start: 'node server.js' } }))
      await fs.writeFile(path.join(dir, 'apps', 'worker', 'package.json'), JSON.stringify({ name: 'worker', scripts: { start: 'node --import @neat.is/otel-node/register worker.js' } }))
      // pnpm v9: the importer's dependency carries `version:`; v6 gives the value itself.
      const v9 = (worker: string, web?: string) =>
        `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n  apps/web:\n${web ? `    dependencies:\n      '@neat.is/otel-node':\n        specifier: ${web}\n        version: ${web}\n` : ''}\n  apps/worker:\n    dependencies:\n      '@neat.is/otel-node':\n        specifier: ^${worker}\n        version: ${worker}\n\npackages:\n\n  '@neat.is/otel-node@${worker}':\n    resolution: {integrity: sha512-x}\n`
      const lock = (text: string) => fs.writeFile(path.join(dir, 'pnpm-lock.yaml'), text)
      await lock(v9('0.14.1'))
      expect(await ownPreloadOf(dir)).toEqual({ carries: false, scripts: [] })
      await lock(v9('0.13.10'))
      expect(await ownPreloadOf(dir)).toEqual({ carries: true, scripts: ['apps/worker:start'] })
      // An old copy in a member with no preload script doesn't count.
      await lock(v9('0.14.1', '0.13.10'))
      expect(await ownPreloadOf(dir)).toEqual({ carries: false, scripts: [] })
      await lock("lockfileVersion: '6.0'\n\nimporters:\n\n  apps/worker:\n    dependencies:\n      '@neat.is/otel-node':\n        specifier: ^0.13.10\n        version: 0.13.10\n")
      expect(await ownPreloadOf(dir)).toEqual({ carries: true, scripts: ['apps/worker:start'] })
      await lock("lockfileVersion: '5.4'\n\nimporters:\n\n  apps/worker:\n    dependencies:\n      '@neat.is/otel-node': 0.13.10\n")
      expect(await ownPreloadOf(dir)).toEqual({ carries: true, scripts: ['apps/worker:start'] })
      await fs.rm(path.join(dir, 'pnpm-lock.yaml'))
      // npm, with the worker's copy hoisted to the root's node_modules.
      await fs.writeFile(
        path.join(dir, 'package-lock.json'),
        JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'mono' }, 'apps/worker': { name: 'worker', dependencies: { '@neat.is/otel-node': '^0.13.10' } }, 'apps/web': { name: 'web' }, 'node_modules/@neat.is/otel-node': { version: '0.13.10' } } }),
      )
      expect(await ownPreloadOf(dir)).toEqual({ carries: true, scripts: ['apps/worker:start'] })
      await fs.rm(path.join(dir, 'package-lock.json'))
      // Yarn: only a single resolved version is read; two say nothing, so the sandbox attaches.
      const yarnEntry = (v: string) => `"@neat.is/otel-node@^${v}":\n  version "${v}"\n  resolved "x"\n\n`
      await fs.writeFile(path.join(dir, 'yarn.lock'), yarnEntry('0.13.10'))
      expect(await ownPreloadOf(dir)).toEqual({ carries: true, scripts: ['apps/worker:start'] })
      await fs.writeFile(path.join(dir, 'yarn.lock'), yarnEntry('0.13.10') + yarnEntry('0.14.1'))
      expect(await ownPreloadOf(dir)).toEqual({ carries: false, scripts: [] })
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
