// One copy per process (sdk-install.md, One copy per process, #2422).
//
// Real processes: each case installs copies of this package at different paths
// (each with its own version), starts a small app under them with node
// --require / --import, sends one request, stops the app with SIGTERM, and
// counts the spans that reached a local OTLP sink. The copies share this
// package's OpenTelemetry dependencies, which is enough to reproduce the
// failure: two registrations of import-in-the-middle's loader hook stop an ESM
// app at boot with ERR_INVALID_RETURN_PROPERTY_VALUE.
//
// The older copy is this line's own register.cjs / register.mjs from before the
// one-copy check (fixtures/legacy-unguarded; one em-dash in a comment is a
// colon), beside this build's dist: it registers the loader hook without
// asking and leaves `true` under the key when it starts, as every copy before
// the check does. The entries published in 0.13.x call a 1.x wire() this
// build's dist doesn't have, so they can't stand in for it here.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, execSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))
// Inside the package, so each copy resolves the OpenTelemetry dependencies by
// walking up, as an installed copy does.
const COPIES = path.join(PKG_ROOT, 'test', `.copies-${process.pid}`)

type Copy = 'a' | 'b' | 'legacy'

function install(name: Copy, version: string, legacy = false): void {
  const dir = path.join(COPIES, name, 'node_modules', '@neat.is', 'otel-node')
  mkdirSync(dir, { recursive: true })
  cpSync(path.join(PKG_ROOT, 'dist'), path.join(dir, 'dist'), { recursive: true })
  const pkg = JSON.parse(readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'))
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, version }, null, 2))
  const from = legacy ? path.join(FIXTURES, 'legacy-unguarded') : PKG_ROOT
  for (const f of ['register.cjs', 'register.mjs']) cpSync(path.join(from, f), path.join(dir, f))
  if (!legacy) cpSync(path.join(PKG_ROOT, 'copies.cjs'), path.join(dir, 'copies.cjs'))
}

const entry = (copy: Copy, flag: '--require' | '--import') =>
  path.join(COPIES, copy, 'node_modules', '@neat.is', 'otel-node', flag === '--require' ? 'register.cjs' : 'register.mjs')

beforeAll(() => {
  if (!existsSync(path.join(PKG_ROOT, 'dist', 'index.cjs'))) {
    execSync('npm run build', { cwd: PKG_ROOT, stdio: 'ignore' })
  }
  rmSync(COPIES, { recursive: true, force: true })
  install('a', '9.9.1-a')
  install('b', '9.9.2-b')
  install('legacy', '0.13.12', true)
}, 60000)

afterAll(() => rmSync(COPIES, { recursive: true, force: true }))

interface Run {
  code: number | null
  listened: boolean
  reached: boolean
  stdout: string
  stderr: string
  spans: number
  serverSpans: number
}

type Flag = '--require' | '--import'
type Preload = [Flag, Copy]

const flagsOf = (preloads: Preload[]) => preloads.flatMap(([flag, copy]) => [flag, entry(copy, flag)])

