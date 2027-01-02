import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import { withNote, type GateConditionProvider, type GateContext } from '../src/gate-providers.js'
import { coverageOf } from '../src/recon-worker.js'
import { sandboxProviders } from '../src/gate-cli.js'
import { makeGraph } from '../src/graph.js'
import { sandboxCasesProvider } from '../src/sandbox/cases-provider.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { APP_START_AFTER_MERGE, appSettingsLine, changedAppSettings, readAppConfig } from '../src/sandbox/qa-config.js'
import { reconOracleProviders } from '../src/sandbox/recon-oracle-run.js'
import { sandboxReplayProvider } from '../src/sandbox/replay-provider.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'
import { sandboxStepsProvider } from '../src/sandbox/steps-provider.js'

// `app.start` wins over a compose file, and base's decides for both sides (sandbox-qa.md sections 3
// to 5, neat#2548), with Docker scripted.

const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

const COMPOSE = 'services:\n  billing:\n    build: ./billing\n    expose: ["3001"]\n  web:\n    build: .\n'
const step = (name: string, service?: string) => ({ name, ...(service ? { service } : {}), request: { path: `/${name}` }, expect: { status: 200 } })

async function checkout(side: 'base' | 'head', qa: unknown, o: { compose?: boolean | string } = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-app-start-'))
  dirs.push(dir)
  const files: Record<string, string> = {
    side,
    'package.json': JSON.stringify({ name: 'web', scripts: { start: 'node server.js' } }),
    'billing/package.json': JSON.stringify({ name: 'billing', scripts: { start: 'node server.js' } }),
    '.neat/qa.json': JSON.stringify(qa),
    '.neat/traffic.json': JSON.stringify({ requests: [{ method: 'GET', path: '/recorded', status: 200 }] }),
    ...(o.compose === false ? {} : { 'compose.yaml': typeof o.compose === 'string' ? o.compose : COMPOSE }),
  }
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  return dir
}

const span = (error: boolean): string => JSON.stringify({
  resourceSpans: [{
    resource: { attributes: [{ key: 'service.name', value: { stringValue: 'web' } }, { key: 'deployment.environment.name', value: { stringValue: 'recon' } }] },
    scopeSpans: [{ spans: [{
      traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'GET /x', kind: 2, startTimeUnixNano: '1', endTimeUnixNano: '2', ...(error ? { status: { code: 2, message: 'boom' } } : {}),
      events: !error ? [] : [{ name: 'exception', timeUnixNano: '2', attributes: [{ key: 'exception.type', value: { stringValue: 'TypeError' } }, { key: 'exception.message', value: { stringValue: 'boom' } }] }],
    }] }],
  }],
})

interface Script {
  /** The status an address and path answer. */
  answer?: (at: string) => number
  /** The container whose sink holds an error span, by `<side> <app|compose>`. */
  errors?: string
  /** App starts that exit at once. */
  exits?: string
  /** The billing service exits at once. */
  billingExits?: boolean
}

