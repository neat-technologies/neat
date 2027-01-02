import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { serviceCoverage } from '../src/service-coverage.js'

// #2645: a service whose routes are seen while its database isn't says so, with a closed `why`, instead of looking
// healthy. The shape is what the hosted setup page and `neat doctor` read.

const T0 = '2026-12-28T10:00:00.000Z'
const T1 = '2026-12-30T10:00:00.000Z'

function graph(): NeatGraph {
  const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
  const node = (id: string, attrs: Record<string, unknown>) => g.addNode(id, { id, ...attrs } as unknown as GraphNode)
  node('service:web', { type: NodeType.ServiceNode, name: 'web', language: 'typescript' })
  node('service:@mono/db', { type: NodeType.ServiceNode, name: '@mono/db', language: 'typescript' })
  node('file:web:app/api/users/route.ts', { type: NodeType.FileNode, name: 'route.ts', path: 'app/api/users/route.ts', service: 'web' })
  node('route:web:GET /api/users', { type: NodeType.RouteNode, name: 'GET /api/users', service: 'web' })
  node('infra:sql-table:users', { type: NodeType.InfraNode, name: 'users', kind: 'sql-table' })
  node('database:postgresql:127.0.0.1', { type: NodeType.DatabaseNode, name: '127.0.0.1', engine: 'postgresql' })
  node('dep:npm:postgres@3.4.7', { type: NodeType.DependencyNode, name: 'postgres', ecosystem: 'npm', version: '3.4.7' })
  node('dep:npm:drizzle-orm@0.38.3', { type: NodeType.DependencyNode, name: 'drizzle-orm', ecosystem: 'npm', version: '0.38.3' })
  node('dep:npm:@acme/edge-db@1.0.0', { type: NodeType.DependencyNode, name: 'pg-native-unknown', ecosystem: 'npm', version: '1.0.0' })
  const edge = (source: string, target: string, attrs: Record<string, unknown>) =>
    g.addEdgeWithKey(`${attrs.type}:${source}->${target}`, source, target, { id: `${attrs.type}:${source}->${target}`, source, target, ...attrs } as unknown as GraphEdge)
  edge('service:web', 'file:web:app/api/users/route.ts', { type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED })
  edge('service:web', 'route:web:GET /api/users', { type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED })
  edge('file:web:app/api/users/route.ts', 'infra:sql-table:users', { type: EdgeType.CALLS, provenance: Provenance.EXTRACTED })
  // The web app's own driver comes in through its workspace package.
  edge('service:web', 'dep:npm:postgres@3.4.7', { type: EdgeType.DEPENDS_ON, provenance: Provenance.EXTRACTED, dependency: { scope: 'transitive', dev: false, introducedBy: ['@mono/db'] } })
  edge('service:web', 'dep:npm:drizzle-orm@0.38.3', { type: EdgeType.DEPENDS_ON, provenance: Provenance.EXTRACTED, dependency: { scope: 'direct', dev: false, introducedBy: [] } })
  return g
}

const served = (g: NeatGraph) =>
  g.addEdgeWithKey('CONTAINS:OBSERVED:service:web->route:web:GET /api/users', 'service:web', 'route:web:GET /api/users', {
    id: 'CONTAINS:OBSERVED:service:web->route:web:GET /api/users',
    source: 'service:web',
    target: 'route:web:GET /api/users',
    type: EdgeType.CONTAINS,
    provenance: Provenance.OBSERVED,
    env: 'production',
    lastObserved: T1,
    firstObserved: T0,
    callCount: 5,
  } as unknown as GraphEdge)

const NOW = Date.parse('2026-12-30T12:00:00.000Z')
const web = (g: NeatGraph, now = NOW) => serviceCoverage(g, 'production', undefined, { now }).services.find((s) => s.name === 'web')!

