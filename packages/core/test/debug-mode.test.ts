import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { GraphEdge, PolicyViolation } from '@neat.is/types'
import { resetGraph, getGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import {
  debugFlagPath,
  debugLogPath,
  readDebugRecords,
  readDebugState,
  resetDebugCache,
  setDebugMode,
  type DaemonDebugRecord,
  type DebugRecord,
} from '../src/debug-mode.js'
import { normalizeRoute, shouldRecord, summarizePayload } from '../src/debug-recorder.js'
import {
  activityLastMinute,
  blastSeverity,
  buildReport,
  isEmptyAnswer,
  renderReport,
  renderWatch,
  runDebugCommand,
  sampleGraph,
  spansPerMinute,
} from '../src/debug-cli.js'

// Debug mode (#878): the switch, the daemon's recorder, the hook's rows, and
// the two readers (watch, report). Everything runs against a temp NEAT_HOME.

const here = path.dirname(fileURLToPath(import.meta.url))
const SHIPPED_HOOK = path.resolve(here, '../../claude-skill/hooks/neat-search-nudge.mjs')

let home: string
let prevHome: string | undefined
let prevMode: string | undefined

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'neat-debug-'))
  prevHome = process.env.NEAT_HOME
  prevMode = process.env.NEAT_DEBUG_MODE
  process.env.NEAT_HOME = home
  delete process.env.NEAT_DEBUG_MODE
  resetDebugCache()
  resetGraph()
})

afterEach(() => {
  if (prevHome === undefined) delete process.env.NEAT_HOME
  else process.env.NEAT_HOME = prevHome
  if (prevMode === undefined) delete process.env.NEAT_DEBUG_MODE
  else process.env.NEAT_DEBUG_MODE = prevMode
  resetDebugCache()
  fs.rmSync(home, { recursive: true, force: true })
})

function capture(): { out: string[]; err: string[]; deps: Parameters<typeof runDebugCommand>[1] } {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    deps: {
      resolveDaemon: async () => ({ error: 'no daemon in this test' }),
      log: (l) => out.push(l),
      err: (l) => err.push(l),
      maxTicks: 1,
    },
  }
}

async function waitForRows(n: number): Promise<DebugRecord[]> {
  for (let i = 0; i < 50; i++) {
    const rows = readDebugRecords()
    if (rows.length >= n) return rows
    await new Promise((r) => setTimeout(r, 20))
  }
  return readDebugRecords()
}

describe('the switch', () => {
  it('is off by default, and on/off/status flip and report it', async () => {
    expect(readDebugState().on).toBe(false)
    const c = capture()
    expect(await runDebugCommand(['on'], c.deps)).toBe(0)
    expect(fs.existsSync(debugFlagPath())).toBe(true)
    const state = readDebugState()
    expect(state.on).toBe(true)
    expect(typeof state.since).toBe('string')

    expect(await runDebugCommand(['status', '--json'], c.deps)).toBe(0)
    const status = JSON.parse(c.out[c.out.length - 1]!)
    expect(status).toMatchObject({ on: true, rows: 0, log: debugLogPath() })

    expect(await runDebugCommand(['off'], c.deps)).toBe(0)
    expect(fs.existsSync(debugFlagPath())).toBe(false)
    expect(readDebugState().on).toBe(false)
  })

  it('NEAT_DEBUG_MODE overrides the flag either way', () => {
    process.env.NEAT_DEBUG_MODE = '1'
    expect(readDebugState()).toMatchObject({ on: true, source: 'env' })
    setDebugMode(true)
    process.env.NEAT_DEBUG_MODE = '0'
    expect(readDebugState()).toMatchObject({ on: false, source: 'env' })
  })

  it('exits 2 on misuse and 0 on --help', async () => {
    const c = capture()
    expect(await runDebugCommand([], c.deps)).toBe(2)
    expect(await runDebugCommand(['sideways'], c.deps)).toBe(2)
    expect(await runDebugCommand(['report', '--bogus'], c.deps)).toBe(2)
    expect(await runDebugCommand(['report', '--since', 'not-a-time'], c.deps)).toBe(2)
    expect(await runDebugCommand(['watch', '--interval', '0'], c.deps)).toBe(2)
    expect(await runDebugCommand(['watch', '--help'], c.deps)).toBe(0)
    expect(c.out.join('\n')).toMatch(/usage: neat debug/)
  })
})