// Start `node <cli preloads> <app>` (or the nested parent), with `nodeOptions`
// as NODE_OPTIONS, send one request, SIGTERM it, and count what reached the sink.
async function run(app: string, cli: Preload[], opts: { nodeOptions?: Preload[]; nested?: boolean } = {}): Promise<Run> {
  const bodies: string[] = []
  const sink = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      if (req.url?.includes('traces')) bodies.push(b)
      res.setHeader('content-type', 'application/json')
      res.end('{}')
    })
  })
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', r))
  const sinkPort = (sink.address() as { port: number }).port
  const args = [...(opts.nested ? [path.join(FIXTURES, 'dup-parent.mjs')] : []), ...flagsOf(cli), path.join(FIXTURES, app)]
  const child = spawn(process.execPath, args, {
    cwd: FIXTURES,
    env: {
      PATH: process.env.PATH,
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${sinkPort}`,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_SERVICE_NAME: 'neat-otel-node-copies-test',
      OTEL_BSP_SCHEDULE_DELAY: '100',
      NEAT_OTEL_DEBUG: '1',
      ...(opts.nodeOptions ? { NODE_OPTIONS: flagsOf(opts.nodeOptions).join(' ') } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => (stdout += d))
  child.stderr.on('data', (d) => (stderr += d))
  // 'close', not 'exit': by then everything the app printed has been read.
  const exited = new Promise<number | null>((r) => child.on('close', (code) => r(code)))
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  let port: number | undefined
  for (let i = 0; i < 200 && port === undefined && child.exitCode === null; i++) {
    const m = stdout.match(/APP LISTENING (\d+)/)
    if (m) port = Number(m[1])
    else await sleep(50)
  }
  let body = ''
  if (port !== undefined) {
    body = await new Promise<string>((r) =>
      http
        .get(`http://127.0.0.1:${port}/ping`, (res) => {
          let s = ''
          res.on('data', (c) => (s += c))
          res.on('end', () => r(s))
        })
        .on('error', () => r('')),
    )
    await sleep(800)
    child.kill('SIGTERM')
  }
  const code = await Promise.race([exited, sleep(10000).then(() => 'timeout' as const)])
  if (code === 'timeout') child.kill('SIGKILL')
  sink.close()
  // Read the app's own line only now: it comes through a different pipe from the
  // response, and on a busy machine the response can be read first.
  const reached = body === 'pong' && stdout.includes('REQ /ping')

  let spans = 0
  let serverSpans = 0
  for (const b of bodies) {
    for (const rs of JSON.parse(b).resourceSpans ?? []) {
      for (const ss of rs.scopeSpans ?? []) {
        for (const s of ss.spans ?? []) {
          spans++
          if (s.kind === 2) serverSpans++
        }
      }
    }
  }
  return { code: code === 'timeout' ? null : code, listened: port !== undefined, reached, stdout, stderr, spans, serverSpans }
}

const VERSION: Record<Copy, string> = { a: '9.9.1-a', b: '9.9.2-b', legacy: '0.13.12' }
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const copyRe = (copy: Copy, flag: Flag) => `${esc(VERSION[copy])} at ${esc(entry(copy, flag))}`

// Booted, reached, exactly one span at the sink (the SERVER span: not zero, so
// something ran), exported by the expected copy, and a clean exit on SIGTERM.
function expectTracedOnce(r: Run, sdk?: Preload, hook?: Preload | 'none'): void {
  expect(r.stderr).not.toContain('ERR_INVALID_RETURN_PROPERTY_VALUE')
  expect(r.listened).toBe(true)
  expect(r.stdout.split('\n')[0]).toMatch(/^APP LISTENING \d+$/)
  expect(r.reached).toBe(true)
  expect(r.serverSpans).toBe(1)
  expect(r.spans).toBe(1)
  expect(r.code).toBe(0)
  if (sdk) expect(r.stdout).toContain(`SDK BY ${VERSION[sdk[1]]} ${entry(sdk[1], sdk[0])}\n`)
  if (hook === 'none') expect(r.stdout).toContain('HOOK BY none\n')
  else if (hook) expect(r.stdout).toContain(`HOOK BY ${VERSION[hook[1]]} ${entry(hook[1], hook[0])}\n`)
}

const debugLines = (r: Run) => r.stderr.split('\n').filter((l) => l.startsWith('[neat]'))
const skipped = (who: Preload, winner: Preload) => new RegExp(`^\\[neat\\] @neat\\.is/otel-node ${copyRe(who[1], who[0])} did nothing: ${copyRe(winner[1], winner[0])} already loaded`)
const hookOnly = (who: Preload, winner: Preload) =>
  new RegExp(`^\\[neat\\] @neat\\.is/otel-node ${copyRe(who[1], who[0])} started nothing but the ESM loader hook, for ${copyRe(winner[1], winner[0])}, which already started the SDK`)

const IA: Preload = ['--import', 'a']
const IB: Preload = ['--import', 'b']
const RA: Preload = ['--require', 'a']
const RB: Preload = ['--require', 'b']