describe('service data coverage (#2645)', () => {
  it('routes seen and no database call: the table and the driver are unseen, not reached, and NEAT has watched since the first span', () => {
    const g = graph()
    served(g)
    const s = web(g)
    expect(s.observed).toBe(true)
    expect(s.firstObserved).toBe(T0)
    expect(s.data).toEqual({
      declared: [
        { id: 'client:postgres', name: 'postgres', engine: 'postgresql', via: 'postgres', why: 'not-reached' },
        {
          id: 'infra:sql-table:users',
          name: 'users',
          via: 'drizzle-orm',
          usedIn: { count: 1, example: 'app/api/users/route.ts' },
          why: 'not-reached',
        },
      ],
      observed: [],
      state: 'unseen',
    })
  })

  it('once traffic reaches the database, it is seen, with no why', () => {
    const g = graph()
    served(g)
    g.addEdgeWithKey('x', 'file:web:app/api/users/route.ts', 'database:postgresql:127.0.0.1', {
      id: 'x', source: 'file:web:app/api/users/route.ts', target: 'database:postgresql:127.0.0.1',
      type: EdgeType.CONNECTS_TO, provenance: Provenance.OBSERVED, env: 'production', lastObserved: T1, firstObserved: T1, callCount: 5,
    } as unknown as GraphEdge)
    g.addEdgeWithKey('y', 'file:web:app/api/users/route.ts', 'infra:sql-table:users', {
      id: 'y', source: 'file:web:app/api/users/route.ts', target: 'infra:sql-table:users',
      type: EdgeType.CALLS, provenance: Provenance.OBSERVED, env: 'production', lastObserved: T1, firstObserved: T1, callCount: 5,
    } as unknown as GraphEdge)
    const s = web(g)
    expect(s.data?.state).toBe('seen')
    expect(s.data?.observed).toEqual(['database:postgresql:127.0.0.1', 'infra:sql-table:users'])
    expect(s.data?.declared.every((d) => d.why === undefined)).toBe(true)
    expect(s.data?.declared.find((d) => d.id === 'database:postgresql:127.0.0.1')?.via).toBe('postgres')
  })

  it('a service no traffic has reached is never called unseen for data, and a library with no store declares none', () => {
    const g = graph()
    const s = web(g)
    expect(s.observed).toBe(false)
    expect(s.data?.state).toBe('unseen')
    expect(s.data?.declared.every((d) => d.why === undefined)).toBe(true)
    const lib = serviceCoverage(g, 'production', undefined).services.find((x) => x.name === '@mono/db')!
    expect(lib.data).toEqual({ declared: [], observed: [], state: 'none-declared' })
  })

  // A client the registry doesn't list is not "not covered": it may well be traced (an HTTP client is seen as calls
  // to its provider's host). It reads `unknown` while unreached.
  const withDep = (g: NeatGraph, name: string, version = '1.0.0') => {
    g.addNode(`dep:npm:${name}@${version}`, { id: `dep:npm:${name}@${version}`, type: NodeType.DependencyNode, name, ecosystem: 'npm', version } as unknown as GraphNode)
    g.addEdgeWithKey(`d:${name}`, 'service:web', `dep:npm:${name}@${version}`, {
      id: `d:${name}`, source: 'service:web', target: `dep:npm:${name}@${version}`, type: EdgeType.DEPENDS_ON,
      provenance: Provenance.EXTRACTED, dependency: { scope: 'direct', dev: false, introducedBy: [] },
    } as unknown as GraphEdge)
  }
  const call = (g: NeatGraph, key: string, target: string, attrs: Record<string, unknown>, type = EdgeType.CALLS) => {
    if (!g.hasNode(target)) g.addNode(target, { id: target, ...attrs } as unknown as GraphNode)
    g.addEdgeWithKey(key, 'file:web:app/api/users/route.ts', target, {
      id: key, source: 'file:web:app/api/users/route.ts', target, type, provenance: Provenance.OBSERVED,
      env: 'production', lastObserved: T1, firstObserved: T1, callCount: 3,
    } as unknown as GraphEdge)
  }
  const plain = () => {
    const g = graph()
    g.dropNode('dep:npm:postgres@3.4.7')
    g.dropNode('dep:npm:drizzle-orm@0.38.3')
    g.dropNode('infra:sql-table:users')
    served(g)
    return g
  }

  // #2645: a store reached through an HTTP data client counts only when a call identifies it: its own host when the
  // graph has one, or else a database call of its client (marked dataApi at ingest) when it is the only host-less
  // store of that client. Anything else can't be told from the traffic, and NEAT makes no claim (cannotTell).
  const neonDb = (g: NeatGraph, name: string, host?: string) => {
    const id = `database:postgresql:${name}`
    g.addNode(id, { id, type: NodeType.DatabaseNode, name, engine: 'postgresql', ...(host ? { host } : {}) } as unknown as GraphNode)
    g.addEdgeWithKey(`x:${name}`, 'file:web:app/api/users/route.ts', id, {
      id: `x:${name}`, source: 'file:web:app/api/users/route.ts', target: id, type: EdgeType.CONNECTS_TO, provenance: Provenance.EXTRACTED,
    } as unknown as GraphEdge)
    return id
  }
  const frontier = (host: string) => ({ type: NodeType.FrontierNode, name: host, host })
  // A call to `host`; `db` marks it a database call, as ingest does from the request path.
  const hit = (g: NeatGraph, host: string, db: boolean) => {
    call(g, `c:${host}`, `frontier:${host}`, frontier(host))
    if (db) g.setEdgeAttribute(`c:${host}`, 'dataApi', true)
  }
  const cannotTell = (g: NeatGraph, id: string) => {
    const d = web(g).data!
    expect(d.observed).not.toContain(id)
    const store = d.declared.find((s) => s.id === id)!
    expect(store.cannotTell).toBe(true)
    expect(store.why).toBeUndefined()
    return d
  }

  it('Neon with its host on record: a call to that host is seen; any other neon.tech call is not reached', () => {
    const g = plain()
    withDep(g, '@neondatabase/serverless', '0.10.0')
    const db = neonDb(g, 'shop', 'ep-cool-1.eu-central-1.aws.neon.tech')
    hit(g, 'console.neon.tech', false)
    expect(web(g).data).toMatchObject({ state: 'unseen', declared: [{ id: db, why: 'unknown' }] })
    expect(web(g).data!.declared[0]!.cannotTell).toBeUndefined()
    hit(g, 'ep-cool-1.eu-central-1.aws.neon.tech', true)
    expect(web(g).data).toMatchObject({ state: 'seen', observed: [db] })
  })

  it("a database's name is never taken as its host", () => {
    const g = plain()
    withDep(g, '@neondatabase/serverless', '0.10.0')
    const db = neonDb(g, 'ep-cool-1.eu-central-1.aws.neon.tech')
    hit(g, 'ep-cool-1.eu-central-1.aws.neon.tech', false)
    expect(cannotTell(g, db).state).toBe('cannot-tell')
  })

  it('Neon with no host on record: a /sql call is seen; without one NEAT makes no claim', () => {
    const g = plain()
    withDep(g, '@neondatabase/serverless', '0.10.0')
    hit(g, 'console.neon.tech', false)
    expect(cannotTell(g, 'client:@neondatabase/serverless').state).toBe('cannot-tell')
    hit(g, 'ep-cool-1.eu-central-1.aws.neon.tech', true)
    expect(web(g).data).toMatchObject({ state: 'seen', observed: ['client:@neondatabase/serverless'] })
  })

  it('two Neon databases: with hosts, one reached is partly-seen; without hosts NEAT cannot tell which', () => {
    const g = plain()
    withDep(g, '@neondatabase/serverless', '0.10.0')
    const a = neonDb(g, 'one', 'ep-one.eu-central-1.aws.neon.tech')
    neonDb(g, 'two', 'ep-two.eu-central-1.aws.neon.tech')
    hit(g, 'ep-one.eu-central-1.aws.neon.tech', true)
    expect(web(g).data).toMatchObject({ state: 'partly-seen', observed: [a] })
    const h = plain()
    withDep(h, '@neondatabase/serverless', '0.10.0')
    const x = neonDb(h, 'one')
    const y = neonDb(h, 'two')
    hit(h, 'ep-one.eu-central-1.aws.neon.tech', true)
    cannotTell(h, x)
    expect(cannotTell(h, y).state).toBe('cannot-tell')
  })

  it('@vercel/postgres: a Blob upload says nothing; a Neon /sql call is seen', () => {
    const g = plain()
    withDep(g, '@vercel/postgres', '0.10.0')
    hit(g, 'abc.public.blob.vercel-storage.com', false)
    cannotTell(g, 'client:@vercel/postgres')
    hit(g, 'ep-cool-1.eu-central-1.aws.neon.tech', true)
    expect(web(g).data).toMatchObject({ state: 'seen', observed: ['client:@vercel/postgres'] })
  })

  it('Supabase: sign-in traffic alone says nothing; a call to its database API path is seen', () => {
    const g = plain()
    withDep(g, '@supabase/supabase-js', '2.47.0')
    hit(g, 'abcd.supabase.co', false)
    cannotTell(g, 'client:@supabase/supabase-js')
    g.setEdgeAttribute('c:abcd.supabase.co', 'dataApi', true)
    expect(web(g).data).toMatchObject({ state: 'seen', observed: ['client:@supabase/supabase-js'] })
  })

  it('PlanetScale: a call off the database API says nothing; a Database call is seen', () => {
    const g = plain()
    withDep(g, '@planetscale/database', '1.19.0')
    hit(g, 'aws.connect.psdb.cloud', false)
    cannotTell(g, 'client:@planetscale/database')
    g.setEdgeAttribute('c:aws.connect.psdb.cloud', 'dataApi', true)
    expect(web(g).data).toMatchObject({ state: 'seen', observed: ['client:@planetscale/database'] })
  })

  it('Turso: no call says nothing; a call to a database host is seen', () => {
    const g = plain()
    withDep(g, '@libsql/client', '0.14.0')
    cannotTell(g, 'client:@libsql/client')
    hit(g, 'shop-acme.turso.io', true)
    expect(web(g).data).toMatchObject({ state: 'seen', observed: ['client:@libsql/client'] })
  })

  it('Upstash: QStash and Vector never count for Redis, even marked; a Redis host call is seen', () => {
    const g = plain()
    withDep(g, '@upstash/redis', '1.34.0')
    hit(g, 'qstash.upstash.io', true)
    hit(g, 'my-index-us1-vector.upstash.io', true)
    cannotTell(g, 'client:@upstash/redis')
    hit(g, 'us1-happy-cat.upstash.io', true)
    expect(web(g).data).toMatchObject({ state: 'seen', observed: ['client:@upstash/redis'] })
  })

  it('a store NEAT cannot tell about counts in no state: beside an unreached driver store the state is unseen', () => {
    const g = plain()
    withDep(g, '@neondatabase/serverless', '0.10.0')
    withDep(g, 'mysql2', '3.11.0')
    const d = web(g).data!
    expect(d.declared.find((s) => s.id === 'client:mysql2')!.cannotTell).toBeUndefined()
    expect(d.declared.find((s) => s.id === 'client:@neondatabase/serverless')!.cannotTell).toBe(true)
    expect(d.state).toBe('unseen')
  })

  it('postgres.js on Neon is reached through its database connection', () => {
    const g = plain()
    withDep(g, 'postgres', '3.4.7')
    call(g, 'pgjs', 'database:postgresql:ep-cool-1.eu-central-1.aws.neon.tech', { type: NodeType.DatabaseNode, name: 'ep-cool-1.eu-central-1.aws.neon.tech', engine: 'postgresql' }, EdgeType.CONNECTS_TO)
    expect(web(g).data).toMatchObject({ state: 'seen', observed: ['database:postgresql:ep-cool-1.eu-central-1.aws.neon.tech'] })
    expect(web(g).data?.declared[0]).toMatchObject({ engine: 'postgresql', via: 'postgres' })
  })

  it.each(['psycopg', 'psycopg2', 'psycopg2-binary', 'asyncpg'])('a Python service on %s names its database, unseen then seen', (driver) => {
    const g = plain()
    withDep(g, driver, '1.0.0')
    // The registry lists Node packages, so why it wasn't reached isn't known.
    expect(web(g).data).toEqual({
      declared: [{ id: `client:${driver}`, name: driver, engine: 'postgresql', via: driver, why: 'unknown' }],
      observed: [],
      state: 'unseen',
    })
    call(g, 'py', 'database:postgresql:db.example.com', { type: NodeType.DatabaseNode, name: 'db.example.com', engine: 'postgresql' }, EdgeType.CONNECTS_TO)
    expect(web(g).data).toMatchObject({ state: 'seen', observed: ['database:postgresql:db.example.com'] })
  })

  it('a service first seen a minute ago gets no why yet: not seen yet is not missing', () => {
    const g = graph()
    served(g)
    const s = web(g, Date.parse(T0) + 60_000)
    expect(s.data?.state).toBe('unseen')
    expect(s.data?.declared.every((d) => d.why === undefined)).toBe(true)
    // An hour on, it explains.
    expect(web(g, Date.parse(T0) + 61 * 60_000).data?.declared.every((d) => d.why === 'not-reached')).toBe(true)
  })
})