/** A Docker that says what was started, with which command and port, and where each request went. */
function docker(script: Script = {}) {
  const starts: string[] = []
  const sent: string[] = []
  const sideOf = new Map<string, string>()
  const kind = new Map<string, string>()
  let last = ''
  const exited = new Set<string>()
  const exec: Exec = async (_cmd, args): Promise<ExecResult> => {
    const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
    const after = (flag: string): string => args[args.indexOf(flag) + 1]!
    if (args[0] === 'build') {
      const side = await fs.readFile(path.join(args.at(-1)!, 'side'), 'utf8').catch(() => null)
      if (side) last = side
      sideOf.set(after('--tag'), last)
      return ok()
    }
    if (args[0] === 'image') return ok({ stdout: args.join(' ').includes('Config.User') ? 'node\n' : 'null|null\n' })
    if (args[0] === 'inspect') return ok({ stdout: !args.join(' ').includes('ExitCode') && args.join(' ').includes('OOMKilled') ? 'true false\n' : exited.has(args.at(-1)!) ? 'false 1 false\n' : 'true 0 false\n' })
    if (args[0] === 'cp') {
      const [from, to] = args.slice(-2) as [string, string]
      const at = kind.get(after('cp').split(':')[0]!) ?? ''
      await fs.writeFile(to, from.endsWith('truncated') ? '0' : from.endsWith('spans.ndjson') ? `${span(script.errors === at)}\n` : from.endsWith('ca.pem') ? 'ca' : '')
      return ok()
    }
    if (args[0] === 'exec') return ok({ stdout: args.includes('log') ? '{"rows":[]}\n' : '{"ok":true}\n' })
    if (args[0] !== 'run') return ok()
    // NEAT asking a planned image which uid or gid it runs as.
    if (args.includes('/usr/bin/id')) return ok({ stdout: '1000\n' })
    const name = after('--name')
    if (name.startsWith('neat-sink-')) {
      kind.set(name, `${/-(base|head)-/.exec(name)?.[1] ?? last} ${/-(base|head)-/.test(name) ? 'compose' : 'app'}`)
      return ok()
    }
    if (/driver/.test(name)) {
      const app = name.startsWith('neat-sandbox-driver')
      const requests = JSON.parse(args.at(-1)!) as Array<{ path: string }>
      const host = app ? 'app' : new URL(args.at(-2)!).hostname
      const to = requests.map((r) => `${last} ${host} ${r.path}`)
      sent.push(...to.filter((t) => !t.endsWith(' /ready') && !t.endsWith(' /')))
      return ok({ stdout: `${JSON.stringify(to.map((t) => ({ status: script.answer?.(t) ?? 200, type: null, contains: null })))}\n` })
    }
    if (name.startsWith('neat-sandbox-app-')) {
      const port = args.find((a) => a.startsWith('PORT='))
      const command = args.at(-1)!
      starts.push(`${last} app ${command} ${port}`)
      if (script.exits === command) exited.add(name)
    } else if (script.billingExits && name.includes('-probe-') && args.includes('billing')) return ok({ code: 1 })
    else if (!name.startsWith('neat-stub-')) {
      starts.push(`${last} compose`)
      if (script.billingExits && args.join(' ').includes('billing')) exited.add(name)
    }
    return ok()
  }
  return { exec, starts, sent }
}

const context = (baseDir: string, headDir: string): GateContext => {
  const graph = makeGraph()
  graph.addNode('service:web', { id: 'service:web', type: NodeType.ServiceNode, name: 'web', language: 'javascript', repoPath: '' })
  graph.addNode('service:billing', { id: 'service:billing', type: NodeType.ServiceNode, name: 'billing', language: 'javascript', repoPath: 'billing' })
  return { baseDir, headDir, baseGraph: graph, headGraph: graph, changedPaths: [] } as unknown as GateContext
}
const APP = { app: { start: 'node app.js', port: 8080, ready: { path: '/ready' } } }

type Check = 'steps' | 'replay' | 'cases' | 'recon-errors'
const provide = (check: Check, exec: Exec): GateConditionProvider =>
  ({
    steps: () => sandboxStepsProvider({ exec }),
    replay: () => sandboxReplayProvider({ exec }),
    cases: () => sandboxCasesProvider({ exec }),
    'recon-errors': () => reconOracleProviders({ exec, sleep: async () => undefined }).find((p) => p.name === 'recon-errors')!,
  })[check]()

describe.each(['steps', 'replay', 'cases', 'recon-errors'] as const)('app.start and a compose file: %s', (check) => {
  const asked = { steps: [step('home')], cases: [step('home')] }

  it('starts the app, not the compose services, with base’s start on every side it runs', async () => {
    const d = docker()
    const r = await provide(check, d.exec).run(context(await checkout('base', { ...APP, ...asked }), await checkout('head', { ...APP, ...asked })))
    expect(d.starts.length, r.detail).toBeGreaterThan(0)
    for (const s of d.starts) expect(s).toMatch(/^(base|head) app node app\.js PORT=8080$/)
    expect(d.sent.length).toBeGreaterThan(0)
    for (const s of d.sent) expect(s).toMatch(/^(base|head) app /)
  })

  it('boots the compose services as before when base names no start, also when head adds one', async () => {
    const d = docker()
    await provide(check, d.exec).run(context(await checkout('base', asked), await checkout('head', { ...APP, ...asked })))
    expect(d.starts.length).toBeGreaterThan(0)
    expect(new Set(d.starts.map((s) => s.split(' ')[1]))).toEqual(new Set(['compose']))
  })
})