// Node runs every --require before any --import, and within each kind the
// NODE_OPTIONS preloads before the command line's (measured on Node 20 and 26;
// Node's CLI docs for --import: "Modules preloaded with --require will run
// before modules preloaded with --import"). So the winner below is not always
// the first flag written.
interface Case {
  name: string
  cli: Preload[]
  nodeOptions?: Preload[]
  nested?: boolean
  sdk: Preload
  hook: Preload | 'none'
  line?: (r: Run) => void
}

const CASES: Case[] = [
  { name: '--import A --import B', cli: [IA, IB], sdk: IA, hook: IA, line: (r) => expect(debugLines(r)).toEqual([expect.stringMatching(skipped(IB, IA))]) },
  { name: '--require A --import B', cli: [RA, IB], sdk: RA, hook: IB, line: (r) => expect(debugLines(r)).toEqual([expect.stringMatching(hookOnly(IB, RA))]) },
  { name: '--import A --require B (the --require runs first)', cli: [IA, RB], sdk: RB, hook: IA, line: (r) => expect(debugLines(r)).toEqual([expect.stringMatching(hookOnly(IA, RB))]) },
  { name: 'the same copy twice', cli: [IA, IA], sdk: IA, hook: IA, line: (r) => expect(debugLines(r)).toEqual([]) },
  { name: 'NODE_OPTIONS --import B, command --import A', nodeOptions: [IB], cli: [IA], sdk: IB, hook: IB, line: (r) => expect(debugLines(r)).toEqual([expect.stringMatching(skipped(IA, IB))]) },
  { name: 'NODE_OPTIONS --require B, command --import A', nodeOptions: [RB], cli: [IA], sdk: RB, hook: IA, line: (r) => expect(debugLines(r)).toEqual([expect.stringMatching(hookOnly(IA, RB))]) },
  { name: 'NODE_OPTIONS --import B, command --require A', nodeOptions: [IB], cli: [RA], sdk: RA, hook: IB, line: (r) => expect(debugLines(r)).toEqual([expect.stringMatching(hookOnly(IB, RA))]) },
  { name: 'NODE_OPTIONS --require B, command --require A', nodeOptions: [RB], cli: [RA], sdk: RB, hook: 'none', line: (r) => expect(debugLines(r)).toEqual([expect.stringMatching(skipped(RA, RB))]) },
  { name: 'NODE_OPTIONS --import A, command --import A (one path twice)', nodeOptions: [IA], cli: [IA], sdk: IA, hook: IA, line: (r) => expect(debugLines(r)).toEqual([]) },
]

