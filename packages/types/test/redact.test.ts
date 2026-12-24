import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import {
  DB_ERROR_REDACTED,
  DbErrorMessages,
  grpcStatusLine,
  isDbErrorType,
  maskStatementAttributes,
  redactDbErrorText,
  redactGrpcErrorText,
  redactStackText,
  stackMessageText,
  type DbErrorSpan,
} from '../src/redact/index.js'
import data from '../src/redact/db-error-types.json' with { type: 'json' }
import grpcCodes from '../src/redact/grpc-status-codes.json' with { type: 'json' }

const CANARY = 'canary-7f3a@example.com'
const PG_MSG = `invalid input syntax for type integer: "${CANARY}"`

function exceptionSpan(over: Partial<DbErrorSpan> & { type?: string; message?: string; stack?: string }): DbErrorSpan {
  const attrs: Record<string, unknown> = {}
  if (over.type !== undefined) attrs['exception.type'] = over.type
  if (over.message !== undefined) attrs['exception.message'] = over.message
  if (over.stack !== undefined) attrs['exception.stacktrace'] = over.stack
  return {
    client: over.client ?? false,
    attributes: over.attributes ?? {},
    status: over.status ?? { code: 2, message: over.message },
    events: over.events ?? [{ name: 'exception', attributes: attrs }],
  }
}