describe('the daemon recorder', () => {
  it('records each query while on, with who asked and what came back, and nothing while off', async () => {
    setDebugMode(true)
    const app = await buildApi({ graph: getGraph() })
    try {
      await app.inject({ method: 'GET', url: '/graph/blast-radius/service%3Amissing', headers: { 'x-neat-client': 'mcp' } })
      await app.inject({ method: 'GET', url: '/graph', headers: { 'x-neat-client': 'cli' } })
      // Not usage: liveness, the watch's own reads, and an MCP server's resource poll.
      await app.inject({ method: 'GET', url: '/health' })
      await app.inject({ method: 'GET', url: '/graph', headers: { 'x-neat-client': 'debug' } })
      await app.inject({ method: 'GET', url: '/incidents', headers: { 'x-neat-client': 'mcp-poll' } })
      await app.inject({ method: 'GET', url: '/policies/violations', headers: { 'x-neat-client': 'mcp-poll' } })
      const rows = (await waitForRows(2)) as DaemonDebugRecord[]
      await new Promise((r) => setTimeout(r, 50))
      expect(readDebugRecords()).toHaveLength(2)
      expect(rows[0]).toMatchObject({
        source: 'daemon',
        client: 'mcp',
        method: 'GET',
        route: '/graph/blast-radius/:nodeId',
        status: 404,
        error: 'node not found',
      })
      expect(rows[1]).toMatchObject({ client: 'cli', route: '/graph', status: 200, counts: { nodes: 0, edges: 0 } })
      expect(isEmptyAnswer(rows[1]!)).toBe(true)

      setDebugMode(false)
      resetDebugCache()
      await app.inject({ method: 'GET', url: '/graph' })
      await new Promise((r) => setTimeout(r, 50))
      expect(readDebugRecords()).toHaveLength(2)
    } finally {
      await app.close()
    }
  })

  it('writes nothing when debug mode was never turned on', async () => {
    const app = await buildApi({ graph: getGraph() })
    try {
      await app.inject({ method: 'GET', url: '/graph' })
      await new Promise((r) => setTimeout(r, 50))
      expect(fs.existsSync(debugLogPath())).toBe(false)
    } finally {
      await app.close()
    }
  })

  it('normalises the legacy project mount and skips non-query routes', () => {
    expect(normalizeRoute('/projects/:project/graph/root-cause/:nodeId', '/x')).toBe('/graph/root-cause/:nodeId')
    expect(normalizeRoute(undefined, '/nope?q=1')).toBe('/nope')
    expect(shouldRecord('GET', '/health')).toBe(false)
    expect(shouldRecord('POST', '/v1/traces')).toBe(false)
    expect(shouldRecord('OPTIONS', '/graph')).toBe(false)
    expect(shouldRecord('GET', '/graph/ask')).toBe(true)
  })

  it('summarises an answer by its numbers, never its contents', () => {
    expect(summarizePayload(JSON.stringify({ origin: 'a', totalAffected: 3, affectedNodes: [1, 2, 3] }))).toEqual({
      totalAffected: 3,
      counts: { affectedNodes: 3 },
    })
    expect(summarizePayload('not json')).toEqual({})
    expect(summarizePayload(Buffer.from('{}'))).toEqual({})
  })
})