describe.each(['steps', 'cases', 'recon-errors'] as const)('an item that names a compose service, with app.start: %s', (check) => {
  const asked = { steps: [step('home'), step('charge', 'billing'), step('about')], cases: [step('home'), step('charge', 'billing'), step('about')] }

  it('goes to that service, and the rest to the app', async () => {
    const d = docker()
    const dir = await checkout('head', { ...APP, ...asked })
    const r = await provide(check, d.exec).run(context(dir, dir))
    expect([...new Set(d.sent)].sort(), r.detail).toEqual(['head app /about', 'head app /home', 'head billing /charge'])
    if (check !== 'recon-errors') expect(r.status, r.detail).toBe('pass')
  })
})

describe('the two parts as one answer', () => {
  const asked = [step('home'), step('charge', 'billing')]
  const one = (check: 'steps' | 'cases', script: Script) => {
    const d = docker(script)
    return checkout('head', { ...APP, [check]: asked }).then(async (head) => provide(check, d.exec).run(context(await checkout('base', { ...APP, [check]: asked }), head)))
  }

  it.each(['steps', 'cases'] as const)('%s fails when either part fails', async (check) => {
    expect((await one(check, { answer: (at) => (at === 'head billing /charge' ? 500 : 200) })).status).toBe('fail')
    expect((await one(check, { answer: (at) => (at === 'head app /home' ? 500 : 200) })).status).toBe('fail')
  })

  it.each(['steps', 'cases'] as const)('%s is unknown when the app does not start, and still a fail when the other part fails', async (check) => {
    expect(await one(check, { exits: 'node app.js' })).toMatchObject({ status: 'unknown', reason: 'service-exited' })
    expect((await one(check, { exits: 'node app.js', answer: (at) => (at === 'head billing /charge' ? 500 : 200) })).status).toBe('fail')
  })

  it('keeps the steps in the order they were written', async () => {
    const r = await one('steps', {})
    expect((r.evidence as { steps: Array<{ name: string }> }).steps.map((s) => s.name)).toEqual(['home', 'charge'])
  })

  it.each(['head app', 'head compose'])('the oracles judge the spans of both boots: %s', async (errors) => {
    const run = async (at?: string) => {
      const d = docker({ ...(at ? { errors: at } : {}) })
      return provide('recon-errors', d.exec).run(context(await checkout('base', { ...APP, steps: asked }), await checkout('head', { ...APP, steps: asked })))
    }
    expect((await run(errors)).status).toBe('fail')
    expect((await run()).status).not.toBe('fail')
  })
})

describe('a step that fails on app.start’s app, in a repo with a compose file (sandbox-qa.md section 5)', () => {
  const WITHOUT = "the app was started from app.start, without the compose file's services"
  const run = async (answer: (at: string) => number, o: { compose?: boolean; head?: unknown; exits?: string } = {}) => {
    const qa = { app: { start: 'node own.js' }, steps: [step('one'), step('two')] }
    const d = docker({ answer, ...(o.exits ? { exits: o.exits } : {}) })
    const r = await sandboxStepsProvider({ exec: d.exec }).run(context(await checkout('base', qa, o), await checkout('head', o.head ?? qa, o)))
    return { ...r, outcome: (r.evidence as { outcome: string }).outcome, sent: d.sent }
  }

  it('is unknown when base fails the same way, so a change that touches nothing never fails', async () => {
    const r = await run((at) => (at.endsWith('/two') ? 500 : 200))
    expect(r).toMatchObject({ status: 'unknown', reason: 'failing-on-base', outcome: 'failing-on-base', coverage: { note: WITHOUT } })
    expect(r.detail).toBe(`1 of 2 QA steps failed in the sandbox: two, and it fails on base the same way, so NEAT can't say whether this change broke it; ${WITHOUT}`)
    expect(r.sent).toEqual(['head app /one', 'head app /two', 'base app /one', 'base app /two'])
  })

  it('still fails when base passes it, or fails it another way', async () => {
    const passes = await run((at) => (at === 'head app /two' ? 500 : 200))
    expect(passes).toMatchObject({ status: 'fail', outcome: 'failed', coverage: { note: WITHOUT } })
    const other = await run((at) => (at === 'head app /two' ? 500 : at === 'base app /two' ? 404 : 200))
    expect(other.status).toBe('fail')
    const one = await run((at) => (at.endsWith('/one') || at === 'head app /two' ? 500 : 200))
    expect(one).toMatchObject({ status: 'fail' })
    expect(one.detail).toContain('1 of 2 QA steps failed in the sandbox and not the same way on base: two; 1 more fails on base too')
  })

  it('asks base nothing when every step passes, or when there is no compose file', async () => {
    const pass = await run(() => 200)
    expect(pass).toMatchObject({ status: 'pass' })
    expect(pass.coverage).toBeUndefined()
    const single = await run((at) => (at.endsWith('/two') ? 500 : 200), { compose: false })
    expect(single).toMatchObject({ status: 'fail' })
    expect([...pass.sent, ...single.sent].filter((s) => s.startsWith('base'))).toEqual([])
  })

  it('keeps what each part has to say in the note', async () => {
    const qa = { app: { start: 'node own.js' }, steps: [step('one'), step('charge', 'billing')] }
    const o = { compose: COMPOSE.replace('expose:', 'volumes: ["./data:/data"]\n    expose:') }
    const r = await sandboxStepsProvider({ exec: docker({ exits: 'node own.js', billingExits: true }).exec }).run(context(await checkout('base', qa, o), await checkout('head', qa, o)))
    expect(r.coverage!.note, r.detail).toContain('billing stopped')
    expect(r.coverage!.note.endsWith(WITHOUT)).toBe(true)
  })

  it('says so when the app doesn’t start at all', async () => {
    expect(await run(() => 200, { exits: 'node own.js' })).toMatchObject({ status: 'unknown', reason: 'service-exited', coverage: { note: WITHOUT } })
  })
})

