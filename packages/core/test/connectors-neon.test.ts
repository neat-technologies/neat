import { describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  NodeType,
  Provenance,
  extractedEdgeId,
  fileId,
  infraId,
  observedEdgeId,
  serviceId,
  type FileNode,
  type GraphEdge,
  type GraphNode,
  type InfraNode,
  type ServiceNode,
} from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { runConnectorPoll } from '../src/connectors/index.js'
import {
  NeonConnector,
  createNeonResolveTarget,
  diffNeonStatementsToSignals,
  fetchNeonStatements,
  type NeonPgClientLike,
  type NeonStatementRow,
} from '../src/connectors/neon/index.js'
import { NEON_STATEMENTS_QUERY } from '../src/connectors/neon/client.js'
import { STATEMENTS_QUERY as SUPABASE_STATEMENTS_QUERY } from '../src/connectors/supabase/postgres-client.js'

describe('Neon pg_stat_statements client', () => {
  it('uses a read-only transaction, never a session setting, and a bounded statement query through the DB junction', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = []
    let ended = false
    const client: NeonPgClientLike = {
      async connect() {},
      async query<T>(text: string, values?: unknown[]) {
        calls.push({ text, values })
        return { rows: [{ queryid: '1', query: 'select * from orders', calls: '7' }] as T[] }
      },
      async end() {
        ended = true
      },
    }

    const rows = await fetchNeonStatements(
      'postgresql://scoped@neon/db',
      'project-1',
      25,
      () => client,
    )

    expect(rows).toHaveLength(1)
    // A session setting would stay on a pooled connection for the app that gets it next (#2509).
    expect(calls.map((c) => c.text)).toEqual([
      'BEGIN READ ONLY; SET LOCAL statement_timeout = 8000; SET LOCAL idle_in_transaction_session_timeout = 10000',
      NEON_STATEMENTS_QUERY,
      'COMMIT',
    ])
    expect(calls[1]?.values).toEqual([25])
    expect(ended).toBe(true)
  })

  it('filters statements with a Postgres word boundary (\\y), not \\b', () => {
    // In Postgres regex `\b` is a backspace, so a `\b` filter matched none of a live Neon project's 97
    // statements; `\y` matched 81 (#1392). A JS regex can't stand in for Postgres here, since JS reads `\b` as a
    // word boundary, so the guard is on the SQL text itself.
    expect(NEON_STATEMENTS_QUERY).toContain(String.raw`'^\s*(select|insert|update|delete)\y'`)
    expect(NEON_STATEMENTS_QUERY).not.toMatch(/\\b/)
  })

  it('reads only this database, minus Neon-managed roles, flagging its own login', () => {
    // On a live Neon project most of pg_stat_statements was Neon's cloud_admin monitoring in `postgres`, which
    // otherwise surfaces as OBSERVED calls to "tables" like pg_stat_activity (#1392).
    expect(NEON_STATEMENTS_QUERY).toContain('dbid = (select oid from pg_database where datname = current_database())')
    // Its own login's statements are read flagged, never counted, so an app sharing that login can be named (#2637).
    expect(NEON_STATEMENTS_QUERY).toContain('(userid = (select oid from pg_roles where rolname = current_user)) as own_login')
    expect(NEON_STATEMENTS_QUERY).toContain(`rolname in ('cloud_admin', 'neon_service', 'neon_auth')`)
  })

  it('applies the same word-boundary rule to the Supabase pg_stat_statements reader', () => {
    // Same Postgres regex semantics, same bug: `^\s*select\b` would never match a statement.
    expect(SUPABASE_STATEMENTS_QUERY).toContain(String.raw`'^\s*select\y'`)
    expect(SUPABASE_STATEMENTS_QUERY).not.toMatch(/\\b/)
  })
})