describe('the search hook rows', () => {
  function runHook(payload: unknown, env: Record<string, string> = {}): Promise<void> {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, NEAT_HOME: home, NEAT_CLAUDE_CONFIG: path.join(home, 'claude.json'), ...env }
    for (const k of ['NEAT_CORE_URL', 'NEAT_API_URL', 'NEAT_AUTH_TOKEN', 'NEAT_SEARCH_DEBUG_LOUD', 'NEAT_SEARCH_GATE', 'NEAT_SEARCH_NUDGE_ONCE']) {
      if (!(k in env)) delete childEnv[k]
    }
    return new Promise((resolve, reject) => {
      const child = execFile('node', [SHIPPED_HOOK], { env: childEnv }, (e) => (e ? reject(e) : resolve()))
      child.stdin!.end(JSON.stringify(payload))
    })
  }

  it('records searches and NEAT queries with whether the graph was consulted first', async () => {
    setDebugMode(true)
    await runHook({ session_id: 's1', tool_name: 'Grep', tool_input: { pattern: 'x' } })
    await runHook({ session_id: 's1', tool_name: 'mcp__neat__get_root_cause', tool_input: {} })
    await runHook({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rg foo' } })
    await runHook({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } })
    const rows = readDebugRecords()
    expect(rows.map((r) => r.source === 'hook' && [r.kind, r.tool, r.consulted, r.action])).toEqual([
      ['search', 'Grep', false, 'nudge'],
      ['neat', 'get_root_cause', false, 'none'],
      ['search', 'Bash', true, 'nudge'],
    ])
  })

  it('records nothing while debug mode is off', async () => {
    await runHook({ session_id: 's1', tool_name: 'Grep', tool_input: { pattern: 'x' } })
    expect(fs.existsSync(debugLogPath())).toBe(false)
  })

  it('records a gate denial as deny', async () => {
    setDebugMode(true)
    await runHook({ session_id: 's2', tool_name: 'Grep', tool_input: { pattern: 'x' } }, { NEAT_SEARCH_GATE: '1' })
    const [row] = readDebugRecords()
    expect(row).toMatchObject({ source: 'hook', kind: 'search', action: 'deny' })
  })
})

describe('reading the graph for the watch view', () => {
  const edge = (provenance: string, spanCount?: number): GraphEdge =>
    ({ id: `e${Math.random()}`, source: 'a', target: 'b', type: 'CALLS', provenance, ...(spanCount !== undefined ? { signal: { spanCount, errorCount: 0 } } : {}) }) as unknown as GraphEdge

  it('counts spans only on runtime edges, and a per-minute rate from samples', () => {
    const a = sampleGraph({ nodes: [1, 2], edges: [edge('OBSERVED', 10), edge('EXTRACTED'), edge('STALE', 5)] }, 0)
    expect(a).toMatchObject({ nodes: 2, edges: 3, spans: 15, byProvenance: { OBSERVED: 1, EXTRACTED: 1, STALE: 1 } })
    const b = sampleGraph({ nodes: [1, 2], edges: [edge('OBSERVED', 40), edge('EXTRACTED'), edge('STALE', 5)] }, 30_000)
    expect(spansPerMinute([a, b])).toBe(60)
    expect(spansPerMinute([a])).toBeUndefined()
  })

  it('takes blast-radius severity from blast-radius policy violations only', () => {
    const v = (ruleType: string, severity: string) => ({ ruleType, severity }) as unknown as PolicyViolation
    expect(blastSeverity([v('blast-radius', 'warning'), v('blast-radius', 'error'), v('structural', 'critical')])).toEqual({
      highest: 'error',
      bySeverity: { warning: 1, error: 1 },
    })
    expect(blastSeverity([]).highest).toBeNull()
  })

  it('renders a view from what it holds, and a watch tick with no daemon still shows the log', async () => {
    const now = Date.parse('2026-12-06T10:00:00Z')
    const rows: DebugRecord[] = [
      { ts: '2026-12-06T09:59:30.000Z', source: 'daemon', client: 'mcp', method: 'GET', route: '/graph/blast-radius/:nodeId', path: '/graph/blast-radius/service%3Aapi', status: 200, ms: 4, totalAffected: 7 },
      { ts: '2026-12-06T09:59:40.000Z', source: 'hook', session: 's', tool: 'Grep', kind: 'search', consulted: true, action: 'nudge' },
    ]
    const activity = activityLastMinute(rows, now)
    expect(activity).toEqual({ queriesPerMin: 1, traversalsPerMin: 1, searchesPerMin: 1 })
    const text = renderWatch({ now, debugOn: true, endpoint: 'http://localhost:8080', activity, lastBlast: rows[0] as DaemonDebugRecord, recent: rows })
    expect(text).toMatch(/service:api: 7 affected/)
    expect(text).toMatch(/1 traversals/)

    const c = capture()
    expect(await runDebugCommand(['watch', '--json'], c.deps)).toBe(0)
    expect(JSON.parse(c.out[0]!)).toMatchObject({ daemonError: 'no daemon in this test', debugOn: false })
  })
})

