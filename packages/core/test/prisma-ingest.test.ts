import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { handleSpan, type IngestContext } from '../src/ingest.js'
import { parseOtlpRequest, type OtlpTracesRequest } from '../src/otel.js'
import { resetPrismaUnmatchedWarnings } from '../src/ingest/database.js'
import { detectNonBundledInstrumentations, prismaInstrumentationRange } from '../src/installers/javascript.js'
import { javascriptInstaller } from '../src/installers/index.js'
import { EdgeType, NodeType, Provenance, type GraphEdge } from '@neat.is/types'

// #2271: @prisma/instrumentation 4.16.2 against @prisma/client 4.16.2 emits its
// spans under scope `prisma` with no db.system and no peer address. The span
// shapes below are the ones captured from a running app (statement trimmed).

const SCHEMA = `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

generator client {
  provider        = "prisma-client-js"
  previewFeatures = ["tracing"]
}

model Tag {
  id   Int    @id @default(autoincrement())
  name String @unique
}
`

function attr(key: string, value: string | number): { key: string; value: Record<string, unknown> } {
  return typeof value === 'number'
    ? { key, value: { intValue: value } }
    : { key, value: { stringValue: value } }
}

// One OTLP export holding the two Prisma spans the app emitted for Tag.findMany.
function prismaExport(service: string): OtlpTracesRequest {
  return {
    resourceSpans: [
      {
        resource: { attributes: [attr('service.name', service)] as never },
        scopeSpans: [
          {
            scope: { name: 'prisma' },
            spans: [
              {
                traceId: 'a'.repeat(32),
                spanId: '1'.repeat(16),
                name: 'prisma:client:operation',
                kind: 1,
                startTimeUnixNano: '1734870000000000000',
                endTimeUnixNano: '1734870000005000000',
                attributes: [attr('method', 'findMany'), attr('model', 'Tag'), attr('name', 'Tag.findMany')] as never,
                status: { code: 0 },
              },
              {
                traceId: 'a'.repeat(32),
                spanId: '2'.repeat(16),
                parentSpanId: '1'.repeat(16),
                name: 'prisma:engine:db_query',
                kind: 1,
                startTimeUnixNano: '1734870000001000000',
                endTimeUnixNano: '1734870000004000000',
                attributes: [attr('db.statement', 'SELECT "public"."Tag"."id", "public"."Tag"."name" FROM "public"."Tag" WHERE 1=1 OFFSET $1')] as never,
                status: { code: 0 },
              },
            ],
          },
        ],
      },
    ],
  }
}

async function writeService(dir: string): Promise<void> {
  const svc = path.join(dir, 'api')
  await fs.mkdir(path.join(svc, 'src', 'prisma'), { recursive: true })
  await fs.writeFile(
    path.join(svc, 'package.json'),
    JSON.stringify({
      name: 'realworld',
      version: '1.0.0',
      dependencies: { '@prisma/client': '^4.16.1' },
      prisma: { schema: 'src/prisma/schema.prisma' },
    }),
  )
  await fs.writeFile(path.join(svc, 'src', 'prisma', 'schema.prisma'), SCHEMA)
  await fs.writeFile(path.join(svc, '.env'), 'DATABASE_URL=postgresql://u:p@localhost:5432/realworld\n')
}

function observed(ctx: IngestContext, type: EdgeType): GraphEdge[] {
  return ctx.graph
    .filterEdges((_id, e: GraphEdge) => e.provenance === Provenance.OBSERVED && e.type === type)
    .map((id) => ctx.graph.getEdgeAttributes(id) as GraphEdge)
}