describe('the class list is data, each entry captured', () => {
  const langs = Object.entries(data as Record<string, unknown>).filter(([k]) => !k.startsWith('$'))
  it('the gRPC status table is 0 to 16', () => {
    expect(Object.keys((grpcCodes as { names: Record<string, string> }).names)).toEqual(Array.from({ length: 17 }, (_, i) => String(i)))
  })
  it('groups entries by language', () => {
    expect(langs.map(([k]) => k).sort()).toEqual(['go', 'node', 'python'])
  })
  it('every entry says what it was captured from', () => {
    for (const [, lang] of langs) {
      const l = lang as Record<string, Array<{ seen: string[]; pattern?: string; prefix?: string; name?: string }>>
      for (const kind of ['codes', 'classes', 'modules']) {
        for (const e of l[kind] ?? []) {
          expect(e.seen.length).toBeGreaterThan(0)
          if (e.pattern) expect(() => new RegExp(e.pattern!)).not.toThrow()
          if (e.prefix) expect(e.prefix.endsWith('.')).toBe(true)
        }
      }
    }
  })
  it('matches every captured type', () => {
    for (const t of [
      '22P02', '23505', '42601', '42P01', 'P2010', 'P2002', 'ER_DUP_ENTRY', '11000', '121',
      'PrismaClientValidationError',
      'psycopg.errors.InvalidTextRepresentation', 'psycopg.errors.UniqueViolation',
      'psycopg2.errors.InvalidTextRepresentation',
      'asyncpg.exceptions.InvalidTextRepresentationError', 'asyncpg.exceptions.DataError',
      'sqlalchemy.exc.DataError', 'sqlalchemy.exc.IntegrityError',
      '*pgconn.PgError',
      'pymysql.err.DataError', 'pymysql.err.IntegrityError', 'MySQLdb.OperationalError', 'MySQLdb.IntegrityError', 'django.db.utils.DataError',
    ]) expect(isDbErrorType(t), t).toBe(true)
  })
  it('leaves Node system errors and generic classes alone', () => {
    for (const t of ['ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'Error', 'TypeError', 'HTTPException', 'sqlalchemy.exc.ArgumentError', '', undefined]) {
      expect(isDbErrorType(t), String(t)).toBe(false)
    }
  })
})

describe('failed gRPC calls (#2383 at 2b8dd53e)', () => {
  const rpc = (code: number | string) => ({ 'rpc.system': 'grpc', 'rpc.grpc.status_code': code })
  it('names a native gRPC failure by its code and name only', () => {
    expect(grpcStatusLine('14', rpc(14))).toBe('14 UNAVAILABLE')
    expect(grpcStatusLine('14', rpc('14'))).toBe('14 UNAVAILABLE')
    expect(grpcStatusLine('99', rpc(99))).toBe(DB_ERROR_REDACTED)
    expect(grpcStatusLine('11000', rpc(14))).toBeUndefined()
    expect(grpcStatusLine('14', { 'http.request.method': 'GET' })).toBeUndefined()
  })
  it('an exception whose type is the span\'s own status code keeps only that line, status too', () => {
    const span = exceptionSpan({ attributes: rpc(2), type: '2', message: `2 UNKNOWN: ${PG_MSG}`, status: { code: 2, message: `2 UNKNOWN: ${PG_MSG}` } })
    redactDbErrorText(span)
    expect(JSON.stringify(span)).not.toContain(CANARY)
    expect(span.events![0]!.attributes!['exception.message']).toBe('2 UNKNOWN')
    expect(span.status!.message).toBe('2 UNKNOWN')
  })
  it('a failed RPC span loses grpc.error_message and its status details, a database code to the marker', () => {
    const client: DbErrorSpan = { client: true, attributes: { ...rpc(2), 'grpc.error_message': PG_MSG }, status: { code: 2, message: PG_MSG } }
    expect(redactGrpcErrorText(client)).toBe(true)
    expect(client.attributes!['grpc.error_message']).toBe('2 UNKNOWN')
    expect(client.status!.message).toBe('2 UNKNOWN')
    const server: DbErrorSpan = { client: false, attributes: { ...rpc('22P02'), 'grpc.error_message': PG_MSG }, status: { code: 2, message: PG_MSG } }
    redactGrpcErrorText(server)
    expect(JSON.stringify(server)).not.toContain(CANARY)
    expect(server.status!.message).toBe(DB_ERROR_REDACTED)
    const ok: DbErrorSpan = { client: true, attributes: { ...rpc(0) }, status: { code: 0 } }
    expect(redactGrpcErrorText(ok)).toBe(false)
  })
  it('reads semconv 1.45 (Go otelgrpc v0.73.0): rpc.system.name and a named rpc.status_code', () => {
    const span: DbErrorSpan = { client: true, attributes: { 'rpc.system.name': 'grpc', 'rpc.status_code': 'UNKNOWN' }, status: { code: 2, message: PG_MSG } }
    redactGrpcErrorText(span)
    expect(span.status!.message).toBe('2 UNKNOWN')
    const ok: DbErrorSpan = { client: true, attributes: { 'rpc.system.name': 'grpc', 'rpc.status_code': 'OK' }, status: { code: 0, message: 'fine' } }
    expect(redactGrpcErrorText(ok)).toBe(false)
  })
  it('rewrites rpc.grpc.status_message and an RpcError exception that quotes the details', () => {
    const details = `<_InactiveRpcError of RPC that terminated with:\n\tstatus = StatusCode.INVALID_ARGUMENT\n\tdetails = "${PG_MSG}"\n>`
    const span: DbErrorSpan = {
      client: true,
      attributes: { ...rpc(3), 'rpc.grpc.status_message': PG_MSG },
      status: { code: 2, message: `_InactiveRpcError: ${details}` },
      events: [{ name: 'exception', attributes: { 'exception.type': 'grpc._channel._InactiveRpcError', 'exception.message': details, 'exception.stacktrace': `Traceback (most recent call last):\n  File "/app/c.py", line 3, in f\n    stub(x)\ngrpc._channel._InactiveRpcError: ${details}` } }],
    }
    redactDbErrorText(span)
    redactGrpcErrorText(span)
    expect(JSON.stringify(span)).not.toContain(CANARY)
    expect(span.attributes!['rpc.grpc.status_message']).toBe('3 INVALID_ARGUMENT')
    expect(span.events![0]!.attributes!['exception.message']).toBe('3 INVALID_ARGUMENT')
    expect(span.events![0]!.attributes!['exception.stacktrace']).toContain('File "/app/c.py", line 3, in f')
    expect(span.events![0]!.attributes!['exception.type']).toBe('grpc._channel._InactiveRpcError')
  })
  it('leaves an exception the database rule already redacted', () => {
    const span = exceptionSpan({ attributes: rpc(2), type: '22P02', message: PG_MSG })
    redactDbErrorText(span)
    redactGrpcErrorText(span)
    expect(span.events![0]!.attributes!['exception.message']).toBe(DB_ERROR_REDACTED)
  })
})

describe('redactDbErrorText', () => {
  it('redacts a database client span whatever the type, status included', () => {
    const span = exceptionSpan({
      client: true,
      attributes: { 'db.system': 'postgresql' },
      type: 'Error',
      message: PG_MSG,
      stack: `Error: ${PG_MSG}\n    at q (/app/db.js:3:9)`,
    })
    redactDbErrorText(span)
    expect(JSON.stringify(span)).not.toContain(CANARY)
    expect(span.events![0]!.attributes!['exception.type']).toBe('Error')
    expect(span.events![0]!.attributes!['exception.stacktrace']).toBe(`Error: ${DB_ERROR_REDACTED}\n    at q (/app/db.js:3:9)`)
  })

  it('redacts a database client span that has only a status (pg, SQLAlchemy)', () => {
    const span: DbErrorSpan = { client: true, attributes: { 'db.system.name': 'postgresql' }, status: { code: 2, message: PG_MSG }, events: [] }
    expect(redactDbErrorText(span)).toEqual([PG_MSG])
    expect(span.status!.message).toBe(DB_ERROR_REDACTED)
  })

  it('redacts a SERVER span by exception type, with no db.system', () => {
    const span = exceptionSpan({ type: 'psycopg.errors.InvalidTextRepresentation', message: PG_MSG, status: { code: 2, message: `InvalidTextRepresentation: ${PG_MSG}` } })
    redactDbErrorText(span)
    expect(JSON.stringify(span)).not.toContain(CANARY)
    expect(span.events![0]!.attributes!['exception.type']).toBe('psycopg.errors.InvalidTextRepresentation')
  })

  it('redacts an ERROR status outright once an event was redacted: truncated or app-written', () => {
    for (const status of [`invalid input syntax for type integer: "${CANARY.slice(0, 6)}`, `Query failed (22P02): ${CANARY}`]) {
      const span = exceptionSpan({ type: '22P02', message: PG_MSG, status: { code: 2, message: status } })
      redactDbErrorText(span)
      expect(span.status!.message).toBe(DB_ERROR_REDACTED)
    }
  })

  it('leaves a status that is not ERROR, tied to nothing redacted', () => {
    const span = exceptionSpan({ type: 'TypeError', message: 'x is undefined', status: { code: 2, message: 'x is undefined' } })
    redactDbErrorText(span)
    expect(span.status!.message).toBe('x is undefined')
    expect(span.events![0]!.attributes!['exception.message']).toBe('x is undefined')
  })

  it('keeps a Node network error on a database client span, and nowhere else', () => {
    const msg = 'connect ECONNREFUSED 127.0.0.1:5432'
    const client = exceptionSpan({ client: true, attributes: { 'db.system': 'postgresql' }, type: 'ECONNREFUSED', message: msg })
    redactDbErrorText(client)
    expect(client.events![0]!.attributes!['exception.message']).toBe(msg)
    expect(client.status!.message).toBe(msg)
  })

  it('redacts a driver server error that borrows the network shape (tedious EREQUEST)', () => {
    const msg = `Conversion failed when converting the nvarchar value '${CANARY}' to data type int.`
    const client = exceptionSpan({ client: true, attributes: { 'db.system': 'mssql' }, type: 'EREQUEST', message: msg })
    redactDbErrorText(client)
    expect(JSON.stringify(client)).not.toContain(CANARY)
  })

  it('on the memory path, a truncated status copy goes too', () => {
    const span = exceptionSpan({ type: 'TypeError', message: 'unrelated', status: { code: 1, message: PG_MSG.slice(0, 30) } })
    redactDbErrorText(span, [PG_MSG])
    expect(span.status!.message).toBe(DB_ERROR_REDACTED)
  })

  it('catches a wrapped message through the per-trace memory', () => {
    const known = new DbErrorMessages()
    const clientSpan: DbErrorSpan = { client: true, attributes: { 'db.system': 'postgresql' }, status: { code: 2, message: PG_MSG }, events: [] }
    known.remember('t1', redactDbErrorText(clientSpan))
    const wrapped = exceptionSpan({ type: 'Error', message: `load failed: ${PG_MSG}`, status: { code: 2, message: 'load failed' } })
    redactDbErrorText(wrapped, known.known('t1'))
    expect(JSON.stringify(wrapped)).not.toContain(CANARY)
    expect(wrapped.status!.message).toBe(DB_ERROR_REDACTED)
    const other = exceptionSpan({ type: 'Error', message: `load failed: ${PG_MSG}` })
    redactDbErrorText(other, known.known('t2'))
    expect(JSON.stringify(other)).toContain(CANARY)
  })

  it('is idempotent and recognises the preload marker', () => {
    const span = exceptionSpan({ type: '22P02', message: `${DB_ERROR_REDACTED} (NEAT_OTEL_STRIP_DB_ERRORS=0 keeps it)`, status: { code: 2, message: `${DB_ERROR_REDACTED} (NEAT_OTEL_STRIP_DB_ERRORS=0 keeps it)` } })
    expect(redactDbErrorText(span)).toEqual([])
    const once = exceptionSpan({ type: '22P02', message: PG_MSG, stack: `PostgresError: ${PG_MSG}\n    at a (/app/x.js:1:1)` })
    redactDbErrorText(once)
    const after = JSON.stringify(once)
    redactDbErrorText(once)
    expect(JSON.stringify(once)).toBe(after)
  })

  it('bounds the memory', () => {
    let now = 0
    const m = new DbErrorMessages(2, 1, 10, () => now)
    m.remember('a', ['aaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'])
    expect([...m.known('a')]).toEqual(['aaaaaaaaaaaaaaa'])
    m.remember('b', ['x'.repeat(20)])
    m.remember('c', ['y'.repeat(20)])
    expect(m.size).toBe(2)
    expect([...m.known('a')]).toEqual([])
    now = 11
    expect([...m.known('b')]).toEqual([])
  })
})

// Real stack shapes. Every frame line must survive byte for byte; nothing else may.
const NODE_STACK = `PostgresError: ${PG_MSG}
    at ErrorResponse (/app/node_modules/postgres/cjs/src/connection.js:818:30)
    at handle (/app/node_modules/postgres/cjs/src/connection.js:492:6)
    at async /app/app.cjs:20:16`
const PSYCOPG2_STACK = `Traceback (most recent call last):
  File "/app/app.py", line 22, in psycopg2_cast
    c.cursor().execute("SELECT %s::int", (CANARY,))
    ~~~~~~~~~~~~~~~~~~^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  File "/app/.venv/lib/python3.13/site-packages/opentelemetry/instrumentation/dbapi/__init__.py", line 700, in execute
    return self._cursor_tracer.traced_execution(
           ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
psycopg2.errors.InvalidTextRepresentation: ${PG_MSG}
LINE 1: SELECT '${CANARY}'::int
               ^
`
const SQLALCHEMY_STACK = `Traceback (most recent call last):
  File "/app/.venv/lib/python3.13/site-packages/sqlalchemy/engine/base.py", line 1960, in _exec_single_context
    self.dialect.do_execute(
        cursor, str_statement, effective_parameters, context
    )
psycopg.errors.InvalidTextRepresentation: ${PG_MSG}
CONTEXT:  unnamed portal parameter $1 = '...'

The above exception was the direct cause of the following exception:

Traceback (most recent call last):
  File "/app/app.py", line 29, in sqlalchemy_cast
    c.execute(text("SELECT CAST(:v AS int)"), {"v": CANARY})
sqlalchemy.exc.DataError: (psycopg.errors.InvalidTextRepresentation) ${PG_MSG}
CONTEXT:  unnamed portal parameter $1 = '...'
[SQL: SELECT CAST(%(v)s AS int)]
[parameters: {'v': '${CANARY}'}]
(Background on this error at: https://sqlalche.me/e/21/9h9h)`
const JVM_STACK = `org.springframework.dao.DataIntegrityViolationException: could not execute statement; ${PG_MSG}
\tat org.springframework.orm.jpa.vendor.HibernateJpaDialect.convert(HibernateJpaDialect.java:276)
\tat com.shop.OrderService.place(OrderService.java:42)
Caused by: org.postgresql.util.PSQLException: ERROR: ${PG_MSG}
  Detail: Key (email)=(${CANARY}) already exists.
\tat org.postgresql.core.v3.QueryExecutorImpl.receiveErrorResponse(QueryExecutorImpl.java:2725)
\t... 12 more`
const GO_STACK = `panic: ERROR: ${PG_MSG} (SQLSTATE 22P02)

goroutine 7 [running]:
main.handler({0x1029c4f48, 0x14000126000}, 0x14000150000)
\t/app/main.go:31 +0x1d4
net/http.HandlerFunc.ServeHTTP(0x0?, {0x1029c4f48?, 0x14000126000?}, 0x0?)
\t/usr/local/go/src/net/http/server.go:2294 +0x38`

const FRAME_LINE = /^\s+at\s|^\t|^\s+File "|^Traceback|^The above|^goroutine|^\s*$|^\s{4,}\S|^main\.|^net\/http\./

describe('stack redaction keeps every frame and drops every message line', () => {
  for (const [name, stack] of Object.entries({ NODE_STACK, PSYCOPG2_STACK, SQLALCHEMY_STACK, JVM_STACK, GO_STACK })) {
    it(name, () => {
      const out = redactStackText(stack, 'x')
      expect(out).not.toContain(CANARY)
      expect(out).not.toContain('LINE 1')
      expect(out).not.toContain('[parameters')
      expect(out).not.toContain('[SQL')
      const frames = (s: string) => s.split('\n').filter((l) => FRAME_LINE.test(l) && !l.includes(CANARY) && !l.includes('LINE 1') && !/^\s+\^+\s*$/.test(l) && !/Detail:/.test(l))
      expect(frames(out)).toEqual(frames(stack))
      expect(stackMessageText(stack)).toContain(CANARY)
    })
  }
  it('keeps the error name when the line names one', () => {
    expect(redactStackText(PSYCOPG2_STACK, 'psycopg2.errors.InvalidTextRepresentation')).toContain(
      `psycopg2.errors.InvalidTextRepresentation: ${DB_ERROR_REDACTED}`,
    )
    expect(redactStackText(JVM_STACK, 'x')).toContain(`Caused by: org.postgresql.util.PSQLException: ${DB_ERROR_REDACTED}`)
    expect(redactStackText(SQLALCHEMY_STACK, 'sqlalchemy.exc.DataError')).toContain(`sqlalchemy.exc.DataError: ${DB_ERROR_REDACTED}`)
  })
  it('never keeps a value that sits where a name would', () => {
    expect(redactStackText(`${CANARY}: boom\n    at a (/x.js:1:1)`, 'Error')).not.toContain(CANARY)
    expect(redactStackText(`canary7f3a: boom\n    at a (/x.js:1:1)`, 'Error')).not.toContain('canary7f3a')
  })
})

describe('maskStatementAttributes, the one statement masker', () => {
  it('masks literals and keeps tables, by db.system', () => {
    const attrs: Record<string, unknown> = { 'db.system': 'mysql', 'db.statement': `SELECT id FROM users WHERE email = '${CANARY}'` }
    expect(maskStatementAttributes(attrs)).toBe(true)
    expect(attrs['db.statement']).toBe('SELECT id FROM users WHERE email = ?')
  })
  it('reads a Prisma span by its scope, and any other span with no system conservatively', () => {
    const prisma: Record<string, unknown> = { 'db.statement': `SELECT "id" FROM "users" WHERE "email" = 'x@y.z'` }
    maskStatementAttributes(prisma, 'prisma')
    expect(prisma['db.statement']).toBe('SELECT "id" FROM "users" WHERE "email" = ?')
    const none: Record<string, unknown> = { 'db.statement': `SELECT id FROM users WHERE email = "${CANARY}"` }
    maskStatementAttributes(none)
    expect(JSON.stringify(none)).not.toContain(CANARY)
  })
  it('honours a caller marker that extends the base one', () => {
    const span = exceptionSpan({ type: '22P02', message: PG_MSG })
    redactDbErrorText(span, [], { marker: `${DB_ERROR_REDACTED} (switch)` })
    expect(span.events![0]!.attributes!['exception.message']).toBe(`${DB_ERROR_REDACTED} (switch)`)
    const other = exceptionSpan({ type: '22P02', message: PG_MSG })
    redactDbErrorText(other, [], { marker: 'not a marker' })
    expect(other.events![0]!.attributes!['exception.message']).toBe(DB_ERROR_REDACTED)
  })
})

describe('the subpath imports nothing at runtime', () => {
  const dir = path.join(__dirname, '..', 'src', 'redact')
  it('source: only type-only imports, the sibling modules and the data file', () => {
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const src = readFileSync(path.join(dir, f), 'utf8')
      for (const m of src.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
        expect(m[1], `${f} imports ${m[1]}`).toMatch(/^\.\/[\w-]+\.(?:js|json)$/)
      }
      expect(src).not.toMatch(/\bnode:/)
      expect(src).not.toMatch(/\brequire\(/)
    }
  })
  it('dist: no import or require in either format', () => {
    // turbo builds before test (turbo.json), so dist is there to read.
    const dist = path.join(__dirname, '..', 'dist', 'redact')
    expect(existsSync(dist)).toBe(true)
    for (const f of ['index.js', 'index.cjs']) {
      const out = readFileSync(path.join(dist, f), 'utf8')
      expect(out, f).not.toMatch(/\brequire\(/)
      expect(out, f).not.toMatch(/^\s*import\s.*from\s/m)
    }
  })
})