describe('the report', () => {
  const d = (over: Partial<DaemonDebugRecord>): DaemonDebugRecord => ({
    ts: '2026-12-06T10:00:00.000Z',
    source: 'daemon',
    client: 'mcp',
    method: 'GET',
    route: '/graph/root-cause/:nodeId',
    path: '/graph/root-cause/x',
    status: 200,
    ms: 5,
    ...over,
  })

  it('says how NEAT was used and where it fell short, from the rows alone', () => {
    const rows: DebugRecord[] = [
      d({}),
      d({ status: 404, path: '/graph/root-cause/service%3Aghost', error: 'node not found' }),
      d({ route: '/search', path: '/search?q=x', counts: { results: 0 } }),
      d({ route: '/graph/ask', path: '/graph/ask?q=y', status: 500, error: 'boom', client: 'cli' }),
      d({ route: '/graph/blast-radius/:nodeId', totalAffected: 0, ms: 2500 }),
      { ts: '2026-12-06T10:00:01.000Z', source: 'hook', session: 'a', tool: 'Grep', kind: 'search', consulted: false, action: 'nudge' },
      { ts: '2026-12-06T10:00:02.000Z', source: 'hook', session: 'b', tool: 'Grep', kind: 'search', consulted: false, action: 'deny' },
      { ts: '2026-12-06T10:00:03.000Z', source: 'hook', session: 'b', tool: 'ask', kind: 'neat', consulted: false, action: 'none' },
      { ts: '2026-12-06T10:00:04.000Z', source: 'hook', session: 'b', tool: 'Grep', kind: 'search', consulted: true, action: 'nudge' },
    ]
    const r = buildReport(rows, { now: new Date('2026-12-06T11:00:00Z') })
    expect(r.totals).toEqual({ queries: 5, byClient: { mcp: 4, cli: 1 }, traversals: 3, errors: 2, empty: 2 })
    expect(r.shortfalls.notFound).toEqual([{ path: '/graph/root-cause/service%3Aghost', count: 1 }])
    expect(r.shortfalls.serverErrors).toEqual([{ route: '/graph/ask', status: 500, error: 'boom', count: 1 }])
    expect(r.shortfalls.emptyAnswers).toHaveLength(2)
    expect(r.shortfalls.slow).toEqual([{ path: '/graph/root-cause/x', ms: 2500 }])
    expect(r.hook).toMatchObject({
      sessions: 2,
      neatQueries: 1,
      searches: 3,
      searchesBeforeNeat: 2,
      searchesAfterNeat: 1,
      denied: 1,
      sessionsSearchingWithoutNeat: 1,
    })
    const text = renderReport(r)
    expect(text).toMatch(/5 graph queries \(mcp 4, cli 1\)/)
    expect(text).toMatch(/1 session\(s\) searched text and never asked NEAT/)
  })

  it('defaults to the window since `on` last ran, even after `off`', async () => {
    fs.mkdirSync(path.dirname(debugLogPath()), { recursive: true })
    fs.writeFileSync(debugLogPath(), JSON.stringify(d({ ts: '2000-01-01T00:00:00.000Z' })) + '\n')
    const c = capture()
    await runDebugCommand(['on'], c.deps)
    fs.appendFileSync(debugLogPath(), JSON.stringify(d({ ts: new Date(Date.now() + 1000).toISOString() })) + '\n')
    await runDebugCommand(['off'], c.deps)
    c.out.length = 0
    expect(await runDebugCommand(['report', '--json'], c.deps)).toBe(0)
    expect(JSON.parse(c.out.join('\n')).totals.queries).toBe(1)
    c.out.length = 0
    expect(await runDebugCommand(['report', '--all', '--json'], c.deps)).toBe(0)
    expect(JSON.parse(c.out.join('\n')).totals.queries).toBe(2)
  })
})