describe('Neon statement mapping', () => {
  it('baselines cumulative counters, emits positive deltas, and rejects ambiguous SQL', () => {
    const baselines = new Map()
    const first: NeonStatementRow[] = [
      { queryid: 'orders', query: 'SELECT * FROM "public"."orders"', calls: '10' },
      { queryid: 'joined', query: 'SELECT * FROM orders JOIN customers USING (id)', calls: '4' },
    ]
    expect(diffNeonStatementsToSignals(first, baselines, '2026-07-31T12:00:00.000Z')).toEqual([])

    const second: NeonStatementRow[] = [
      { queryid: 'orders', query: 'SELECT * FROM "public"."orders"', calls: '13' },
      { queryid: 'joined', query: 'SELECT * FROM orders JOIN customers USING (id)', calls: '8' },
    ]
    expect(diffNeonStatementsToSignals(second, baselines, '2026-07-31T12:01:00.000Z')).toEqual([
      {
        targetKind: 'sql-table',
        targetName: 'orders',
        callCount: 3,
        errorCount: 0,
        lastObservedIso: '2026-07-31T12:01:00.000Z',
      },
    ])

    // A count that went down restarted since the last read (#2637): its calls all ran after it.
    expect(
      diffNeonStatementsToSignals(
        [{ queryid: 'orders', query: 'SELECT * FROM orders', calls: '1' }],
        baselines,
        '2026-07-31T12:02:00.000Z',
      ).map((s) => s.callCount),
    ).toEqual([1])
  })

  it('skips statements against Postgres system catalogs', () => {
    // asyncpg runs this introspection under the app's role on every new connection (seen on a live Neon project).
    const introspect = 'SELECT t.oid, t.typname FROM pg_catalog.pg_type AS t WHERE t.oid = $1'
    const schemata = 'SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1'
    const baselines = new Map()
    const rows = (calls: string): NeonStatementRow[] => [
      { queryid: 'introspect', query: introspect, calls },
      { queryid: 'schemata', query: schemata, calls },
      { queryid: 'users', query: 'SELECT users.id FROM users WHERE users.id = $1', calls },
    ]
    diffNeonStatementsToSignals(rows('1'), baselines, '2026-07-31T12:00:00.000Z')
    const signals = diffNeonStatementsToSignals(rows('4'), baselines, '2026-07-31T12:01:00.000Z')
    expect(signals.map((s) => s.targetName)).toEqual(['users'])
  })
})

describe('Neon exact SQL-table fusion', () => {
  it('lands OBSERVED on the same infraId and uniquely-attributed file as EXTRACTED', async () => {
    const graph = new MultiDirectedGraph<GraphNode, GraphEdge>({
      allowSelfLoops: false,
    }) as NeatGraph
    const service: ServiceNode = {
      id: serviceId('orders-api'),
      type: NodeType.ServiceNode,
      name: 'orders-api',
      language: 'python',
    }
    const file: FileNode = {
      id: fileId('orders-api', 'models.py'),
      type: NodeType.FileNode,
      service: 'orders-api',
      path: 'models.py',
      language: 'python',
    }
    const table: InfraNode = {
      id: infraId('sql-table', 'orders'),
      type: NodeType.InfraNode,
      name: 'orders',
      provider: 'self',
      kind: 'sql-table',
    }
    graph.addNode(service.id, service)
    graph.addNode(file.id, file)
    graph.addNode(table.id, table)
    const extractedId = extractedEdgeId(file.id, table.id, EdgeType.CALLS)
    const extracted: GraphEdge = {
      id: extractedId,
      source: file.id,
      target: table.id,
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
      confidence: 0.85,
      evidence: { file: 'models.py', line: 7 },
    }
    graph.addEdgeWithKey(extracted.id, extracted.source, extracted.target, extracted)

    let poll = 0
    const rows: NeonStatementRow[][] = [
      [{ queryid: '1', query: 'SELECT * FROM orders', calls: '20' }],
      [{ queryid: '1', query: 'SELECT * FROM orders', calls: '22' }],
    ]
    const connector = new NeonConnector(
      { projectId: 'neon-project', serviceName: 'orders-api' },
      {
        fetchStatements: async () => rows[poll++]!,
        now: () => new Date('2026-07-31T12:01:00.000Z'),
      },
    )
    const ctx = {
      projectDir: '/repo',
      credentials: { connectionString: 'postgresql://scoped@neon/db' },
    }
    const resolve = createNeonResolveTarget({
      projectId: 'neon-project',
      serviceName: 'orders-api',
    })

    expect(await runConnectorPoll(connector, ctx, graph, resolve)).toMatchObject({ signalCount: 0 })
    expect(await runConnectorPoll(connector, ctx, graph, resolve)).toEqual({
      signalCount: 1,
      edgesCreated: 1,
      edgesUpdated: 0,
      unresolved: 0,
    })

    const canonicalTableId = infraId('sql-table', 'orders')
    expect(canonicalTableId).toBe(table.id)
    expect(graph.hasEdge(extractedId)).toBe(true)
    const observedId = observedEdgeId(file.id, canonicalTableId, EdgeType.CALLS)
    expect(graph.hasEdge(observedId)).toBe(true)
    expect(graph.getEdgeAttribute(observedId, 'provenance')).toBe(Provenance.OBSERVED)
    expect(graph.getEdgeAttribute(observedId, 'signal')?.spanCount).toBe(2)
  })
})

