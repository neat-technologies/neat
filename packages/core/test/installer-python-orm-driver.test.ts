import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, NodeType, databaseId, type GraphEdge, type GraphNode } from '@neat.is/types'
import { pythonInstaller } from '../src/installers/index.js'
import { instrumentationPackages, setPythonLockRunner } from '../src/installers/python.js'
import { driverImports, scanPythonSources } from '../src/installers/python-imports.js'
import { resetGraph, getGraph } from '../src/graph.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import { handleSpan, resetParentSpanCache } from '../src/ingest.js'
import { extractFromDirectory } from '../src/extract.js'
import { fakeLockTools } from './python-lock-fake.js'

// ADR-322: -sqlalchemy covers its drivers' instrumentations unless the
// service's own code imports the driver; the SQLAlchemy span alone has to give
// the database edge, on the same DatabaseNode extraction minted.

const FIXTURES = path.resolve(__dirname, 'fixtures', 'python-start-path')
const tmpDirs: string[] = []

async function copyFixture(name: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `neat-pyorm-${name}-`))
  tmpDirs.push(dir)
  await fs.cp(path.join(FIXTURES, name), dir, { recursive: true })
  return dir
}

beforeEach(() => setPythonLockRunner(fakeLockTools().run))
afterEach(async () => {
  setPythonLockRunner(undefined)
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

const instr = (names: string[]) => names.filter((n) => n.startsWith('opentelemetry-instrumentation-'))

describe('the driver instrumentation beside -sqlalchemy', () => {
  it('is left out when the service never imports the driver', async () => {
    const dir = await copyFixture('fastapi-template')
    const plan = await pythonInstaller.plan(dir)
    const names = instr(plan.dependencyEdits.map((e) => e.name))
    expect(names).toContain('opentelemetry-instrumentation-sqlalchemy')
    expect(names).not.toContain('opentelemetry-instrumentation-psycopg')
    expect(names).not.toContain('opentelemetry-instrumentation-sqlite3')
    expect(plan.warnings).toContain(
      "opentelemetry-instrumentation-psycopg left out: opentelemetry-instrumentation-sqlalchemy already traces these queries, and the service's code doesn't import psycopg",
    )
  })

  it('is kept, with the reason, when the service\'s own code imports the driver; tests don\'t count', async () => {
    const dir = await copyFixture('fastapi-template')
    await fs.mkdir(path.join(dir, 'app', 'scripts'), { recursive: true })
    await fs.mkdir(path.join(dir, 'tests'), { recursive: true })
    await fs.writeFile(path.join(dir, 'app', 'scripts', 'raw.py'), '"""A hand-written query."""\nimport os, psycopg\n')
    await fs.writeFile(path.join(dir, 'tests', 'test_db.py'), 'import sqlite3\n')
    await fs.writeFile(path.join(dir, 'app', 'notes.py'), '# import sqlite3\nx = "from asyncpg import connect"\n')
    expect([...(await driverImports(dir, ['psycopg', 'psycopg2', 'asyncpg', 'sqlite3']))]).toEqual([
      ['psycopg', 'app/scripts/raw.py:2'],
    ])
    const plan = await pythonInstaller.plan(dir)
    const names = instr(plan.dependencyEdits.map((e) => e.name))
    expect(names).toContain('opentelemetry-instrumentation-psycopg')
    expect(names).not.toContain('opentelemetry-instrumentation-sqlite3')
    expect(plan.warnings).toContain(
      "opentelemetry-instrumentation-psycopg kept beside opentelemetry-instrumentation-sqlalchemy: app/scripts/raw.py:2 imports psycopg directly, so those queries need the driver's spans (a query through SQLAlchemy is then traced twice)",
    )
  })
})

describe('a raw DBAPI connection keeps the driver\'s instrumentation', () => {
  it('engine.raw_connection() keeps -psycopg (the driver the service uses), not -sqlite3', async () => {
    const dir = await copyFixture('fastapi-template')
    await fs.mkdir(path.join(dir, 'app'), { recursive: true })
    await fs.writeFile(
      path.join(dir, 'app', 'bulk.py'),
      '# engine.raw_connection() would be in a comment here\nfrom app.core.db import engine\n\ndef load(rows):\n    conn = engine.raw_connection()\n    conn.cursor().executemany("insert", rows)\n',
    )
    const plan = await pythonInstaller.plan(dir)
    const names = instr(plan.dependencyEdits.map((e) => e.name))
    expect(names).toContain('opentelemetry-instrumentation-psycopg')
    expect(names).not.toContain('opentelemetry-instrumentation-sqlite3')
    expect(plan.warnings).toContain(
      "opentelemetry-instrumentation-psycopg kept beside opentelemetry-instrumentation-sqlalchemy: app/bulk.py:5 calls engine.raw_connection(), which bypasses SQLAlchemy's events",
    )
  })

  it('the async and attribute forms count, a definition or a comment does not', async () => {
    const scan = async (src: string) => {
      const dir = await copyFixture('makefile')
      await fs.writeFile(path.join(dir, 'm.py'), src)
      return (await scanPythonSources(dir, [])).raw
    }
    expect(await scan('async def f(conn):\n    raw = await conn.get_raw_connection()\n')).toEqual({
      where: 'm.py:2',
      call: 'conn.get_raw_connection()',
    })
    expect(await scan('c = conn.connection.dbapi_connection\n')).toEqual({ where: 'm.py:1', call: 'conn.connection.dbapi_connection' })
    expect(await scan('def raw_connection(self):\n    pass\n# e.raw_connection()\n')).toBeUndefined()
  })

  it('with no networked driver in use, -sqlite3 is the one kept', () => {
    const notes: string[] = []
    const names = instrumentationPackages(new Map([['sqlalchemy', ['2.0.36']]]), new Set(), notes, {
      imports: new Map(),
      raw: { where: 'app/x.py:12', call: 'engine.raw_connection()' },
    }).map((p) => p.name)
    expect(names).toContain('opentelemetry-instrumentation-sqlite3')
    expect(notes).toContain(
      "opentelemetry-instrumentation-sqlite3 kept beside opentelemetry-instrumentation-sqlalchemy: app/x.py:12 calls engine.raw_connection(), which bypasses SQLAlchemy's events",
    )
  })
})

describe('the other plan lines', () => {
  it('marks a library with no known version as unchecked', () => {
    const notes: string[] = []
    instrumentationPackages(new Map([['flask', []], ['redis', ['5.0.1']]]), new Set(), notes)
    expect(notes).toEqual([
      'flask version unknown: opentelemetry-instrumentation-flask added without a check against its range >= 1.0',
    ])
  })

  it('a name the lock graph reaches that is not itself locked is not a library', async () => {
    const dir = await copyFixture('fastapi-template')
    // fastapi now depends on `redis` only behind a marker: listed, never locked.
    const lock = await fs.readFile(path.join(dir, 'uv.lock'), 'utf8')
    await fs.writeFile(
      path.join(dir, 'uv.lock'),
      lock.replace(/(name = "fastapi"\nversion = "[^"]+"\ndependencies = \[)/, '$1{ name = "redis" }, '),
    )
    expect(await fs.readFile(path.join(dir, 'uv.lock'), 'utf8')).toContain('{ name = "redis" }, ')
    const plan = await pythonInstaller.plan(dir)
    expect(plan.dependencyEdits.map((e) => e.name)).not.toContain('opentelemetry-instrumentation-redis')
  })
})

describe('the SQLAlchemy span alone gives the database edge, on the extracted node', () => {
  beforeEach(() => {
    resetGraph()
    resetParentSpanCache()
  })

  // The attributes opentelemetry-instrumentation-sqlalchemy 0.67b2 put on a
  // real query (captured against Postgres 16 with -psycopg disabled), with the
  // host the template's compose file gives the backend (`db`).
  const sqlalchemySpan = (service: string): OtlpTracesRequest => ({
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
        scopeSpans: [
          {
            scope: { name: 'opentelemetry.instrumentation.sqlalchemy', version: '0.67b2' },
            spans: [
              {
                traceId: 'aabbccddeeff00112233445566778899',
                spanId: '1122334455667788',
                name: 'select app',
                kind: 3,
                startTimeUnixNano: '1000000000000000000',
                endTimeUnixNano: '1000000000050000000',
                attributes: [
                  { key: 'db.system', value: { stringValue: 'postgresql' } },
                  { key: 'db.name', value: { stringValue: 'app' } },
                  { key: 'db.statement', value: { stringValue: 'SELECT item.id FROM item' } },
                  { key: 'db.operation', value: { stringValue: 'select' } },
                  { key: 'db.user', value: { stringValue: 'postgres' } },
                  { key: 'net.peer.name', value: { stringValue: 'db' } },
                  { key: 'net.peer.port', value: { intValue: 5432 } },
                ],
                status: { code: 0 },
              },
            ],
          },
        ],
      },
    ],
  })

  it('mints CONNECTS_TO to database:postgresql:db, the node extraction made from compose, and no twin', async () => {
    const root = await copyFixture('db-fusion')
    const graph = getGraph()
    await extractFromDirectory(graph, root)
    const before = graph.filterNodes((_id, a) => (a as GraphNode).type === NodeType.DatabaseNode).sort()
    expect(before).toEqual([databaseId('postgresql', 'db')])
    expect(before).toEqual(['database:postgresql:db'])

    const services = graph.filterNodes((_id, a) => (a as GraphNode).type === NodeType.ServiceNode)
    const backend = services.find((id) => id === 'service:app')
    expect(backend).toBe('service:app')

    for (const s of parseOtlpRequest(sqlalchemySpan('app'))) await handleSpan({ graph }, s)
    const after = graph.filterNodes((_id, a) => (a as GraphNode).type === NodeType.DatabaseNode).sort()
    expect(after).toEqual(before)
    const connects = graph
      .filterEdges((_id, a) => (a as GraphEdge).type === EdgeType.CONNECTS_TO && (a as GraphEdge).provenance === 'OBSERVED')
      .map((id) => graph.getEdgeAttributes(id) as GraphEdge)
    expect(connects.map((e) => e.target)).toEqual(['database:postgresql:db'])
  })
})