describe('Prisma query spans with no db.system (#2271)', () => {
  let dir: string
  let ctx: IngestContext

  beforeEach(async () => {
    resetGraph()
    resetPrismaUnmatchedWarnings()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-prisma-ingest-'))
    ctx = { graph: getGraph(), errorsPath: path.join(dir, 'errors.ndjson'), scanPath: dir }
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('recognises only the engine query span, from the prisma scope', () => {
    const spans = parseOtlpRequest(prismaExport('realworld'))
    expect(spans.map((s) => [s.name, s.prismaQuery ?? false])).toEqual([
      ['prisma:client:operation', false],
      ['prisma:engine:db_query', true],
    ])
    expect(spans[1]!.dbSystem).toBeUndefined()
    expect(spans[1]!.dbTable).toBe('Tag')
  })

  it('does not recognise the same span name from another scope', () => {
    const body = prismaExport('realworld')
    body.resourceSpans![0]!.scopeSpans![0]!.scope = { name: 'something-else' }
    expect(parseOtlpRequest(body).some((s) => s.prismaQuery)).toBe(false)
  })

  it('mints OBSERVED CONNECTS_TO onto the declared Prisma datasource, plus the table edge', async () => {
    await writeService(dir)
    await extractFromDirectory(ctx.graph, dir)
    expect(ctx.graph.hasNode('database:postgresql:localhost')).toBe(true)

    for (const span of parseOtlpRequest(prismaExport('realworld'))) await handleSpan(ctx, span)

    const connects = observed(ctx, EdgeType.CONNECTS_TO)
    expect(connects.map((e) => e.target)).toEqual(['database:postgresql:localhost'])
    expect(connects[0]!.callCount ?? 1).toBe(1)
    expect(observed(ctx, EdgeType.CALLS).map((e) => e.target)).toContain('infra:sql-table:Tag')
    // No host-less twin database was minted.
    expect(ctx.graph.filterNodes((id) => id.startsWith('database:'))).toEqual(['database:postgresql:localhost'])
  })

  it('mints nothing and says so when no Prisma datasource was extracted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const span of parseOtlpRequest(prismaExport('realworld'))) await handleSpan(ctx, span)
    for (const span of parseOtlpRequest(prismaExport('realworld'))) await handleSpan(ctx, span)
    expect(observed(ctx, EdgeType.CONNECTS_TO)).toHaveLength(0)
    expect(observed(ctx, EdgeType.CALLS)).toHaveLength(0)
    expect(ctx.graph.filterNodes((id) => id.startsWith('database:'))).toHaveLength(0)
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Prisma'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('no Prisma datasource was extracted')
  })

  it('mints nothing when two Prisma datasources were extracted for the service', async () => {
    await writeService(dir)
    await extractFromDirectory(ctx.graph, dir)
    // A second schema's datasource on the same service, as a second extracted
    // CONNECTS_TO from a .prisma file.
    const existing = ctx.graph
      .filterEdges((_id, e: GraphEdge) => e.provenance === Provenance.EXTRACTED && e.type === EdgeType.CONNECTS_TO)
      .map((id) => ctx.graph.getEdgeAttributes(id) as GraphEdge)[0]!
    ctx.graph.addNode('database:postgresql:analytics', {
      id: 'database:postgresql:analytics',
      type: NodeType.DatabaseNode,
      name: 'analytics',
      engine: 'postgresql',
      engineVersion: 'unknown',
      host: 'analytics',
      compatibleDrivers: [],
    } as never)
    const second: GraphEdge = {
      ...existing,
      id: `${existing.source}->database:postgresql:analytics`,
      target: 'database:postgresql:analytics',
      evidence: { file: 'api/src/prisma/analytics.prisma' },
    }
    ctx.graph.addEdgeWithKey(second.id, second.source, second.target, second)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const span of parseOtlpRequest(prismaExport('realworld'))) await handleSpan(ctx, span)
    expect(observed(ctx, EdgeType.CONNECTS_TO)).toHaveLength(0)
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('2 Prisma datasources')
  })

  it('leaves a span that carries db.system to the db.system path', () => {
    const body = prismaExport('realworld')
    const dbq = body.resourceSpans![0]!.scopeSpans![0]!.spans![1]!
    dbq.attributes = [...(dbq.attributes ?? []), attr('db.system', 'postgresql')] as never
    const span = parseOtlpRequest(body)[1]!
    expect(span.prismaQuery).toBeUndefined()
    expect(span.dbSystem).toBe('postgresql')
  })
})