describe('Neon column-grain fusion (ADR-157)', () => {
  it('carries the parsed columns on a pg_stat_statements signal (shared parser)', () => {
    const baselines = new Map()
    const q = 'SELECT "id", "amount" FROM "public"."orders" WHERE "id" = $1'
    diffNeonStatementsToSignals([{ queryid: 'q', query: q, calls: '10' }], baselines, 't0')
    const signals = diffNeonStatementsToSignals(
      [{ queryid: 'q', query: q, calls: '13' }],
      baselines,
      't1',
    )
    expect(signals).toHaveLength(1)
    expect(signals[0]!.columns?.slice().sort()).toEqual(['amount', 'id'])
  })

  it('lands OBSERVED columns on the sql-table node through runConnectorPoll', async () => {
    const graph = new MultiDirectedGraph<GraphNode, GraphEdge>({
      allowSelfLoops: false,
    }) as NeatGraph

    let poll = 0
    const q = 'SELECT "id", "amount" FROM "public"."orders" WHERE "id" = $1'
    const rows: NeonStatementRow[][] = [
      [{ queryid: '1', query: q, calls: '20' }],
      [{ queryid: '1', query: q, calls: '22' }],
    ]
    const connector = new NeonConnector(
      { projectId: 'neon-project', serviceName: 'orders-api' },
      { fetchStatements: async () => rows[poll++]!, now: () => new Date('2026-07-31T12:01:00.000Z') },
    )
    const ctx = {
      projectDir: '/repo',
      credentials: { connectionString: 'postgresql://scoped@neon/db' },
    }
    const resolve = createNeonResolveTarget({ projectId: 'neon-project', serviceName: 'orders-api' })

    await runConnectorPoll(connector, ctx, graph, resolve) // baseline
    await runConnectorPoll(connector, ctx, graph, resolve) // delta → mint + merge

    const tableId = infraId('sql-table', 'orders')
    expect(graph.hasNode(tableId)).toBe(true)
    const node = graph.getNodeAttributes(tableId) as InfraNode
    const columns = (node.columns ?? []).slice().sort((a, b) => a.name.localeCompare(b.name))
    expect(columns.map((c) => c.name)).toEqual(['amount', 'id'])
    expect(columns.every((c) => c.provenances.includes(Provenance.OBSERVED))).toBe(true)
  })

  it('a read older than the last one counts nothing and moves neither the clock nor the baselines back (#2722 review)', async () => {
    const { advanceStatementClock, statementReadNote } = await import('../src/connectors/pg-stat-statements.js')
    const clock = {}
    const baselines = new Map()
    const read = (readAt: number, calls: number) => {
      const rows: NeonStatementRow[] = [{ queryid: 'q', query: 'SELECT id FROM users WHERE id = $1', calls, read_at: readAt, stats_reset: 1 }]
      const ctx = advanceStatementClock(rows, clock)
      const signals = diffNeonStatementsToSignals(rows, baselines, new Date(readAt * 1000).toISOString(), ctx)
      return { counted: signals.map((s) => s.callCount), ctx, note: statementReadNote(signals.length, ctx, rows.length) }
    }
    expect(read(100, 10).counted).toEqual([])
    expect(read(200, 15).counted).toEqual([5])
    // Arrives late, from before the read at 200.
    const late = read(150, 12)
    expect(late.counted).toEqual([])
    expect(late.ctx.stale).toBe(true)
    expect(late.note).toBeUndefined()
    // A read at exactly the last read's time is stale too.
    expect(read(200, 15).counted).toEqual([])
    // The clock and the baseline stayed at 200 and 15: the next read counts 5, not 8.
    expect(read(300, 20).counted).toEqual([5])
  })
})

