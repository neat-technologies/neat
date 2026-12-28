import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import type { Exec } from '../src/sandbox/docker.js'
import { readSink, sinkRunArgs, SINK_ALIAS, SINK_SCRIPT } from '../src/sandbox/sink.js'
import { attachDockerfile, NO_TRAFFIC, oracleTraffic, reconOracleProviders, runReconOracles, otlpEnv, rootServiceName, OTEL_NODE_VERSION } from '../src/sandbox/recon-oracle-run.js'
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
      `FROM img:1\nRUN test ! -e /home/node/.neat-otel && chmod o+x /home/node && mkdir -m 0755 /home/node/.neat-otel && cd /home/node/.neat-otel && : > /home/node/.neat-otel/.npm-globalconfig && npm install --no-save --no-package-lock --no-audit --no-fund --prefix /home/node/.neat-otel --userconfig=/dev/null --globalconfig=/home/node/.neat-otel/.npm-globalconfig --registry=https://registry.npmjs.org/ --@neat.is:registry=https://registry.npmjs.org/ --strict-ssl=true --proxy=null --https-proxy=null @neat.is/otel-node@${OTEL_NODE_VERSION}\n`,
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

  it('always preloads, also for an app whose own start loads otel-node (neat#2448)', () => {
    expect(otlpEnv('svc').NODE_OPTIONS).toBe('--import /home/node/.neat-otel/node_modules/@neat.is/otel-node/register.mjs')
  })

  it('knows when a checkout may load its own otel-node: any package.json, an npm alias, or a preload by path (neat#2448)', async () => {
    const { declaresOtelNode } = await import('../src/sandbox/recon-oracle-run.js')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-declares-'))
    try {
      const write = async (rel: string, pkg: unknown) => {
        await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
        await fs.writeFile(path.join(dir, rel), typeof pkg === 'string' ? pkg : JSON.stringify(pkg))
      }
      await write('package.json', { name: 'shop', scripts: { start: 'node server.js' }, dependencies: { express: '4' } })
      expect(await declaresOtelNode(dir)).toBe(false)
      // A nested app or compose context, at any depth outside node_modules.
      await write('services/api/package.json', { name: 'api', dependencies: { '@neat.is/otel-node': '^0.13.10' } })
      expect(await declaresOtelNode(dir)).toBe(true)
      await fs.rm(path.join(dir, 'services'), { recursive: true })
      // node_modules never counts: every app that installed it would.
      await write('node_modules/x/package.json', { name: 'x', dependencies: { '@neat.is/otel-node': '1' } })
      expect(await declaresOtelNode(dir)).toBe(false)
      // An npm alias, under any name.
      await write('package.json', { name: 'shop', devDependencies: { tracing: 'npm:@neat.is/otel-node@0.13.10' } })
      expect(await declaresOtelNode(dir)).toBe(true)
      // A script that loads a vendored copy by path.
      await write('package.json', { name: 'shop', scripts: { start: 'node --import ./vendor/otel-node/register.mjs server.js' } })
      expect(await declaresOtelNode(dir)).toBe(true)
      // The start that runs, or its NODE_OPTIONS.
      await write('package.json', { name: 'shop' })
      expect(await declaresOtelNode(dir, ['node --require @neat.is/otel-node/register app.js'])).toBe(true)
      expect(await declaresOtelNode(dir, ['', '--import /opt/otel-node/register.mjs'])).toBe(true)
      expect(await declaresOtelNode(dir, ['node app.js', ''])).toBe(false)
      // A symlink is never followed, out of the checkout or anywhere.
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-declares-out-'))
      await fs.writeFile(path.join(outside, 'package.json'), JSON.stringify({ dependencies: { '@neat.is/otel-node': '1' } }))
      await fs.symlink(outside, path.join(dir, 'linked'))
      expect(await declaresOtelNode(dir)).toBe(false)
      await fs.rm(outside, { recursive: true, force: true })
      // A manifest too big to read counts as declared.
      await write('big/package.json', 'x'.repeat(1024 * 1024 + 1))
      expect(await declaresOtelNode(dir)).toBe(true)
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

  it("leaves out a handler that serves every method and that base doesn't have (neat#2527)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-oracle-every-'))
    dirs.push(dir)
    const graph = (...routes: string[]) => {
      const g = makeGraph()
      for (const r of routes) {
        const [method, pathTemplate] = r.split(' ')
        g.addNode(r, { id: r, type: 'RouteNode', name: r, service: 'web', method, pathTemplate } as never)
      }
      return g
    }
    const ctx = { baseDir: dir, headDir: dir, baseGraph: graph('ALL /api/orders'), headGraph: graph('ALL /api/orders', 'ALL /api/hook', 'GET /new'), changedPaths: [] }
    expect(await oracleTraffic(ctx, {})).toMatchObject([{ method: 'GET', path: '/new' }, { method: 'GET', path: '/api/orders' }])
    // One that takes the app down costs a QA step nothing either.
    await fs.mkdir(path.join(dir, '.neat'))
    await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ steps: [{ name: 'home', request: { path: '/zz' } }] }))
    expect((await oracleTraffic(ctx, {}) as Array<{ path: string }>).map((r) => r.path)).toEqual(['/new', '/zz', '/api/orders'])
  })

  it('lets the spans flush before a handler that serves every method can take the app down (neat#2527)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-oracle-flush-'))
    dirs.push(dir)
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
    const g = makeGraph()
    for (const [method, pathTemplate] of [['ALL', '/api/hook'], ['GET', '/orders']] as const) g.addNode(pathTemplate, { id: pathTemplate, type: 'RouteNode', name: pathTemplate, service: 'web', method, pathTemplate } as never)
    const log: string[] = []
    const exec: Exec = async (_cmd, args) => {
      const last = args[args.length - 1] ?? ''
      if (args[0] === 'run' && !args.includes('--detach') && last.startsWith('[')) {
        const paths = (JSON.parse(last) as Array<{ path: string }>).map((r) => r.path)
        log.push(...paths.filter((p) => p !== '/'))
        return { code: 0, timedOut: false, stdout: JSON.stringify(paths.map(() => 200)) + '\n', stderr: '', durationMs: 1 }
      }
      return { code: 0, timedOut: false, stdout: args[0] === 'inspect' ? 'true\n' : '', stderr: '', durationMs: 1 }
    }
    await runReconOracles({ baseDir: dir, headDir: dir, baseGraph: g, headGraph: g, changedPaths: [] }, { exec, sleep: async () => void log.push('flush') })
    expect(log.slice(0, 4)).toEqual(['/orders', 'flush', '/api/hook', 'flush'])
  })

  it('joins a run for a declared GET or a step, never for handlers that serve every method alone (neat#2527)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-oracle-applies-'))
    dirs.push(dir)
    const graph = (routes: string[]) => {
      const g = makeGraph()
      for (const r of routes) {
        const [method, pathTemplate] = r.split(' ')
        g.addNode(r, { id: r, type: 'RouteNode', name: r, service: 'web', method, pathTemplate } as never)
      }
      return g
    }
    const joins = async (base: string[], head: string[]) => {
      const ctx = { baseDir: dir, headDir: dir, baseGraph: graph(base), headGraph: graph(head), changedPaths: [] }
      const providers = reconOracleProviders()
      const applies = await Promise.all(providers.map((p) => p.applies!(ctx)))
      expect(new Set(applies).size).toBe(1)
      return { applies: applies[0], notes: (await Promise.all(providers.map((p) => p.note?.(ctx) ?? null))).filter((n) => n !== null) }
    }
    expect(await joins(['ALL /a'], ['ALL /a'])).toEqual({ applies: false, notes: [NO_TRAFFIC] })
    // A new one is in no traffic at all, and the run says the same.
    expect(await joins([], ['ALL /a'])).toEqual({ applies: false, notes: [NO_TRAFFIC] })
    expect(await joins([], ['POST /a'])).toEqual({ applies: false, notes: [] })
    expect(await joins(['ALL /a', 'GET /b'], ['ALL /a', 'GET /b'])).toEqual({ applies: true, notes: [] })
    // The change turns base's GET into such a handler.
    expect(await joins(['GET /a'], ['ALL /a'])).toEqual({ applies: true, notes: [] })
    await fs.mkdir(path.join(dir, '.neat'))
    await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ steps: [{ name: 'home', request: { path: '/' } }] }))
    expect(await joins(['ALL /a'], ['ALL /a'])).toEqual({ applies: true, notes: [] })
  })
})