describe('@prisma/instrumentation matches the client (#2271)', () => {
  it('pins the exact client version when known, else the client major', () => {
    expect(prismaInstrumentationRange('^4.16.1', '4.16.2')).toBe('4.16.2')
    // A declared range that could install a release below 6.1.0 gets nothing: none is measured as a range (#2752).
    expect(prismaInstrumentationRange('^4.16.1', null)).toBeNull()
    // Nothing works for 5.x (#2752): nothing is added.
    expect(prismaInstrumentationRange('^5.22.0', null)).toBeNull()
    expect(prismaInstrumentationRange('^5.22.0', '5.22.0')).toBeNull()
    expect(prismaInstrumentationRange('^6.0.0', '6.0.1')).toBeNull()
    expect(prismaInstrumentationRange('^6.0.0', '6.1.0')).toBe('6.1.0')
    expect(prismaInstrumentationRange('^6.2.0', null)).toBe('^6.0.0')
    expect(prismaInstrumentationRange('^7.0.0', null)).toBe('^7.0.0')
    // No version to go on: nothing is added rather than a guess that could stop the app.
    expect(prismaInstrumentationRange('workspace:*', null)).toBeNull()
    expect(detectNonBundledInstrumentations({ dependencies: { '@prisma/client': '^4.16.1' } }, '4.16.2')[0]!.version).toBe('4.16.2')
    expect(detectNonBundledInstrumentations({ dependencies: { '@prisma/client': '^4.16.1' } })).toEqual([])
  })

  it('adds nothing below 4.2.0, and a caret range for a prerelease', () => {
    // No @prisma/instrumentation exists for 3.x or 4.0.0, and 4.1.x has no tracing.
    expect(prismaInstrumentationRange('^3.15.0', '3.15.2')).toBeNull()
    expect(prismaInstrumentationRange('4.0.0', '4.0.0')).toBeNull()
    expect(prismaInstrumentationRange('~4.1.0', '4.1.1')).toBeNull()
    expect(prismaInstrumentationRange('^3.15.0', null)).toBeNull()
    expect(prismaInstrumentationRange('~4.1.0', null)).toBeNull()
    // 4.2.0 isn't measured to work with NEAT's OpenTelemetry (#2752): nothing.
    expect(prismaInstrumentationRange('4.2.0', '4.2.0')).toBeNull()
    expect(prismaInstrumentationRange('4.9.0', '4.9.0')).toBeNull()
    expect(prismaInstrumentationRange('6.2.0-dev.12', '6.2.0-dev.12')).toBe('^6.0.0')
    expect(prismaInstrumentationRange('4.2.0-dev.1', '4.2.0-dev.1')).toBeNull()
    expect(detectNonBundledInstrumentations({ dependencies: { '@prisma/client': '^3.15.0' } }, '3.15.2')).toEqual([])
  })

  it('writes no instrumentation for a 3.x client and says why in the plan', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-prisma-pin3-'))
    try {
      await fs.mkdir(path.join(dir, '.git'))
      await fs.writeFile(
        path.join(dir, 'package-lock.json'),
        JSON.stringify({ packages: { 'node_modules/@prisma/client': { version: '3.15.2' } } }),
      )
      await fs.writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'legacy',
          version: '1.0.0',
          main: 'index.js',
          dependencies: { '@prisma/client': '^3.15.0', express: '^4.19.0' },
        }),
      )
      await fs.writeFile(path.join(dir, 'index.js'), "require('express')().listen(3000)\n")
      const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
      expect(plan.dependencyEdits.some((e) => e.name === '@prisma/instrumentation')).toBe(false)
      const env = plan.generatedFiles?.find((f) => f.file.endsWith('.env.neat'))?.contents ?? ''
      expect(env).not.toContain('@prisma/instrumentation')
      const warning = (plan.warnings ?? []).find((w) => w.includes('Prisma'))
      expect(warning).toContain('3.15.2')
      expect(warning).toContain('no tracing')
      expect(warning).toContain('adds no Prisma instrumentation')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('adds the instrumentation at the installed client version', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-prisma-pin-'))
    try {
      await fs.mkdir(path.join(dir, '.git'))
      await fs.mkdir(path.join(dir, 'node_modules', '@prisma', 'client'), { recursive: true })
      await fs.writeFile(
        path.join(dir, 'node_modules', '@prisma', 'client', 'package.json'),
        JSON.stringify({ name: '@prisma/client', version: '4.16.2' }),
      )
      await fs.writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'realworld',
          version: '1.0.0',
          main: 'index.js',
          scripts: { start: 'node index.js' },
          dependencies: { '@prisma/client': '^4.16.1', '@prisma/instrumentation': '^5.0.0', express: '^4.19.0' },
        }),
      )
      await fs.writeFile(path.join(dir, 'index.js'), "require('express')().listen(3000)\n")
      const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
      const edit = plan.dependencyEdits.find((e) => e.name === '@prisma/instrumentation')
      expect(edit).toMatchObject({ kind: 'upgrade', version: '4.16.2', fromVersion: '^5.0.0' })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