describe('two copies of the preload in one process', () => {
  describe.each(['dup-server.mjs', 'dup-server.cjs'])('%s', (app) => {
    // With --require copies only, nothing registers the loader hook, and an ESM
    // app's own `import http from 'node:http'` isn't patched: the same as one
    // copy under --require. Those cases run on the CJS app.
    it.each(CASES.filter((c) => app.endsWith('.cjs') || c.hook !== 'none'))('$name', async (c) => {
      const r = await run(app, c.cli, { nodeOptions: c.nodeOptions })
      expectTracedOnce(r, c.sdk, c.hook)
      c.line?.(r)
    }, 30000)

    it('a current copy after an older --import copy that registered the hook does nothing', async () => {
      const r = await run(app, [['--import', 'legacy'], IA])
      expectTracedOnce(r)
      expect(r.stdout).toContain('SDK BY undefined')
      expect(debugLines(r)).toEqual([expect.stringMatching(/9\.9\.1-a at .* did nothing: an older copy without this check/)])
    }, 30000)

    it('a current copy after an older --require copy starts nothing, and the app boots', async () => {
      const r = await run(app, [['--require', 'legacy'], IA])
      expect(r.stderr).not.toContain('ERR_INVALID_RETURN_PROPERTY_VALUE')
      expect(r.listened).toBe(true)
      expect(r.reached).toBe(true)
      expect(r.serverSpans).toBeLessThanOrEqual(1)
      expect(r.code).toBe(0)
    }, 30000)

    it('an older --import copy after a current --require copy registers the only hook, and the app boots', async () => {
      const r = await run(app, [RA, ['--import', 'legacy']])
      expectTracedOnce(r, RA, 'none')
    }, 30000)
  })

  // A parent process that inherited NODE_OPTIONS starts the app as a child
  // whose own command carries the preload too.
  it.each([
    { name: '--import', app: 'dup-server.mjs', nodeOptions: [IB], cli: [IA], sdk: IB, other: IA },
    { name: '--require', app: 'dup-server.cjs', nodeOptions: [RB], cli: [RA], sdk: RB, other: RA },
  ])('a nested child inheriting NODE_OPTIONS whose own command also carries the preload ($name)', async (c) => {
    const r = await run(c.app, c.cli, { nodeOptions: c.nodeOptions, nested: true })
    expectTracedOnce(r, c.sdk)
    expect(debugLines(r)).toEqual([expect.stringMatching(skipped(c.other, c.sdk))])
  }, 30000)

  // An older copy checks nothing before it registers the hook (sdk-install.md,
  // An older copy loaded second). On this line both hooks are
  // import-in-the-middle 3.x, which takes a second registration: the app boots,
  // the current copy's SDK exports each span once, and the older copy's wire()
  // sees the key and starts nothing.
  it('an older --import copy loaded after a current one stacks a second hook the app survives', async () => {
    const r = await run('dup-server.mjs', [IA, ['--import', 'legacy']])
    expectTracedOnce(r, IA, IA)
  }, 30000)
})

describe('copies.cjs', () => {
  const copies = createRequire(import.meta.url)('../copies.cjs')
  const self = (v: string) => ({ path: `/p/${v}/register.mjs`, version: v, entry: 'register.mjs' })
  const KEY = Symbol.for('neat.otel.registered')

  it('the first copy claims the SDK and the hook; the next gets neither and names the winner', () => {
    const g: Record<symbol, unknown> = {}
    const first = copies.claim(self('1'), { wantsHook: true, global: g, env: {} })
    expect(first).toMatchObject({ sdk: true, hook: true })
    expect(g[KEY]).toBe(first.marker)
    copies.hookRegistered(self('1'), g)
    const lines: string[] = []
    const second = copies.claim(self('2'), { wantsHook: true, global: g, env: { NEAT_OTEL_DEBUG: '1' }, log: (l: string) => lines.push(l) })
    expect(second).toMatchObject({ sdk: false, hook: false })
    expect(lines).toEqual(['[neat] @neat.is/otel-node 2 at /p/2/register.mjs did nothing: 1 at /p/1/register.mjs already loaded in this process.'])
  })

  it('a later copy is silent without NEAT_OTEL_DEBUG', () => {
    const g: Record<symbol, unknown> = {}
    copies.claim(self('1'), { global: g, env: {} })
    const lines: string[] = []
    copies.claim(self('2'), { wantsHook: true, global: g, env: {}, log: (l: string) => lines.push(l) })
    expect(lines).toEqual([])
  })

  it('a --require winner leaves the hook to the first --import copy', () => {
    const g: Record<symbol, unknown> = {}
    expect(copies.claim(self('1'), { wantsHook: false, global: g, env: {} })).toMatchObject({ sdk: true, hook: false })
    expect(copies.claim(self('2'), { wantsHook: true, global: g, env: {} })).toMatchObject({ sdk: false, hook: true })
  })

  it("an older copy's `true` counts as both the SDK and the hook", () => {
    const g: Record<symbol, unknown> = { [KEY]: true }
    expect(copies.claim(self('2'), { wantsHook: true, global: g, env: {} })).toMatchObject({ sdk: false, hook: false })
  })

  it("uses wire()'s key, which never changes", () => {
    expect(copies.KEY).toBe(Symbol.for('neat.otel.registered'))
  })
})
