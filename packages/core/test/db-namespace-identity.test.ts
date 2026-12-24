import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { databaseTarget } from '../src/ingest/database.js'
import { databaseNameFromNamespace } from '../src/compat.js'
import type { NeatGraph } from '../src/graph.js'
import type { ParsedSpan } from '../src/otel.js'

// #2379: instrumentations moved from db.name / db.system (semconv < 1.26) to
// db.namespace / db.system.name. The same host-less local database seen
// through the old attributes and the new ones must land on ONE node per
// system, or an instrumentation upgrade splits every local database in two.

function span(attrs: Partial<ParsedSpan>): ParsedSpan {
  return { service: 'svc', traceId: 't', spanId: 's', name: 'q', attributes: {}, ...attrs } as ParsedSpan
}
const graph = (): NeatGraph => new MultiDirectedGraph() as unknown as NeatGraph

describe('the same local database through db.name and db.namespace is one node (#2379)', () => {
  const cases: Array<{ system: string; oldSystem: string; newSystem: string; name?: string; namespace: string }> = [
    { system: 'postgresql', oldSystem: 'postgresql', newSystem: 'postgresql', name: 'orders', namespace: 'orders' },
    { system: 'mysql', oldSystem: 'mysql', newSystem: 'mysql', name: 'shop', namespace: 'shop' },
    { system: 'mongodb', oldSystem: 'mongodb', newSystem: 'mongodb', name: 'catalog', namespace: 'catalog' },
    // SQL Server: db.name was the database; db.namespace is `<instance>|<database>`,
    // and the system was renamed mssql -> microsoft.sql_server.
    { system: 'mssql', oldSystem: 'mssql', newSystem: 'microsoft.sql_server', name: 'billing', namespace: 'SQLEXPRESS|billing' },
    // Postgres: captured on @opentelemetry/instrumentation-pg 0.76 and NEAT's
    // postgres.js instrumentation, db.namespace is the bare database name even
    // with a search_path or a schema-qualified query; never `<db>|<schema>`.
    // A database whose real name contains `|` is sent as it is, so it is used
    // as it is: splitting on `|` would move that database to a new node.
    { system: 'postgresql (name with |)', oldSystem: 'postgresql', newSystem: 'postgresql', name: 'we|ird', namespace: 'we|ird' },
    // Redis: db.name was never set; db.namespace is the database index.
    { system: 'redis', oldSystem: 'redis', newSystem: 'redis', namespace: '0' },
  ]
  for (const c of cases) {
    it(c.system, () => {
      const before = databaseTarget(graph(), span({ dbSystem: c.oldSystem, dbName: c.name }), 'service:svc')
      const after = databaseTarget(graph(), span({ dbSystem: c.newSystem, dbNamespace: c.namespace }), 'service:svc')
      expect(before?.id).toBeDefined()
      expect(after?.id).toBe(before?.id)
    })
  }

  it('maps the namespace per engine, from the compat data', () => {
    expect(databaseNameFromNamespace('postgresql', 'orders')).toBe('orders')
    expect(databaseNameFromNamespace('microsoft.sql_server', 'SQLEXPRESS|billing')).toBe('billing')
    expect(databaseNameFromNamespace('mssql', 'billing')).toBe('billing')
    expect(databaseNameFromNamespace('redis', '0')).toBeUndefined()
    expect(databaseNameFromNamespace('valkey', '3')).toBeUndefined()
    expect(databaseNameFromNamespace('postgresql', 'we|ird')).toBe('we|ird')
    expect(databaseNameFromNamespace('oracle.db', 'ORCL|FREEPDB1')).toBeUndefined()
    expect(databaseNameFromNamespace('mysql', undefined)).toBeUndefined()
  })
})