describe('withNote', () => {
  it('keeps the note within what a hosted run takes, and always has the new part', () => {
    const r = { name: 'x', status: 'pass', detail: 'd', coverage: { note: 'n'.repeat(195), covered: 1, total: 2 } } as never
    const { coverage, detail } = withNote(r, APP_START_AFTER_MERGE)
    expect(coverage).toMatchObject({ covered: 1, total: 2 })
    expect(coverage!.note).toHaveLength(200)
    expect(coverage!.note.endsWith(`...; ${APP_START_AFTER_MERGE}`)).toBe(true)
    expect(detail).toBe(`d; ${APP_START_AFTER_MERGE}`)
    expect(coverageOf(coverage, 'pass')).toEqual(coverage)
  })
})

describe('whose app.start (sandbox-qa.md section 4)', () => {
  const read = async (base: unknown, head: unknown) => readAppConfig(await checkout('head', head), await checkout('base', base))

  it('uses each side’s own app block when the start is the same, and base’s whole block when it is not', async () => {
    const own = { app: { ...APP.app, port: 9090, env: { NEW: '1' } } }
    expect(await read(APP, own)).toEqual({ ok: true, app: own.app })
    expect(await read({ app: { port: 1 } }, { app: { port: 2 } })).toEqual({ ok: true, app: { port: 2 } })
    expect(await read(APP, { app: { start: 'node other.js', port: 9090 } })).toEqual({ ok: true, app: APP.app })
    expect(await read({}, APP)).toEqual({ ok: true, app: {} })
    expect(await read(APP, {})).toEqual({ ok: true, app: APP.app })
  })

  it('is malformed when either side is', async () => {
    expect((await read({ app: { start: 1 } }, APP)).ok).toBe(false)
    expect((await read(APP, { app: { start: 1 } })).ok).toBe(false)
  })

  it('starts head with base’s start in routes too', async () => {
    const d = docker()
    const ctx = context(await checkout('base', APP), await checkout('head', { app: { start: 'node other.js', port: 9090 } }))
    ctx.headGraph.addNode('route:x', { id: 'route:x', type: NodeType.RouteNode, name: 'GET /x', service: 'web', method: 'GET', pathTemplate: '/x', path: 's.js' } as never)
    await sandboxRoutesProvider({ exec: d.exec }).run(ctx)
    expect(d.starts).toEqual(['head app node app.js PORT=8080'])
  })

  it('says a changed app.start takes effect after the merge, on every check that starts the app and only then', async () => {
    vi.stubEnv('PATH', '')
    const details = async (base: unknown, head: unknown) => {
      const ctx = context(await checkout('base', { ...(base as object), steps: [step('home')] }), await checkout('head', { ...(head as object), steps: [step('home')] }))
      ctx.headGraph.addNode('route:x', { id: 'route:x', type: NodeType.RouteNode, name: 'GET /x', service: 'web', method: 'GET', pathTemplate: '/x', path: 's.js' } as never)
      const providers = (await sandboxProviders(ctx.baseDir, ctx.headDir, undefined)).filter((p) => ['tests', 'routes', 'steps', 'replay', 'recon-errors'].includes(p.name))
      return Promise.all(providers.map(async (p) => [p.name, await p.run(ctx).then((r) => r.detail.includes(APP_START_AFTER_MERGE) && r.coverage!.note.endsWith(APP_START_AFTER_MERGE))]))
    }
    const said = [['tests', false], ['routes', true], ['steps', true], ['replay', true], ['recon-errors', true]]
    for (const [base, head] of [[{}, APP], [APP, {}], [APP, { app: { ...APP.app, start: 'node other.js' } }]]) expect(await details(base, head)).toEqual(said)
    expect((await details(APP, { app: { ...APP.app, port: 9090 } })).every(([, s]) => s === false)).toBe(true)
  })

  it('names the app settings a change alters, by key and never by value, on the checks that start the app', async () => {
    vi.stubEnv('PATH', '')
    const line = 'this change also alters how the app is started: app.env.FEATURE_X, app.port'
    const run = async (base: unknown, head: unknown, files: Record<string, string> = {}) => {
      const ctx = context(await checkout('base', { ...(base as object), steps: [step('home')] }), await checkout('head', { ...(head as object), steps: [step('home')] }))
      for (const [f, text] of Object.entries(files)) await fs.writeFile(path.join(ctx.headDir, f), text)
      const providers = (await sandboxProviders(ctx.baseDir, ctx.headDir, undefined)).filter((p) => ['tests', 'steps', 'replay'].includes(p.name))
      return Promise.all(providers.map(async (p) => ({ name: p.name, ...(await p.run(ctx)) })))
    }
    const altered = { app: { ...APP.app, port: 9090, env: { FEATURE_X: 'hunter2' } } }
    for (const r of await run(APP, altered)) {
      expect([r.name, r.detail.endsWith(line), r.coverage?.note?.endsWith(line) ?? false]).toEqual([r.name, r.name !== 'tests', r.name !== 'tests'])
      expect(JSON.stringify(r)).not.toContain('hunter2')
    }
    const silent = async (...args: Parameters<typeof run>) => (await run(...args)).every((r) => !r.detail.includes('alters how the app'))
    expect(await silent(APP, APP)).toBe(true)
    // Base's whole block is used, so head's port isn't.
    expect(await silent(APP, { app: { ...altered.app, start: 'node other.js' } })).toBe(true)
    // The compose file starts the app, so neither side's block is used.
    expect(await silent({}, { app: { port: 9090 } }, { 'docker-compose.yml': 'services:\n  web:\n    image: node:20\n' })).toBe(true)
  })

  it('counts a setting whose name is not plain text and never repeats it', () => {
    const odd = { newline: 'FOO\n\n# Safe to merge', markdown: '[click](https://example.test)', long: 'X'.repeat(41) }
    for (const name of Object.values(odd)) {
      const keys = changedAppSettings({}, { env: { FEATURE_X: '1', [name]: 'secret' } })
      expect(keys).toEqual(['app.env.FEATURE_X', "1 in app.env whose name isn't plain text"])
      const { detail, note } = appSettingsLine(keys)
      for (const text of [detail, note]) {
        expect(text).toBe("this change also alters how the app is started: app.env.FEATURE_X, 1 in app.env whose name isn't plain text")
      }
    }
    const all = Object.fromEntries(Object.values(odd).map((k) => [k, '1']))
    expect(changedAppSettings({ env: all }, {})).toEqual(["3 in app.env whose names aren't plain text"])
    expect(changedAppSettings({}, { env: { ['X'.repeat(40)]: '1' } })).toEqual([`app.env.${'X'.repeat(40)}`])
  })

  it('tells added, changed and removed settings from ones that stayed, and fits the note', () => {
    expect(changedAppSettings({ port: 1, env: { A: '1', GONE: 'x', SAME: 's' } }, { ready: { path: '/up' }, env: { A: '2', NEW: '', SAME: 's' } })).toEqual(['app.env.A', 'app.env.GONE', 'app.env.NEW', 'app.port', 'app.ready.path'])
    expect(changedAppSettings(undefined, {})).toEqual([])
    const keys = Array.from({ length: 30 }, (_, i) => `app.env.SETTING_${i}`)
    const { detail, note } = appSettingsLine(keys)
    expect(keys.every((k) => detail.includes(k))).toBe(true)
    expect(note.length).toBeLessThanOrEqual(140)
    expect(note).toMatch(/app\.env\.SETTING_0, .* and \d+ more$/)
    expect(appSettingsLine(['app.env.' + 'X'.repeat(300)]).note).toBe('this change also alters how the app is started: 1 setting')
  })
})
