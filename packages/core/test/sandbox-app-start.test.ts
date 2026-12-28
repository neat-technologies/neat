import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import type { GateConditionProvider, GateContext } from '../src/gate-providers.js'
import { sandboxProviders } from '../src/gate-cli.js'
import { makeGraph } from '../src/graph.js'
import { sandboxCasesProvider } from '../src/sandbox/cases-provider.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { APP_START_AFTER_MERGE, readAppConfig } from '../src/sandbox/qa-config.js'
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

async function checkout(side: 'base' | 'head', qa: unknown, o: { compose?: boolean } = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-app-start-'))
  dirs.push(dir)
  const files: Record<string, string> = {
    side,
    'package.json': JSON.stringify({ name: 'web', scripts: { start: 'node server.js' } }),
    'billing/package.json': JSON.stringify({ name: 'billing', scripts: { start: 'node server.js' } }),
    '.neat/qa.json': JSON.stringify(qa),
    '.neat/traffic.json': JSON.stringify({ requests: [{ method: 'GET', path: '/recorded', status: 200 }] }),
    ...(o.compose === false ? {} : { 'compose.yaml': COMPOSE }),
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
    if (args[0] === 'inspect') return ok({ stdout: args.join(' ').includes('OOMKilled') ? 'true false\n' : exited.has(args.at(-1)!) ? 'false 1\n' : 'true 0\n' })
    if (args[0] === 'cp') {
      const [from, to] = args.slice(-2) as [string, string]
      const at = kind.get(after('cp').split(':')[0]!) ?? ''
      await fs.writeFile(to, from.endsWith('truncated') ? '0' : from.endsWith('spans.ndjson') ? `${span(script.errors === at)}\n` : from.endsWith('ca.pem') ? 'ca' : '')
      return ok()
    }
    if (args[0] === 'exec') return ok({ stdout: args.includes('log') ? '{"rows":[]}\n' : '{"ok":true}\n' })
    if (args[0] !== 'run') return ok()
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
    } else if (!name.startsWith('neat-stub-')) starts.push(`${last} compose`)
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
      return Promise.all(providers.map(async (p) => [p.name, (await p.run(ctx)).detail.includes(APP_START_AFTER_MERGE)]))
    }
    const said = [['tests', false], ['routes', true], ['steps', true], ['replay', true], ['recon-errors', true]]
    for (const [base, head] of [[{}, APP], [APP, {}], [APP, { app: { ...APP.app, start: 'node other.js' } }]]) expect(await details(base, head)).toEqual(said)
    expect((await details(APP, { app: { ...APP.app, port: 9090 } })).every(([, s]) => s === false)).toBe(true)
  })
})
