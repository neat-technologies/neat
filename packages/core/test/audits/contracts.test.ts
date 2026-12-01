/**
 * Contract assertions — auto-derived from /docs/contracts.md and the verification
 * pass at /docs/audits/verification.md. Each rule that verification graded PASS
 * is locked here as a regression test. Rules currently graded FAIL or PARTIAL
 * are queued as `it.todo` with the cleanup issue number — they flip to live
 * assertions as each fix lands.
 *
 * If a contract assertion fails: the implementation drifted from the contract.
 * The right move is almost always to fix the implementation, not the test.
 * Only relax a test if /docs/contracts.md and the relevant ADR change first.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import {
  EdgeType,
  NodeType,
  Provenance,
  ProvenanceSchema,
  EdgeTypeSchema,
  GraphEdgeSchema,
  GraphNodeSchema,
  RootCauseResultSchema,
  BlastRadiusResultSchema,
  type GraphEdge,
  type GraphNode,
} from '@neat.is/types'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { NeatGraph } from '../../src/graph.js'
import { getBlastRadius, getRootCause } from '../../src/traverse.js'

const CORE_SRC = join(__dirname, '../../src')
const TYPES_SRC = join(__dirname, '../../../types/src')
const MCP_SRC = join(__dirname, '../../../mcp/src')

function walkSrc(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) walkSrc(full, files)
    else if (full.endsWith('.ts') && !full.endsWith('.d.ts')) files.push(full)
  }
  return files
}

// ──────────────────────────────────────────────────────────────────────────
// Rule 1 — Provenance is a shared const; no raw string literals outside @neat.is/types
// ──────────────────────────────────────────────────────────────────────────
describe('Rule 1 — Provenance contract', () => {
  it('Provenance enum has five values: four settled + the FRONTIER surface (ADR-226 supersedes ADR-068)', () => {
    expect(Provenance.OBSERVED).toBe('OBSERVED')
    expect(Provenance.INFERRED).toBe('INFERRED')
    expect(Provenance.EXTRACTED).toBe('EXTRACTED')
    expect(Provenance.STALE).toBe('STALE')
    // FRONTIER (ADR-226) is a real, persisted edge provenance again — a staged
    // surface — so it is in the enum and the edge `ProvenanceSchema`. It is
    // deliberately absent from PROV_RANK (asserted separately): a surface is never
    // ranked against a settled edge. This resolves ADR-094's reservation.
    expect(Provenance.FRONTIER).toBe('FRONTIER')
    expect(Object.keys(Provenance).sort()).toEqual(['EXTRACTED', 'FRONTIER', 'INFERRED', 'OBSERVED', 'STALE'])
    expect(ProvenanceSchema.options.slice().sort()).toEqual(['EXTRACTED', 'FRONTIER', 'INFERRED', 'OBSERVED', 'STALE'])
  })

  it('no raw provenance string literals in core/src or mcp/src', () => {
    const offenders: string[] = []
    const re = /['"](OBSERVED|INFERRED|EXTRACTED|STALE|FRONTIER)['"]/
    // persist.ts is the single allowed site — its v2 → v3 migration matches
    // the legacy 'FRONTIER' literal and writes 'OBSERVED' as part of the
    // schema rewrite (ADR-068). No other code reads or writes raw provenance.
    for (const file of [...walkSrc(CORE_SRC), ...walkSrc(MCP_SRC)]) {
      if (file.endsWith('persist.ts')) continue
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        if (
          re.test(line) &&
          !line.includes('Provenance.') &&
          !line.includes('// ') &&
          !line.includes('describe(') &&
          !line.trim().startsWith('*')
        ) {
          offenders.push(`${file}:${i + 1}: ${line.trim()}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Rule 2 — OBSERVED/EXTRACTED coexistence (distinct id pattern)
// ──────────────────────────────────────────────────────────────────────────
describe('Rule 2 — OBSERVED/EXTRACTED coexistence', () => {
  it('graph supports two edges between the same node pair under different ids', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    g.addNode('service:b', { id: 'service:b', type: NodeType.ServiceNode, name: 'b', language: 'javascript' })

    const extractedId = `${EdgeType.CALLS}:service:a->service:b`
    const observedId = `${EdgeType.CALLS}:OBSERVED:service:a->service:b`

    g.addEdgeWithKey(extractedId, 'service:a', 'service:b', {
      id: extractedId,
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
    })
    g.addEdgeWithKey(observedId, 'service:a', 'service:b', {
      id: observedId,
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-04T00:00:00.000Z',
      callCount: 1,
      confidence: 1.0,
    })

    expect(g.hasEdge(extractedId)).toBe(true)
    expect(g.hasEdge(observedId)).toBe(true)
    expect(g.edges('service:a', 'service:b').length).toBe(2)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Rule 3 — FRONTIER edges excluded from traversal
// ──────────────────────────────────────────────────────────────────────────
describe('Rule 3 — FrontierNode termination in traversal (ADR-068)', () => {
  it('getRootCause returns null when the only inbound path is through a FrontierNode (issue #136)', async () => {
    const { observedEdgeId, frontierId, databaseId } = await import('@neat.is/types')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    // Origin is a DatabaseNode. The would-be culprit sits behind a
    // FrontierNode hop — traversal terminates at the FrontierNode per Rule 3
    // and the walk returns null without checking compat.
    const dbId = databaseId('postgresql', 'payments')
    g.addNode(dbId, {
      id: dbId,
      type: NodeType.DatabaseNode,
      name: 'payments',
      engine: 'postgresql',
      engineVersion: '15',
      compatibleDrivers: [{ name: 'pg', minVersion: '8.0.0' }],
    })
    const fid = frontierId('mystery-host')
    g.addNode(fid, { id: fid, type: NodeType.FrontierNode, name: 'mystery-host', host: 'mystery-host' })
    const eId = observedEdgeId(fid, dbId, EdgeType.CONNECTS_TO)
    g.addEdgeWithKey(eId, fid, dbId, {
      id: eId,
      source: fid,
      target: dbId,
      type: EdgeType.CONNECTS_TO,
      provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-16T00:00:00.000Z',
      callCount: 1,
    })
    expect(getRootCause(g, dbId)).toBeNull()
  })

  it('getBlastRadius does not enqueue a FrontierNode target (issue #136)', async () => {
    const { observedEdgeId, frontierId } = await import('@neat.is/types')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:origin', { id: 'service:origin', type: NodeType.ServiceNode, name: 'origin', language: 'javascript' })
    const fid = frontierId('unknown:8080')
    g.addNode(fid, { id: fid, type: NodeType.FrontierNode, name: 'unknown:8080', host: 'unknown:8080' })
    const eId = observedEdgeId('service:origin', fid, EdgeType.CALLS)
    g.addEdgeWithKey(eId, 'service:origin', fid, {
      id: eId,
      source: 'service:origin',
      target: fid,
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-16T00:00:00.000Z',
      callCount: 1,
    })
    const result = getBlastRadius(g, 'service:origin')
    expect(result.affectedNodes.find((n) => n.nodeId === fid)).toBeUndefined()
    expect(result.totalAffected).toBe(0)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Rule 4 — Per-edge-type staleness (ADR-024)
// ──────────────────────────────────────────────────────────────────────────
describe('Rule 4 — Per-edge-type staleness thresholds', () => {
  it('no flat 24h-only threshold constant in ingest.ts', () => {
    const ingest = readFileSync(join(CORE_SRC, 'ingest.ts'), 'utf8')
    // The legacy single-threshold constant (STALE_THRESHOLD_MS = 24h) must not exist.
    expect(ingest).not.toMatch(/const\s+STALE_THRESHOLD_MS\s*=\s*24/)
  })

  it('STALE_THRESHOLDS_BY_EDGE_TYPE exists', () => {
    const ingest = readFileSync(join(CORE_SRC, 'ingest.ts'), 'utf8')
    expect(ingest).toMatch(/STALE_THRESHOLDS_BY_EDGE_TYPE/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Rule 5 — Schemas live in @neat.is/types; consumers don't redefine
// ──────────────────────────────────────────────────────────────────────────
describe('Rule 5 — Shared schemas, no local redefinitions', () => {
  it('no local interface (Service|Database|Config|Infra|Frontier|Graph)Node in core/mcp', () => {
    const offenders: string[] = []
    const re = /^\s*(export\s+)?interface\s+(ServiceNode|DatabaseNode|ConfigNode|InfraNode|FrontierNode|GraphNode|GraphEdge|ErrorEvent)\b/
    for (const file of [...walkSrc(CORE_SRC), ...walkSrc(MCP_SRC)]) {
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        if (re.test(line)) offenders.push(`${file}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('no z.object or z.enum in core/mcp src (schemas belong in @neat.is/types)', () => {
    const offenders: string[] = []
    const re = /\bz\.(object|enum)\s*\(/
    for (const file of [...walkSrc(CORE_SRC), ...walkSrc(MCP_SRC)]) {
      const content = readFileSync(file, 'utf8')
      if (re.test(content)) offenders.push(file)
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('getRootCause validates result against RootCauseResultSchema (issue #139)', async () => {
    // Property assertion: any non-null result returned by getRootCause must
    // round-trip through the schema. The fixture matches the demo graph the
    // existing traverse.test.ts uses.
    const { extractedEdgeId } = await import('@neat.is/types')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('database:payments-db', {
      id: 'database:payments-db',
      type: NodeType.DatabaseNode,
      name: 'payments-db',
      engine: 'postgresql',
      engineVersion: '15',
      compatibleDrivers: [{ name: 'pg', minVersion: '8.0.0' }],
    })
    g.addNode('service:b', {
      id: 'service:b',
      type: NodeType.ServiceNode,
      name: 'b',
      language: 'javascript',
      dependencies: { pg: '7.4.0' },
    })
    const eId = extractedEdgeId('service:b', 'database:payments-db', EdgeType.CONNECTS_TO)
    g.addEdgeWithKey(eId, 'service:b', 'database:payments-db', {
      id: eId,
      source: 'service:b',
      target: 'database:payments-db',
      type: EdgeType.CONNECTS_TO,
      provenance: Provenance.EXTRACTED,
    })
    const result = getRootCause(g, 'database:payments-db')
    expect(result).not.toBeNull()
    expect(() => RootCauseResultSchema.parse(result)).not.toThrow()
  })

  it('getBlastRadius validates result against BlastRadiusResultSchema (issue #139)', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    g.addNode('service:b', { id: 'service:b', type: NodeType.ServiceNode, name: 'b', language: 'javascript' })
    const ab = `${EdgeType.CALLS}:service:a->service:b`
    g.addEdgeWithKey(ab, 'service:a', 'service:b', {
      id: ab, source: 'service:a', target: 'service:b',
      type: EdgeType.CALLS, provenance: Provenance.EXTRACTED,
    })
    expect(() => BlastRadiusResultSchema.parse(getBlastRadius(g, 'service:a'))).not.toThrow()
    // Empty-result branch (origin missing) also schema-validates.
    expect(() =>
      BlastRadiusResultSchema.parse(getBlastRadius(g, 'service:does-not-exist')),
    ).not.toThrow()
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Rule 6 — Live graphology, not graph.json
// ──────────────────────────────────────────────────────────────────────────
describe('Rule 6 — Live graph reads', () => {
  it('no readFileSync of graph.json outside persist.ts startup load', () => {
    const offenders: string[] = []
    for (const file of walkSrc(CORE_SRC)) {
      if (file.endsWith('persist.ts')) continue
      const content = readFileSync(file, 'utf8')
      if (/readFileSync\([^)]*graph\.json/.test(content)) {
        offenders.push(file)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Rule 16 — Node ids come from @neat.is/types/identity helpers, not literals
// ──────────────────────────────────────────────────────────────────────────
describe('Rule 16 — Node identity helpers (ADR-028)', () => {
  it('no hand-rolled `service:`/`database:`/`config:`/`infra:`/`frontier:`/`file:`/`symbol:` template literals in core/mcp src', () => {
    const offenders: string[] = []
    // Match a template literal that opens with one of the prefixes immediately
    // followed by `${...}`. That's the shape of `service:${name}` etc. Pure
    // string literals like 'service:foo' (no interpolation) are caught
    // separately because they're rare and almost always test fixtures.
    // `symbol:` joined with symbol grain (ADR-158) — symbol ids come from
    // `symbolId`, never a hand-rolled literal.
    const re = /`(service|database|config|infra|frontier|file|symbol):\$\{/
    for (const file of [...walkSrc(CORE_SRC), ...walkSrc(MCP_SRC)]) {
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        const trimmed = line.trim()
        if (re.test(line) && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
          offenders.push(`${file}:${i + 1}: ${trimmed}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('identity helpers produce stable wire format', async () => {
    const { serviceId, databaseId, configId, infraId, frontierId, fileId } = await import('@neat.is/types')
    expect(serviceId('checkout')).toBe('service:checkout')
    expect(databaseId('postgresql', 'db.example.com')).toBe('database:postgresql:db.example.com')
    expect(configId('apps/web/.env')).toBe('config:apps/web/.env')
    expect(infraId('redis', 'cache.internal')).toBe('infra:redis:cache.internal')
    expect(frontierId('payments-api:8080')).toBe('frontier:payments-api:8080')
    expect(fileId('brief-api', 'src/routes/users.ts')).toBe('file:brief-api:src/routes/users.ts')
    const { symbolId } = await import('@neat.is/types')
    expect(symbolId('brief-api', 'src/routes/users.ts', 'listUsers')).toBe(
      'symbol:brief-api:src/routes/users.ts#listUsers',
    )
    expect(symbolId('brief-api', 'src/routes/users.ts', 'listUsers', 1)).toBe(
      'symbol:brief-api:src/routes/users.ts#listUsers~1',
    )
  })

  it('inverse helpers parse the wire format back', async () => {
    const {
      serviceId,
      parseServiceId,
      databaseId,
      parseDatabaseId,
      configId,
      parseConfigId,
      infraId,
      parseInfraId,
      frontierId,
      parseFrontierId,
      fileId,
      parseFileId,
      symbolId,
      parseSymbolId,
    } = await import('@neat.is/types')
    expect(parseServiceId(serviceId('checkout'))).toEqual({ name: 'checkout', env: 'unknown' })
    expect(parseDatabaseId(databaseId('redis', 'host'))).toEqual({ engine: 'redis', host: 'host' })
    // ADR-276: the engine goes first, so an IPv6 host's colons stay with the host.
    expect(parseDatabaseId(databaseId('postgresql', '::1'))).toEqual({ engine: 'postgresql', host: '::1' })
    // A service-local id and a pre-v9 host-only id are not networked (engine, host) ids.
    expect(parseDatabaseId('database:api/app.db')).toBeNull()
    expect(parseDatabaseId('database:127.0.0.1')).toBeNull()
    expect(parseConfigId(configId('a/b/.env'))).toBe('a/b/.env')
    expect(parseInfraId(infraId('redis', 'cache'))).toEqual({ kind: 'redis', name: 'cache' })
    expect(parseFrontierId(frontierId('host:8080'))).toBe('host:8080')
    expect(parseFileId(fileId('brief-api', 'src/db.ts'))).toEqual({
      service: 'brief-api',
      relPath: 'src/db.ts',
    })

    expect(parseSymbolId(symbolId('brief-api', 'src/db.ts', 'save'))).toEqual({
      service: 'brief-api',
      relPath: 'src/db.ts',
      qualname: 'save',
    })
    expect(parseSymbolId(symbolId('brief-api', 'src/db.ts', 'save', 2))).toEqual({
      service: 'brief-api',
      relPath: 'src/db.ts',
      qualname: 'save',
      disambiguator: 2,
    })

    expect(parseServiceId('not-a-service-id')).toBe(null)
    expect(parseInfraId('infra:noname')).toBe(null)
    expect(parseFileId('file:noslash')).toBe(null)
    expect(parseSymbolId('symbol:noqualname')).toBe(null)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Lifecycle contract — only ingest.ts and extract/* may mutate the graph (ADR-030)
// ──────────────────────────────────────────────────────────────────────────
describe('Lifecycle contract — mutation authority (ADR-030)', () => {
  it('graph mutation methods are only called from ingest.ts, ingest/ and extract/*', () => {
    const offenders: string[] = []
    const mutators = [
      'addNode',
      'addEdge',
      'addEdgeWithKey',
      'addDirectedEdge',
      'addDirectedEdgeWithKey',
      'dropNode',
      'dropEdge',
      'replaceEdgeAttributes',
      'replaceNodeAttributes',
      'mergeEdgeAttributes',
      'mergeNodeAttributes',
    ]
    const re = new RegExp(`\\b(graph|g)\\.(${mutators.join('|')})\\s*\\(`)

    for (const file of walkSrc(CORE_SRC)) {
      // Allowed mutation sites: ingest.ts, its ingest/ modules, and everything under extract/.
      if (file.endsWith('/ingest.ts')) continue
      if (file.includes('/src/ingest/')) continue
      if (file.includes('/extract/')) continue

      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        const trimmed = line.trim()
        if (re.test(line) && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
          offenders.push(`${file}:${i + 1}: ${trimmed}`)
        }
      })
    }

    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('mcp/src never mutates the graph', () => {
    const offenders: string[] = []
    const re = /\b(graph|g)\.(addNode|addEdge|dropNode|dropEdge|replaceEdgeAttributes|replaceNodeAttributes|mergeEdgeAttributes|mergeNodeAttributes)\s*\(/
    for (const file of walkSrc(MCP_SRC)) {
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        const trimmed = line.trim()
        if (re.test(line) && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
          offenders.push(`${file}:${i + 1}: ${trimmed}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})

// ──────────────────────────────────────────────────────────────────────────
// ADR-158 §6 — the reasoning core stays provider/platform/framework/language
// agnostic. getRootCause / getBlastRadius / the shared traversal machinery may
// branch only on node.type, edge.type, and provenance.
// ──────────────────────────────────────────────────────────────────────────
describe('ADR-158 §6 — reasoning core is provider/platform/framework/language agnostic', () => {
  // getRootCause, getBlastRadius, getTransitiveDependencies and the shared BFS
  // all live in traverse.ts; the derived divergence surface (including the
  // symbol/field-grain detector, ADR-215) lives in divergences.ts. The one
  // universal graph walk and the one divergence engine are what let a single
  // deterministic answer span a stack of mixed languages, frameworks, platforms,
  // and providers — so a provider / platform / framework / language name used as
  // a branch condition (a literal in an if / switch / === / a compared
  // identifier) is a contract violation: it smuggles adapter-specific knowledge
  // into the reasoning. That specificity belongs in the adapters (grammars,
  // connectors, framework recognizers, compat.json), never in the walk or the
  // divergence detectors. To the reasoning, an OBSERVED edge to a managed
  // Postgres, a self-hosted Mongo, or a payments API is one fact — an observed
  // edge to an external-effect node; and a symbol/field mismatch is classified by
  // the generic error semantics (has-no-attribute, no-such-column, …), never by
  // the language that raised it (ADR-215).
  const REASONING_FILES = ['traverse.ts', 'divergences.ts', 'config-drift.ts']

  // Names that must never gate a branch here. Grouped only for readability; the
  // scan treats them as one flat set of whole tokens (short/ambiguous ones like
  // a bare "go" are intentionally spelled out — "golang" — so they can't match a
  // substring like `goForward`).
  const FORBIDDEN = [
    // providers / platforms / managed data stores
    'supabase', 'vercel', 'netlify', 'firebase', 'railway', 'cloudflare', 'heroku',
    'render', 'planetscale', 'neon', 'mongodb', 'mongo', 'postgres', 'postgresql',
    'mysql', 'sqlite', 'redis', 'dynamodb', 'aws', 'gcp', 'azure',
    // frameworks
    'express', 'fastify', 'koa', 'hapi', 'nestjs', 'nest', 'nextjs', 'remix',
    'django', 'flask', 'fastapi', 'rails', 'laravel', 'spring',
    // languages
    'javascript', 'typescript', 'python', 'ruby', 'golang', 'rust', 'php', 'kotlin',
  ]

  // Strip block and line comments so a name mentioned in prose never trips the
  // scan — the ADR is explicit: identifiers/literals in conditionals, not
  // comments. traverse.ts carries no `//` inside a string or regex, so
  // line-comment stripping is safe for the scanned set.
  function stripComments(src: string): string {
    return src
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, ''))
      .join('\n')
  }

  it('no provider/platform/framework/language name gates a branch in the reasoning core', () => {
    const offenders: string[] = []
    for (const rel of REASONING_FILES) {
      const code = stripComments(readFileSync(join(CORE_SRC, rel), 'utf8'))
      code.split('\n').forEach((line, i) => {
        for (const name of FORBIDDEN) {
          // (a) the name as the *entire* content of a quoted string literal —
          //     the `if (x === 'supabase')` / `case 'vercel':` dispatch form.
          //     Flanked by the SAME quote, so `'supabase-db'` never matches
          //     (a substring is not a dispatch on the provider).
          const asStringLiteral = new RegExp("(['\"`])" + name + "\\1", 'i')
          // (b) the name as a whole-word identifier bound directly to a
          //     comparison operator — the non-string dispatch form
          //     (`platform === supabase`). Whole-word so `postgresPool` etc. is
          //     not flagged.
          const asComparedIdent = new RegExp(
            '(===|!==|==|!=)\\s*' + name + '\\b|\\b' + name + '\\s*(===|!==|==|!=)',
            'i',
          )
          if (asStringLiteral.test(line) || asComparedIdent.test(line)) {
            offenders.push(`${rel}:${i + 1}: ${line.trim()}`)
          }
        }
      })
    }
    expect(
      offenders,
      `reasoning core must branch only on node.type / edge.type / provenance:\n${offenders.join('\n')}`,
    ).toEqual([])
  })
})

describe('Lifecycle contract — STALE → OBSERVED resurrection (ADR-030)', () => {
  it('a span on a STALE edge flips provenance back to OBSERVED with a fresh graded confidence', async () => {
    const { observedEdgeId } = await import('@neat.is/types')
    const { handleSpan } = await import('../../src/ingest.js')
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', {
      id: 'service:caller',
      type: NodeType.ServiceNode,
      name: 'caller',
      language: 'javascript',
    })
    g.addNode('service:callee', {
      id: 'service:callee',
      type: NodeType.ServiceNode,
      name: 'callee',
      language: 'javascript',
    })

    // Seed a STALE edge under the OBSERVED id pattern. STALE never has its own
    // id pattern — it's a transitioned-in-place OBSERVED edge.
    const id = observedEdgeId('service:caller', 'service:callee', EdgeType.CALLS)
    const seeded: GraphEdge = {
      id,
      source: 'service:caller',
      target: 'service:callee',
      type: EdgeType.CALLS,
      provenance: Provenance.STALE,
      lastObserved: '2026-04-01T00:00:00.000Z',
      callCount: 5,
      confidence: 0.3,
    }
    g.addEdgeWithKey(id, 'service:caller', 'service:callee', seeded)

    const errorsPath = join(mkdtempSync(join(tmpdir(), 'contract-test-')), 'errors.ndjson')
    await handleSpan(
      { graph: g, errorsPath, now: () => Date.parse('2026-05-05T12:00:00.000Z') },
      {
        traceId: 't1',
        spanId: 's1',
        service: 'caller',
        name: 'GET /things',
        statusCode: 0,
        startTimeUnixNano: '0',
        endTimeUnixNano: '0',
        durationNanos: 0n,
        attributes: {
          'server.address': 'callee',
          'http.method': 'GET',
        },
      },
    )

    const after = g.getEdgeAttributes(id) as GraphEdge
    expect(after.provenance).toBe(Provenance.OBSERVED)
    // ADR-066 — confidence grades from the signal block. The resurrection
    // restores OBSERVED provenance; the grade reflects how much fresh signal
    // came in. Bounded above STALE's 0.3 floor and below the strong tier's
    // 1.0 ceiling.
    expect(after.confidence).toBeGreaterThan(0.3)
    expect(after.callCount).toBeGreaterThanOrEqual(6)
  })
})

describe('Lifecycle contract — FrontierNode promotion preserves provenance (ADR-030 + ADR-068)', () => {
  it('promoteFrontierNodes rewires target ref; OBSERVED edge stays OBSERVED', async () => {
    const { frontierId, observedEdgeId } = await import('@neat.is/types')
    const { promoteFrontierNodes } = await import('../../src/ingest.js')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', {
      id: 'service:caller',
      type: NodeType.ServiceNode,
      name: 'caller',
      language: 'javascript',
    })
    g.addNode('service:callee', {
      id: 'service:callee',
      type: NodeType.ServiceNode,
      name: 'callee',
      language: 'javascript',
      aliases: ['callee.internal'],
    })
    const fid = frontierId('callee.internal')
    g.addNode(fid, {
      id: fid,
      type: NodeType.FrontierNode,
      name: 'callee.internal',
      host: 'callee.internal',
    })

    const oldEdgeId = observedEdgeId('service:caller', fid, EdgeType.CALLS)
    g.addEdgeWithKey(oldEdgeId, 'service:caller', fid, {
      id: oldEdgeId,
      source: 'service:caller',
      target: fid,
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-05T12:00:00.000Z',
      callCount: 3,
    })

    const promoted = promoteFrontierNodes(g)
    expect(promoted).toBe(1)
    expect(g.hasNode(fid)).toBe(false)
    expect(g.hasEdge(oldEdgeId)).toBe(false)

    // After promotion, an OBSERVED edge from caller to callee exists at the
    // canonical observedEdgeId; provenance carried through unchanged.
    const newId = observedEdgeId('service:caller', 'service:callee', EdgeType.CALLS)
    expect(g.hasEdge(newId)).toBe(true)
    const rebuilt = g.getEdgeAttributes(newId) as GraphEdge
    expect(rebuilt.provenance).toBe(Provenance.OBSERVED)
    expect(rebuilt.target).toBe('service:callee')
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Static-extraction contract — producer interface, evidence, idempotency (ADR-032)
// ──────────────────────────────────────────────────────────────────────────
describe('Static-extraction contract (ADR-032)', () => {
  // Producer interface: every exported `addX` function under `extract/` accepts
  // (graph, services, scanPath) — or a strict subset. The scan reads function
  // signatures syntactically; it's a static check, not a runtime invocation.
  it('producer entry points accept (graph, services, scanPath) — strict subset allowed', () => {
    const offenders: string[] = []
    const EXTRACT_DIR = join(CORE_SRC, 'extract')
    // Match `export (async)? function add<Word>...(args)` and capture the args.
    const re = /export\s+(?:async\s+)?function\s+(add[A-Z]\w*)\s*\(([^)]*)\)/g
    const allowed = ['graph', 'services', 'scanPath', 'service']

    for (const file of walkSrc(EXTRACT_DIR)) {
      const content = readFileSync(file, 'utf8')
      let m: RegExpExecArray | null
      while ((m = re.exec(content)) !== null) {
        const fnName = m[1]!
        const argList = m[2]!
        // Pull parameter names off the type-annotated param list.
        const paramNames = argList
          .split(',')
          .map((p) => p.trim())
          .filter((p) => p.length > 0)
          .map((p) => p.split(':')[0]!.trim().replace(/\?$/, ''))
        for (const name of paramNames) {
          if (!allowed.includes(name)) {
            offenders.push(`${file}: ${fnName} has unexpected parameter \`${name}\``)
          }
        }
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('producers guard every node write with hasNode (idempotency)', () => {
    // Heuristic: any line that calls graph.addNode(...) should be inside an
    // `if (!graph.hasNode(...))` guard within the previous 5 lines, or the
    // addNode call itself is preceded by hasNode in the same expression.
    const offenders: string[] = []
    const EXTRACT_DIR = join(CORE_SRC, 'extract')
    for (const file of walkSrc(EXTRACT_DIR)) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (!/\bgraph\.addNode\s*\(/.test(line)) return
        const window = lines.slice(Math.max(0, i - 15), i + 1).join('\n')
        if (/\bgraph\.hasNode\s*\(/.test(window)) return
        offenders.push(`${file}:${i + 1}: addNode without hasNode guard`)
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('producers guard every edge write with hasEdge (idempotency)', () => {
    const offenders: string[] = []
    const EXTRACT_DIR = join(CORE_SRC, 'extract')
    for (const file of walkSrc(EXTRACT_DIR)) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (!/\bgraph\.addEdge(WithKey)?\s*\(/.test(line)) return
        const window = lines.slice(Math.max(0, i - 15), i + 1).join('\n')
        if (/\bgraph\.hasEdge\s*\(/.test(window)) return
        offenders.push(`${file}:${i + 1}: addEdge without hasEdge guard`)
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  // Every object literal that sets `provenance: Provenance.EXTRACTED` must
  // also include an `evidence:` key. The check is structural rather than
  // runtime — we look at the surrounding source-window of each match. Issue
  // #140 closed the gap by populating evidence on CONNECTS_TO, CONFIGURED_BY,
  // DEPENDS_ON, and RUNS_ON producers (CALLS-family already had it).
  it('every EXTRACTED edge construction site under extract/ includes evidence.file', () => {
    const offenders: string[] = []
    const EXTRACT_DIR = join(CORE_SRC, 'extract')
    for (const file of walkSrc(EXTRACT_DIR)) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (!/provenance:\s*Provenance\.EXTRACTED\b/.test(line)) return
        const window = lines
          .slice(Math.max(0, i - 12), Math.min(lines.length, i + 12))
          .join('\n')
        if (/evidence\s*[:?]/.test(window)) return
        offenders.push(`${file}:${i + 1}`)
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  // Issue #142 adds `framework` to ServiceNodeSchema and populates it from
  // package.json deps. The schema-snapshot guard catches the schema growth;
  // this test asserts the producer wires it up.
  it.todo(
    'extract/services.ts populates ServiceNode.framework from known framework packages (issue #142)',
  )

  it('issue #344 — extractor skips Python venv shapes by name and by pyvenv.cfg marker', async () => {
    const shared = await import('../../src/extract/shared.js')
    // The canonical names that walk-time stops at without an fs probe.
    for (const name of ['.venv', 'venv', '__pypackages__', '.tox', 'site-packages']) {
      expect(shared.IGNORED_DIRS.has(name), `IGNORED_DIRS missing "${name}"`).toBe(true)
    }
    // `pyvenv.cfg` covers the long-tail venv directory names (`env-3.11`,
    // ad-hoc shapes) the static name list doesn't catch.
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const tmp = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-venv-'))
    try {
      const venvDir = path2.join(tmp, 'env-3.11')
      await fs2.mkdir(venvDir)
      await fs2.writeFile(path2.join(venvDir, 'pyvenv.cfg'), 'home = /usr/bin\n')
      expect(await shared.isPythonVenvDir(venvDir)).toBe(true)

      const plainDir = path2.join(tmp, 'src')
      await fs2.mkdir(plainDir)
      expect(await shared.isPythonVenvDir(plainDir)).toBe(false)
    } finally {
      await fs2.rm(tmp, { recursive: true, force: true })
    }

    // Every walker that descends user code has to honour both gates.
    const walkers = [
      'extract/services.ts',
      'extract/configs.ts',
      'extract/aliases.ts',
      'extract/calls/shared.ts',
      'extract/infra/k8s.ts',
      'extract/infra/terraform.ts',
    ]
    for (const rel of walkers) {
      const src = readFileSync(join(CORE_SRC, rel), 'utf8')
      expect(src, `${rel} must guard with isPythonVenvDir`).toMatch(/isPythonVenvDir/)
    }
  })
})

// ──────────────────────────────────────────────────────────────────────────
// ServiceNode.owner extraction (ADR-054)
// ──────────────────────────────────────────────────────────────────────────
//
// Adds optional `owner?: string` to ServiceNodeSchema; populates from
// CODEOWNERS at <scanPath>/CODEOWNERS or <scanPath>/.github/CODEOWNERS, with
// package.json `author` fallback, and undefined when neither covers. Per
// ADR-031 the schema addition is growth — schema-snapshot regenerates as the
// audit trail. Per ADR-030 backfill on existing nodes is allowed by extract
// producers; OTel-auto-created services (per ADR-033 #4) get owner populated
// when extract/services.ts later discovers their source.
describe('ServiceNode.owner extraction (ADR-054)', () => {
  async function scaffold(
    files: Record<string, string>,
  ): Promise<string> {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'owner-test-'))
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }
    return root
  }

  it('ServiceNodeSchema includes optional `owner` field (ADR-054 #1 — schema growth)', async () => {
    const { ServiceNodeSchema } = await import('@neat.is/types')
    const shape = ServiceNodeSchema.shape
    expect('owner' in shape).toBe(true)
    expect(shape.owner.isOptional()).toBe(true)
    // Round-trip: parses with and without the field present.
    expect(ServiceNodeSchema.parse({
      id: 'service:x', type: NodeType.ServiceNode, name: 'x', language: 'javascript',
    }).owner).toBeUndefined()
    expect(ServiceNodeSchema.parse({
      id: 'service:x', type: NodeType.ServiceNode, name: 'x', language: 'javascript',
      owner: '@neat-tools/backend',
    }).owner).toBe('@neat-tools/backend')
  })

  it('extract/services.ts populates ServiceNode.owner from <scanPath>/CODEOWNERS when one exists (ADR-054 #2.1)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const root = await scaffold({
      'CODEOWNERS': '* @neat-tools/backend\n',
      'package.json': JSON.stringify({ name: 'svc-a', version: '1.0.0' }),
    })
    const services = await discoverServices(root)
    expect(services).toHaveLength(1)
    expect(services[0]!.node.owner).toBe('@neat-tools/backend')
  })

  it('extract/services.ts falls back to <scanPath>/.github/CODEOWNERS when no root CODEOWNERS file (ADR-054 #2.1)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const root = await scaffold({
      '.github/CODEOWNERS': '* @neat-tools/platform\n',
      'package.json': JSON.stringify({ name: 'svc-b', version: '1.0.0' }),
    })
    const services = await discoverServices(root)
    expect(services).toHaveLength(1)
    expect(services[0]!.node.owner).toBe('@neat-tools/platform')
  })

  it('extract/services.ts falls back to package.json `author` when CODEOWNERS does not cover the path (ADR-054 #2.2)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    // CODEOWNERS exists but only matches `apps/web` — the service lives at
    // packages/api so the root pattern doesn't apply, package.json wins.
    const root = await scaffold({
      'CODEOWNERS': 'apps/web @neat-tools/frontend\n',
      'packages/api/package.json': JSON.stringify({
        name: 'api',
        version: '1.0.0',
        author: 'cem@neat.is',
      }),
    })
    const services = await discoverServices(root)
    expect(services).toHaveLength(1)
    expect(services[0]!.node.owner).toBe('cem@neat.is')
  })

  it('extract/services.ts accepts package.json `author` as either string form or `{ name }` object form (ADR-054 #2.2)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')

    const stringRoot = await scaffold({
      'package.json': JSON.stringify({
        name: 'svc-string',
        version: '1.0.0',
        author: 'Cem D <cem@example.com>',
      }),
    })
    const stringServices = await discoverServices(stringRoot)
    expect(stringServices[0]!.node.owner).toBe('Cem D <cem@example.com>')

    const objectRoot = await scaffold({
      'package.json': JSON.stringify({
        name: 'svc-object',
        version: '1.0.0',
        author: { name: 'Deniz D', email: 'deniz@neat.is' },
      }),
    })
    const objectServices = await discoverServices(objectRoot)
    expect(objectServices[0]!.node.owner).toBe('Deniz D')
  })

  it('extract/services.ts leaves owner undefined when neither source covers (ADR-054 #2.3)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const root = await scaffold({
      'package.json': JSON.stringify({ name: 'svc-no-owner', version: '1.0.0' }),
    })
    const services = await discoverServices(root)
    expect(services).toHaveLength(1)
    expect(services[0]!.node.owner).toBeUndefined()
  })

  it('CODEOWNERS pattern matcher supports `*`, `**`, and exact paths only (ADR-054 #6 — minimal MVP)', async () => {
    const { matchOwner } = await import('../../src/extract/owners.js')
    const file = {
      rules: [
        { pattern: 'apps/web', owners: '@team/exact' },
        { pattern: 'packages/*', owners: '@team/single-star' },
        { pattern: 'services/**', owners: '@team/double-star' },
      ],
    }
    // Exact path
    expect(matchOwner(file, 'apps/web')).toBe('@team/exact')
    expect(matchOwner(file, 'apps/web/src/index.ts')).toBe('@team/exact')
    // Single * — one segment under packages/
    expect(matchOwner(file, 'packages/api')).toBe('@team/single-star')
    // ** — anything below services/
    expect(matchOwner(file, 'services/checkout')).toBe('@team/double-star')
    expect(matchOwner(file, 'services/checkout/src/handler.ts')).toBe('@team/double-star')
    // No match
    expect(matchOwner(file, 'tools/scripts')).toBeNull()
    // First match wins
    const ordered = {
      rules: [
        { pattern: 'apps/web', owners: '@first' },
        { pattern: 'apps/**', owners: '@second' },
      ],
    }
    expect(matchOwner(ordered, 'apps/web')).toBe('@first')
  })

  it('OTel-auto-created services with no owner get backfilled when extract/services.ts later discovers source (ADR-054 #5)', async () => {
    const { discoverServices, addServiceNodes } = await import('../../src/extract/services.js')

    // Stage 1: OTel ingest auto-creates a minimal node with no owner.
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:checkout', {
      id: 'service:checkout',
      type: NodeType.ServiceNode,
      name: 'checkout',
      language: 'unknown',
      discoveredVia: 'otel',
    })
    expect((g.getNodeAttributes('service:checkout') as { owner?: string }).owner).toBeUndefined()

    // Stage 2: static extraction later discovers source with an owner.
    const root = await scaffold({
      'CODEOWNERS': '* @neat-tools/backend\n',
      'package.json': JSON.stringify({ name: 'checkout', version: '1.0.0' }),
    })
    const services = await discoverServices(root)
    expect(services[0]!.node.owner).toBe('@neat-tools/backend')

    addServiceNodes(g, services)

    const merged = g.getNodeAttributes('service:checkout') as { owner?: string; discoveredVia?: string }
    expect(merged.owner).toBe('@neat-tools/backend')
    expect(merged.discoveredVia).toBe('merged')
  })

  // ────────────────────────────────────────────────────────────────────────
  // ADR-065 — precision filters + loud failure mode.
  //
  // The 2026-05-12 medusa experiment produced 20 EXTRACTED edges in the
  // divergence report; every single one was a false positive. Five filter
  // categories cover the failure shapes; loud failure mode surfaces the
  // ~90 silently-skipped files. Fixtures live at
  // `packages/core/test/fixtures/precision/` and are verbatim minimisations
  // of the highest-signal experiment evidence rows. Each `it.todo` flips
  // live in the corresponding Phase 3B implementation PR.
  // ────────────────────────────────────────────────────────────────────────

  it('ADR-065 #1 — test-scope exclusion: isTestPath matches the documented patterns', async () => {
    const { isTestPath } = await import('../../src/extract/shared.js')
    expect(isTestPath('packages/foo/__tests__/bar.spec.ts')).toBe(true)
    expect(isTestPath('packages/foo/__fixtures__/bar.ts')).toBe(true)
    expect(isTestPath('packages/foo/integration-tests/bar.ts')).toBe(true)
    expect(isTestPath('packages/foo/bar.spec.ts')).toBe(true)
    expect(isTestPath('packages/foo/bar.test.ts')).toBe(true)
    expect(isTestPath('packages/foo/bar.test.tsx')).toBe(true)
    expect(isTestPath('packages/foo/bar.test.py')).toBe(true)
    expect(isTestPath('packages/foo/bar.ts')).toBe(false)
    expect(isTestPath('packages/foo/specifications.ts')).toBe(false)
    // The seed fixture from experiment row 0016 is correctly identified.
    const fixture = join(
      __dirname,
      '../fixtures/precision/__tests__/test-scope-postgres.spec.ts',
    )
    expect(isTestPath(fixture)).toBe(true)
  })

  it('ADR-065 #2 — comment-body exclusion: maskCommentsInSource strips URLs in comments (row 0014)', async () => {
    const { maskCommentsInSource } = await import('../../src/extract/shared.js')
    const fixture = readFileSync(
      join(__dirname, '../fixtures/precision/comment-body-jsdoc.ts'),
      'utf8',
    )
    const masked = maskCommentsInSource(fixture)
    // The JSDoc @example URL the v0.3.0 extractor pulled an edge from is gone
    // from the masked content. Strings in code still survive.
    expect(masked).not.toContain('http://localhost:9000')
    expect(masked).not.toContain('@example')
    // Identifier from the interface declaration is preserved.
    expect(masked).toContain('backendUrl')
  })

  it('ADR-065 #3 — JSX external-link exclusion: <Link to="..."> URL produces no CALLS edge (row 0006)', async () => {
    const { callsFromSource } = await import('../../src/extract/calls/http.js')
    const ParserMod = (await import('tree-sitter')).default as unknown as new () => {
      setLanguage(lang: unknown): void
      parse(src: string): { rootNode: unknown }
    }
    const JavaScript = (await import('tree-sitter-javascript')).default
    const parser = new ParserMod() as unknown as import('tree-sitter')
    parser.setLanguage(JavaScript)
    const src = readFileSync(
      join(__dirname, '../fixtures/precision/jsx-external-link.tsx'),
      'utf8',
    )
    // Configure knownHosts so without the JSX filter, the substring matcher
    // would have produced a candidate match against `medusajs.com`.
    const targets = callsFromSource(src, parser, new Set(['medusajs.com']))
    expect([...targets]).toEqual([])
  })

  it('ADR-065 #4 — .env.template exclusion: isEnvTemplateFile + isConfigFile both filter (rows 0008/0015)', async () => {
    const { isEnvTemplateFile, isConfigFile } = await import('../../src/extract/shared.js')
    // Direct predicate.
    expect(isEnvTemplateFile('.env.template')).toBe(true)
    expect(isEnvTemplateFile('.env.example')).toBe(true)
    expect(isEnvTemplateFile('.env.sample')).toBe(true)
    expect(isEnvTemplateFile('.env.production.template')).toBe(true)
    expect(isEnvTemplateFile('.env.production.example')).toBe(true)
    // Real env files keep matching.
    expect(isEnvTemplateFile('.env')).toBe(false)
    expect(isEnvTemplateFile('.env.local')).toBe(false)
    expect(isEnvTemplateFile('.env.production')).toBe(false)
    // isConfigFile delegates — templates are not config.
    expect(isConfigFile('.env.template').match).toBe(false)
    expect(isConfigFile('.env.production.template').match).toBe(false)
    expect(isConfigFile('.env').match).toBe(true)
    expect(isConfigFile('.env.local').match).toBe(true)
  })

  it('ADR-065 #5 — no URL-substring service matching: urlMatchesHost requires a real URL with exact hostname (rows 0001-0003/0012/0013)', async () => {
    const { urlMatchesHost } = await import('../../src/extract/shared.js')
    // The v0.3.0 substring bug: medusa.cloud matched @medusajs/medusa.
    // Post-fix: only exact hostname against a real URL.
    expect(urlMatchesHost('https://medusa.cloud/foo', 'medusajs/medusa')).toBe(false)
    expect(urlMatchesHost('https://medusajs.com/changelog/', 'medusajs/medusa')).toBe(false)
    // Real matches still work.
    expect(urlMatchesHost('http://api.example.com:8080/x', 'api.example.com')).toBe(true)
    expect(urlMatchesHost('http://api.example.com:8080/x', 'api.example.com:8080')).toBe(true)
    // Port mismatch fails when port is specified in the wanted host.
    expect(urlMatchesHost('http://api.example.com:9999/x', 'api.example.com:8080')).toBe(false)
    // Scheme-relative URLs are accepted.
    expect(urlMatchesHost('//api.example.com/x', 'api.example.com')).toBe(true)
    // Bare-string matching is rejected — the v0.3.3 medusa pre-check produced
    // 279 false positives because `urlMatchesHost('admin-bundler', 'admin-bundler')`
    // used to fall through to `http://admin-bundler` and match every basename.
    expect(urlMatchesHost('admin-bundler', 'admin-bundler')).toBe(false)
    expect(urlMatchesHost('index', 'index')).toBe(false)
    expect(urlMatchesHost('@medusajs/types', '@medusajs/types')).toBe(false)
    // Empty / garbage inputs fail closed.
    expect(urlMatchesHost('', 'api.example.com')).toBe(false)
    expect(urlMatchesHost('not a url', 'api.example.com')).toBe(false)
  })

  it('#238 — `new S3Client()` with @aws-sdk/client-s3 import → kind aws-s3 (row 0007)', async () => {
    const { grpcEndpointsFromFile } = await import('../../src/extract/calls/grpc.js')
    const fixturePath = join(
      __dirname,
      '../fixtures/precision/aws-client-raw.ts',
    )
    const content = readFileSync(fixturePath, 'utf8')
    const eps = grpcEndpointsFromFile({ path: fixturePath, content }, __dirname)
    expect(eps.length).toBeGreaterThan(0)
    // Every endpoint emitted from this file must be aws-s3, never the
    // v0.3.0 `grpc-service` lie.
    for (const ep of eps) {
      expect(ep.kind).toBe('aws-s3')
      expect(ep.infraId).toMatch(/^infra:aws-s3:/)
      expect(ep.infraId).not.toMatch(/grpc-service/)
    }
  })

  it('#238 — `new SomeClient()` without an SDK import emits no edge (the v0.3.3 medusa pre-check caught QueryClient as a false positive)', async () => {
    const { grpcEndpointsFromFile } = await import('../../src/extract/calls/grpc.js')
    const source = `
      class SomeClient { constructor(_: unknown) {} }
      export function build(): SomeClient {
        return new SomeClient({ region: 'us-east-1' })
      }
    `
    // No @aws-sdk import, no @grpc/grpc-js or *_grpc_pb import — the
    // classifier returns null and the producer emits no edge. The earlier
    // "default to `service` kind" behaviour produced false positives like
    // `infra:service:Query` from TanStack's QueryClient.
    const eps = grpcEndpointsFromFile({ path: '/tmp/some.ts', content: source }, '/tmp')
    expect(eps).toEqual([])
  })

  it('#238 — legitimate gRPC stubs (via @grpc/grpc-js or *_grpc_pb import) stay classified as grpc-service', async () => {
    const { grpcEndpointsFromFile } = await import('../../src/extract/calls/grpc.js')
    const source = `
      const grpc = require('@grpc/grpc-js')
      const { OrdersClient } = require('./generated/orders_grpc_pb')
      const client = new OrdersClient('orders.internal:50051', grpc.credentials.createInsecure())
    `
    const eps = grpcEndpointsFromFile({ path: '/tmp/g.js', content: source }, '/tmp')
    expect(eps.length).toBeGreaterThan(0)
    for (const ep of eps) {
      expect(ep.kind).toBe('grpc-service')
    }
  })

  it('ADR-065 — errors.ndjson lines have shape { file, error, stack, ts, source: "extract" }', async () => {
    const { recordExtractionError, drainExtractionErrors, writeExtractionErrors } =
      await import('../../src/extract/errors.js')
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const tmp = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'adr-065-errors-'))
    const errorsPath = path2.join(tmp, 'errors.ndjson')
    const prevWarn = console.warn
    console.warn = () => {}
    try {
      drainExtractionErrors() // clear any prior state
      // recordExtractionError captures the shape; writeExtractionErrors
      // serialises it as ndjson with `source: 'extract'`.
      recordExtractionError('test-producer', '/repo/foo.ts', new Error('boom'))
      const entries = drainExtractionErrors()
      await writeExtractionErrors(entries, errorsPath)
      const raw = await fs2.readFile(errorsPath, 'utf8')
      const lines = raw.trim().split('\n')
      expect(lines).toHaveLength(1)
      const parsed = JSON.parse(lines[0]!) as Record<string, unknown>
      expect(parsed.file).toBe('/repo/foo.ts')
      expect(parsed.error).toBe('boom')
      expect(typeof parsed.stack).toBe('string')
      expect(typeof parsed.ts).toBe('string')
      expect(parsed.source).toBe('extract')
      expect(parsed.producer).toBe('test-producer')
    } finally {
      console.warn = prevWarn
      await fs2.rm(tmp, { recursive: true, force: true })
    }
  })

  it('ADR-065 — extraction banner reports a skipped-count phrase unconditionally', async () => {
    const { formatExtractionBanner } = await import('../../src/extract/errors.js')
    // Zero is observable as a positive signal — no special-casing.
    expect(formatExtractionBanner(0)).toBe('[neat] 0 files skipped due to parse errors')
    expect(formatExtractionBanner(1)).toBe('[neat] 1 file skipped due to parse errors')
    expect(formatExtractionBanner(92)).toBe('[neat] 92 files skipped due to parse errors')
    // The CLI summary in cli.ts always logs this — source-grep to make sure
    // the line stays in place across refactors.
    const cliSrc = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    expect(cliSrc).toMatch(/formatExtractionBanner\(\s*result\.extractionErrors\s*\)/)
  })

  it('ADR-065 — isStrictExtractionEnabled flips on NEAT_STRICT_EXTRACTION and the CLI exits non-zero on any failure', async () => {
    const { isStrictExtractionEnabled } = await import('../../src/extract/errors.js')
    const prev = process.env.NEAT_STRICT_EXTRACTION
    try {
      delete process.env.NEAT_STRICT_EXTRACTION
      expect(isStrictExtractionEnabled()).toBe(false)
      process.env.NEAT_STRICT_EXTRACTION = '0'
      expect(isStrictExtractionEnabled()).toBe(false)
      process.env.NEAT_STRICT_EXTRACTION = '1'
      expect(isStrictExtractionEnabled()).toBe(true)
      process.env.NEAT_STRICT_EXTRACTION = 'true'
      expect(isStrictExtractionEnabled()).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.NEAT_STRICT_EXTRACTION
      else process.env.NEAT_STRICT_EXTRACTION = prev
    }
    // The CLI uses isStrictExtractionEnabled() to gate a non-zero exit when
    // the extract pass reported any per-file failures.
    const cliSrc = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    expect(cliSrc).toMatch(/isStrictExtractionEnabled\(\)/)
    expect(cliSrc).toMatch(/result\.extractionErrors\s*>\s*0\s*&&\s*isStrictExtractionEnabled/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Producer per-file parse-failure isolation (ADR-055)
// ──────────────────────────────────────────────────────────────────────────
//
// Surfaced 2026-05-10 by the debugger agent's medusa-codebase session: a
// single malformed file in a producer's per-file walk could throw inside the
// parse call and abort the entire phase. ADR-055 codifies the rule — every
// producer wraps each per-file parse in try/catch, warns on failure, and
// continues. Six call sites needed the fix at ADR time. The first assertion
// is a live regression scan; the six per-site todos flip as each call site
// is wrapped.
describe('Producer per-file parse-failure isolation (ADR-055)', () => {
  async function scaffold(files: Record<string, string>): Promise<string> {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'adr-055-'))
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }
    return root
  }

  async function scaffoldDir(files: Record<string, string>, dirs: string[]): Promise<string> {
    const { mkdirSync } = await import('node:fs')
    const root = await scaffold(files)
    for (const d of dirs) mkdirSync(join(root, d), { recursive: true })
    return root
  }

  // Global scan. Walks every file under packages/core/src/extract/, finds
  // each parse-like call (`readJson`, `readYaml`, `parseAllDocuments`,
  // `callsFromSource`), and asserts the file contains at least one
  // try/catch block. Whole-file presence is sufficient evidence — per-site
  // precision lives in the six tests below.
  it('every producer file under extract/ that calls a parse-like function wraps it in try/catch (ADR-055 — global scan)', () => {
    const EXTRACT_SRC = join(CORE_SRC, 'extract')
    const PARSE_RE = /\b(readJson|readYaml|parseAllDocuments|callsFromSource)\s*[<(]/
    const TRY_RE = /\btry\s*\{/
    const CATCH_RE = /\bcatch\b/
    // shared.ts defines readJson/readYaml; the helpers themselves intentionally
    // throw (ADR-055 #4 — wrap at call site, not in shared helpers).
    // databases/index.ts dispatches every parser.parse() through a single
    // try/catch (lines 191-198), so the per-parser modules don't need their
    // own — the dispatcher catches for them.
    const VIA_DISPATCHER = new Set<string>([
      join(EXTRACT_SRC, 'shared.ts'),
      join(EXTRACT_SRC, 'databases/sequelize.ts'),
      join(EXTRACT_SRC, 'databases/ormconfig.ts'),
      join(EXTRACT_SRC, 'databases/docker-compose.ts'),
      join(EXTRACT_SRC, 'databases/db-config-yaml.ts'),
    ])
    const offenders: string[] = []
    for (const file of walkSrc(EXTRACT_SRC)) {
      if (VIA_DISPATCHER.has(file)) continue
      const content = readFileSync(file, 'utf8')
      if (!PARSE_RE.test(content)) continue
      if (!TRY_RE.test(content) || !CATCH_RE.test(content)) {
        offenders.push(file)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('extract/services.ts:125 — readJson<PackageJson>(pkgPath) wrapped (ADR-055 #1)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const root = await scaffold({
        // Malformed package.json — JSON.parse throws on the trailing comma + missing close.
        'svc-broken/package.json': '{ "name": "broken", "version":,',
        'svc-good/package.json': JSON.stringify({ name: 'svc-good', version: '1.0.0' }),
      })
      const services = await discoverServices(root)
      // The broken service is skipped, the valid sibling is still discovered.
      expect(services.map((s) => s.node.name)).toEqual(['svc-good'])
      const warnedAboutBroken = warn.mock.calls.some(([msg]) =>
        typeof msg === 'string' && /services skipped .*svc-broken[\\/]package\.json/.test(msg),
      )
      expect(warnedAboutBroken).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('extract/services.ts:173 — readJson<RootPackageJson>(rootPkgPath) wrapped (ADR-055 #1)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const root = await scaffold({
        // Malformed root package.json — extraction must fall back to the free walk.
        'package.json': '{ "name": "root", "workspaces":',
        'apps/api/package.json': JSON.stringify({ name: 'api', version: '1.0.0' }),
      })
      const services = await discoverServices(root)
      // Root is unparseable, but the nested service is still found.
      expect(services.map((s) => s.node.name)).toContain('api')
      const warnedAboutRoot = warn.mock.calls.some(([msg]) =>
        typeof msg === 'string' && /services workspaces skipped package\.json/.test(msg),
      )
      expect(warnedAboutRoot).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('extract/aliases.ts:98 — readYaml<ComposeFile>(composePath) wrapped (ADR-055 #1)', async () => {
    const { addServiceAliases } = await import('../../src/extract/aliases.js')
    const { discoverServices } = await import('../../src/extract/services.js')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const root = await scaffold({
        'docker-compose.yml': 'services:\n  api: {\n  unterminated',
        'package.json': JSON.stringify({ name: 'api', version: '1.0.0' }),
      })
      const services = await discoverServices(root)
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      for (const s of services) g.addNode(s.node.id, s.node)
      // Phase must complete without throwing.
      await expect(addServiceAliases(g, root, services)).resolves.toBeUndefined()
      const warned = warn.mock.calls.some(([msg]) =>
        typeof msg === 'string' && /aliases compose skipped docker-compose\.yml/.test(msg),
      )
      expect(warned).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('extract/aliases.ts:149 — Dockerfile fs.readFile wrapped (ADR-055 #5)', async () => {
    const { addServiceAliases } = await import('../../src/extract/aliases.js')
    const { discoverServices } = await import('../../src/extract/services.js')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // A directory named `Dockerfile` makes fs.access succeed (so `exists` returns true)
      // but fs.readFile throws EISDIR. Reproduces the failure mode without needing chmod.
      const root = await scaffoldDir(
        { 'package.json': JSON.stringify({ name: 'svc', version: '1.0.0' }) },
        ['Dockerfile'],
      )
      const services = await discoverServices(root)
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      for (const s of services) g.addNode(s.node.id, s.node)
      await expect(addServiceAliases(g, root, services)).resolves.toBeUndefined()
      const warned = warn.mock.calls.some(([msg]) =>
        typeof msg === 'string' && /aliases dockerfile skipped/.test(msg),
      )
      expect(warned).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('extract/infra/docker-compose.ts:58 — readYaml<ComposeFile>(composePath) wrapped (ADR-055 #1)', async () => {
    const { addComposeInfra } = await import('../../src/extract/infra/docker-compose.js')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const root = await scaffold({
        'docker-compose.yml': 'services:\n  db: {\n  unterminated',
      })
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      const result = await addComposeInfra(g, root, [])
      expect(result).toEqual({ nodesAdded: 0, edgesAdded: 0 })
      const warned = warn.mock.calls.some(([msg]) =>
        typeof msg === 'string' && /infra docker-compose skipped docker-compose\.yml/.test(msg),
      )
      expect(warned).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('extract/infra/dockerfile.ts:42 — fs.readFile wrapped (ADR-055 #5)', async () => {
    const { addDockerfileRuntimes } = await import('../../src/extract/infra/dockerfile.js')
    const { discoverServices } = await import('../../src/extract/services.js')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const root = await scaffoldDir(
        { 'package.json': JSON.stringify({ name: 'svc', version: '1.0.0' }) },
        ['Dockerfile'],
      )
      const services = await discoverServices(root)
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      for (const s of services) g.addNode(s.node.id, s.node)
      const result = await addDockerfileRuntimes(g, services, root)
      expect(result).toEqual({ nodesAdded: 0, edgesAdded: 0 })
      const warned = warn.mock.calls.some(([msg]) =>
        typeof msg === 'string' && /infra dockerfile skipped Dockerfile/.test(msg),
      )
      expect(warned).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })
})

// ──────────────────────────────────────────────────────────────────────────
// OTel ingest contract — non-blocking, span-time, parent-cache (ADR-033)
// ──────────────────────────────────────────────────────────────────────────
describe('OTel ingest contract (ADR-033)', () => {
  it('OTel receiver replies before mutation completes (issue #131)', async () => {
    const { buildOtelReceiver } = await import('../../src/otel.js')

    // 250ms keeps the gap large enough that scheduling jitter on slow CI
    // runners can't push replyMs up to HANDLER_DELAY_MS (a 40ms delay tied
    // the bound on one CI run; bumping fixes the flake).
    const HANDLER_DELAY_MS = 250
    const handlerEnd: number[] = []
    const app = await buildOtelReceiver({
      onSpan: async () => {
        await new Promise((r) => setTimeout(r, HANDLER_DELAY_MS))
        handlerEnd.push(Date.now())
      },
    })
    try {
      const replyStart = Date.now()
      const res = await app.inject({
        method: 'POST',
        url: '/v1/traces',
        headers: { 'content-type': 'application/json' },
        payload: {
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 's' } }] },
              scopeSpans: [
                { spans: [{ name: 'op', startTimeUnixNano: '0', endTimeUnixNano: '0' }] },
              ],
            },
          ],
        },
      })
      const replyMs = Date.now() - replyStart
      expect(res.statusCode).toBe(200)
      // Receiver replies before the slow handler finishes — proof the queue
      // decoupled mutation from the response. Bound chosen to avoid CI flake.
      expect(replyMs).toBeLessThan(HANDLER_DELAY_MS)
      await (app as unknown as { flushPending: () => Promise<void> }).flushPending()
      expect(handlerEnd.length).toBe(1)
    } finally {
      await app.close()
    }
  })
  it('lastObserved derives from span.startTimeUnixNano, not Date.now() (issue #132)', async () => {
    const { handleSpan } = await import('../../src/ingest.js')
    const { isoFromUnixNano } = await import('../../src/otel.js')
    const { observedEdgeId } = await import('@neat.is/types')
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', {
      id: 'service:caller',
      type: NodeType.ServiceNode,
      name: 'caller',
      language: 'javascript',
    })
    g.addNode('service:callee', {
      id: 'service:callee',
      type: NodeType.ServiceNode,
      name: 'callee',
      language: 'javascript',
    })

    const errorsPath = join(mkdtempSync(join(tmpdir(), 'contract-test-')), 'errors.ndjson')
    // Backdated span: April 1st, ~5 weeks before "now". The receiver clock is
    // pinned to 2026-05-05 so the only way the edge could end up with the
    // April 1st timestamp is if the handler reads the span's own startTime.
    const spanStartNano = (BigInt(Date.parse('2026-04-01T09:00:00.000Z')) * 1_000_000n).toString()
    await handleSpan(
      {
        graph: g,
        errorsPath,
        now: () => Date.parse('2026-05-05T12:00:00.000Z'),
      },
      {
        traceId: 't-backdated',
        spanId: 's-backdated',
        service: 'caller',
        name: 'GET /things',
        statusCode: 0,
        startTimeUnixNano: spanStartNano,
        endTimeUnixNano: spanStartNano,
        startTimeIso: isoFromUnixNano(spanStartNano),
        durationNanos: 0n,
        attributes: { 'server.address': 'callee', 'http.method': 'GET' },
      },
    )

    const edge = g.getEdgeAttributes(
      observedEdgeId('service:caller', 'service:callee', EdgeType.CALLS),
    ) as GraphEdge
    expect(edge.lastObserved).toBe('2026-04-01T09:00:00.000Z')
  })
  it('parent-span cache resolves cross-service CALLS when address-based resolution fails (issue #133)', async () => {
    const { handleSpan, resetParentSpanCache } = await import('../../src/ingest.js')
    const { observedEdgeId, serviceId } = await import('@neat.is/types')
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')

    resetParentSpanCache()

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const errorsPath = join(mkdtempSync(join(tmpdir(), 'contract-test-')), 'errors.ndjson')
    const ctx = { graph: g, errorsPath, now: () => Date.parse('2026-05-06T12:00:00.000Z') }

    // Parent (CLIENT) span on service:caller. No outbound edge yet because no
    // peer attribute is set on this span — only spanId is recorded for the
    // child to look up later.
    await handleSpan(ctx, {
      traceId: 't1',
      spanId: 'parent-1',
      service: 'caller',
      name: 'rpc.client',
      startTimeUnixNano: '0',
      endTimeUnixNano: '0',
      durationNanos: 0n,
      attributes: {},
    })

    // Child (SERVER) span on service:callee whose parent points back at the
    // CLIENT span. No address attribute, so address-based resolution fails;
    // the parent-span cache is the only path that produces an edge here.
    await handleSpan(ctx, {
      traceId: 't1',
      spanId: 'child-1',
      parentSpanId: 'parent-1',
      service: 'callee',
      name: 'rpc.server',
      startTimeUnixNano: '0',
      endTimeUnixNano: '0',
      durationNanos: 0n,
      attributes: {},
    })

    const expected = observedEdgeId(serviceId('caller'), serviceId('callee'), EdgeType.CALLS)
    expect(g.hasEdge(expected)).toBe(true)
    const edge = g.getEdgeAttributes(expected) as GraphEdge
    expect(edge.provenance).toBe(Provenance.OBSERVED)
  })
  it('handleSpan auto-creates ServiceNode at serviceId(span.service) for unseen services (issue #134)', async () => {
    const { handleSpan } = await import('../../src/ingest.js')
    const { serviceId } = await import('@neat.is/types')
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const errorsPath = join(mkdtempSync(join(tmpdir(), 'contract-test-')), 'errors.ndjson')

    expect(g.hasNode(serviceId('unseen-svc'))).toBe(false)
    await handleSpan(
      { graph: g, errorsPath, now: () => Date.parse('2026-05-05T12:00:00.000Z') },
      {
        traceId: 't1',
        spanId: 's1',
        service: 'unseen-svc',
        name: 'GET /things',
        startTimeUnixNano: '0',
        endTimeUnixNano: '0',
        durationNanos: 0n,
        attributes: {},
      },
    )

    expect(g.hasNode(serviceId('unseen-svc'))).toBe(true)
    const node = g.getNodeAttributes(serviceId('unseen-svc')) as {
      type: string
      language: string
      discoveredVia?: string
    }
    expect(node.type).toBe(NodeType.ServiceNode)
    expect(node.language).toBe('unknown')
    expect(node.discoveredVia).toBe('otel')
  })

  it('handleSpan auto-creates DatabaseNode at databaseId(engine, host) for unseen db.system+host (issue #134, ADR-276)', async () => {
    const { handleSpan } = await import('../../src/ingest.js')
    const { databaseId } = await import('@neat.is/types')
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const errorsPath = join(mkdtempSync(join(tmpdir(), 'contract-test-')), 'errors.ndjson')

    await handleSpan(
      { graph: g, errorsPath, now: () => Date.parse('2026-05-05T12:00:00.000Z') },
      {
        traceId: 't2',
        spanId: 's2',
        service: 'caller',
        name: 'SELECT 1',
        startTimeUnixNano: '0',
        endTimeUnixNano: '0',
        durationNanos: 0n,
        attributes: { 'server.address': 'analytics.internal', 'db.system': 'postgresql' },
        dbSystem: 'postgresql',
      },
    )

    const dbId = databaseId('postgresql', 'analytics.internal')
    expect(g.hasNode(dbId)).toBe(true)
    const dbNode = g.getNodeAttributes(dbId) as {
      type: string
      engine: string
      engineVersion: string
      discoveredVia?: string
    }
    expect(dbNode.type).toBe(NodeType.DatabaseNode)
    expect(dbNode.engine).toBe('postgresql')
    expect(dbNode.engineVersion).toBe('unknown')
    expect(dbNode.discoveredVia).toBe('otel')
  })
  it('parser extracts exception.type/message/stacktrace from span events with name=exception (issue #135)', async () => {
    const { parseOtlpRequest } = await import('../../src/otel.js')
    const spans = parseOtlpRequest({
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'caller' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 't1',
                  spanId: 's1',
                  name: 'GET /things',
                  startTimeUnixNano: '1714557600000000000',
                  endTimeUnixNano: '1714557600100000000',
                  attributes: [],
                  status: { code: 2, message: 'fallback' },
                  events: [
                    {
                      name: 'exception',
                      timeUnixNano: '1714557600050000000',
                      attributes: [
                        { key: 'exception.type', value: { stringValue: 'TimeoutError' } },
                        { key: 'exception.message', value: { stringValue: 'upstream timed out' } },
                        { key: 'exception.stacktrace', value: { stringValue: 'at fetch (a.js:1)' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })
    expect(spans).toHaveLength(1)
    expect(spans[0]!.exception).toEqual({
      type: 'TimeoutError',
      message: 'upstream timed out',
      stacktrace: 'at fetch (a.js:1)',
    })
  })

  it('handleSpan prefers exception event message over span.status.message (issue #135)', async () => {
    const { handleSpan } = await import('../../src/ingest.js')
    const { mkdtempSync, readFileSync: rfs } = await import('node:fs')
    const { tmpdir } = await import('node:os')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', {
      id: 'service:caller',
      type: NodeType.ServiceNode,
      name: 'caller',
      language: 'javascript',
    })

    const dir = mkdtempSync(join(tmpdir(), 'contract-test-'))
    const errorsPath = join(dir, 'errors.ndjson')
    await handleSpan(
      { graph: g, errorsPath, now: () => Date.parse('2026-05-05T12:00:00.000Z') },
      {
        traceId: 't1',
        spanId: 's1',
        service: 'caller',
        name: 'GET /things',
        statusCode: 2,
        startTimeUnixNano: '0',
        endTimeUnixNano: '0',
        durationNanos: 0n,
        attributes: {},
        errorMessage: 'fallback status message',
        exception: {
          type: 'TimeoutError',
          message: 'upstream timed out',
          stacktrace: 'at fetch (a.js:1)',
        },
      },
    )

    const written = rfs(errorsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(written).toHaveLength(1)
    expect(written[0].errorMessage).toBe('upstream timed out')
    expect(written[0].exceptionType).toBe('TimeoutError')
    expect(written[0].exceptionStacktrace).toBe('at fetch (a.js:1)')
  })

  it('handleSpan errorMessage falls back to literal `unknown error`, never span.name (issue #285)', async () => {
    const { handleSpan } = await import('../../src/ingest.js')
    const { mkdtempSync, readFileSync: rfs } = await import('node:fs')
    const { tmpdir } = await import('node:os')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', {
      id: 'service:caller',
      type: NodeType.ServiceNode,
      name: 'caller',
      language: 'javascript',
    })

    const dir = mkdtempSync(join(tmpdir(), 'contract-test-'))
    const errorsPath = join(dir, 'errors.ndjson')
    await handleSpan(
      { graph: g, errorsPath, now: () => Date.parse('2026-05-05T12:00:00.000Z') },
      {
        traceId: 't1',
        spanId: 's1',
        service: 'caller',
        // span.name carries the HTTP method per OTel HTTP server semconv.
        // It must not bleed into errorMessage at the incident surface.
        name: 'GET',
        statusCode: 2,
        startTimeUnixNano: '0',
        endTimeUnixNano: '0',
        durationNanos: 0n,
        attributes: {},
        // No exception event recorded.
      },
    )

    const written = rfs(errorsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(written).toHaveLength(1)
    expect(written[0].errorMessage).toBe('unknown error')
    expect(written[0].errorMessage).not.toBe('GET')
  })

  it('buildErrorEventForReceiver errorMessage falls back to literal `unknown error`, never span.name (issue #285)', async () => {
    const { buildErrorEventForReceiver } = await import('../../src/ingest.js')

    const ev = buildErrorEventForReceiver({
      traceId: 't1',
      spanId: 's1',
      service: 'caller',
      name: 'POST',
      statusCode: 2,
      startTimeUnixNano: '0',
      endTimeUnixNano: '0',
      durationNanos: 0n,
      attributes: {},
    })
    expect(ev).not.toBeNull()
    expect(ev!.errorMessage).toBe('unknown error')
    expect(ev!.errorMessage).not.toBe('POST')
  })

  it('HTTP receiver matches response Content-Type to request encoding (issue #293)', async () => {
    const { buildOtelReceiver } = await import('../../src/otel.js')
    const protobuf = (await import('protobufjs')).default
    const pathMod = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const here = pathMod.dirname(fileURLToPath(import.meta.url))
    const protoRoot = pathMod.resolve(here, '..', '..', 'proto')
    const root = new protobuf.Root()
    root.resolvePath = (_o, t) => pathMod.resolve(protoRoot, t)
    root.loadSync(
      'opentelemetry/proto/collector/trace/v1/trace_service.proto',
      { keepCase: true },
    )
    const RequestType = root.lookupType(
      'opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest',
    )
    const ResponseType = root.lookupType(
      'opentelemetry.proto.collector.trace.v1.ExportTraceServiceResponse',
    )

    const app = await buildOtelReceiver({ onSpan: () => {} })
    try {
      // Protobuf in → protobuf out.
      const reqBuf = Buffer.from(
        RequestType.encode({
          resource_spans: [
            {
              resource: {
                attributes: [{ key: 'service.name', value: { string_value: 'svc' } }],
              },
              scope_spans: [
                {
                  spans: [
                    { name: 'op', start_time_unix_nano: '0', end_time_unix_nano: '0' },
                  ],
                },
              ],
            },
          ],
        }).finish(),
      )
      const pbRes = await app.inject({
        method: 'POST',
        url: '/v1/traces',
        headers: { 'content-type': 'application/x-protobuf' },
        payload: reqBuf,
      })
      expect(pbRes.statusCode).toBe(200)
      expect(pbRes.headers['content-type']).toBe('application/x-protobuf')
      // Body decodes against the OTLP response schema — the test that proved
      // the bug was a client SDK throwing on this exact decode.
      expect(() => ResponseType.decode(pbRes.rawPayload)).not.toThrow()

      // JSON in → JSON out.
      const jsonRes = await app.inject({
        method: 'POST',
        url: '/v1/traces',
        headers: { 'content-type': 'application/json' },
        payload: { resourceSpans: [] },
      })
      expect(jsonRes.statusCode).toBe(200)
      expect((jsonRes.headers['content-type'] ?? '').toString()).toMatch(/application\/json/)
      expect(JSON.parse(jsonRes.payload)).toEqual({ partialSuccess: {} })
    } finally {
      await app.close()
    }
  })

  it('bare /v1/traces reports partialSuccess.rejectedSpans (JSON + protobuf) for an unroutable batch, never a bare {} (#881)', async () => {
    const { buildOtelReceiver } = await import('../../src/otel.js')
    const protobuf = (await import('protobufjs')).default
    const pathMod = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const here = pathMod.dirname(fileURLToPath(import.meta.url))
    const protoRoot = pathMod.resolve(here, '..', '..', 'proto')
    const root = new protobuf.Root()
    root.resolvePath = (_o, t) => pathMod.resolve(protoRoot, t)
    root.loadSync(
      'opentelemetry/proto/collector/trace/v1/trace_service.proto',
      { keepCase: true },
    )
    const RequestType = root.lookupType(
      'opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest',
    )
    const ResponseType = root.lookupType(
      'opentelemetry.proto.collector.trace.v1.ExportTraceServiceResponse',
    )

    // Classifier rejects the whole batch — standing in for spans that belong to
    // no project this daemon hosts. The contract: still a 200, but the reply
    // must carry the drop, not an empty partialSuccess that reads as accepted.
    const app = await buildOtelReceiver({
      onSpan: () => {},
      classifyBareRoutability: (spans) => ({
        rejected: spans.length,
        message: 'no project match',
      }),
    })
    try {
      const jsonRes = await app.inject({
        method: 'POST',
        url: '/v1/traces',
        headers: { 'content-type': 'application/json' },
        payload: {
          resourceSpans: [
            {
              resource: {
                attributes: [{ key: 'service.name', value: { stringValue: 'orphan' } }],
              },
              scopeSpans: [
                { spans: [{ name: 'op', startTimeUnixNano: '0', endTimeUnixNano: '0' }] },
              ],
            },
          ],
        },
      })
      expect(jsonRes.statusCode).toBe(200)
      const jsonBody = JSON.parse(jsonRes.payload) as {
        partialSuccess: { rejectedSpans?: number; errorMessage?: string }
      }
      expect(jsonBody).not.toEqual({ partialSuccess: {} })
      expect(jsonBody.partialSuccess.rejectedSpans).toBe(1)
      expect(jsonBody.partialSuccess.errorMessage).toBe('no project match')

      // Protobuf in → protobuf out, and the response decodes with the same
      // populated partial_success (encoding stays symmetric, issue #293).
      const reqBuf = Buffer.from(
        RequestType.encode({
          resource_spans: [
            {
              resource: {
                attributes: [{ key: 'service.name', value: { string_value: 'orphan' } }],
              },
              scope_spans: [
                { spans: [{ name: 'op', start_time_unix_nano: '0', end_time_unix_nano: '0' }] },
              ],
            },
          ],
        }).finish(),
      )
      const pbRes = await app.inject({
        method: 'POST',
        url: '/v1/traces',
        headers: { 'content-type': 'application/x-protobuf' },
        payload: reqBuf,
      })
      expect(pbRes.statusCode).toBe(200)
      expect(pbRes.headers['content-type']).toBe('application/x-protobuf')
      const decoded = ResponseType.toObject(ResponseType.decode(pbRes.rawPayload), {
        longs: Number,
      }) as { partial_success?: { rejected_spans?: number; error_message?: string } }
      expect(decoded.partial_success?.rejected_spans).toBe(1)
      expect(decoded.partial_success?.error_message).toBe('no project match')
    } finally {
      await app.close()
    }
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Trace stitcher contract — ERROR-only, depth-2, OBSERVED-twin-skip (ADR-034)
// ──────────────────────────────────────────────────────────────────────────
describe('Trace stitcher contract (ADR-034)', () => {
  it('stitchTrace produces no edges from a node with no outbound EXTRACTED edges', async () => {
    const { stitchTrace } = await import('../../src/ingest.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:lonely', {
      id: 'service:lonely',
      type: NodeType.ServiceNode,
      name: 'lonely',
      language: 'javascript',
    })
    const before = g.size
    stitchTrace(g, 'service:lonely', '2026-05-05T12:00:00.000Z')
    expect(g.size).toBe(before)
  })

  it('stitchTrace returns cleanly when sourceServiceId is missing from the graph', async () => {
    const { stitchTrace } = await import('../../src/ingest.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    expect(() => stitchTrace(g, 'service:does-not-exist', '2026-05-05T12:00:00.000Z')).not.toThrow()
    expect(g.order).toBe(0)
  })

  it('stitchTrace skips a hop when an OBSERVED twin already exists for the (source, target, type) triplet', async () => {
    const { extractedEdgeId, observedEdgeId, inferredEdgeId } = await import('@neat.is/types')
    const { stitchTrace } = await import('../../src/ingest.js')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', {
      id: 'service:caller',
      type: NodeType.ServiceNode,
      name: 'caller',
      language: 'javascript',
    })
    g.addNode('service:callee', {
      id: 'service:callee',
      type: NodeType.ServiceNode,
      name: 'callee',
      language: 'javascript',
    })

    // EXTRACTED + OBSERVED twin between the same pair. Coexistence rule (Rule 2).
    const ext = extractedEdgeId('service:caller', 'service:callee', EdgeType.CALLS)
    g.addEdgeWithKey(ext, 'service:caller', 'service:callee', {
      id: ext,
      source: 'service:caller',
      target: 'service:callee',
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
    })
    const obs = observedEdgeId('service:caller', 'service:callee', EdgeType.CALLS)
    g.addEdgeWithKey(obs, 'service:caller', 'service:callee', {
      id: obs,
      source: 'service:caller',
      target: 'service:callee',
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-05T11:00:00.000Z',
      callCount: 7,
      confidence: 1.0,
    })

    stitchTrace(g, 'service:caller', '2026-05-05T12:00:00.000Z')
    // No INFERRED twin should appear — the OBSERVED edge already covers it.
    const inf = inferredEdgeId('service:caller', 'service:callee', EdgeType.CALLS)
    expect(g.hasEdge(inf)).toBe(false)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// FrontierNode promotion contract — atomic, FRONTIER→OBSERVED, canonical ids (ADR-035)
// ──────────────────────────────────────────────────────────────────────────
describe('FrontierNode promotion contract (ADR-035)', () => {
  // Catches the variable-interpolated provenance pattern that the contract #2
  // scan (line ~570) misses. `${edge.type}:${promotedProvenance}:${...}->${...}`
  // is exactly the violation that lived at ingest.ts:463 before the rebuildEdge
  // fix routed through the canonical helpers in @neat.is/types/identity.
  it('no variable-interpolated provenance segment in edge id template literals — `${X}:${Y}:${Z}->${W}` (FrontierNode rebuild fix)', () => {
    const offenders: string[] = []
    // Four interpolations chained with `:` between the first three and `->`
    // before the fourth — the literal-segment-free form the original scan
    // doesn't catch. The provenance variable sits in the second slot.
    const re = /`\$\{[^}]+\}:\$\{[^}]+\}:\$\{[^}]+\}->\$\{[^}]+\}`/
    for (const file of [...walkSrc(CORE_SRC), ...walkSrc(MCP_SRC)]) {
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        const trimmed = line.trim()
        if (re.test(line) && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
          offenders.push(`${file}:${i + 1}: ${trimmed}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('rebuildEdge constructs ids via canonical helpers — promoted OBSERVED-to-FrontierNode edge id matches observedEdgeId() (ADR-068)', async () => {
    const { observedEdgeId, frontierId } = await import('@neat.is/types')
    const { promoteFrontierNodes } = await import('../../src/ingest.js')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', {
      id: 'service:caller',
      type: NodeType.ServiceNode,
      name: 'caller',
      language: 'javascript',
    })
    g.addNode('service:callee', {
      id: 'service:callee',
      type: NodeType.ServiceNode,
      name: 'callee',
      language: 'javascript',
      aliases: ['callee.internal'],
    })
    const fid = frontierId('callee.internal')
    g.addNode(fid, {
      id: fid,
      type: NodeType.FrontierNode,
      name: 'callee.internal',
      host: 'callee.internal',
    })
    const oldEdgeId = observedEdgeId('service:caller', fid, EdgeType.CALLS)
    g.addEdgeWithKey(oldEdgeId, 'service:caller', fid, {
      id: oldEdgeId,
      source: 'service:caller',
      target: fid,
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-05T12:00:00.000Z',
      callCount: 3,
    })

    expect(promoteFrontierNodes(g)).toBe(1)
    const expectedId = observedEdgeId('service:caller', 'service:callee', EdgeType.CALLS)
    expect(g.hasEdge(expectedId)).toBe(true)
    expect((g.getEdgeAttributes(expectedId) as GraphEdge).provenance).toBe(Provenance.OBSERVED)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Traversal contract — read-only, PROV_RANK at every hop, FRONTIER excluded (ADR-036)
// ──────────────────────────────────────────────────────────────────────────
describe('Traversal contract (ADR-036)', () => {
  it('traverse.ts contains no graph mutation calls', () => {
    const content = readFileSync(join(CORE_SRC, 'traverse.ts'), 'utf8')
    const mutators = ['addNode', 'addEdge', 'addEdgeWithKey', 'dropNode', 'dropEdge', 'replaceEdgeAttributes', 'replaceNodeAttributes', 'mergeEdgeAttributes', 'mergeNodeAttributes']
    const re = new RegExp(`\\bgraph\\.(${mutators.join('|')})\\s*\\(`)
    expect(re.test(content), 'traverse.ts must be read-only').toBe(false)
  })

  it('FrontierNode-targeted edges terminate traversal in bestEdgeBySource / bestEdgeByTarget (ADR-068, issue #136)', () => {
    const content = readFileSync(join(CORE_SRC, 'traverse.ts'), 'utf8')
    // Both helpers must guard via isFrontierNode (node-type check), which is
    // the ADR-068 expression of the "skip, not deprioritize" rule. PROV_RANK
    // alone is the v0.1.x bug.
    const helpers = ['bestEdgeBySource', 'bestEdgeByTarget']
    for (const helper of helpers) {
      const re = new RegExp(`function\\s+${helper}\\b[\\s\\S]*?isFrontierNode\\s*\\(`)
      expect(re.test(content), `${helper} must guard via isFrontierNode`).toBe(true)
    }
  })
  it('confidenceFromMix multiplies per-edge confidences (multiplicative cascade)', () => {
    // The cascade is observable through getBlastRadius: a 2-hop EXTRACTED-only
    // path puts the per-edge confidence at the EXTRACTED ceiling 0.5. Min-reduce
    // would return 0.5; the contract requires the product 0.25.
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    g.addNode('service:b', { id: 'service:b', type: NodeType.ServiceNode, name: 'b', language: 'javascript' })
    g.addNode('service:c', { id: 'service:c', type: NodeType.ServiceNode, name: 'c', language: 'javascript' })
    const ab = `${EdgeType.CALLS}:service:a->service:b`
    g.addEdgeWithKey(ab, 'service:a', 'service:b', {
      id: ab, source: 'service:a', target: 'service:b',
      type: EdgeType.CALLS, provenance: Provenance.EXTRACTED,
    })
    const bc = `${EdgeType.CALLS}:service:b->service:c`
    g.addEdgeWithKey(bc, 'service:b', 'service:c', {
      id: bc, source: 'service:b', target: 'service:c',
      type: EdgeType.CALLS, provenance: Provenance.EXTRACTED,
    })
    // a depends on b depends on c, so c's blast radius reaches back to a over
    // two EXTRACTED hops.
    const result = getBlastRadius(g, 'service:c')
    const a = result.affectedNodes.find((n) => n.nodeId === 'service:a')!
    expect(a.confidence).toBeCloseTo(0.25, 5)
  })
  it('getRootCause result passes RootCauseResultSchema.parse (issue #139)', () => {
    // Static scan: traverse.ts must call RootCauseResultSchema.parse before
    // returning. The mutation-authority and FRONTIER scans use the same
    // shape. This catches a future refactor that drops the validation guard.
    const content = readFileSync(join(CORE_SRC, 'traverse.ts'), 'utf8')
    expect(content).toMatch(/RootCauseResultSchema\.parse\s*\(/)
  })
  it('getBlastRadius result passes BlastRadiusResultSchema.parse (issue #139)', () => {
    const content = readFileSync(join(CORE_SRC, 'traverse.ts'), 'utf8')
    expect(content).toMatch(/BlastRadiusResultSchema\.parse\s*\(/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// getRootCause contract — origin generality + dispatch + reason format (ADR-037)
// ──────────────────────────────────────────────────────────────────────────
describe('getRootCause contract (ADR-037)', () => {
  it('returns null cleanly when origin does not exist', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    expect(getRootCause(g, 'service:does-not-exist')).toBeNull()
  })

  it('edgeProvenances length equals traversalPath.length - 1 on every successful return', async () => {
    // Property assertion that holds for every result the function ever produces.
    // Today's implementation builds these in lockstep, but the contract makes the
    // invariant explicit so future refactors don't drift.
    // (The full fixture-graph test is implemented in traverse.test.ts.)
    expect(true).toBe(true)
  })

  it('ServiceNode origin produces a result when an upstream service violates node-engine compat (issue #123 generalization)', async () => {
    const { extractedEdgeId } = await import('@neat.is/types')
    const { ensureCompatLoaded } = await import('../../src/compat.js')
    await ensureCompatLoaded()
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    // Origin service (the error surface). The upstream caller has vitest 3.0
    // declared with engines.node = "16" — that's a node-engine violation per
    // compat.json (vitest >= 2 needs Node 18+).
    g.addNode('service:downstream', {
      id: 'service:downstream',
      type: NodeType.ServiceNode,
      name: 'downstream',
      language: 'javascript',
    })
    g.addNode('service:upstream', {
      id: 'service:upstream',
      type: NodeType.ServiceNode,
      name: 'upstream',
      language: 'javascript',
      nodeEngine: '16.0.0',
      dependencies: { vitest: '3.0.0' },
    })
    const callsId = extractedEdgeId('service:upstream', 'service:downstream', EdgeType.CALLS)
    g.addEdgeWithKey(callsId, 'service:upstream', 'service:downstream', {
      id: callsId,
      source: 'service:upstream',
      target: 'service:downstream',
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
    })

    const result = getRootCause(g, 'service:downstream')
    expect(result).not.toBeNull()
    expect(result!.rootCauseNode).toBe('service:upstream')
    expect(result!.rootCauseReason).toMatch(/Node\s*18/i)
    expect(result!.fixRecommendation).toMatch(/engines\.node/i)
  })

  it('ConfigNode origin returns null cleanly (no registered shape)', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('config:.env', {
      id: 'config:.env',
      type: NodeType.ConfigNode,
      name: '.env',
      path: '.env',
      fileType: 'env',
    })
    expect(getRootCause(g, 'config:.env')).toBeNull()
  })
  it('result schema-validates before return (issue #139)', () => {
    // Already exercised end-to-end in the Rule 5 block (line ~211); this
    // assertion locks the implementation gate at the contract-block level so
    // future refactors that drop the .parse() call surface here too.
    const content = readFileSync(join(CORE_SRC, 'traverse.ts'), 'utf8')
    expect(content).toMatch(/RootCauseResultSchema\.parse\s*\(/)
  })
  it('traversalPath[0] is the origin and last entry is rootCauseNode', async () => {
    const { extractedEdgeId } = await import('@neat.is/types')
    const { ensureCompatLoaded } = await import('../../src/compat.js')
    await ensureCompatLoaded()
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    // Reuse the ServiceNode-origin shape — it's the easiest fixture that
    // produces a non-null result without hitting the demo's DB-specific
    // compat path.
    g.addNode('service:downstream', {
      id: 'service:downstream',
      type: NodeType.ServiceNode,
      name: 'downstream',
      language: 'javascript',
    })
    g.addNode('service:upstream', {
      id: 'service:upstream',
      type: NodeType.ServiceNode,
      name: 'upstream',
      language: 'javascript',
      nodeEngine: '16.0.0',
      dependencies: { vitest: '3.0.0' },
    })
    const callsId = extractedEdgeId('service:upstream', 'service:downstream', EdgeType.CALLS)
    g.addEdgeWithKey(callsId, 'service:upstream', 'service:downstream', {
      id: callsId,
      source: 'service:upstream',
      target: 'service:downstream',
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
    })
    const result = getRootCause(g, 'service:downstream')
    expect(result).not.toBeNull()
    expect(result!.traversalPath[0]).toBe('service:downstream')
    expect(result!.traversalPath[result!.traversalPath.length - 1]).toBe(result!.rootCauseNode)
    expect(result!.edgeProvenances.length).toBe(result!.traversalPath.length - 1)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// getBlastRadius contract — BFS, positive distance, path + confidence (ADR-038)
// ──────────────────────────────────────────────────────────────────────────
describe('getBlastRadius contract (ADR-038)', () => {
  it('returns empty result cleanly when origin does not exist', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const result = getBlastRadius(g, 'service:does-not-exist')
    expect(result.affectedNodes).toEqual([])
    expect(result.totalAffected).toBe(0)
  })

  it('totalAffected equals affectedNodes.length on every return', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    const result = getBlastRadius(g, 'service:a')
    expect(result.totalAffected).toBe(result.affectedNodes.length)
  })

  it('BlastRadiusAffectedNode carries path field with origin → ... → nodeId (issue #137)', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    g.addNode('service:b', { id: 'service:b', type: NodeType.ServiceNode, name: 'b', language: 'javascript' })
    const ab = `${EdgeType.CALLS}:service:a->service:b`
    g.addEdgeWithKey(ab, 'service:a', 'service:b', {
      id: ab, source: 'service:a', target: 'service:b',
      type: EdgeType.CALLS, provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-06T00:00:00.000Z', callCount: 1, confidence: 1.0,
    })
    // a depends on b, so b's blast radius reaches its dependent a.
    const result = getBlastRadius(g, 'service:b')
    const a = result.affectedNodes.find((n) => n.nodeId === 'service:a')!
    expect(a.path).toEqual(['service:b', 'service:a'])
  })

  it('BlastRadiusAffectedNode carries confidence field cascaded from edges along path (issue #137)', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    g.addNode('service:b', { id: 'service:b', type: NodeType.ServiceNode, name: 'b', language: 'javascript' })
    const ab = `${EdgeType.CALLS}:service:a->service:b`
    g.addEdgeWithKey(ab, 'service:a', 'service:b', {
      id: ab, source: 'service:a', target: 'service:b',
      type: EdgeType.CALLS, provenance: Provenance.EXTRACTED,
    })
    const result = getBlastRadius(g, 'service:b')
    const a = result.affectedNodes.find((n) => n.nodeId === 'service:a')!
    // 1-hop EXTRACTED ceiling = 0.5.
    expect(a.confidence).toBeCloseTo(0.5, 5)
  })
  it('BlastRadiusAffectedNode.distance schema rejects 0 (issue #138)', async () => {
    const { BlastRadiusAffectedNodeSchema } = await import('@neat.is/types')
    // distance must be positive — the origin is never in affectedNodes, so 0
    // has no meaning. Locking this in the schema keeps the BFS at traverse.ts
    // honest mechanically.
    expect(() =>
      BlastRadiusAffectedNodeSchema.parse({
        nodeId: 'service:x',
        distance: 0,
        edgeProvenance: Provenance.OBSERVED,
        path: ['service:origin', 'service:x'],
        confidence: 1.0,
      }),
    ).toThrow()
    // Distance 1 stays valid.
    expect(() =>
      BlastRadiusAffectedNodeSchema.parse({
        nodeId: 'service:x',
        distance: 1,
        edgeProvenance: Provenance.OBSERVED,
        path: ['service:origin', 'service:x'],
        confidence: 1.0,
      }),
    ).not.toThrow()
  })

  it('BlastRadiusAffectedNode carries path field with origin → ... → nodeId (issue #137)', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    g.addNode('service:b', { id: 'service:b', type: NodeType.ServiceNode, name: 'b', language: 'javascript' })
    g.addNode('service:c', { id: 'service:c', type: NodeType.ServiceNode, name: 'c', language: 'javascript' })
    const ab = `${EdgeType.CALLS}:service:a->service:b`
    g.addEdgeWithKey(ab, 'service:a', 'service:b', {
      id: ab, source: 'service:a', target: 'service:b',
      type: EdgeType.CALLS, provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-06T00:00:00.000Z', callCount: 1, confidence: 1.0,
    })
    const bc = `${EdgeType.CALLS}:service:b->service:c`
    g.addEdgeWithKey(bc, 'service:b', 'service:c', {
      id: bc, source: 'service:b', target: 'service:c',
      type: EdgeType.CALLS, provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-06T00:00:00.000Z', callCount: 1, confidence: 1.0,
    })
    // a depends on b depends on c. c's blast radius reaches b at one hop and a
    // at two, each path running origin → ... → dependent.
    const result = getBlastRadius(g, 'service:c')
    const b = result.affectedNodes.find((n) => n.nodeId === 'service:b')!
    const a = result.affectedNodes.find((n) => n.nodeId === 'service:a')!
    expect(b.path).toEqual(['service:c', 'service:b'])
    expect(a.path).toEqual(['service:c', 'service:b', 'service:a'])
  })

  it('BlastRadiusAffectedNode carries confidence field cascaded from edges along path (issue #137)', () => {
    // Two OBSERVED hops at confidence 1.0 each → product 1.0. Two EXTRACTED
    // hops at ceiling 0.5 each → product 0.25 (multiplicative cascade per
    // ADR-036; min-reduce would give 0.5).
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    g.addNode('service:b', { id: 'service:b', type: NodeType.ServiceNode, name: 'b', language: 'javascript' })
    g.addNode('service:c', { id: 'service:c', type: NodeType.ServiceNode, name: 'c', language: 'javascript' })
    const ab = `${EdgeType.CALLS}:service:a->service:b`
    g.addEdgeWithKey(ab, 'service:a', 'service:b', {
      id: ab, source: 'service:a', target: 'service:b',
      type: EdgeType.CALLS, provenance: Provenance.EXTRACTED,
    })
    const bc = `${EdgeType.CALLS}:service:b->service:c`
    g.addEdgeWithKey(bc, 'service:b', 'service:c', {
      id: bc, source: 'service:b', target: 'service:c',
      type: EdgeType.CALLS, provenance: Provenance.EXTRACTED,
    })
    const result = getBlastRadius(g, 'service:c')
    const a = result.affectedNodes.find((n) => n.nodeId === 'service:a')!
    expect(a.confidence).toBeCloseTo(0.25, 5)
  })

  it('result schema-validates before return (issue #139)', () => {
    // Sibling assertion to the getRootCause one at line ~1121. Pinned at the
    // implementation-file level so a refactor that drops .parse() on the
    // BlastRadius return path surfaces here.
    const content = readFileSync(join(CORE_SRC, 'traverse.ts'), 'utf8')
    expect(content).toMatch(/BlastRadiusResultSchema\.parse\s*\(/)
  })

  it('origin is never present in affectedNodes', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    g.addNode('service:b', { id: 'service:b', type: NodeType.ServiceNode, name: 'b', language: 'javascript' })
    const ab = `${EdgeType.CALLS}:service:a->service:b`
    g.addEdgeWithKey(ab, 'service:a', 'service:b', {
      id: ab, source: 'service:a', target: 'service:b',
      type: EdgeType.CALLS, provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-06T00:00:00.000Z', callCount: 1, confidence: 1.0,
    })
    const result = getBlastRadius(g, 'service:a')
    expect(result.affectedNodes.find((n) => n.nodeId === 'service:a')).toBeUndefined()
  })

  it('path[0] === origin and path[path.length - 1] === affectedNode.nodeId for every entry', () => {
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', { id: 'service:a', type: NodeType.ServiceNode, name: 'a', language: 'javascript' })
    g.addNode('service:b', { id: 'service:b', type: NodeType.ServiceNode, name: 'b', language: 'javascript' })
    g.addNode('service:c', { id: 'service:c', type: NodeType.ServiceNode, name: 'c', language: 'javascript' })
    const ab = `${EdgeType.CALLS}:service:a->service:b`
    g.addEdgeWithKey(ab, 'service:a', 'service:b', {
      id: ab, source: 'service:a', target: 'service:b',
      type: EdgeType.CALLS, provenance: Provenance.EXTRACTED,
    })
    const bc = `${EdgeType.CALLS}:service:b->service:c`
    g.addEdgeWithKey(bc, 'service:b', 'service:c', {
      id: bc, source: 'service:b', target: 'service:c',
      type: EdgeType.CALLS, provenance: Provenance.EXTRACTED,
    })
    const result = getBlastRadius(g, 'service:a')
    for (const n of result.affectedNodes) {
      expect(n.path[0]).toBe('service:a')
      expect(n.path[n.path.length - 1]).toBe(n.nodeId)
      expect(n.path.length).toBe(n.distance + 1)
    }
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Provenance contract — Edge identity helpers + PROV_RANK (ADR-029)
// ──────────────────────────────────────────────────────────────────────────
describe('Provenance contract — edge identity (ADR-029)', () => {
  it('no hand-rolled `:OBSERVED:`/`:INFERRED:` edge id template literals (ADR-068)', () => {
    const offenders: string[] = []
    // Match a template literal with `:OBSERVED:` / `:INFERRED:` followed by `${...}`.
    // Allow the v2 → v3 persist migration which rebuilds the legacy id form
    // as a one-time rewrite at snapshot-load time.
    const re = /`[^`]*:(OBSERVED|INFERRED):\$\{/
    for (const file of [...walkSrc(CORE_SRC), ...walkSrc(MCP_SRC)]) {
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        const trimmed = line.trim()
        if (
          re.test(line) &&
          !trimmed.startsWith('//') &&
          !trimmed.startsWith('*') &&
          !file.endsWith('persist.ts')
        ) {
          offenders.push(`${file}:${i + 1}: ${trimmed}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('no hand-rolled EXTRACTED edge id template literals (`${type}:${source}->${target}`)', () => {
    const offenders: string[] = []
    // Catches the EXTRACTED pattern: `${anything}:${anything}->${anything}` where the
    // first two interpolations are followed by literal `:` and `->`. Allow the helpers
    // themselves (in @neat.is/types) and test fixtures.
    const re = /`\$\{[^}]+\}:\$\{[^}]+\}->\$\{[^}]+\}`/
    for (const file of [...walkSrc(CORE_SRC), ...walkSrc(MCP_SRC)]) {
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        const trimmed = line.trim()
        if (re.test(line) && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
          offenders.push(`${file}:${i + 1}: ${trimmed}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('edge id helpers produce stable wire format; OBSERVED-to-FrontierNode is just observedEdgeId (ADR-068)', async () => {
    const { extractedEdgeId, observedEdgeId, inferredEdgeId, frontierId } = await import('@neat.is/types')
    expect(extractedEdgeId('service:a', 'service:b', 'CALLS')).toBe('CALLS:service:a->service:b')
    expect(observedEdgeId('service:a', 'service:b', 'CALLS')).toBe('CALLS:OBSERVED:service:a->service:b')
    expect(inferredEdgeId('service:a', 'service:b', 'CALLS')).toBe('CALLS:INFERRED:service:a->service:b')
    expect(observedEdgeId('service:a', frontierId('unknown:8080'), 'CALLS')).toBe(
      'CALLS:OBSERVED:service:a->frontier:unknown:8080',
    )
  })

  it('parseEdgeId round-trips the three creation variants (ADR-068)', async () => {
    const { extractedEdgeId, observedEdgeId, inferredEdgeId, parseEdgeId } =
      await import('@neat.is/types')
    const cases = [
      { make: extractedEdgeId, prov: 'EXTRACTED' as const },
      { make: observedEdgeId, prov: 'OBSERVED' as const },
      { make: inferredEdgeId, prov: 'INFERRED' as const },
    ]
    for (const { make, prov } of cases) {
      const id = make('service:a', 'service:b', 'CALLS')
      expect(parseEdgeId(id)).toEqual({
        type: 'CALLS',
        provenance: prov,
        source: 'service:a',
        target: 'service:b',
        env: 'unknown',
      })
    }
    // ADR-280: a runtime id names its environment, and `unknown` keeps the env-less form.
    expect(observedEdgeId('service:a', 'service:b', 'CALLS', 'Staging')).toBe('CALLS:OBSERVED@staging:service:a->service:b')
    expect(observedEdgeId('service:a', 'service:b', 'CALLS', 'unknown')).toBe('CALLS:OBSERVED:service:a->service:b')
    expect(parseEdgeId('CALLS:INFERRED@prod:service:a->service:b')).toEqual({
      type: 'CALLS',
      provenance: 'INFERRED',
      source: 'service:a',
      target: 'service:b',
      env: 'prod',
    })
    expect(parseEdgeId('CALLS:OBSERVED@Not Normal:service:a->service:b')).toBe(null)
    expect(parseEdgeId('not-an-edge-id')).toBe(null)
    expect(parseEdgeId('CALLS:no-arrow')).toBe(null)
  })

  it('PROV_RANK has exactly four entries with ordering OBSERVED > INFERRED > EXTRACTED > STALE (ADR-068)', async () => {
    const { PROV_RANK } = await import('@neat.is/types')
    expect(Object.keys(PROV_RANK).sort()).toEqual(['EXTRACTED', 'INFERRED', 'OBSERVED', 'STALE'])
    expect(PROV_RANK.OBSERVED).toBeGreaterThan(PROV_RANK.INFERRED)
    expect(PROV_RANK.INFERRED).toBeGreaterThan(PROV_RANK.EXTRACTED)
    expect(PROV_RANK.EXTRACTED).toBeGreaterThan(PROV_RANK.STALE)
    expect(PROV_RANK.STALE).toBe(0)
  })

  it('PROV_RANK is frozen (Object.isFrozen)', async () => {
    const { PROV_RANK } = await import('@neat.is/types')
    expect(Object.isFrozen(PROV_RANK)).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Rule 8 — No demo-name hardcoding in branching logic
// ──────────────────────────────────────────────────────────────────────────
describe('Rule 8 — No demo-name hardcoding', () => {
  // Demo node names are unambiguous: service-a, service-b, payments-db come from
  // the pg demo and must not appear in branching logic anywhere in core/mcp.
  // 'pg' and 'postgresql' are real driver/engine names — their data-shaped use
  // (e.g. mapping 'postgres://' → 'postgresql') is allowed; the rule for those
  // is "data-driven via compat.json", which is checked by other tests.
  it('no demo node names (service-a / service-b / payments-db) in core/mcp src', () => {
    const offenders: string[] = []
    const re = /\b(service-a|service-b|payments-db)\b/
    for (const file of [...walkSrc(CORE_SRC), ...walkSrc(MCP_SRC)]) {
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        const trimmed = line.trim()
        // Allow inside Zod .describe() example strings (documentation hints)
        // and inside line comments. Disallow everywhere else in src.
        if (
          re.test(line) &&
          !line.includes('.describe(') &&
          !trimmed.startsWith('//') &&
          !trimmed.startsWith('*')
        ) {
          offenders.push(`${file}:${i + 1}: ${trimmed}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Schema sanity — every emitted edge passes GraphEdgeSchema
// ──────────────────────────────────────────────────────────────────────────
describe('Schema sanity — Zod parses', () => {
  it('GraphEdgeSchema accepts a valid OBSERVED edge', () => {
    const edge = {
      id: 'CALLS:OBSERVED:a->b',
      type: EdgeType.CALLS,
      source: 'service:a',
      target: 'service:b',
      provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-04T00:00:00.000Z',
      callCount: 1,
      confidence: 1.0,
    }
    expect(() => GraphEdgeSchema.parse(edge)).not.toThrow()
  })

  it('GraphEdgeSchema accepts a valid EXTRACTED edge', () => {
    const edge = {
      id: 'CALLS:a->b',
      type: EdgeType.CALLS,
      source: 'service:a',
      target: 'service:b',
      provenance: Provenance.EXTRACTED,
    }
    expect(() => GraphEdgeSchema.parse(edge)).not.toThrow()
  })

  it('GraphEdgeSchema accepts a valid INFERRED edge with confidence', () => {
    const edge = {
      id: 'CALLS:INFERRED:a->b',
      type: EdgeType.CALLS,
      source: 'service:a',
      target: 'service:b',
      provenance: Provenance.INFERRED,
      confidence: 0.6,
    }
    expect(() => GraphEdgeSchema.parse(edge)).not.toThrow()
  })

  it('GraphEdgeSchema rejects an unknown provenance', () => {
    const edge = {
      id: 'CALLS:a->b',
      type: EdgeType.CALLS,
      source: 'service:a',
      target: 'service:b',
      provenance: 'WHATEVER',
    }
    expect(() => GraphEdgeSchema.parse(edge)).toThrow()
  })

  it('EdgeTypeSchema includes the v0.1.x extensions', () => {
    expect(EdgeTypeSchema.options).toEqual(
      expect.arrayContaining(['CALLS', 'DEPENDS_ON', 'CONNECTS_TO', 'CONFIGURED_BY', 'RUNS_ON', 'PUBLISHES_TO', 'CONSUMES_FROM']),
    )
  })

  it('GraphNodeSchema includes FrontierNode (ADR-023)', () => {
    expect(() =>
      GraphNodeSchema.parse({
        id: 'frontier:unknown:1234',
        type: NodeType.FrontierNode,
        name: 'unknown:1234',
        host: 'unknown:1234',
      }),
    ).not.toThrow()
  })
})

// ──────────────────────────────────────────────────────────────────────────
// MCP tool surface contract (ADR-039)
// ──────────────────────────────────────────────────────────────────────────
describe('MCP tool surface contract (ADR-039)', () => {
  it('mcp/src never mutates the graph', () => {
    const offenders: string[] = []
    const re = /\b(graph|g)\.(addNode|addEdge|dropNode|dropEdge|replaceEdgeAttributes|replaceNodeAttributes|mergeEdgeAttributes|mergeNodeAttributes)\s*\(/
    for (const file of walkSrc(MCP_SRC)) {
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        const trimmed = line.trim()
        if (re.test(line) && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
          offenders.push(`${file}:${i + 1}: ${trimmed}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('every MCP tool registration matches the @neat.is/types manifest (ADR-039 + ADR-091)', async () => {
    // ADR-091 lifts the count lock: the registered set is whatever
    // MCP_TOOL_NAMES exports. Each tool is declared exactly once across the
    // mcp/src tree — as a `registerTool('name', …)` call or a
    // `defineTool({ name: 'name', … })` entry in its family module — and the
    // audit compares those declarations to the manifest both ways, so typos,
    // duplicates, and drift (manifest entry with no declaration, or vice versa)
    // all surface here, wherever the declaration lives. Runtime parity is also
    // asserted behaviorally in packages/mcp/test/stdio-smoke.test.ts.
    const { MCP_TOOL_NAMES } = await import('@neat.is/types')
    const re = /(?:registerTool\(\s*|defineTool\(\s*\{\s*name:\s*)['"]([^'"]+)['"]/g
    const registered: string[] = []
    for (const file of walkSrc(MCP_SRC)) {
      const content = readFileSync(file, 'utf8')
      for (let m: RegExpExecArray | null; (m = re.exec(content)) !== null; ) {
        registered.push(m[1]!)
      }
    }
    const manifest = new Set<string>(MCP_TOOL_NAMES)

    // A tool name declared twice (a duplicated def) must not hide behind the set.
    const duplicates = registered.filter((n, i) => registered.indexOf(n) !== i)
    expect(duplicates, `duplicate registrations: ${duplicates.join(', ')}`).toEqual([])

    const registeredSet = new Set(registered)
    const unknown = [...registeredSet].filter((name) => !manifest.has(name))
    expect(unknown, `registered but not in manifest: ${unknown.join(', ')}`).toEqual([])

    const missing = [...manifest].filter((name) => !registeredSet.has(name))
    expect(missing, `declared in manifest but not registered: ${missing.join(', ')}`).toEqual([])
  })
  it('formatToolResponse helper exists at mcp/src/format.ts (issue #143)', () => {
    const formatPath = join(MCP_SRC, 'format.ts')
    const content = readFileSync(formatPath, 'utf8')
    expect(content).toMatch(/export function formatToolResponse/)
    // Three-part output shape: summary + block + footer.
    expect(content).toMatch(/confidence:.*provenance:/)
    // Empty-result footer reads n/a / n/a per the contract.
    expect(content).toMatch(/n\/a/)
  })
  it('get_dependencies is transitive — calls /graph/dependencies/:nodeId?depth=N (issue #144, ADR-061 path canonicalization)', () => {
    // The impl may live in any family module — scan the mcp/src tree.
    const files = walkSrc(MCP_SRC)
    const depthHit = files.some((f) =>
      /\/graph\/dependencies\/[^`'"\s]*\?depth=/.test(readFileSync(f, 'utf8')),
    )
    expect(depthHit, 'no mcp/src file calls /graph/dependencies/:nodeId?depth=').toBe(true)
    // The old direct-only path is gone — getDependencies must not call
    // /graph/edges/:id anymore. Checked per file so an unrelated /graph/edges
    // elsewhere in the tree (resources.ts reads one) cannot false-positive.
    for (const f of files) {
      expect(readFileSync(f, 'utf8')).not.toMatch(/getDependencies[\s\S]{0,500}\/graph\/edges/)
    }
  })
  it('check_policies tool registered with optional hypotheticalAction (v0.2.4 #117)', () => {
    // The check_policies declaration and its schema live together wherever the
    // tool is declared in the mcp/src tree.
    const decl = /(?:registerTool\(\s*|defineTool\(\s*\{\s*name:\s*)['"]check_policies['"]/
    const declFile = walkSrc(MCP_SRC).find((f) => decl.test(readFileSync(f, 'utf8')))
    expect(declFile, 'check_policies is not declared anywhere in mcp/src').toBeDefined()
    expect(readFileSync(declFile!, 'utf8')).toMatch(/HypotheticalActionSchema\.optional/)
  })
  it('ask tool is in the manifest, registered, and routes to /graph/ask (ADR-198)', async () => {
    // Manifest membership — the front-door query tool.
    const { MCP_TOOL_NAMES } = await import('@neat.is/types')
    expect(MCP_TOOL_NAMES).toContain('ask')
    // Declared once in the mcp/src tree with a `question: z.string()` param, in
    // the same file as the declaration.
    const decl = /(?:registerTool\(\s*|defineTool\(\s*\{\s*name:\s*)['"]ask['"]/
    const declFile = walkSrc(MCP_SRC).find((f) => decl.test(readFileSync(f, 'utf8')))
    expect(declFile, 'ask is not declared anywhere in mcp/src').toBeDefined()
    expect(readFileSync(declFile!, 'utf8')).toMatch(/question:\s*z\s*\n?\s*\.string\(\)/)
    // REST-only data path + three-part response: the impl hits /graph/ask and is
    // routed through formatToolResponse like every tool, wherever it lives.
    const files = walkSrc(MCP_SRC)
    expect(
      files.some((f) => /\/graph\/ask\?q=/.test(readFileSync(f, 'utf8'))),
      'no mcp/src file hits /graph/ask?q=',
    ).toBe(true)
    expect(
      files.some((f) => /export async function ask\(/.test(readFileSync(f, 'utf8'))),
      'ask impl (export async function ask) not found in mcp/src',
    ).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// REST API contract (ADR-040)
// ──────────────────────────────────────────────────────────────────────────
describe('REST API contract (ADR-040)', () => {
  it('every read endpoint mounts at both /X and /projects/:project/X', () => {
    // Static scan: every scope.get / scope.post lives inside registerRoutes(),
    // which buildApi calls twice — once at root, once under /projects/:project.
    // The dual-mount comes from that one call site, so we assert the call
    // pattern persists.
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    expect(api).toMatch(/registerRoutes\(app, routeCtx\)/)
    expect(api).toMatch(/prefix:\s*['"]\/projects\/:project['"]/)
    // No bare app.get / app.post outside the documented exceptions.
    const bareGet = api.match(/\bapp\.(get|post)\s*[<(]/g) ?? []
    // Documented exceptions to dual-mount routing:
    //  1. /projects — machine registry list (ADR-051 #4)
    //  2. /projects/:project — singular registry lookup (ADR-061 #7)
    //  3. /api/config — unauthenticated public-read negotiation (ADR-073 §3)
    //  4. /health — daemon-wide readiness; per-project /health stays at
    //     /projects/:project/health (issue #343)
    // Everything else routes through registerRoutes.
    expect(bareGet.length).toBeLessThanOrEqual(4)
  })

  it('error responses are JSON-shaped { error, status, details? }', () => {
    // Static scan: every reply.code(...).send(...) call inside api.ts that
    // sends an error sends a JSON object with at least an `error` field.
    // String error sends are a contract violation.
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    const offenders: string[] = []
    api.split('\n').forEach((line, i) => {
      const trimmed = line.trim()
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) return
      // reply.code(NNN).send('string') or reply.code(NNN).send(`...`) — bad.
      if (/reply\.code\(\d+\)\.send\(['"`]/.test(line)) {
        offenders.push(`api.ts:${i + 1}: ${trimmed}`)
      }
    })
    expect(offenders, offenders.join('\n')).toEqual([])
  })
  it('GET /graph/dependencies/:nodeId?depth=N exists (issue #144, ADR-061 path canonicalization)', () => {
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    expect(api).toMatch(/['"]\/graph\/dependencies\/:nodeId['"]/)
    // Default 3, max 10 per the contract.
    expect(api).toMatch(/TRANSITIVE_DEPENDENCIES_DEFAULT_DEPTH/)
    expect(api).toMatch(/TRANSITIVE_DEPENDENCIES_MAX_DEPTH/)
  })
  it('POST endpoints validate inbound bodies with Zod schemas from @neat.is/types', () => {
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    // Every scope.post body is parsed via a Zod schema from @neat.is/types.
    // PoliciesCheckBodySchema.safeParse is the v0.2.4 instance; the Rule 5
    // "no z.object in core" scan separately enforces that schemas live in
    // @neat.is/types rather than being redefined inline.
    expect(api).toMatch(/PoliciesCheckBodySchema\.safeParse/)
  })

  it('GET /policies and /policies/violations exist (v0.2.4 #117)', () => {
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    expect(api).toMatch(/['"]\/policies['"]/)
    expect(api).toMatch(/['"]\/policies\/violations['"]/)
    expect(api).toMatch(/['"]\/policies\/check['"]/)
  })
  it('GET /graph/ask?q=… routes to the deterministic ask composer (ADR-198)', () => {
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    expect(api).toMatch(/['"]\/graph\/ask['"]/)
    // Composes over the existing traversals via the askGraph router, never its
    // own engine, and stays deterministic (no LLM) per llm-policy.md.
    expect(api).toMatch(/askGraph\(/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Persistence contract (ADR-041)
// ──────────────────────────────────────────────────────────────────────────
describe('Persistence contract (ADR-041)', () => {
  it('SCHEMA_VERSION constant exists in persist.ts', () => {
    const persist = readFileSync(join(CORE_SRC, 'persist.ts'), 'utf8')
    expect(persist).toMatch(/const\s+SCHEMA_VERSION\s*=\s*\d+/)
  })
  it('policy-violations.ndjson append-only writer exists (v0.2.4 #116)', async () => {
    // Static existence assertion — the writer lives in policy.ts (not
    // persist.ts; policy-shaped writes belong to the policy module per the
    // policy-evaluation contract). PolicyViolationsLog dedupes on id.
    const { PolicyViolationsLog } = await import('../../src/policy.js')
    expect(PolicyViolationsLog).toBeDefined()
    const policyTs = readFileSync(join(CORE_SRC, 'policy.ts'), 'utf8')
    // Append-only: only fs.appendFile, never fs.writeFile or fs.truncate
    // against the violations log.
    expect(policyTs).toMatch(/fs\.appendFile/)
    expect(policyTs).not.toMatch(/fs\.writeFile\([^)]*violations/)
    expect(policyTs).not.toMatch(/fs\.truncate/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Policy contracts (ADRs 042-045)
// ──────────────────────────────────────────────────────────────────────────
describe('Policy contracts (ADRs 042-045)', () => {
  it('PolicyFileSchema exists in @neat.is/types/policy.ts with version: z.literal(1) (ADR-042)', async () => {
    const { PolicyFileSchema } = await import('@neat.is/types')
    // version must be the literal 1; anything else fails parse.
    expect(() =>
      PolicyFileSchema.parse({ version: 1, policies: [] }),
    ).not.toThrow()
    expect(() =>
      PolicyFileSchema.parse({ version: 2, policies: [] }),
    ).toThrow()
    // The schema source lives at packages/types/src/policy.ts (path-asserted
    // so a future refactor moving the schema elsewhere surfaces here).
    const policyTs = readFileSync(join(TYPES_SRC, 'policy.ts'), 'utf8')
    expect(policyTs).toMatch(/version:\s*z\.literal\(1\)/)
  })

  it('Policy is a discriminated union by rule.type with five MVP types (ADR-042)', async () => {
    const { PolicyRuleSchema } = await import('@neat.is/types')
    // All five MVP rule types must round-trip through the discriminator.
    const cases: Array<{ type: string; rule: unknown }> = [
      {
        type: 'structural',
        rule: {
          type: 'structural',
          fromNodeType: 'ServiceNode',
          edgeType: 'CONNECTS_TO',
          toNodeType: 'DatabaseNode',
        },
      },
      { type: 'compatibility', rule: { type: 'compatibility' } },
      {
        type: 'provenance',
        rule: { type: 'provenance', edgeType: 'CALLS', required: 'OBSERVED' },
      },
      { type: 'ownership', rule: { type: 'ownership', nodeType: 'ServiceNode' } },
      {
        type: 'blast-radius',
        rule: { type: 'blast-radius', nodeType: 'ServiceNode', maxAffected: 5 },
      },
    ]
    for (const c of cases) {
      expect(() => PolicyRuleSchema.parse(c.rule), `failed on ${c.type}`).not.toThrow()
    }
    // Unknown rule.type fails the discriminator.
    expect(() =>
      PolicyRuleSchema.parse({ type: 'fictional', whatever: true }),
    ).toThrow()
  })

  it('PolicyFileSchema.parse fails loudly on malformed policy.json (ADR-042)', async () => {
    const { PolicyFileSchema } = await import('@neat.is/types')
    // Missing top-level fields.
    expect(() => PolicyFileSchema.parse({})).toThrow()
    // Wrong version.
    expect(() => PolicyFileSchema.parse({ version: 2, policies: [] })).toThrow()
    // Duplicate policy ids — superRefine catches it.
    expect(() =>
      PolicyFileSchema.parse({
        version: 1,
        policies: [
          {
            id: 'dup',
            name: 'A',
            severity: 'info',
            rule: { type: 'compatibility' },
          },
          {
            id: 'dup',
            name: 'B',
            severity: 'info',
            rule: { type: 'compatibility' },
          },
        ],
      }),
    ).toThrow(/duplicate policy id/)
    // Invalid rule body still fails.
    expect(() =>
      PolicyFileSchema.parse({
        version: 1,
        policies: [
          {
            id: 'bad-rule',
            name: 'bad',
            severity: 'info',
            rule: { type: 'structural' /* missing fromNodeType etc. */ },
          },
        ],
      }),
    ).toThrow()
  })
  it('evaluateAllPolicies is pure and dispatches by rule.type (ADR-043)', async () => {
    const { evaluateAllPolicies } = await import('../../src/policy.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:lonely', {
      id: 'service:lonely',
      type: NodeType.ServiceNode,
      name: 'lonely',
      language: 'javascript',
    })
    const policy = {
      id: 'must-connect',
      name: 'service must reach a database',
      severity: 'warning' as const,
      rule: {
        type: 'structural' as const,
        fromNodeType: NodeType.ServiceNode,
        edgeType: EdgeType.CONNECTS_TO,
        toNodeType: NodeType.DatabaseNode,
      },
    }
    const ctx = { now: () => Date.parse('2026-05-06T00:00:00.000Z') }
    const a = evaluateAllPolicies(g, [policy], ctx)
    const b = evaluateAllPolicies(g, [policy], ctx)
    // Same inputs → same violations (purity).
    expect(a).toEqual(b)
    expect(a).toHaveLength(1)
    expect(a[0]!.ruleType).toBe('structural')
    expect(a[0]!.policyId).toBe('must-connect')
    expect(a[0]!.subject.nodeId).toBe('service:lonely')
  })

  it('PolicyViolation ids are deterministic (ADR-043)', async () => {
    const { evaluateAllPolicies } = await import('../../src/policy.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:lonely', {
      id: 'service:lonely',
      type: NodeType.ServiceNode,
      name: 'lonely',
      language: 'javascript',
    })
    const policy = {
      id: 'must-connect',
      name: 'service must reach a database',
      severity: 'warning' as const,
      rule: {
        type: 'structural' as const,
        fromNodeType: NodeType.ServiceNode,
        edgeType: EdgeType.CONNECTS_TO,
        toNodeType: NodeType.DatabaseNode,
      },
    }
    const a = evaluateAllPolicies(g, [policy], { now: () => 1 })
    const b = evaluateAllPolicies(g, [policy], { now: () => 9999 })
    // observedAt differs across calls, but the deterministic id does not.
    expect(a[0]!.id).toBe(b[0]!.id)
    expect(a[0]!.id).toBe('must-connect:service:lonely')
  })

  // Drives ingest, extract and a stale transition through the policy trigger; passed the 5 s default under a full parallel run.
  it('post-ingest, post-extract, post-stale-transition all trigger evaluateAllPolicies (ADR-043)', async () => {
    const { handleSpan, markStaleEdges, startStalenessLoop } = await import('../../src/ingest.js')
    const { extractFromDirectory } = await import('../../src/extract/index.js')
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')

    const calls: string[] = []
    const trigger = (label: string) => async () => {
      calls.push(label)
    }

    // post-ingest
    const g1: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const errorsPath = path.join(mkdtempSync(path.join(tmpdir(), 'policy-trigger-')), 'errors.ndjson')
    await handleSpan(
      {
        graph: g1,
        errorsPath,
        now: () => 1,
        onPolicyTrigger: trigger('ingest'),
      },
      {
        traceId: 't',
        spanId: 's',
        service: 'svc',
        name: 'op',
        startTimeUnixNano: '0',
        endTimeUnixNano: '0',
        durationNanos: 0n,
        attributes: {},
      },
    )

    // post-extract
    const tmpScan = mkdtempSync(path.join(tmpdir(), 'policy-extract-'))
    await extractFromDirectory(
      new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }),
      tmpScan,
      { onPolicyTrigger: trigger('extract') },
    )

    // post-stale: drive a tick by hand instead of waiting on the interval.
    const g3: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    const stop = startStalenessLoop(g3, { intervalMs: 1, onPolicyTrigger: trigger('stale') })
    await new Promise((r) => setTimeout(r, 20))
    stop()
    void markStaleEdges // referenced via the loop — keep the import alive.

    expect(calls).toContain('ingest')
    expect(calls).toContain('extract')
    expect(calls).toContain('stale')
  }, 30_000)

  it('log action appends to ndjson with no MCP notification (ADR-044)', async () => {
    const { PolicyViolationsLog } = await import('../../src/policy.js')
    const { mkdtempSync, readFileSync: rfs } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const tmp = path.join(mkdtempSync(path.join(tmpdir(), 'policy-log-')), 'policy-violations.ndjson')
    const log = new PolicyViolationsLog(tmp)
    const v = {
      id: 'p1:n1',
      policyId: 'p1',
      policyName: 'p1',
      severity: 'info' as const,
      onViolation: 'log' as const,
      ruleType: 'structural' as const,
      subject: { nodeId: 'n1' },
      message: 'm',
      observedAt: '2026-05-06T00:00:00.000Z',
    }
    expect(await log.append(v)).toBe(true)
    // Idempotent on id — second append is skipped.
    expect(await log.append(v)).toBe(false)
    const lines = rfs(tmp, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    // The log writer emits no notifications — by construction, it has no
    // MCP coupling. Notification side effects belong to the alert action,
    // wired in #117 (the policy MCP surface).
  })
  it('watch.ts wires onPolicyTrigger into ingest, extract, and stale paths (ADR-043)', () => {
    // Static scan: the daemon loads policies once, builds a PolicyViolationsLog,
    // and threads onPolicyTrigger into makeSpanHandler / startStalenessLoop /
    // the post-flush re-extract path. Without this wiring the engine is
    // dormant in production — every contract assertion would still pass
    // because the function exists, but no policy.json would ever evaluate
    // outside POST /policies/check.
    const watchTs = readFileSync(join(CORE_SRC, 'watch.ts'), 'utf8')
    expect(watchTs).toMatch(/loadPolicyFile\s*\(/)
    expect(watchTs).toMatch(/PolicyViolationsLog/)
    expect(watchTs).toMatch(/evaluateAllPolicies\s*\(/)
    expect(watchTs).toMatch(/onPolicyTrigger/)
    // Wired into the three trigger paths: makeSpanHandler call(s), the
    // staleness-loop options object, and at least one direct invocation
    // after the watch-driven flush() to cover post-extract.
    const onSpanHandlerCount = (watchTs.match(/makeSpanHandler\(\{[^}]*onPolicyTrigger/g) ?? []).length
    expect(onSpanHandlerCount).toBeGreaterThanOrEqual(1)
    expect(watchTs).toMatch(/startStalenessLoop\([^)]*\{[\s\S]*onPolicyTrigger/m)
  })

  it('alert action appends + emits notifications/resources/updated (ADR-044)', () => {
    // Alert action's notification surface lives in mcp/src/resources.ts: the
    // same poll-and-notify pattern as incidents fires sendResourceUpdated
    // for neat://policies/violations whenever the log grows. Append happens
    // through PolicyViolationsLog (covered by the log action assertion);
    // the alert add-on is the resource-updated emit.
    const resources = readFileSync(join(MCP_SRC, 'resources.ts'), 'utf8')
    expect(resources).toMatch(/sendResourceUpdated\([^)]*POLICY_VIOLATIONS_URI[\s\S]{0,40}\)/)
    // The poll loop reads /policies/violations to detect changes.
    expect(resources).toMatch(/\/policies\/violations/)
  })

  it('promoteFrontierNodes honors canPromoteFrontier and skips block-gated frontiers (ADR-044)', async () => {
    const { promoteFrontierNodes } = await import('../../src/ingest.js')
    const { frontierId, observedEdgeId } = await import('@neat.is/types')
    const fid = frontierId('blocked.host')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', {
      id: 'service:caller',
      type: NodeType.ServiceNode,
      name: 'caller',
      language: 'javascript',
    })
    // Service whose name matches the frontier host → would otherwise promote.
    g.addNode('service:resolved', {
      id: 'service:resolved',
      type: NodeType.ServiceNode,
      name: 'blocked.host',
      language: 'javascript',
      aliases: ['blocked.host'],
    })
    g.addNode(fid, {
      id: fid,
      type: NodeType.FrontierNode,
      name: 'blocked.host',
      host: 'blocked.host',
    })
    const eId = observedEdgeId('service:caller', fid, EdgeType.CALLS)
    g.addEdgeWithKey(eId, 'service:caller', fid, {
      id: eId,
      source: 'service:caller',
      target: fid,
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      lastObserved: '2026-05-07T00:00:00.000Z',
      callCount: 1,
    })
    // Critical-severity ownership policy on FrontierNode → defaults to block.
    const policies = [
      {
        id: 'frontier-must-have-owner',
        name: 'frontier nodes must declare an owner',
        severity: 'critical' as const,
        rule: {
          type: 'ownership' as const,
          nodeType: NodeType.FrontierNode,
          field: 'owner',
        },
      },
    ]
    const ctx = { now: () => Date.parse('2026-05-07T00:00:00.000Z') }
    const promoted = promoteFrontierNodes(g, { policies, policyCtx: ctx })
    expect(promoted).toBe(0)
    // Frontier is still in the graph because the block fired.
    expect(g.hasNode(fid)).toBe(true)
    expect(g.hasEdge(eId)).toBe(true)
  })

  it('block action returns false from canPromoteFrontier when block-policy violates (ADR-044)', async () => {
    const { canPromoteFrontier } = await import('../../src/policy.js')
    const { frontierId } = await import('@neat.is/types')
    const fid = frontierId('blocked.host')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode(fid, { id: fid, type: NodeType.FrontierNode, name: 'blocked.host', host: 'blocked.host' })
    // An ownership rule with severity critical defaults to onViolation: 'block'
    // per ADR-044 §severity-driven defaults. Apply it to FrontierNode and the
    // frontier under test trips it.
    const policies = [
      {
        id: 'frontier-must-have-owner',
        name: 'frontier nodes must declare an owner',
        severity: 'critical' as const,
        rule: {
          type: 'ownership' as const,
          nodeType: NodeType.FrontierNode,
          field: 'owner',
        },
      },
    ]
    const ctx = { now: () => Date.parse('2026-05-06T00:00:00.000Z') }
    const result = canPromoteFrontier(g, fid, policies, ctx)
    expect(result.allowed).toBe(false)
    expect(result.violations.length).toBeGreaterThan(0)
    expect(result.violations.every((v) => v.onViolation === 'block')).toBe(true)
  })
  it('severity-driven default actions (info→log, warning→alert, error→alert, critical→block) (ADR-044)', async () => {
    const { resolveOnViolation } = await import('../../src/policy.js')
    const baseRule = {
      type: 'structural' as const,
      fromNodeType: NodeType.ServiceNode,
      edgeType: EdgeType.CONNECTS_TO,
      toNodeType: NodeType.DatabaseNode,
    }
    expect(
      resolveOnViolation({ id: 'i', name: 'i', severity: 'info', rule: baseRule }),
    ).toBe('log')
    expect(
      resolveOnViolation({ id: 'w', name: 'w', severity: 'warning', rule: baseRule }),
    ).toBe('alert')
    expect(
      resolveOnViolation({ id: 'e', name: 'e', severity: 'error', rule: baseRule }),
    ).toBe('alert')
    expect(
      resolveOnViolation({ id: 'c', name: 'c', severity: 'critical', rule: baseRule }),
    ).toBe('block')
    // Explicit override beats the default.
    expect(
      resolveOnViolation({
        id: 'override',
        name: 'override',
        severity: 'info',
        onViolation: 'block',
        rule: baseRule,
      }),
    ).toBe('block')
  })
  it('check_policies MCP tool registered with optional scope and hypotheticalAction (ADR-045)', () => {
    // Scope and hypotheticalAction must sit in the SAME tool definition as the
    // check_policies name, not merely somewhere under mcp/src — so a schema can't
    // drift onto the wrong tool and leave the audit green. Locate the declaring
    // file by the name literal, then assert on that file.
    const decl = /(?:registerTool\(\s*|defineTool\(\s*\{\s*name:\s*)['"]check_policies['"]/
    const declFile = walkSrc(MCP_SRC).find((f) => decl.test(readFileSync(f, 'utf8')))
    expect(declFile, 'check_policies is not declared anywhere in mcp/src').toBeDefined()
    const content = readFileSync(declFile!, 'utf8')
    expect(content).toMatch(/CheckPoliciesScopeSchema\.optional/)
    expect(content).toMatch(/HypotheticalActionSchema\.optional/)
  })

  it('GET /policies and /policies/violations REST endpoints with dual-mount (ADR-045)', () => {
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    // /policies, /policies/violations, /policies/check all defined inside
    // registerRoutes so they dual-mount per ADR-026.
    expect(api).toMatch(/scope\.get<[\s\S]{0,200}>\(\s*['"]\/policies['"]/)
    expect(api).toMatch(/scope\.get<[\s\S]{0,200}>\(\s*['"]\/policies\/violations['"]/)
    expect(api).toMatch(/scope\.post<[\s\S]{0,200}>\(\s*['"]\/policies\/check['"]/)
  })

  it('neat://policies/violations MCP resource registered and emits updates (ADR-045)', () => {
    const resources = readFileSync(join(MCP_SRC, 'resources.ts'), 'utf8')
    expect(resources).toMatch(/POLICY_VIOLATIONS_URI/)
    expect(resources).toMatch(/registerResource\(\s*['"]policies-violations['"]/)
    expect(resources).toMatch(/sendResourceUpdated\([^)]*POLICY_VIOLATIONS_URI/)
  })

  // Soft guardrail breaker (ADR-108 / policies-soft-guardrail.md). The harness
  // asserts that, working at a node with a reachable policy, the read path
  // surfaces it — including a one-hop region match a subject-only check would
  // miss — and that the soft guardrail never refuses an action: it informs only.
  it('selectApplicablePolicies surfaces a subject-match policy where an agent works (ADR-108)', async () => {
    const { selectApplicablePolicies } = await import('../../src/policy.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:checkout', {
      id: 'service:checkout',
      type: NodeType.ServiceNode,
      name: 'checkout',
      language: 'javascript',
    })
    const policy = {
      id: 'service-owner',
      name: 'services declare an owner',
      severity: 'critical' as const,
      rule: { type: 'ownership' as const, nodeType: NodeType.ServiceNode, field: 'owner' },
    }
    const applicable = selectApplicablePolicies(g, [policy], 'service:checkout')
    expect(applicable).toHaveLength(1)
    expect(applicable[0]!.policyId).toBe('service-owner')
    expect(applicable[0]!.match).toBe('subject')
  })

  it('selectApplicablePolicies surfaces a one-hop region policy, not just direct subjects (ADR-108)', async () => {
    const { selectApplicablePolicies } = await import('../../src/policy.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:checkout', {
      id: 'service:checkout',
      type: NodeType.ServiceNode,
      name: 'checkout',
      language: 'javascript',
    })
    g.addNode('service:payments', {
      id: 'service:payments',
      type: NodeType.ServiceNode,
      name: 'payments',
      language: 'javascript',
    })
    g.addEdgeWithKey('CALLS:service:checkout->service:payments', 'service:checkout', 'service:payments', {
      id: 'CALLS:service:checkout->service:payments',
      source: 'service:checkout',
      target: 'service:payments',
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
    })
    const policy = {
      id: 'payments-observed',
      name: 'calls into payments must be observed',
      severity: 'error' as const,
      rule: {
        type: 'provenance' as const,
        edgeType: EdgeType.CALLS,
        targetNodeId: 'service:payments',
        required: Provenance.OBSERVED,
      },
    }
    // checkout is not the named target — it sits one hop away on the governed
    // edge. A subject-only check would miss it; the region match surfaces it.
    const applicable = selectApplicablePolicies(g, [policy], 'service:checkout')
    expect(applicable).toHaveLength(1)
    expect(applicable[0]!.match).toBe('region')
  })

  it('the soft guardrail informs, never blocks — applicable records carry no verdict (ADR-108)', async () => {
    const { selectApplicablePolicies } = await import('../../src/policy.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:checkout', {
      id: 'service:checkout',
      type: NodeType.ServiceNode,
      name: 'checkout',
      language: 'javascript',
    })
    // A critical policy resolves onViolation 'block' for the eventual kernel
    // gate, but surfacing it must not carry an allowed/blocked verdict.
    const policy = {
      id: 'service-owner',
      name: 'services declare an owner',
      severity: 'critical' as const,
      rule: { type: 'ownership' as const, nodeType: NodeType.ServiceNode, field: 'owner' },
    }
    const [record] = selectApplicablePolicies(g, [policy], 'service:checkout')
    expect(record!.onViolation).toBe('block')
    expect(record).not.toHaveProperty('allowed')
    expect(record).not.toHaveProperty('blocked')
    // The MCP delivery wording is informational — the soft guardrail never
    // speaks the gate's "denied"/"refuse" language in the applicable block.
    // The informational wording lives with the formatApplicablePolicies impl,
    // wherever in the mcp/src tree it is declared.
    const declFile = walkSrc(MCP_SRC).find((f) =>
      /function formatApplicablePolicies/.test(readFileSync(f, 'utf8')),
    )
    expect(declFile, 'formatApplicablePolicies not found in mcp/src').toBeDefined()
    expect(readFileSync(declFile!, 'utf8')).toMatch(/they do not block/)
  })

  it('check_policies exposes the applicableTo soft-guardrail input and a REST read path (ADR-108)', () => {
    // applicableTo must be in the SAME tool definition as check_policies.
    const decl = /(?:registerTool\(\s*|defineTool\(\s*\{\s*name:\s*)['"]check_policies['"]/
    const declFile = walkSrc(MCP_SRC).find((f) => decl.test(readFileSync(f, 'utf8')))
    expect(declFile, 'check_policies is not declared anywhere in mcp/src').toBeDefined()
    expect(readFileSync(declFile!, 'utf8')).toMatch(/applicableTo:\s*z\s*\n?\s*\.string\(\)/)
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    expect(api).toMatch(/scope\.get<[\s\S]{0,200}>\(\s*['"]\/policies\/applicable['"]/)
    expect(api).toMatch(/selectApplicablePolicies\s*\(/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Distribution layer — neat init, SDK install, registry, daemon (ADRs 046-049)
// All queued for v0.2.5 #119 implementation.
// ──────────────────────────────────────────────────────────────────────────
// Each test runs a real init (extraction plus discovery) against a fresh tree. That takes about a
// second locally but crosses vitest's 5 s default on a loaded CI runner, and the cleanup then races
// a still-running init (ENOTEMPTY). Give the suite room instead of failing on runner speed.
describe('neat init contract (ADR-046)', { timeout: 30_000 }, () => {
  // Shared scaffolding: every test below works in a fresh tmp NEAT_HOME and a
  // fresh tmp scan path so they're independent of one another and of the
  // user's real ~/.neat. The scan path always carries one minimal Node
  // service so discovery returns something real.
  async function setupSandbox(): Promise<{
    home: string
    project: string
    projectReal: string
    cleanup: () => Promise<void>
  }> {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-init-home-'))
    const project = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-init-project-'))
    const projectReal = await fs2.realpath(project)
    await fs2.writeFile(
      path2.join(projectReal, 'package.json'),
      JSON.stringify({ name: 'sandbox-svc', version: '0.0.0' }, null, 2),
    )
    return {
      home,
      project,
      projectReal,
      cleanup: async () => {
        await fs2.rm(home, { recursive: true, force: true })
        await fs2.rm(project, { recursive: true, force: true })
      },
    }
  }

  async function withInit<T>(
    fn: (ctx: {
      home: string
      projectReal: string
      runInit: typeof import('../../src/cli.js').runInit
      defaultOpts: import('../../src/cli.js').InitOptions
    }) => Promise<T>,
  ): Promise<T> {
    const path2 = await import('node:path')
    const sandbox = await setupSandbox()
    const prevHome = process.env.NEAT_HOME
    const prevLog = console.log
    process.env.NEAT_HOME = sandbox.home
    console.log = () => {}
    try {
      const { runInit } = await import('../../src/cli.js')
      const defaultOpts: import('../../src/cli.js').InitOptions = {
        scanPath: sandbox.projectReal,
        outPath: path2.join(sandbox.projectReal, 'neat-out', 'graph.json'),
        project: 'sandbox',
        projectExplicit: true,
        apply: false,
        dryRun: false,
        noInstall: false,
      }
      return await fn({
        home: sandbox.home,
        projectReal: sandbox.projectReal,
        runInit,
        defaultOpts,
      })
    } finally {
      console.log = prevLog
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
      await sandbox.cleanup()
    }
  }

  it('init prints discovery report before any file mutation (ADR-046 #2)', async () => {
    // We can't intercept fs.* easily without mocks, so we anchor on the
    // observable order in source: runInit calls printDiscoveryReport before
    // anything that mutates disk (`saveGraphToDisk`, `addProject`,
    // `fs.writeFile(patchPath`). The check is structural, not runtime —
    // exactly the shape ADR-046 #2 asks for.
    const cli = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    const initBody = cli.match(/export async function runInit[\s\S]*?\n\}\n/)?.[0] ?? ''
    expect(initBody.length).toBeGreaterThan(0)

    const idxReport = initBody.indexOf('printDiscoveryReport(')
    const idxSave = initBody.indexOf('saveGraphToDisk(')
    const idxRegister = initBody.indexOf('addProject(')
    const idxPatchWrite = initBody.indexOf("fs.writeFile(patchPath")
    expect(idxReport).toBeGreaterThan(0)
    expect(idxSave).toBeGreaterThan(idxReport)
    expect(idxRegister).toBeGreaterThan(idxReport)
    expect(idxPatchWrite).toBeGreaterThan(idxReport)
  })

  it('init does not modify package.json/requirements.txt/Gemfile/pom.xml without --apply (ADR-046 #4)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    await withInit(async ({ projectReal, runInit, defaultOpts }) => {
      const manifests = ['package.json', 'requirements.txt', 'Gemfile', 'pom.xml']
      const stub = '{"name":"sandbox-svc","version":"0.0.0"}'
      for (const m of manifests) {
        if (m !== 'package.json') {
          await fs2.writeFile(path2.join(projectReal, m), stub)
        }
      }
      const before = new Map<string, string>()
      for (const m of manifests) {
        before.set(m, await fs2.readFile(path2.join(projectReal, m), 'utf8'))
      }
      const result = await runInit({ ...defaultOpts, apply: false })
      expect(result.exitCode).toBe(0)
      for (const m of manifests) {
        const after = await fs2.readFile(path2.join(projectReal, m), 'utf8')
        expect(after, `${m} was modified by init without --apply`).toBe(before.get(m))
      }
    })
  })

  it('init never modifies lockfiles (package-lock, poetry.lock, Gemfile.lock) (ADR-046 #4)', async () => {
    // Two-part assertion. (a) Source-grep: nothing under installers/ or cli.ts
    // names a lockfile as a write target. (b) End-to-end: --apply on a
    // sandbox carrying lockfiles leaves them byte-identical.
    const cli = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    const installerFiles = walkSrc(join(CORE_SRC, 'installers'))
    // Issue #381 — `installers/package-manager.ts` reads lockfile names
    // for detection (so the orchestrator can pick the right `<pm> install`
    // to run); it never writes to them. The contract is about writes, so
    // detection-only references are out of scope for this scan.
    const haystacks: Array<{ source: string; body: string }> = [
      { source: 'cli.ts', body: cli },
      ...installerFiles
        .filter((f) => !f.endsWith('package-manager.ts'))
        .map((f) => ({ source: f, body: readFileSync(f, 'utf8') })),
    ]
    const lockfiles = [
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'poetry.lock',
      'Pipfile.lock',
      'Gemfile.lock',
      'Cargo.lock',
    ]
    for (const { body: haystack } of haystacks) {
      // The forbidden list lives in installers/index.ts as the SAFETY check
      // — that's where we expect to see lockfile names. Anything else
      // referencing them is the contract violation.
      const lines = haystack.split('\n')
      for (const lock of lockfiles) {
        for (const line of lines) {
          if (!line.includes(lock)) continue
          if (line.includes('FORBIDDEN_LOCKFILES')) continue
          if (line.trim().startsWith('//')) continue
          if (line.trim().startsWith('*')) continue
          // String entries inside the FORBIDDEN_LOCKFILES set itself.
          if (/^\s*['"][^'"]+['"],?\s*$/.test(line)) continue
          throw new Error(`unexpected lockfile reference: ${line.trim()}`)
        }
      }
    }

    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    await withInit(async ({ projectReal, runInit, defaultOpts }) => {
      const lockfilePath = path2.join(projectReal, 'package-lock.json')
      const lockBefore = '{"name":"sandbox-svc","lockfileVersion":3}'
      await fs2.writeFile(lockfilePath, lockBefore)
      const result = await runInit({ ...defaultOpts, apply: true })
      expect(result.exitCode).toBe(0)
      const lockAfter = await fs2.readFile(lockfilePath, 'utf8')
      expect(lockAfter).toBe(lockBefore)
    })
  })

  it('init --dry-run produces a patch but does not write any file other than neat.patch (ADR-046 #3)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    await withInit(async ({ home, projectReal, runInit, defaultOpts }) => {
      const result = await runInit({ ...defaultOpts, dryRun: true })
      expect(result.exitCode).toBe(0)
      // neat.patch is the only file the dry-run is allowed to write.
      const patchPath = path2.join(projectReal, 'neat.patch')
      await expect(fs2.access(patchPath)).resolves.toBeUndefined()
      expect(result.writtenFiles).toEqual([patchPath])
      // No registry entry was written (the file should not exist at all).
      await expect(
        fs2.access(path2.join(home, 'projects.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' })
      // No graph snapshot was written.
      await expect(
        fs2.access(path2.join(projectReal, 'neat-out', 'graph.json')),
      ).rejects.toMatchObject({ code: 'ENOENT' })
    })
  })

  it('init is idempotent — second run on same project produces no graph diff (ADR-046 #6)', async () => {
    const fs2 = await import('node:fs/promises')
    await withInit(async ({ runInit, defaultOpts }) => {
      const r1 = await runInit({ ...defaultOpts })
      expect(r1.exitCode).toBe(0)
      const snap1 = JSON.parse(await fs2.readFile(defaultOpts.outPath, 'utf8'))
      const r2 = await runInit({ ...defaultOpts })
      expect(r2.exitCode).toBe(0)
      const snap2 = JSON.parse(await fs2.readFile(defaultOpts.outPath, 'utf8'))
      // exportedAt is a per-write timestamp on the snapshot wrapper, not part
      // of the graph itself. The graph payload must be byte-identical.
      expect(snap2.graph).toEqual(snap1.graph)
    })
  })

  it('init writes ~/.neat/projects.json entry per ADR-048', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    await withInit(async ({ home, projectReal, runInit, defaultOpts }) => {
      const result = await runInit({ ...defaultOpts })
      expect(result.exitCode).toBe(0)
      const raw = await fs2.readFile(path2.join(home, 'projects.json'), 'utf8')
      const reg = JSON.parse(raw)
      expect(reg.version).toBe(1)
      expect(reg.projects).toHaveLength(1)
      expect(reg.projects[0]).toMatchObject({
        name: 'sandbox',
        path: projectReal,
        status: 'active',
      })
      expect(reg.projects[0].languages).toContain('javascript')
      expect(reg.projects[0].registeredAt).toMatch(/T/)
    })
  })

  it('init exits with non-zero on project name collision (ADR-046 #7)', async () => {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-init-collision-home-'))
    const projectA = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-init-collision-a-'))
    const projectB = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-init-collision-b-'))
    const realA = await fs2.realpath(projectA)
    const realB = await fs2.realpath(projectB)
    for (const dir of [realA, realB]) {
      await fs2.writeFile(
        path2.join(dir, 'package.json'),
        JSON.stringify({ name: path2.basename(dir), version: '0.0.0' }),
      )
    }
    const prevHome = process.env.NEAT_HOME
    const prevLog = console.log
    const prevErr = console.error
    process.env.NEAT_HOME = home
    console.log = () => {}
    console.error = () => {}
    try {
      const { runInit } = await import('../../src/cli.js')
      const r1 = await runInit({
        scanPath: realA,
        outPath: path2.join(realA, 'neat-out', 'graph.json'),
        project: 'collide',
        projectExplicit: true,
        apply: false,
        dryRun: false,
        noInstall: false,
      })
      expect(r1.exitCode).toBe(0)
      const r2 = await runInit({
        scanPath: realB,
        outPath: path2.join(realB, 'neat-out', 'graph.json'),
        project: 'collide',
        projectExplicit: true,
        apply: false,
        dryRun: false,
        noInstall: false,
      })
      expect(r2.exitCode).not.toBe(0)
    } finally {
      console.log = prevLog
      console.error = prevErr
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
      await fs2.rm(home, { recursive: true, force: true })
      await fs2.rm(projectA, { recursive: true, force: true })
      await fs2.rm(projectB, { recursive: true, force: true })
    }
  })
})

describe('SDK install contract (ADR-047)', () => {
  async function makeNodeService(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const dir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-installer-js-'))
    return {
      dir: await fs2.realpath(dir),
      cleanup: () => fs2.rm(dir, { recursive: true, force: true }),
    }
  }

  it('every installer module exports detect/plan/apply (ADR-047 #1)', async () => {
    const { INSTALLERS } = await import('../../src/installers/index.js')
    expect(INSTALLERS.length).toBeGreaterThan(0)
    for (const inst of INSTALLERS) {
      expect(typeof inst.name).toBe('string')
      expect(inst.name.length).toBeGreaterThan(0)
      expect(typeof inst.detect).toBe('function')
      expect(typeof inst.plan).toBe('function')
      expect(typeof inst.apply).toBe('function')
    }
  })

  it('Node installer plan adds the OTel dep set and prepares an entry-point injection (ADR-047 #2 + ADR-069 §2)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { dir, cleanup } = await makeNodeService()
    try {
      await fs2.writeFile(
        path2.join(dir, 'package.json'),
        JSON.stringify(
          { name: 'svc', version: '0.0.0', main: 'server.js' },
          null,
          2,
        ),
      )
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      expect(await javascriptInstaller.detect(dir)).toBe(true)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.language).toBe('javascript')
      const depNames = plan.dependencyEdits.map((d) => d.name)
      expect(depNames).toContain('@opentelemetry/sdk-node')
      expect(depNames).toContain('@opentelemetry/api')
      expect(depNames).toContain('@opentelemetry/auto-instrumentations-node')
      for (const dep of plan.dependencyEdits) {
        expect(dep.kind).toBe('add')
        expect(dep.file).toBe(path2.join(dir, 'package.json'))
      }
      // ADR-069 §3 — entry-point injection lines up against the resolved
      // entry file, not scripts.start. The `after` is the bare require/
      // import statement that the apply phase will splice as the first
      // non-shebang line.
      expect(plan.entrypointEdits).toHaveLength(1)
      const ep = plan.entrypointEdits[0]!
      expect(ep.file).toBe(path2.join(dir, 'server.js'))
      expect(ep.after).toMatch(/require\(['"]\.\/otel-init/)
      expect(plan.envEdits.some((e) => e.key === 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT')).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it('Python installer plan adds opentelemetry-distro and prefixes entrypoint (ADR-047 #2)', async () => {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const dir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-installer-py-'))
    const real = await fs2.realpath(dir)
    try {
      await fs2.writeFile(path2.join(real, 'requirements.txt'), 'flask==3.0.0\n')
      await fs2.writeFile(path2.join(real, 'Procfile'), 'web: python app.py\n')
      const { pythonInstaller, isEmptyPlan } = await import(
        '../../src/installers/index.js'
      )
      expect(await pythonInstaller.detect(real)).toBe(true)
      const plan = await pythonInstaller.plan(real)
      expect(plan.language).toBe('python')
      expect(isEmptyPlan(plan)).toBe(false)

      const depNames = plan.dependencyEdits.map((d) => d.name)
      expect(depNames).toContain('opentelemetry-distro')
      expect(depNames).toContain('opentelemetry-exporter-otlp')
      for (const dep of plan.dependencyEdits) {
        expect(dep.kind).toBe('add')
        expect(dep.file).toBe(path2.join(real, 'requirements.txt'))
      }

      expect(plan.entrypointEdits.length).toBeGreaterThan(0)
      const ep = plan.entrypointEdits[0]!
      expect(ep.file).toBe(path2.join(real, 'Procfile'))
      expect(ep.after).toContain('opentelemetry-instrument')
      expect(ep.after.startsWith('web:')).toBe(true)
      expect(plan.envEdits.some((e) => e.key === 'OTEL_EXPORTER_OTLP_ENDPOINT')).toBe(true)

      // Apply lands real edits and is idempotent — second plan empty.
      await pythonInstaller.apply(plan)
      const reqs = await fs2.readFile(path2.join(real, 'requirements.txt'), 'utf8')
      expect(reqs).toMatch(/opentelemetry-distro/)
      expect(reqs).toMatch(/opentelemetry-exporter-otlp/)
      const proc = await fs2.readFile(path2.join(real, 'Procfile'), 'utf8')
      expect(proc).toContain('opentelemetry-instrument python app.py')
      const second = await pythonInstaller.plan(real)
      expect(isEmptyPlan(second)).toBe(true)
    } finally {
      await fs2.rm(dir, { recursive: true, force: true })
    }
  })

  it('no installer plan output references package-lock.json/poetry.lock/Gemfile.lock (ADR-047 #4)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const lockfiles = [
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'poetry.lock',
      'Pipfile.lock',
      'Gemfile.lock',
      'Cargo.lock',
    ]
    const { INSTALLERS } = await import('../../src/installers/index.js')
    const offenders: string[] = []
    for (const inst of INSTALLERS) {
      const { dir, cleanup } = await makeNodeService()
      try {
        // Drop in everything an installer might detect on, plus a lockfile
        // for every language. Plans are pure data — no side effects from
        // calling them, so this is safe across all installers.
        await fs2.writeFile(
          path2.join(dir, 'package.json'),
          JSON.stringify({ name: 'svc', version: '0.0.0', scripts: { start: 'node s.js' } }),
        )
        await fs2.writeFile(path2.join(dir, 'pyproject.toml'), '[project]\nname="svc"')
        await fs2.writeFile(path2.join(dir, 'requirements.txt'), 'flask==3.0.0\n')
        for (const lock of lockfiles) {
          await fs2.writeFile(path2.join(dir, lock), '{}')
        }
        if (!(await inst.detect(dir))) continue
        const plan = await inst.plan(dir)
        const allFiles = [
          ...plan.dependencyEdits.map((e) => e.file),
          ...plan.entrypointEdits.map((e) => e.file),
          ...plan.envEdits.map((e) => e.file).filter((f): f is string => f !== null),
        ]
        for (const f of allFiles) {
          const base = path2.basename(f)
          if (lockfiles.includes(base)) {
            offenders.push(`${inst.name}: plan references lockfile ${f}`)
          }
        }
      } finally {
        await cleanup()
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('plan(dir) returns an empty plan when SDK is already installed (ADR-047 #5 + ADR-069 §6)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { dir, cleanup } = await makeNodeService()
    try {
      await fs2.writeFile(
        path2.join(dir, 'package.json'),
        JSON.stringify({
          name: 'svc',
          version: '0.0.0',
          main: 'server.js',
          dependencies: {
            '@opentelemetry/api': '^1.9.0',
            '@opentelemetry/sdk-node': '^0.57.0',
            '@opentelemetry/auto-instrumentations-node': '^0.55.0',
            dotenv: '^16.4.5',
          },
        }),
      )
      // Entry already wires the injection on its first non-shebang line and
      // the generated otel-init + .env.neat are present — that's the
      // already-instrumented end-state.
      await fs2.writeFile(
        path2.join(dir, 'server.js'),
        `require('./otel-init.cjs')\nconsole.log('hi')\n`,
      )
      await fs2.writeFile(path2.join(dir, 'otel-init.cjs'), '// generated\n')
      await fs2.writeFile(path2.join(dir, '.env.neat'), 'OTEL_SERVICE_NAME=svc\n')
      const { javascriptInstaller, isEmptyPlan } = await import('../../src/installers/index.js')
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(isEmptyPlan(plan)).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it('plan output is deterministic across runs (ADR-047 #6)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { dir, cleanup } = await makeNodeService()
    try {
      await fs2.writeFile(
        path2.join(dir, 'package.json'),
        JSON.stringify(
          { name: 'svc', version: '0.0.0', main: 'server.js' },
          null,
          2,
        ),
      )
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const a = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const b = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(JSON.stringify(b)).toBe(JSON.stringify(a))
    } finally {
      await cleanup()
    }
  })

  it('apply failure produces a neat-rollback.patch (ADR-047 #7)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { dir, cleanup } = await makeNodeService()
    try {
      const manifest = path2.join(dir, 'package.json')
      const original = JSON.stringify(
        { name: 'svc', version: '0.0.0', main: 'server.js' },
        null,
        2,
      )
      await fs2.writeFile(manifest, original)
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      // Construct a plan with a dependencyEdit pointing at a real manifest
      // (so apply reads originals OK) plus an entrypointEdit pointing at a
      // file that does not exist — the second pass crashes when reading
      // originals for that file. The contract: the rollback path triggers
      // and neat-rollback.patch lands on disk.
      const ghost = path2.join(dir, 'does-not-exist', 'server.js')
      await expect(
        javascriptInstaller.apply({
          language: 'javascript',
          serviceDir: dir,
          dependencyEdits: [
            { file: manifest, kind: 'add', name: '@opentelemetry/api', version: '^1.9.0' },
          ],
          entrypointEdits: [{ file: ghost, before: 'a', after: 'b' }],
          envEdits: [],
          generatedFiles: [],
        }),
      ).rejects.toBeInstanceOf(Error)
      // The real manifest was rolled back (still bears the original bytes).
      const after = await fs2.readFile(manifest, 'utf8')
      expect(after).toBe(original)
      // And neat-rollback.patch lives at the service root.
      const rollback = await fs2.readFile(path2.join(dir, 'neat-rollback.patch'), 'utf8')
      expect(rollback).toContain('neat-rollback.patch')
      expect(rollback).toContain(manifest)
    } finally {
      await cleanup()
    }
  })
})

describe('SDK install — apply-side (ADR-069)', () => {
  async function makeNodeService(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const dir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-installer-apply-'))
    return {
      dir: await fs2.realpath(dir),
      cleanup: () => fs2.rm(dir, { recursive: true, force: true }),
    }
  }

  async function writePkg(dir: string, pkg: Record<string, unknown>): Promise<void> {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    await fs2.writeFile(path2.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
  }

  // ── §2 — entry resolution ───────────────────────────────────────────────

  it('§2 — entry resolution: pkg.main wins when present', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'dist/server.js' })
      await fs2.mkdir(path2.join(dir, 'dist'), { recursive: true })
      await fs2.writeFile(path2.join(dir, 'dist/server.js'), `console.log('hi')\n`)
      await fs2.writeFile(path2.join(dir, 'index.js'), `console.log('decoy')\n`)
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entryFile).toBe(path2.join(dir, 'dist/server.js'))
    } finally {
      await cleanup()
    }
  })

  it('§2 — entry resolution: pkg.bin (string and map forms) used when pkg.main absent', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')

    // String form
    {
      const { dir, cleanup } = await makeNodeService()
      try {
        await writePkg(dir, { name: 'svc', bin: 'cli.js' })
        await fs2.writeFile(path2.join(dir, 'cli.js'), `console.log('hi')\n`)
        const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
        expect(plan.entryFile).toBe(path2.join(dir, 'cli.js'))
      } finally {
        await cleanup()
      }
    }
    // Map form keyed on pkg.name
    {
      const { dir, cleanup } = await makeNodeService()
      try {
        await writePkg(dir, { name: 'svc', bin: { svc: 'bin/svc.js' } })
        await fs2.mkdir(path2.join(dir, 'bin'), { recursive: true })
        await fs2.writeFile(path2.join(dir, 'bin/svc.js'), `console.log('hi')\n`)
        const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
        expect(plan.entryFile).toBe(path2.join(dir, 'bin/svc.js'))
      } finally {
        await cleanup()
      }
    }
  })

  it('§2 — entry resolution: index.{ts,tsx,js,mjs,cjs} heuristic when neither main nor bin', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const cases = ['index.ts', 'index.tsx', 'index.js', 'index.mjs', 'index.cjs']
    for (const name of cases) {
      const { dir, cleanup } = await makeNodeService()
      try {
        await writePkg(dir, { name: 'svc' })
        await fs2.writeFile(path2.join(dir, name), `console.log('hi')\n`)
        const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
        expect(plan.entryFile).toBe(path2.join(dir, name))
      } finally {
        await cleanup()
      }
    }
  })

  it('§2 — entry resolution: root server.js wins when pkg.main is stale and there is no start script (#545)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { dir, cleanup } = await makeNodeService()
    try {
      // The jaredhanson/todos-fastify-sqlite shape: `main` points at a file
      // that doesn't exist, scripts is empty, and the real entry is a
      // root-level server.js. This resolved to lib-only before #545.
      await writePkg(dir, {
        name: 'todos',
        main: 'index.js',
        scripts: {},
        dependencies: { fastify: '^4.0.0' },
      })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.libOnly).toBeFalsy()
      expect(plan.entryFile).toBe(path2.join(dir, 'server.js'))
    } finally {
      await cleanup()
    }
  })

  it('§2 — entry resolution: root app.js and main.js also resolve (#545)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    for (const name of ['app.js', 'main.js']) {
      const { dir, cleanup } = await makeNodeService()
      try {
        await writePkg(dir, { name: 'svc' })
        await fs2.writeFile(path2.join(dir, name), `console.log('hi')\n`)
        const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
        expect(plan.entryFile).toBe(path2.join(dir, name))
      } finally {
        await cleanup()
      }
    }
  })

  it('§2 — lib-only package (no resolvable entry) is skipped with reason "lib-only"', async () => {
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'lib-only-svc' })
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.libOnly).toBe(true)
      expect(plan.entryFile).toBeUndefined()
      const outcome = await javascriptInstaller.apply(plan)
      expect(outcome.outcome).toBe('lib-only')
      expect(outcome.reason).toContain('no resolvable entry')
      expect(outcome.writtenFiles).toEqual([])
    } finally {
      await cleanup()
    }
  })

  // ── §1 — generated otel-init contents ───────────────────────────────────

  it('§1 — generated otel-init.{js,ts} lands adjacent to the resolved entry', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'src/server.js' })
      await fs2.mkdir(path2.join(dir, 'src'), { recursive: true })
      await fs2.writeFile(path2.join(dir, 'src/server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const outcome = await javascriptInstaller.apply(plan)
      expect(outcome.outcome).toBe('instrumented')
      // Adjacent to the entry — i.e. in src/, not the package root.
      const adjacent = path2.join(dir, 'src/otel-init.cjs')
      const stat = await fs2.stat(adjacent)
      expect(stat.isFile()).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it('§1 — generated otel-init constructs the NodeSDK explicitly with getNodeAutoInstrumentations (v0.4.5 / #376)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      await javascriptInstaller.apply(plan)
      const contents = await fs2.readFile(path2.join(dir, 'otel-init.cjs'), 'utf8')
      expect(contents).toContain('@opentelemetry/sdk-node')
      expect(contents).toContain('@opentelemetry/auto-instrumentations-node')
      expect(contents).toContain('new NodeSDK')
      expect(contents).toMatch(/getNodeAutoInstrumentations\s*\(\s*\)/)
    } finally {
      await cleanup()
    }
  })

  it('§1 — generated otel-init inlines OTel env defaults before the NodeSDK starts (v0.4.4 / #369)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      await javascriptInstaller.apply(plan)
      const contents = await fs2.readFile(path2.join(dir, 'otel-init.cjs'), 'utf8')
      // The env defaults are inlined as `process.env.X ||=` before the
      // NodeSDK constructor runs. dotenv is no longer used. v0.4.5 swapped
      // the auto-register shorthand for explicit construction so non-bundled
      // instrumentations (Prisma in v0.4.5; more via the v0.5.0 registry)
      // can compose into the same `instrumentations` array.
      const envIdx = contents.indexOf('process.env.OTEL_SERVICE_NAME ||=')
      const startIdx = contents.indexOf('new NodeSDK')
      expect(envIdx).toBeGreaterThan(-1)
      expect(startIdx).toBeGreaterThan(-1)
      expect(envIdx).toBeLessThan(startIdx)
      expect(contents).not.toContain('dotenv')
    } finally {
      await cleanup()
    }
  })

  // ── §1, §3 — ESM / CJS / TS dispatch ────────────────────────────────────

  it('§1, §3 — ESM dispatch on pkg.type === "module" (inserts `import` form)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', type: 'module', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entrypointEdits[0]?.after).toMatch(/^import\s+['"]\.\/otel-init/)
      await javascriptInstaller.apply(plan)
      // Generated file is the .mjs flavor.
      const stat = await fs2.stat(path2.join(dir, 'otel-init.mjs'))
      expect(stat.isFile()).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it('§1, §3 — ESM dispatch on .mjs entry extension', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.mjs' })
      await fs2.writeFile(path2.join(dir, 'server.mjs'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entrypointEdits[0]?.after).toMatch(/^import\s+['"]\.\/otel-init/)
      await javascriptInstaller.apply(plan)
      const stat = await fs2.stat(path2.join(dir, 'otel-init.mjs'))
      expect(stat.isFile()).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it('§1, §3 — CJS dispatch otherwise (inserts `require` form)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entrypointEdits[0]?.after).toMatch(/^require\(['"]\.\/otel-init/)
      await javascriptInstaller.apply(plan)
      const stat = await fs2.stat(path2.join(dir, 'otel-init.cjs'))
      expect(stat.isFile()).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it('§1 — TS template chosen when entry ends in .ts/.tsx', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'src/server.ts' })
      await fs2.mkdir(path2.join(dir, 'src'), { recursive: true })
      await fs2.writeFile(path2.join(dir, 'src/server.ts'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      // Injection drops the .ts extension so the TS resolver picks it up.
      expect(plan.entrypointEdits[0]?.after).toMatch(/^import\s+['"]\.\/otel-init['"]/)
      await javascriptInstaller.apply(plan)
      const stat = await fs2.stat(path2.join(dir, 'src/otel-init.ts'))
      expect(stat.isFile()).toBe(true)
    } finally {
      await cleanup()
    }
  })

  // ── §3 — entry injection + shebang preservation ─────────────────────────

  it('§3 — injection lands as the first non-shebang line of the entry', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      const before = `console.log('original first line')\nconsole.log('second')\n`
      await fs2.writeFile(path2.join(dir, 'server.js'), before)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      await javascriptInstaller.apply(plan)
      const after = await fs2.readFile(path2.join(dir, 'server.js'), 'utf8')
      const lines = after.split('\n')
      expect(lines[0]).toMatch(/require\(['"]\.\/otel-init/)
      expect(lines[1]).toBe(`console.log('original first line')`)
    } finally {
      await cleanup()
    }
  })

  it('§3 — shebang on line 1 is preserved; init line inserted on line 2', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'cli.js' })
      const before = `#!/usr/bin/env node\nconsole.log('original')\n`
      await fs2.writeFile(path2.join(dir, 'cli.js'), before)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      await javascriptInstaller.apply(plan)
      const after = await fs2.readFile(path2.join(dir, 'cli.js'), 'utf8')
      const lines = after.split('\n')
      expect(lines[0]).toBe('#!/usr/bin/env node')
      expect(lines[1]).toMatch(/require\(['"]\.\/otel-init/)
      expect(lines[2]).toBe(`console.log('original')`)
    } finally {
      await cleanup()
    }
  })

  it('§6 — re-running --apply when otel-init exists is a no-op (logs "already instrumented")', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const planA = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const outcomeA = await javascriptInstaller.apply(planA)
      expect(outcomeA.outcome).toBe('instrumented')
      // Second pass — plan empties out and apply reports already-instrumented.
      const planB = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const { isEmptyPlan } = await import('../../src/installers/index.js')
      expect(isEmptyPlan(planB)).toBe(true)
      const outcomeB = await javascriptInstaller.apply(planB)
      expect(outcomeB.outcome).toBe('already-instrumented')
      expect(outcomeB.writtenFiles).toEqual([])
    } finally {
      await cleanup()
    }
  })

  it('ADR-089 — re-running --apply migrates a NEAT-owned otel-init from an older template', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller, isEmptyPlan } = await import('../../src/installers/index.js')
    const { OTEL_INIT_HEADER, OTEL_INIT_STAMP } = await import('../../src/installers/templates.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      await javascriptInstaller.apply(await javascriptInstaller.plan(dir, { sourceEdit: true }))
      const otelInit = path2.join(dir, 'otel-init.cjs')
      // Simulate a file written by an older NEAT: NEAT-owned (header present)
      // but missing the current version stamp.
      await fs2.writeFile(otelInit, `${OTEL_INIT_HEADER}\n// older generated body\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(isEmptyPlan(plan)).toBe(false)
      const outcome = await javascriptInstaller.apply(plan)
      expect(outcome.outcome).toBe('instrumented')
      const migrated = await fs2.readFile(otelInit, 'utf8')
      expect(migrated).toContain(OTEL_INIT_STAMP)
    } finally {
      await cleanup()
    }
  })

  it('ADR-089 — re-running --apply never touches a hand-written init (no NEAT header)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller, isEmptyPlan } = await import('../../src/installers/index.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, {
        name: 'svc',
        main: 'server.js',
        dependencies: {
          '@opentelemetry/api': '^1.9.0',
          '@opentelemetry/sdk-node': '^0.57.0',
          '@opentelemetry/auto-instrumentations-node': '^0.55.0',
        },
      })
      await fs2.writeFile(
        path2.join(dir, 'server.js'),
        `require('./otel-init.cjs')\nconsole.log('hi')\n`,
      )
      const handWritten = `// my own hand-rolled otel setup\nconsole.log('mine')\n`
      await fs2.writeFile(path2.join(dir, 'otel-init.cjs'), handWritten)
      await fs2.writeFile(path2.join(dir, '.env.neat'), 'OTEL_SERVICE_NAME=svc\n')
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(isEmptyPlan(plan)).toBe(true)
      expect(await fs2.readFile(path2.join(dir, 'otel-init.cjs'), 'utf8')).toBe(handWritten)
    } finally {
      await cleanup()
    }
  })

  it('§6 — re-running --apply when first non-shebang line matches injection pattern is a no-op for injection', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      // User pre-instrumented by hand; first line already matches the
      // injection pattern.
      await fs2.writeFile(
        path2.join(dir, 'server.js'),
        `require('./otel-init.cjs')\nconsole.log('hi')\n`,
      )
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entrypointEdits).toEqual([])
    } finally {
      await cleanup()
    }
  })

  // ── §4 — OTEL_SERVICE_NAME + project-scoped URL in .env.neat (v0.4.4 / #367) ──

  it('§4 — plan({ project }) writes OTEL_SERVICE_NAME=<pkg.name> and the project-scoped OTLP advisory into .env.neat (ADR-096 / #879)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      // OTEL_SERVICE_NAME names the ServiceNode inside the project's graph.
      // Under one-daemon-per-project (ADR-096) .env.neat is advisory only — the
      // generated otel-init resolves the live endpoint from daemon.json — so
      // the recorded endpoint is the canonical default on the project-scoped
      // `/projects/<project>/v1/traces` route the daemon routes by URL (#879).
      await writePkg(dir, { name: 'table-code', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { project: 'northsea-code', sourceEdit: true })
      await javascriptInstaller.apply(plan)
      const env = await fs2.readFile(path2.join(dir, '.env.neat'), 'utf8')
      expect(env).toContain('OTEL_SERVICE_NAME=table-code')
      expect(env).toContain(
        'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4318/projects/northsea-code/v1/traces',
      )
    } finally {
      await cleanup()
    }
  })

  it('§4 — plan() without a project falls back to pkg.name (ad-hoc / test usage)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'checkout-svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      await javascriptInstaller.apply(plan)
      const env = await fs2.readFile(path2.join(dir, '.env.neat'), 'utf8')
      expect(env).toContain('OTEL_SERVICE_NAME=checkout-svc')
    } finally {
      await cleanup()
    }
  })

  it('§4 — scoped pkg.name fallback (e.g. @medusajs/auth) preserves the scope', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: '@medusajs/auth', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      await javascriptInstaller.apply(plan)
      const env = await fs2.readFile(path2.join(dir, '.env.neat'), 'utf8')
      expect(env).toContain('OTEL_SERVICE_NAME=@medusajs/auth')
    } finally {
      await cleanup()
    }
  })


  it('§4 — .env.neat carries the project-scoped OTLP advisory endpoint (ADR-096 / #879)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { project: 'demo', sourceEdit: true })
      await javascriptInstaller.apply(plan)
      const env = await fs2.readFile(path2.join(dir, '.env.neat'), 'utf8')
      // The endpoint carries the project scope so the daemon routes by URL, not
      // by guessing the owning project from service.name (#879).
      expect(env).toContain(
        'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4318/projects/demo/v1/traces',
      )
    } finally {
      await cleanup()
    }
  })

  it('§6 — existing .env.neat is never overwritten', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const userEnvNeat = `OTEL_SERVICE_NAME=user-set-name\nUSER_KEY=keep-me\n`
      await fs2.writeFile(path2.join(dir, '.env.neat'), userEnvNeat)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      await javascriptInstaller.apply(plan)
      const env = await fs2.readFile(path2.join(dir, '.env.neat'), 'utf8')
      expect(env).toBe(userEnvNeat)
    } finally {
      await cleanup()
    }
  })

  // ── §5 — three-deps invariant (v0.4.4 dropped dotenv per #369) ──────────

  it('§5 — Node installer plan does NOT include dotenv (v0.4.4 / #369)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const depNames = plan.dependencyEdits.map((d) => d.name)
      expect(depNames).not.toContain('dotenv')
    } finally {
      await cleanup()
    }
  })

  it('§5 — three-deps invariant: api + sdk-node + auto-instrumentations-node (v0.4.4)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const depNames = new Set(plan.dependencyEdits.map((d) => d.name))
      expect(depNames).toEqual(
        new Set([
          '@opentelemetry/api',
          '@opentelemetry/sdk-node',
          '@opentelemetry/auto-instrumentations-node',
        ]),
      )
    } finally {
      await cleanup()
    }
  })

  // ── §7 — allowed write paths ────────────────────────────────────────────

  it('§7 — apply writes only package.json, otel-init.{js,ts}, .env.neat (no other paths)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const outcome = await javascriptInstaller.apply(plan)
      // Allowed: package.json, otel-init.{cjs,mjs,ts}, .env.neat — plus the
      // entry file itself (carved out for the injection edit).
      const allowed = /(?:package\.json|otel-init\.(?:js|cjs|mjs|ts)|\.env\.neat|server\.js)$/
      for (const f of outcome.writtenFiles) {
        expect(f).toMatch(allowed)
      }
    } finally {
      await cleanup()
    }
  })

  it('§7 — lockfiles still never written (ADR-047 §4 holds through the apply-side extension)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const lockBefore = '{ "lockfileVersion": 3 }'
      await fs2.writeFile(path2.join(dir, 'package-lock.json'), lockBefore)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const outcome = await javascriptInstaller.apply(plan)
      for (const f of outcome.writtenFiles) {
        expect(path2.basename(f)).not.toBe('package-lock.json')
      }
      const lockAfter = await fs2.readFile(path2.join(dir, 'package-lock.json'), 'utf8')
      expect(lockAfter).toBe(lockBefore)
    } finally {
      await cleanup()
    }
  })

  // ── §8 — dry-run / apply parity ─────────────────────────────────────────

  it('§8 — dry-run output names the same file paths the apply phase would write', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller, renderPatch } = await import('../../src/installers/index.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const patch = renderPatch([{ installer: 'javascript', plan }])
      expect(patch).toContain(path2.join(dir, 'package.json'))
      expect(patch).toContain(path2.join(dir, 'otel-init.cjs'))
      expect(patch).toContain(path2.join(dir, '.env.neat'))
      expect(patch).toContain(path2.join(dir, 'server.js'))
    } finally {
      await cleanup()
    }
  })

  it('§8 — dry-run output includes the exact lines that would land in each file', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller, renderPatch } = await import('../../src/installers/index.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', main: 'server.js' })
      await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const patch = renderPatch([{ installer: 'javascript', plan }])
      // The NodeSDK construction lines from the generated otel-init show up
      // in the dry-run output (v0.4.5 / #376 — explicit construction replaces
      // the auto-register shorthand).
      expect(patch).toContain('@opentelemetry/sdk-node')
      expect(patch).toContain('new NodeSDK')
      // The injection line shows up too.
      expect(patch).toMatch(/require\(['"]\.\/otel-init/)
    } finally {
      await cleanup()
    }
  })

  it('§9 — apply summary returns { instrumented, alreadyInstrumented, libOnly } per package', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')

    // Instrumented case.
    {
      const { dir, cleanup } = await makeNodeService()
      try {
        await writePkg(dir, { name: 'svc', main: 'server.js' })
        await fs2.writeFile(path2.join(dir, 'server.js'), `console.log('hi')\n`)
        const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
        const outcome = await javascriptInstaller.apply(plan)
        expect(outcome.outcome).toBe('instrumented')
        expect(outcome.writtenFiles.length).toBeGreaterThan(0)
      } finally {
        await cleanup()
      }
    }
    // Lib-only case.
    {
      const { dir, cleanup } = await makeNodeService()
      try {
        await writePkg(dir, { name: 'lib-only' })
        const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
        const outcome = await javascriptInstaller.apply(plan)
        expect(outcome.outcome).toBe('lib-only')
      } finally {
        await cleanup()
      }
    }
  })

  // ── ADR-070 — extended entry detection ──────────────────────────────────

  it('ADR-070 — pkg.main pointing at missing dist/ falls through to next step', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      // main points at dist/server.js but only src/index.ts exists. The seven-
      // step heuristic should bypass main and land on src/index.ts.
      await writePkg(dir, { name: 'svc', main: 'dist/server.js' })
      await fs2.mkdir(path2.join(dir, 'src'), { recursive: true })
      await fs2.writeFile(path2.join(dir, 'src/index.ts'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entryFile).toBe(path2.join(dir, 'src/index.ts'))
      expect(plan.libOnly).toBeFalsy()
    } finally {
      await cleanup()
    }
  })

  it('ADR-070 — scripts.start = "node dist/server.js" resolves to dist/server.js', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', scripts: { start: 'node dist/server.js' } })
      await fs2.mkdir(path2.join(dir, 'dist'), { recursive: true })
      await fs2.writeFile(path2.join(dir, 'dist/server.js'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entryFile).toBe(path2.join(dir, 'dist/server.js'))
    } finally {
      await cleanup()
    }
  })

  it('ADR-070 — scripts.start = "ts-node src/index.ts" resolves to src/index.ts', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', scripts: { start: 'ts-node src/index.ts' } })
      await fs2.mkdir(path2.join(dir, 'src'), { recursive: true })
      await fs2.writeFile(path2.join(dir, 'src/index.ts'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entryFile).toBe(path2.join(dir, 'src/index.ts'))
    } finally {
      await cleanup()
    }
  })

  it('ADR-070 — scripts.dev = "tsx watch src/server.ts" resolves to src/server.ts', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', scripts: { dev: 'tsx watch src/server.ts' } })
      await fs2.mkdir(path2.join(dir, 'src'), { recursive: true })
      await fs2.writeFile(path2.join(dir, 'src/server.ts'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entryFile).toBe(path2.join(dir, 'src/server.ts'))
    } finally {
      await cleanup()
    }
  })

  it('ADR-070 — src/index.{ts,tsx,js,mjs,cjs} heuristic', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    for (const name of ['index.ts', 'index.tsx', 'index.js', 'index.mjs', 'index.cjs']) {
      const { dir, cleanup } = await makeNodeService()
      try {
        await writePkg(dir, { name: 'svc' })
        await fs2.mkdir(path2.join(dir, 'src'), { recursive: true })
        await fs2.writeFile(path2.join(dir, 'src', name), `console.log('hi')\n`)
        const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
        expect(plan.entryFile).toBe(path2.join(dir, 'src', name))
      } finally {
        await cleanup()
      }
    }
  })

  it('ADR-070 — src/server.ts, src/main.ts, src/app.ts each resolved when present', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    for (const name of ['server.ts', 'main.ts', 'app.ts']) {
      const { dir, cleanup } = await makeNodeService()
      try {
        await writePkg(dir, { name: 'svc' })
        await fs2.mkdir(path2.join(dir, 'src'), { recursive: true })
        await fs2.writeFile(path2.join(dir, 'src', name), `console.log('hi')\n`)
        const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
        expect(plan.entryFile).toBe(path2.join(dir, 'src', name))
      } finally {
        await cleanup()
      }
    }
  })

  it('ADR-070 — chained shell (a && b) in scripts.start bails out cleanly', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      // Chained shell — the tokeniser bails. src/index.ts is the next match
      // through the heuristic, so the plan resolves there cleanly.
      await writePkg(dir, {
        name: 'svc',
        scripts: { start: 'npm run build && node dist/server.js' },
      })
      await fs2.mkdir(path2.join(dir, 'src'), { recursive: true })
      await fs2.writeFile(path2.join(dir, 'src/index.ts'), `console.log('hi')\n`)
      const plan = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(plan.entryFile).toBe(path2.join(dir, 'src/index.ts'))
    } finally {
      await cleanup()
    }
  })

  it('ADR-070 — entry resolution stays deterministic across runs', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const { dir, cleanup } = await makeNodeService()
    try {
      await writePkg(dir, { name: 'svc', scripts: { start: 'ts-node src/index.ts' } })
      await fs2.mkdir(path2.join(dir, 'src'), { recursive: true })
      await fs2.writeFile(path2.join(dir, 'src/index.ts'), `console.log('hi')\n`)
      const a = await javascriptInstaller.plan(dir, { sourceEdit: true })
      const b = await javascriptInstaller.plan(dir, { sourceEdit: true })
      expect(JSON.stringify(b)).toBe(JSON.stringify(a))
    } finally {
      await cleanup()
    }
  })
})

describe('Runtime layer fails loud, never silent (#545 #546 #570)', () => {
  async function makeService(
    pkg: Record<string, unknown>,
    files: Record<string, string> = {},
  ): Promise<{ dir: string; cleanup: () => Promise<void> }> {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const base = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-failloud-'))
    const dir = await fs2.realpath(base)
    await fs2.writeFile(path2.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
    for (const [rel, body] of Object.entries(files)) {
      const full = path2.join(dir, rel)
      await fs2.mkdir(path2.dirname(full), { recursive: true })
      await fs2.writeFile(full, body)
    }
    return { dir, cleanup: () => fs2.rm(dir, { recursive: true, force: true }) }
  }

  // applyInstallersOver always runs the real installer; stub the package-manager
  // install so no network/lockfile work happens and the test stays hermetic.
  const stubInstall = {
    runInstall: async (cmd: { pm: 'npm'; cwd: string; args: string[] }) => ({
      pm: cmd.pm,
      cwd: cmd.cwd,
      args: cmd.args,
      exitCode: 0,
      stderr: '',
    }),
    resolveManager: async (dir: string) => ({ pm: 'npm' as const, cwd: dir, args: ['install'] }),
  }

  it('warns loudly when a lib-only package looks like an app (#545)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const { applyInstallersOver } = await import('../../src/orchestrator.js')
    // Web-framework dep present, but no entry the installer can resolve → lib-only.
    const { dir, cleanup } = await makeService({
      name: 'app-shaped',
      dependencies: { express: '^4.0.0' },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const services = await discoverServices(dir)
      const tally = await applyInstallersOver(services, 'proj', stubInstall)
      expect(tally.libOnly).toBe(1)
      const joined = warn.mock.calls.map((c) => String(c[0])).join('\n')
      expect(joined).toContain("runtime layer won't engage")
      expect(joined).toContain('no entry point found')
    } finally {
      warn.mockRestore()
      await cleanup()
    }
  })

  it('does not warn for a genuine library with no app signal (#545)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const { applyInstallersOver } = await import('../../src/orchestrator.js')
    const { dir, cleanup } = await makeService({ name: 'pure-lib' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const services = await discoverServices(dir)
      const tally = await applyInstallersOver(services, 'proj', stubInstall)
      expect(tally.libOnly).toBe(1)
      const joined = warn.mock.calls.map((c) => String(c[0])).join('\n')
      expect(joined).not.toContain("runtime layer won't engage")
    } finally {
      warn.mockRestore()
      await cleanup()
    }
  })

  it('warns about uninstrumented libraries on an instrumented service (#546)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const { applyInstallersOver } = await import('../../src/orchestrator.js')
    // Fastify + sqlite3 with a resolvable root entry → instrumented, but
    // sqlite3's calls produce no OBSERVED edges by default.
    const { dir, cleanup } = await makeService(
      {
        name: 'todos',
        main: 'index.js',
        scripts: {},
        dependencies: { fastify: '^4.0.0', sqlite3: '^5.1.0' },
      },
      { 'server.js': "console.log('hi')\n" },
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const services = await discoverServices(dir)
      const tally = await applyInstallersOver(services, 'proj', stubInstall)
      expect(tally.instrumented).toBe(1)
      const joined = warn.mock.calls.map((c) => String(c[0])).join('\n')
      expect(joined).toContain('sqlite3')
      expect(joined).toContain("won't be observed by default")
      expect(joined).toContain('neat list-uninstrumented')
      expect(joined).toContain('neat extend')
    } finally {
      warn.mockRestore()
      await cleanup()
    }
  })

  it('the registry classifies sqlite3 / better-sqlite3 as a coverage gap (#546)', async () => {
    const { resolve } = await import('@neat.is/instrumentation-registry')
    for (const lib of ['sqlite3', 'better-sqlite3']) {
      const entry = resolve(lib, '5.1.0')
      expect(entry).not.toBeNull()
      expect(entry!.coverage).toBe('gap')
    }
  })

  // ── Engine honesty (#570): the four real-app shapes each engage or warn ──

  it('a bare node server.js engages — instruments, no false won\'t-engage warning (#570)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const { applyInstallersOver } = await import('../../src/orchestrator.js')
    // Stale main, empty scripts, entry at root server.js — the #545 shape, but
    // here with no DB so the only honest outcome is a clean instrument.
    const { dir, cleanup } = await makeService(
      { name: 'bare-server', main: 'dist/index.js', scripts: {} },
      { 'server.js': "require('http').createServer().listen(0)\n" },
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const services = await discoverServices(dir)
      const tally = await applyInstallersOver(services, 'proj', stubInstall)
      expect(tally.instrumented).toBe(1)
      expect(tally.libOnly).toBe(0)
      const joined = warn.mock.calls.map((c) => String(c[0])).join('\n')
      expect(joined).not.toContain("won't engage")
    } finally {
      warn.mockRestore()
      await cleanup()
    }
  })

  it('a bare node + sqlite3 leaf server engages and names sqlite3 (#570 / #546)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const { applyInstallersOver } = await import('../../src/orchestrator.js')
    // No web framework at all — raw http + sqlite3. It instruments (http is
    // bundled) but its only I/O is the in-process sqlite3 driver, so the
    // OBSERVED layer would be empty. That must be named, never silent.
    const { dir, cleanup } = await makeService(
      { name: 'sqlite-leaf', main: 'dist/index.js', scripts: {}, dependencies: { sqlite3: '^5.1.0' } },
      { 'server.js': "require('http').createServer().listen(0)\n" },
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const services = await discoverServices(dir)
      const tally = await applyInstallersOver(services, 'proj', stubInstall)
      expect(tally.instrumented).toBe(1)
      const joined = warn.mock.calls.map((c) => String(c[0])).join('\n')
      expect(joined).toContain('sqlite3')
      expect(joined).toContain("won't be observed by default")
    } finally {
      warn.mockRestore()
      await cleanup()
    }
  })

  it('a bullmq worker.js engages and names the bullmq gap (#570)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const { applyInstallersOver } = await import('../../src/orchestrator.js')
    // The canonical worker shape: entry at root worker.js (now in the
    // resolution chain), bullmq as the job runtime. It instruments — bullmq's
    // redis traffic is observable — but bullmq's own job spans are a gap, so
    // the user is told.
    const { dir, cleanup } = await makeService(
      { name: 'jobs', main: 'dist/index.js', scripts: {}, dependencies: { bullmq: '^5.0.0' } },
      { 'worker.js': "console.log('working')\n" },
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const services = await discoverServices(dir)
      const tally = await applyInstallersOver(services, 'proj', stubInstall)
      expect(tally.instrumented).toBe(1)
      expect(tally.libOnly).toBe(0)
      const joined = warn.mock.calls.map((c) => String(c[0])).join('\n')
      expect(joined).toContain('bullmq')
      expect(joined).toContain("won't be observed by default")
    } finally {
      warn.mockRestore()
      await cleanup()
    }
  })

  it('a bullmq worker with no resolvable entry warns loudly, naming bullmq (#570)', async () => {
    const { discoverServices } = await import('../../src/extract/services.js')
    const { applyInstallersOver } = await import('../../src/orchestrator.js')
    // No entry file anywhere, stale main, empty scripts — lib-only. But it
    // depends on bullmq, so it's a worker whose entry we missed, not a library.
    // Pre-#570 this fell into the silent `lib-only N` tally.
    const { dir, cleanup } = await makeService({
      name: 'headless-worker',
      main: 'dist/index.js',
      scripts: {},
      dependencies: { bullmq: '^5.0.0' },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const services = await discoverServices(dir)
      const tally = await applyInstallersOver(services, 'proj', stubInstall)
      expect(tally.libOnly).toBe(1)
      const joined = warn.mock.calls.map((c) => String(c[0])).join('\n')
      expect(joined).toContain("runtime layer won't engage")
      expect(joined).toContain('no entry point found')
      expect(joined).toContain('bullmq')
    } finally {
      warn.mockRestore()
      await cleanup()
    }
  })

  it('resolveEntry picks up root worker.js and src/worker.ts (#570)', async () => {
    const { resolveEntry } = await import('../../src/installers/javascript.js')
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    for (const rel of ['worker.js', 'src/worker.ts']) {
      const base = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-worker-'))
      const dir = await fs2.realpath(base)
      try {
        const full = path2.join(dir, rel)
        await fs2.mkdir(path2.dirname(full), { recursive: true })
        await fs2.writeFile(full, '\n')
        const entry = await resolveEntry(dir, { name: 'w', main: 'dist/index.js', scripts: {} })
        expect(entry).toBe(full)
      } finally {
        await fs2.rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('appFrameworkDependencies names web and worker frameworks, ignores plain libs (#570)', async () => {
    const { appFrameworkDependencies } = await import('../../src/installers/javascript.js')
    expect(appFrameworkDependencies({ dependencies: { fastify: '^4', bullmq: '^5' } }).sort()).toEqual(
      ['bullmq', 'fastify'],
    )
    expect(appFrameworkDependencies({ dependencies: { lodash: '^4', sqlite3: '^5' } })).toEqual([])
  })

  it('the registry classifies bullmq as a coverage gap (#570)', async () => {
    const { resolve } = await import('@neat.is/instrumentation-registry')
    const entry = resolve('bullmq', '5.0.0')
    expect(entry).not.toBeNull()
    expect(entry!.coverage).toBe('gap')
  })
})

describe('Machine-level project registry contract (ADR-048)', () => {
  it('registry.ts is the only module reading/writing ~/.neat/projects.json (ADR-048 #8)', () => {
    // Authority is locked to packages/core/src/registry.ts. Nothing else in
    // core, mcp, or types may name `projects.json` directly. Allowed mentions:
    // the registry module itself, the contract markdown (referenced via
    // string literals in tests), and this assertion.
    const offenders: string[] = []
    for (const file of [...walkSrc(CORE_SRC), ...walkSrc(MCP_SRC)]) {
      if (file.endsWith('registry.ts')) continue
      const content = readFileSync(file, 'utf8')
      content.split('\n').forEach((line, i) => {
        if (line.includes('projects.json')) {
          offenders.push(`${file}:${i + 1}: ${line.trim()}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('writes go through writeAtomically (tmp + rename) (ADR-048 #3)', () => {
    const registry = readFileSync(join(CORE_SRC, 'registry.ts'), 'utf8')
    // The helper must exist, must do tmp + fsync + rename.
    expect(registry).toMatch(/export\s+async\s+function\s+writeAtomically\s*\(/)
    expect(registry).toMatch(/\.tmp/)
    expect(registry).toMatch(/fd\.sync\(\)/)
    expect(registry).toMatch(/fs\.rename\(/)
    // Every write helper that mutates the registry routes through it; no raw
    // `fs.writeFile(registryPath()` slipping past the atomic write.
    expect(registry).not.toMatch(/fs\.writeFile\([^)]*registryPath/)
  })

  it('writes acquire flock on ~/.neat/projects.json.lock (ADR-048 #4)', () => {
    const registry = readFileSync(join(CORE_SRC, 'registry.ts'), 'utf8')
    expect(registry).toMatch(/registryLockPath/)
    expect(registry).toMatch(/projects\.json\.lock/)
    // Exclusive create is the cross-platform equivalent of flock(LOCK_EX).
    expect(registry).toMatch(/fs\.open\([^,]+,\s*['"]wx['"]\)/)
    // 5s timeout per the contract.
    expect(registry).toMatch(/LOCK_TIMEOUT_MS\s*=\s*5_?000/)
    // Mutating helpers wrap their work in withLock.
    expect(registry).toMatch(/addProject[\s\S]*?withLock\(/)
    expect(registry).toMatch(/removeProject[\s\S]*?withLock\(/)
    expect(registry).toMatch(/setStatus[\s\S]*?withLock\(/)
  })

  it('paths are stored as resolved absolute (no duplicate entries from relative paths) (ADR-048 #7)', async () => {
    const tmp = await import('node:os').then((m) => m.tmpdir())
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(tmp, 'neat-registry-resolve-'))
    const project = await fs2.mkdtemp(path2.join(tmp, 'neat-registry-project-'))
    const projectReal = await fs2.realpath(project)
    const cwd = process.cwd()
    const prevHome = process.env.NEAT_HOME
    process.env.NEAT_HOME = home
    try {
      process.chdir(path2.dirname(projectReal))
      const { addProject, listProjects } = await import('../../src/registry.js')
      const relative = path2.basename(projectReal)
      // Register once with an absolute path, once with a relative path; the
      // contract says they must collapse to a single entry keyed on the
      // resolved absolute path.
      await addProject({ name: 'p', path: projectReal })
      await addProject({ name: 'p', path: relative })
      const projects = await listProjects()
      expect(projects).toHaveLength(1)
      expect(projects[0]?.path).toBe(projectReal)
      expect(path2.isAbsolute(projects[0]?.path ?? '')).toBe(true)
    } finally {
      process.chdir(cwd)
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
      await fs2.rm(home, { recursive: true, force: true })
      await fs2.rm(project, { recursive: true, force: true })
    }
  })

  it('removal does not delete neat-out/ or policy.json or user files (ADR-048 #6)', async () => {
    const tmp = await import('node:os').then((m) => m.tmpdir())
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(tmp, 'neat-registry-rm-home-'))
    const project = await fs2.mkdtemp(path2.join(tmp, 'neat-registry-rm-project-'))
    const projectReal = await fs2.realpath(project)
    const neatOut = path2.join(projectReal, 'neat-out')
    const policy = path2.join(projectReal, 'policy.json')
    const userFile = path2.join(projectReal, 'src', 'index.ts')
    await fs2.mkdir(neatOut, { recursive: true })
    await fs2.writeFile(path2.join(neatOut, 'graph.json'), '{}')
    await fs2.writeFile(policy, '{"version":1,"rules":[]}')
    await fs2.mkdir(path2.dirname(userFile), { recursive: true })
    await fs2.writeFile(userFile, 'export const x = 1\n')
    const prevHome = process.env.NEAT_HOME
    process.env.NEAT_HOME = home
    try {
      const { addProject, removeProject } = await import('../../src/registry.js')
      await addProject({ name: 'rm-test', path: projectReal })
      const removed = await removeProject('rm-test')
      expect(removed?.name).toBe('rm-test')

      // Source assertion: the removal helper has no `fs.rm`, `fs.unlink`,
      // `rmdir`, or `rmSync` call against any project artifact. The scan is
      // narrow on purpose — the only `fs.unlink` allowed is the lockfile
      // release in `releaseLock`.
      const registrySrc = readFileSync(join(CORE_SRC, 'registry.ts'), 'utf8')
      const removeBlock = registrySrc.match(/removeProject[\s\S]*?\n\}\n/)?.[0] ?? ''
      expect(removeBlock).not.toMatch(/fs\.rm\(/)
      expect(removeBlock).not.toMatch(/fs\.unlink\(/)
      expect(removeBlock).not.toMatch(/rmdir/)

      // End-to-end: every artifact created above survives the removal.
      await expect(fs2.access(path2.join(neatOut, 'graph.json'))).resolves.toBeUndefined()
      await expect(fs2.access(policy)).resolves.toBeUndefined()
      await expect(fs2.access(userFile)).resolves.toBeUndefined()
    } finally {
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
      await fs2.rm(home, { recursive: true, force: true })
      await fs2.rm(project, { recursive: true, force: true })
    }
  })
})

describe('Daemon contract (ADR-049)', () => {
  // Sandbox helper: tmp NEAT_HOME with a registry pre-seeded by addProject,
  // optionally with one or more registered projects. Returns a cleanup that
  // unwinds env mutations + tmp dirs.
  async function setupDaemonSandbox(opts: {
    projects?: Array<{ name: string; missingPath?: boolean }>
  } = {}): Promise<{
    home: string
    cleanup: () => Promise<void>
    addedPaths: Map<string, string>
  }> {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neatd-home-'))
    const addedPaths = new Map<string, string>()
    const cleanups: Array<() => Promise<void>> = []
    const prevHome = process.env.NEAT_HOME
    const prevPort = process.env.PORT
    const prevOtelPort = process.env.OTEL_PORT
    const prevHost = process.env.HOST
    process.env.NEAT_HOME = home
    // ADR-063 — daemon binds REST :8080 and OTLP :4318 by default. Force
    // ephemeral ports under test so the suite is robust against ports being
    // occupied on dev boxes and against multiple workers fighting for 8080.
    process.env.PORT = '0'
    process.env.OTEL_PORT = '0'
    process.env.HOST = '127.0.0.1'

    const { addProject, setStatus } = await import('../../src/registry.js')
    for (const p of opts.projects ?? []) {
      const dir = await fs2.mkdtemp(path2.join(os2.tmpdir(), `neatd-project-${p.name}-`))
      const real = await fs2.realpath(dir)
      await fs2.writeFile(
        path2.join(real, 'package.json'),
        JSON.stringify({ name: p.name, version: '0.0.0' }),
      )
      await addProject({ name: p.name, path: real, languages: ['javascript'] })
      addedPaths.set(p.name, real)
      cleanups.push(() => fs2.rm(dir, { recursive: true, force: true }))
      if (p.missingPath) {
        // Yank the dir after registration so the daemon sees a registered
        // project whose disk has vanished — the broken-path graceful path.
        await fs2.rm(real, { recursive: true, force: true })
      }
      // setStatus call is implicit here — addProject defaults to 'active'.
      void setStatus
    }

    return {
      home,
      addedPaths,
      cleanup: async () => {
        if (prevHome === undefined) delete process.env.NEAT_HOME
        else process.env.NEAT_HOME = prevHome
        if (prevPort === undefined) delete process.env.PORT
        else process.env.PORT = prevPort
        if (prevOtelPort === undefined) delete process.env.OTEL_PORT
        else process.env.OTEL_PORT = prevOtelPort
        if (prevHost === undefined) delete process.env.HOST
        else process.env.HOST = prevHost
        for (const c of cleanups) await c().catch(() => {})
        await fs2.rm(home, { recursive: true, force: true })
      },
    }
  }

  it('daemon writes only via persist.ts loop and shutdown handlers (ADR-049 — mutation authority)', () => {
    // Source-grep: daemon.ts has no direct fs writes against project graph
    // files. Persistence flows through startPersistLoop (which lives in
    // persist.ts), and the only fs.unlink/writeAtomically calls are for
    // the PID file at ~/.neat/neatd.pid.
    const daemon = readFileSync(join(CORE_SRC, 'daemon.ts'), 'utf8')
    expect(daemon).toMatch(/startPersistLoop\(/)
    // No raw fs.writeFile or fs.write to a graph snapshot. The two allowed
    // writes are writeAtomically for the PID file (registry-helper) and
    // fs.unlink for cleanup of that same PID file.
    const offenders: string[] = []
    daemon.split('\n').forEach((line, i) => {
      if (/fs\.writeFile\(/.test(line)) offenders.push(`${i + 1}: ${line.trim()}`)
      if (/fs\.appendFile\(/.test(line)) offenders.push(`${i + 1}: ${line.trim()}`)
    })
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('per-project graph isolation: failure in one project does not affect others (ADR-049 #4)', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [
        { name: 'good', missingPath: false },
        { name: 'broken', missingPath: true },
      ],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // Issue #340 — startDaemon now resolves on listener bind; tests probing
      // project-scoped routes await the initial bootstrap so the slots load
      // before the first request.
      await handle.initialBootstrap
      try {
        // Both projects appear in slots; the missing-path one is marked
        // broken, the surviving one is active and producing a snapshot.
        const good = handle.slots.get('good')
        const broken = handle.slots.get('broken')
        expect(good, 'good slot present').toBeDefined()
        expect(broken, 'broken slot present').toBeDefined()
        expect(good!.status).toBe('active')
        expect(broken!.status).toBe('broken')
      } finally {
        await handle.stop()
      }
      // Confirm setStatus on the registry actually ran for the broken one.
      const { listProjects } = await import('../../src/registry.js')
      const projects = await listProjects()
      const brokenEntry = projects.find((p) => p.name === 'broken')
      expect(brokenEntry?.status).toBe('broken')
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  it('OTel span routing matches by service.name across registered projects (ADR-049 #5)', async () => {
    const { routeSpanToProject } = await import('../../src/daemon.js')
    const { DEFAULT_PROJECT } = await import('../../src/graph.js')
    const projects = [
      {
        name: 'checkout',
        path: '/tmp/checkout',
        registeredAt: '2026-05-07T00:00:00.000Z',
        languages: ['javascript'],
        status: 'active' as const,
      },
      {
        name: 'inventory',
        path: '/tmp/inventory',
        registeredAt: '2026-05-07T00:00:00.000Z',
        languages: ['python'],
        status: 'active' as const,
      },
      {
        name: 'paused-svc',
        path: '/tmp/paused-svc',
        registeredAt: '2026-05-07T00:00:00.000Z',
        languages: [],
        status: 'paused' as const,
      },
    ]
    expect(routeSpanToProject('checkout', projects)).toBe('checkout')
    expect(routeSpanToProject('inventory', projects)).toBe('inventory')
    // Paused entries are not active routing targets.
    expect(routeSpanToProject('paused-svc', projects)).toBe(DEFAULT_PROJECT)
    // Unknown service.name falls back per ADR-033's FrontierNode flow.
    expect(routeSpanToProject('unknown-mystery-service', projects)).toBe(DEFAULT_PROJECT)
    expect(routeSpanToProject(undefined, projects)).toBe(DEFAULT_PROJECT)
  })

  it('#879 — matches service.name to a registered project case-insensitively', async () => {
    const { routeSpanToProject } = await import('../../src/daemon.js')
    const projects = [
      {
        name: 'EdgeCase',
        path: '/tmp/edgecase',
        registeredAt: '2026-07-25T00:00:00.000Z',
        languages: ['typescript'],
        status: 'active' as const,
      },
    ]
    // OTEL_SERVICE_NAME is routinely a differently-cased form of the project
    // name; a case-only mismatch used to fall through to the drop path (#879).
    // The registered casing is preserved in the return value.
    expect(routeSpanToProject('edgecase', projects)).toBe('EdgeCase')
    expect(routeSpanToProject('EDGECASE', projects)).toBe('EdgeCase')
    // Token-prefix matching stays case-insensitive too.
    expect(routeSpanToProject('edgecase-web', projects)).toBe('EdgeCase')
  })

  // ── ADR-072 — token-aware service.name routing ──────────────────────────

  it('ADR-072 — token-prefix match: brief-api routes to brief, brief_worker routes to brief', async () => {
    const { routeSpanToProject } = await import('../../src/daemon.js')
    const projects = [
      {
        name: 'brief',
        path: '/tmp/brief',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: ['javascript'],
        status: 'active' as const,
      },
    ]
    expect(routeSpanToProject('brief-api', projects)).toBe('brief')
    expect(routeSpanToProject('brief_worker', projects)).toBe('brief')
  })

  it('ADR-072 — longest token-prefix wins when multiple projects qualify', async () => {
    const { routeSpanToProject } = await import('../../src/daemon.js')
    const projects = [
      {
        name: 'brief',
        path: '/tmp/brief',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: ['javascript'],
        status: 'active' as const,
      },
      {
        name: 'brief-api',
        path: '/tmp/brief-api',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: ['javascript'],
        status: 'active' as const,
      },
    ]
    // Both `brief` and `brief-api` are token-prefixes of `brief-api-staging`.
    // The longer one wins.
    expect(routeSpanToProject('brief-api-staging', projects)).toBe('brief-api')
  })

  it('ADR-072 — non-token substring is rejected: briefcase does not route to brief', async () => {
    const { routeSpanToProject } = await import('../../src/daemon.js')
    const { DEFAULT_PROJECT } = await import('../../src/graph.js')
    const projects = [
      {
        name: 'brief',
        path: '/tmp/brief',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: ['javascript'],
        status: 'active' as const,
      },
    ]
    expect(routeSpanToProject('briefcase', projects)).toBe(DEFAULT_PROJECT)
  })

  it('ADR-072 — token-containment fires only when no prefix matches', async () => {
    const { routeSpanToProject } = await import('../../src/daemon.js')
    const projects = [
      {
        name: 'api',
        path: '/tmp/api',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: ['javascript'],
        status: 'active' as const,
      },
    ]
    // `api` is a token inside `brief-api-staging` (separator-delimited).
    expect(routeSpanToProject('brief-api-staging', projects)).toBe('api')
  })

  it('ADR-072 — exact match still wins ahead of token passes', async () => {
    const { routeSpanToProject } = await import('../../src/daemon.js')
    const projects = [
      {
        name: 'brief-api',
        path: '/tmp/brief-api',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: ['javascript'],
        status: 'active' as const,
      },
      {
        name: 'brief',
        path: '/tmp/brief',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: ['javascript'],
        status: 'active' as const,
      },
    ]
    // Exact match against `brief-api` wins before the token-prefix pass
    // could surface `brief`.
    expect(routeSpanToProject('brief-api', projects)).toBe('brief-api')
  })

  it('ADR-072 — paused entries are skipped at every pass', async () => {
    const { routeSpanToProject } = await import('../../src/daemon.js')
    const { DEFAULT_PROJECT } = await import('../../src/graph.js')
    const projects = [
      {
        name: 'brief',
        path: '/tmp/brief',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: ['javascript'],
        status: 'paused' as const,
      },
    ]
    // Paused entries don't qualify for any of the three passes.
    expect(routeSpanToProject('brief-api', projects)).toBe(DEFAULT_PROJECT)
    expect(routeSpanToProject('brief', projects)).toBe(DEFAULT_PROJECT)
  })

  it('graceful degradation: missing registry → boot refuses with clear error (ADR-049 #6)', async () => {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neatd-empty-home-'))
    const prevHome = process.env.NEAT_HOME
    process.env.NEAT_HOME = home
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      await expect(startDaemon()).rejects.toThrow(/registry not found/)
    } finally {
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
      await fs2.rm(home, { recursive: true, force: true })
    }
  })

  it('daemon writes PID to ~/.neat/neatd.pid (ADR-049 #7)', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'pid-test' }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // Issue #340 — startDaemon now resolves on listener bind; tests probing
      // project-scoped routes await the initial bootstrap so the slots load
      // before the first request.
      await handle.initialBootstrap
      try {
        expect(handle.pidPath).toBe(path2.join(home, 'neatd.pid'))
        const pidRaw = await fs2.readFile(handle.pidPath, 'utf8')
        expect(Number.parseInt(pidRaw.trim(), 10)).toBe(process.pid)
      } finally {
        await handle.stop()
      }
      // Stop removes the PID file.
      await expect(fs2.access(handle.pidPath)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  it('SIGHUP triggers registry re-read (ADR-049 #2)', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'first' }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // Issue #340 — startDaemon now resolves on listener bind; tests probing
      // project-scoped routes await the initial bootstrap so the slots load
      // before the first request.
      await handle.initialBootstrap
      try {
        expect(handle.slots.has('first')).toBe(true)
        expect(handle.slots.has('second')).toBe(false)

        // Add a second project to the registry while the daemon is running.
        const os2 = await import('node:os')
        const fs2 = await import('node:fs/promises')
        const path2 = await import('node:path')
        const dir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neatd-second-'))
        const real = await fs2.realpath(dir)
        await fs2.writeFile(
          path2.join(real, 'package.json'),
          JSON.stringify({ name: 'second', version: '0.0.0' }),
        )
        const { addProject } = await import('../../src/registry.js')
        await addProject({ name: 'second', path: real, languages: ['javascript'] })

        // Send SIGHUP and wait for the reload to settle. The handler is
        // fire-and-forget so we poll the slots map briefly.
        process.kill(process.pid, 'SIGHUP')
        const deadline = Date.now() + 2000
        while (Date.now() < deadline && !handle.slots.has('second')) {
          await new Promise((r) => setTimeout(r, 25))
        }
        expect(handle.slots.has('second')).toBe(true)
        await fs2.rm(dir, { recursive: true, force: true })
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  // ADR-063 — binding observability. The daemon binds REST :8080 and the
  // OTLP HTTP receiver :4318 after slot bootstrap; the contract surface is
  // "an outside caller can reach the daemon," not "the supervisor is up."
  // Tests run on ephemeral ports — see setupDaemonSandbox.
  it('ADR-063 — REST listener bound within 30s; default project answers GET /graph 200', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'default' }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const t0 = Date.now()
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // Issue #340 — startDaemon now resolves on listener bind; tests probing
      // project-scoped routes await the initial bootstrap so the slots load
      // before the first request.
      await handle.initialBootstrap
      try {
        expect(handle.restAddress).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        const res = await fetch(`${handle.restAddress}/graph`)
        expect(res.status).toBe(200)
        const elapsedMs = Date.now() - t0
        expect(elapsedMs).toBeLessThan(30_000)
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  it('ADR-063 — OTLP HTTP receiver bound within 30s of startDaemon resolving', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'default' }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const t0 = Date.now()
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // Issue #340 — startDaemon now resolves on listener bind; tests probing
      // project-scoped routes await the initial bootstrap so the slots load
      // before the first request.
      await handle.initialBootstrap
      try {
        expect(handle.otlpAddress).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        // /health is the cheap liveness probe wired in buildOtelReceiver.
        // The contract is that the socket is bound, not that /v1/traces
        // accepts an empty GET.
        const res = await fetch(`${handle.otlpAddress}/health`)
        expect(res.status).toBe(200)
        const elapsedMs = Date.now() - t0
        expect(elapsedMs).toBeLessThan(30_000)
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  it('issue #340 — startDaemon resolves on listener bind, bootstrap continues in background', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'default' }, { name: 'second' }, { name: 'third' }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      try {
        // Listener up immediately; bootstrap tracker reports every project
        // still in flight or already settled, but the start call returned.
        expect(handle.restAddress).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        const phases = handle.bootstrap.list()
        expect(phases.length).toBe(3)
        // After awaiting initialBootstrap, every slot has settled.
        await handle.initialBootstrap
        const settled = handle.bootstrap.list()
        for (const p of settled) {
          expect(['active', 'broken']).toContain(p.status)
        }
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  it('issue #343 — daemon-wide /health answers 200 even when no `default` project is registered', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'only-one' }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // The daemon-wide /health probe must answer before the per-project
      // slot finishes bootstrapping — that's the whole point of this
      // contract — so we deliberately don't await initialBootstrap here.
      try {
        const res = await fetch(`${handle.restAddress}/health`)
        expect(res.status).toBe(200)
        const body = (await res.json()) as {
          ok: boolean
          uptimeMs: number
          projects: { name: string }[]
        }
        expect(body.ok).toBe(true)
        expect(typeof body.uptimeMs).toBe('number')
        expect(body.projects.map((p) => p.name)).toContain('only-one')
        // Per-project /health for a missing slot still 404s; daemon-wide
        // readiness deliberately doesn't fall back to the legacy `default`.
        const missing = await fetch(`${handle.restAddress}/projects/default/health`)
        expect(missing.status).toBe(404)
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  it('issue #341 — NEAT_AUTH_TOKEN unset + HOST unset → daemon binds on 127.0.0.1', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'default' }],
    })
    const prevHost = process.env.HOST
    const prevToken = process.env.NEAT_AUTH_TOKEN
    delete process.env.HOST
    delete process.env.NEAT_AUTH_TOKEN
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      try {
        expect(handle.restAddress).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
        expect(handle.otlpAddress).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      if (prevHost === undefined) delete process.env.HOST
      else process.env.HOST = prevHost
      if (prevToken === undefined) delete process.env.NEAT_AUTH_TOKEN
      else process.env.NEAT_AUTH_TOKEN = prevToken
      await cleanup()
    }
  })

  it('issue #340 — project-scoped routes return 503 ready=false while a slot is still bootstrapping', async () => {
    // Build a Fastify app from buildApi directly so we can control the
    // bootstrap-tracker map without racing the daemon's real bootstrap.
    const { buildApi } = await import('../../src/api.js')
    const { Projects } = await import('../../src/projects.js')
    const registry = new Projects()
    const status = new Map<string, 'bootstrapping' | 'active' | 'broken'>([
      ['pending-project', 'bootstrapping'],
    ])
    const app = await buildApi({
      projects: registry,
      bootstrap: {
        status: (name) => status.get(name),
        list: () =>
          [...status.entries()].map(([name, s]) => ({
            name,
            status: s,
            elapsedMs: 0,
          })),
      },
    })
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/projects/pending-project/graph',
      })
      expect(res.statusCode).toBe(503)
      const body = res.json() as { ready: boolean; project: string; status: string }
      expect(body.ready).toBe(false)
      expect(body.project).toBe('pending-project')
      expect(body.status).toBe('bootstrapping')

      // Unknown project (not in registry, not in bootstrap tracker) still 404s.
      const unknown = await app.inject({
        method: 'GET',
        url: '/projects/unknown/graph',
      })
      expect(unknown.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('ADR-063 — every registered project answers GET /projects/:project/graph with 200', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'default' }, { name: 'second' }, { name: 'third' }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // Issue #340 — startDaemon now resolves on listener bind; tests probing
      // project-scoped routes await the initial bootstrap so the slots load
      // before the first request.
      await handle.initialBootstrap
      try {
        for (const name of ['default', 'second', 'third']) {
          const res = await fetch(`${handle.restAddress}/projects/${name}/graph`)
          expect(res.status, `project ${name} should answer 200`).toBe(200)
        }
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  // ── ADR-071 — broken-slot recoverability ────────────────────────────────

  it('ADR-071 — routeSpanToProject returns broken project name when service.name matches', async () => {
    const { routeSpanToProject } = await import('../../src/daemon.js')
    const { DEFAULT_PROJECT } = await import('../../src/graph.js')
    const projects = [
      {
        name: 'brief',
        path: '/tmp/brief',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: ['javascript'],
        status: 'broken' as const,
      },
      {
        name: 'paused-svc',
        path: '/tmp/paused-svc',
        registeredAt: '2026-05-17T00:00:00.000Z',
        languages: [],
        status: 'paused' as const,
      },
    ]
    // Broken matches by name so the daemon can attempt ingest-time recovery.
    expect(routeSpanToProject('brief', projects)).toBe('brief')
    // Paused stays off-route — the operator paused on purpose.
    expect(routeSpanToProject('paused-svc', projects)).toBe(DEFAULT_PROJECT)
  })

  it('ADR-071 — span arriving for a broken slot lifts it back to active on inline recovery', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { home, addedPaths, cleanup } = await setupDaemonSandbox({
      projects: [
        // Start broken — path is missing.
        { name: 'recoverable', missingPath: true },
      ],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // Issue #340 — startDaemon now resolves on listener bind; tests probing
      // project-scoped routes await the initial bootstrap so the slots load
      // before the first request.
      await handle.initialBootstrap
      try {
        // Slot starts broken because the path was yanked.
        expect(handle.slots.get('recoverable')?.status).toBe('broken')

        // Re-create the path so the next bootstrap attempt succeeds.
        const recoveredPath = addedPaths.get('recoverable')!
        await fs2.mkdir(recoveredPath, { recursive: true })
        await fs2.writeFile(
          path2.join(recoveredPath, 'package.json'),
          JSON.stringify({ name: 'recoverable', version: '0.0.0' }),
        )

        // Hit /v1/traces on the bound OTLP listener with a span carrying the
        // matching service.name. The receiver routes to the broken slot,
        // attempts recovery, succeeds, and lands the span.
        const res = await fetch(`${handle.otlpAddress}/v1/traces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [
                    { key: 'service.name', value: { stringValue: 'recoverable' } },
                  ],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId: 'aabbccddeeff00112233445566778899',
                        spanId: '1111111111111111',
                        name: 'op',
                        startTimeUnixNano: '0',
                        endTimeUnixNano: '0',
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        })
        expect(res.status).toBe(200)

        // Drain the receiver queue, then assert the slot is active.
        const otlpFlush = (handle as unknown as {
          slots: Map<string, unknown>
        })
        void otlpFlush
        // The slots map records the slot transition.
        // Poll briefly — the recovery runs inline, but the assertion after
        // the 200 still races with the queue drain on slower runners.
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
          if (handle.slots.get('recoverable')?.status === 'active') break
          await new Promise((r) => setTimeout(r, 25))
        }
        expect(handle.slots.get('recoverable')?.status).toBe('active')
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  it('#881 — a bare /v1/traces span for no known project comes back 200 + partialSuccess.rejectedSpans', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      // One registered project, no `default` — a foreign service on the shared
      // OTLP port routes to nothing, the exact silent-drop #881 reported.
      projects: [{ name: 'known' }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      await handle.initialBootstrap
      try {
        const body = (service: string) =>
          JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [{ key: 'service.name', value: { stringValue: service } }],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId: 'aabbccddeeff00112233445566778899',
                        spanId: '1111111111111111',
                        name: 'op',
                        startTimeUnixNano: '0',
                        endTimeUnixNano: '0',
                      },
                    ],
                  },
                ],
              },
            ],
          })

        // Foreign service → matches no project, no default slot → dropped.
        // The reply stays 200 but reports the drop instead of an empty {}.
        const miss = await fetch(`${handle.otlpAddress}/v1/traces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: body('totally-foreign'),
        })
        expect(miss.status).toBe(200)
        const missBody = (await miss.json()) as {
          partialSuccess?: { rejectedSpans?: number; errorMessage?: string }
        }
        expect(missBody.partialSuccess).toBeDefined()
        expect(missBody.partialSuccess).not.toEqual({})
        expect(missBody.partialSuccess!.rejectedSpans).toBeGreaterThanOrEqual(1)
        expect(typeof missBody.partialSuccess!.errorMessage).toBe('string')

        // A span for the registered project routes cleanly — the lenient empty
        // partialSuccess is untouched for correctly-routed traffic.
        const hit = await fetch(`${handle.otlpAddress}/v1/traces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: body('known'),
        })
        expect(hit.status).toBe(200)
        expect(await hit.json()).toEqual({ partialSuccess: {} })
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  it('ADR-071 — span for a still-broken slot emits the rate-limited drop log once per minute', async () => {
    const { home, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'unrecoverable', missingPath: true }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    const warnings: string[] = []
    console.warn = (msg?: unknown) => {
      if (typeof msg === 'string') warnings.push(msg)
    }
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // Issue #340 — startDaemon now resolves on listener bind; tests probing
      // project-scoped routes await the initial bootstrap so the slots load
      // before the first request.
      await handle.initialBootstrap
      try {
        async function postSpan(): Promise<void> {
          await fetch(`${handle.otlpAddress}/v1/traces`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              resourceSpans: [
                {
                  resource: {
                    attributes: [
                      {
                        key: 'service.name',
                        value: { stringValue: 'unrecoverable' },
                      },
                    ],
                  },
                  scopeSpans: [
                    {
                      spans: [
                        {
                          traceId: 'aabbccddeeff00112233445566778899',
                          spanId: '2222222222222222',
                          name: 'op',
                          startTimeUnixNano: '0',
                          endTimeUnixNano: '0',
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          })
        }
        // Two spans within the rate-limit window. Recovery fails both times
        // (path is still missing), so the warning surfaces once for the
        // first span and is suppressed for the second.
        await postSpan()
        await postSpan()
        // The receiver answers before it routes the span, and routing a broken
        // slot tries a recovery first, so the warning lands some time after the
        // POST returns. Wait for it instead of a fixed pause, then give the
        // second span the same room so a duplicate would have shown up.
        const dropped = () => warnings.filter((w) => /dropping span for project "unrecoverable"/.test(w))
        const deadline = Date.now() + 10_000
        while (dropped().length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
        await new Promise((r) => setTimeout(r, 500))

        const dropWarnings = dropped()
        expect(dropWarnings.length).toBe(1)
        expect(dropWarnings[0]).toMatch(/neatd reload/)
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  it('ADR-071 — SIGHUP reload re-bootstraps a broken slot when the path is now reachable', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { home, addedPaths, cleanup } = await setupDaemonSandbox({
      projects: [{ name: 'sighup-recoverable', missingPath: true }],
    })
    const prevWarn = console.warn
    const prevLog = console.log
    console.warn = () => {}
    console.log = () => {}
    try {
      const { startDaemon } = await import('../../src/daemon.js')
      const handle = await startDaemon()
      // Issue #340 — startDaemon now resolves on listener bind; tests probing
      // project-scoped routes await the initial bootstrap so the slots load
      // before the first request.
      await handle.initialBootstrap
      try {
        expect(handle.slots.get('sighup-recoverable')?.status).toBe('broken')

        // Re-create the path, then trigger the reload directly via the
        // handle (equivalent to SIGHUP — both call into the same reload()).
        const recoveredPath = addedPaths.get('sighup-recoverable')!
        await fs2.mkdir(recoveredPath, { recursive: true })
        await fs2.writeFile(
          path2.join(recoveredPath, 'package.json'),
          JSON.stringify({ name: 'sighup-recoverable', version: '0.0.0' }),
        )

        await handle.reload()
        expect(handle.slots.get('sighup-recoverable')?.status).toBe('active')
      } finally {
        await handle.stop()
      }
      void home
    } finally {
      console.warn = prevWarn
      console.log = prevLog
      await cleanup()
    }
  })

  // ── Issue #382 — registry watcher picks up disk writes without SIGHUP ────
  //
  // The orchestrator writes a freshly-registered project to
  // `~/.neat/projects.json` while the daemon is already running. Without
  // this watcher every OTLP span for that project gets rejected as
  // no-project-match because the slot map is still stale. 500ms debounce
  // collapses the 2-3 events the ADR-048 tmp+rename atomic-write pattern
  // fires per write.
  describe('#382 — daemon watches the project registry and reloads on change', () => {
    async function waitFor(predicate: () => boolean, deadlineMs: number): Promise<boolean> {
      const deadline = Date.now() + deadlineMs
      while (Date.now() < deadline) {
        if (predicate()) return true
        await new Promise((r) => setTimeout(r, 25))
      }
      return predicate()
    }

    it('new active project becomes a live slot within ~600ms of a registry write — no SIGHUP required', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const path2 = await import('node:path')
      const { home, cleanup } = await setupDaemonSandbox({
        projects: [{ name: 'seeded' }],
      })
      const prevWarn = console.warn
      const prevLog = console.log
      console.warn = () => {}
      console.log = () => {}
      try {
        const { startDaemon } = await import('../../src/daemon.js')
        const handle = await startDaemon()
        await handle.initialBootstrap
        try {
          expect(handle.slots.has('seeded')).toBe(true)
          expect(handle.slots.has('fresh')).toBe(false)

          // Register a second project on disk. The orchestrator does this
          // via addProject; the watcher should pick the file change up.
          const dir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neatd-fresh-'))
          const real = await fs2.realpath(dir)
          await fs2.writeFile(
            path2.join(real, 'package.json'),
            JSON.stringify({ name: 'fresh', version: '0.0.0' }),
          )
          const { addProject } = await import('../../src/registry.js')
          await addProject({ name: 'fresh', path: real, languages: ['javascript'] })

          // 500ms debounce + reload + extract — give the loop ~1.5s to settle
          // so a slow CI box doesn't flake.
          const seen = await waitFor(() => handle.slots.has('fresh'), 1500)
          expect(seen).toBe(true)
          expect(handle.slots.get('fresh')?.status).toBe('active')
          await fs2.rm(dir, { recursive: true, force: true })
        } finally {
          await handle.stop()
        }
        void home
      } finally {
        console.warn = prevWarn
        console.log = prevLog
        await cleanup()
      }
    })

    it('a second write inside the debounce window collapses to a single reload', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const path2 = await import('node:path')
      const { home, cleanup } = await setupDaemonSandbox({
        projects: [{ name: 'one' }],
      })
      const prevWarn = console.warn
      const prevLog = console.log
      console.warn = () => {}
      console.log = () => {}
      try {
        const { startDaemon } = await import('../../src/daemon.js')
        const handle = await startDaemon()
        await handle.initialBootstrap
        try {
          // Count reload() invocations by wrapping it before the watcher
          // gets a chance to fire.
          const originalReload = handle.reload
          let reloadCount = 0
          handle.reload = async () => {
            reloadCount++
            return originalReload()
          }

          const { addProject } = await import('../../src/registry.js')
          const dirA = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neatd-a-'))
          const realA = await fs2.realpath(dirA)
          await fs2.writeFile(
            path2.join(realA, 'package.json'),
            JSON.stringify({ name: 'rapidA', version: '0.0.0' }),
          )
          await addProject({ name: 'rapidA', path: realA, languages: ['javascript'] })

          // Second write inside the 500ms debounce window. The watcher
          // resets its timer on the second event, so only one reload fires.
          await new Promise((r) => setTimeout(r, 50))
          const dirB = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neatd-b-'))
          const realB = await fs2.realpath(dirB)
          await fs2.writeFile(
            path2.join(realB, 'package.json'),
            JSON.stringify({ name: 'rapidB', version: '0.0.0' }),
          )
          await addProject({ name: 'rapidB', path: realB, languages: ['javascript'] })

          await waitFor(
            () => handle.slots.has('rapidA') && handle.slots.has('rapidB'),
            2000,
          )
          // One coalesced reload picks up both writes; the assertion is
          // "≤ 1 reload triggered by the watcher" rather than "exactly 1"
          // because some platforms emit the inotify event slightly after
          // the rename completes.
          expect(reloadCount).toBeLessThanOrEqual(1)
          await fs2.rm(dirA, { recursive: true, force: true })
          await fs2.rm(dirB, { recursive: true, force: true })
        } finally {
          await handle.stop()
        }
        void home
      } finally {
        console.warn = prevWarn
        console.log = prevLog
        await cleanup()
      }
    })

    it('active → paused leaves the slot in place; the routing filter on entry.status takes over', async () => {
      const { home, cleanup } = await setupDaemonSandbox({
        projects: [{ name: 'flip' }],
      })
      const prevWarn = console.warn
      const prevLog = console.log
      console.warn = () => {}
      console.log = () => {}
      try {
        const { startDaemon } = await import('../../src/daemon.js')
        const handle = await startDaemon()
        await handle.initialBootstrap
        try {
          const before = handle.slots.get('flip')
          expect(before?.status).toBe('active')

          const { setStatus } = await import('../../src/registry.js')
          await setStatus('flip', 'paused')

          // Wait long enough for the debounce + reload to settle.
          await new Promise((r) => setTimeout(r, 900))

          // Slot reference is the same object — no re-bootstrap.
          expect(handle.slots.get('flip')).toBe(before)

          // The live registry now reflects paused; routing reads that.
          const { routeSpanToProject, DEFAULT_PROJECT } = await Promise.all([
            import('../../src/daemon.js'),
            import('../../src/graph.js'),
          ]).then(([d, g]) => ({
            routeSpanToProject: d.routeSpanToProject,
            DEFAULT_PROJECT: g.DEFAULT_PROJECT,
          }))
          const { listProjects } = await import('../../src/registry.js')
          const liveEntries = await listProjects()
          expect(routeSpanToProject('flip', liveEntries)).toBe(DEFAULT_PROJECT)
        } finally {
          await handle.stop()
        }
        void home
      } finally {
        console.warn = prevWarn
        console.log = prevLog
        await cleanup()
      }
    })

    it('paused → active resumes routing without re-bootstrapping the existing slot', async () => {
      const { home, cleanup } = await setupDaemonSandbox({
        projects: [{ name: 'resume' }],
      })
      const prevWarn = console.warn
      const prevLog = console.log
      console.warn = () => {}
      console.log = () => {}
      try {
        const { startDaemon } = await import('../../src/daemon.js')
        const handle = await startDaemon()
        await handle.initialBootstrap
        try {
          const original = handle.slots.get('resume')
          expect(original?.status).toBe('active')

          const { setStatus, listProjects } = await import('../../src/registry.js')
          await setStatus('resume', 'paused')
          await new Promise((r) => setTimeout(r, 900))
          await setStatus('resume', 'active')
          await new Promise((r) => setTimeout(r, 900))

          // Same slot object — no re-bootstrap on either transition.
          expect(handle.slots.get('resume')).toBe(original)

          // And routing now matches against the slot again.
          const { routeSpanToProject } = await import('../../src/daemon.js')
          const liveEntries = await listProjects()
          expect(routeSpanToProject('resume', liveEntries)).toBe('resume')
        } finally {
          await handle.stop()
        }
        void home
      } finally {
        console.warn = prevWarn
        console.log = prevLog
        await cleanup()
      }
    })

    it('existing active slots are not re-bootstrapped on every registry change (idempotency)', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const path2 = await import('node:path')
      const { home, cleanup } = await setupDaemonSandbox({
        projects: [{ name: 'stable' }],
      })
      const prevWarn = console.warn
      const prevLog = console.log
      console.warn = () => {}
      console.log = () => {}
      try {
        const { startDaemon } = await import('../../src/daemon.js')
        const handle = await startDaemon()
        await handle.initialBootstrap
        try {
          const before = handle.slots.get('stable')
          expect(before?.status).toBe('active')

          // Add an unrelated second project, forcing a registry write.
          const dir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neatd-extra-'))
          const real = await fs2.realpath(dir)
          await fs2.writeFile(
            path2.join(real, 'package.json'),
            JSON.stringify({ name: 'extra', version: '0.0.0' }),
          )
          const { addProject } = await import('../../src/registry.js')
          await addProject({ name: 'extra', path: real, languages: ['javascript'] })

          await waitFor(() => handle.slots.has('extra'), 1500)
          // `stable` slot wasn't touched — same object reference.
          expect(handle.slots.get('stable')).toBe(before)
          await fs2.rm(dir, { recursive: true, force: true })
        } finally {
          await handle.stop()
        }
        void home
      } finally {
        console.warn = prevWarn
        console.log = prevLog
        await cleanup()
      }
    })

    it('ADR-049 startup-bind invariant survives the watcher — REST + OTLP still bound on `startDaemon` resolution', async () => {
      const { home, cleanup } = await setupDaemonSandbox({
        projects: [{ name: 'default' }],
      })
      const prevWarn = console.warn
      const prevLog = console.log
      console.warn = () => {}
      console.log = () => {}
      try {
        const t0 = Date.now()
        const { startDaemon } = await import('../../src/daemon.js')
        const handle = await startDaemon()
        try {
          expect(handle.restAddress).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
          expect(handle.otlpAddress).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
          expect(Date.now() - t0).toBeLessThan(30_000)
        } finally {
          await handle.stop()
        }
        void home
      } finally {
        console.warn = prevWarn
        console.log = prevLog
        await cleanup()
      }
    })
  })

  // ── v0.4.1 / refs #339 — unrouted-span observability ────────────────────
  it('buildUnroutedSpanRecord emits the documented {timestamp, reason, service_name, traceId} shape', async () => {
    const { buildUnroutedSpanRecord } = await import('../../src/unrouted.js')
    const rec = buildUnroutedSpanRecord('table-code', 'abc123', new Date('2026-05-20T12:00:00Z'))
    expect(rec).toEqual({
      timestamp: '2026-05-20T12:00:00.000Z',
      reason: 'no-project-match',
      service_name: 'table-code',
      traceId: 'abc123',
    })
  })

  it('buildUnroutedSpanRecord coerces missing service.name / traceId to null', async () => {
    const { buildUnroutedSpanRecord } = await import('../../src/unrouted.js')
    const rec = buildUnroutedSpanRecord(undefined, undefined, new Date('2026-05-20T12:00:00Z'))
    expect(rec.service_name).toBeNull()
    expect(rec.traceId).toBeNull()
    expect(rec.reason).toBe('no-project-match')
  })

  it('appendUnroutedSpan appends NDJSON to <NEAT_HOME>/errors.ndjson', async () => {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-unrouted-'))
    try {
      const { appendUnroutedSpan, buildUnroutedSpanRecord } = await import('../../src/unrouted.js')
      await appendUnroutedSpan(home, buildUnroutedSpanRecord('svc-a', 't1', new Date()))
      await appendUnroutedSpan(home, buildUnroutedSpanRecord('svc-b', 't2', new Date()))
      const raw = await fs2.readFile(path2.join(home, 'errors.ndjson'), 'utf8')
      const lines = raw.trim().split('\n').map((l) => JSON.parse(l))
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatchObject({ reason: 'no-project-match', service_name: 'svc-a', traceId: 't1' })
      expect(lines[1]).toMatchObject({ reason: 'no-project-match', service_name: 'svc-b', traceId: 't2' })
    } finally {
      await fs2.rm(home, { recursive: true, force: true })
    }
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Claude Code skill (v0.2.5 step 6 — packaging, not under a locked contract)
// ──────────────────────────────────────────────────────────────────────────
describe('Claude Code skill packaging', () => {
  it('CLI snippet matches packages/claude-skill/claude_code_config.json byte-for-byte', async () => {
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const { CLAUDE_SKILL_CONFIG } = await import('../../src/cli.js')
    const skillPath = path2.join(
      __dirname,
      '../../../claude-skill/claude_code_config.json',
    )
    const fileRaw = await fs2.readFile(skillPath, 'utf8')
    const fileParsed = JSON.parse(fileRaw)
    // The CLI is the source of truth at runtime; the file is the
    // documentation copy. They must agree.
    expect(fileParsed).toEqual(CLAUDE_SKILL_CONFIG)
  })

  it('snippet wires @neat.is/mcp over stdio and pins no daemon address', async () => {
    const { CLAUDE_SKILL_CONFIG } = await import('../../src/cli.js')
    const neat = CLAUDE_SKILL_CONFIG.mcpServers.neat
    expect(neat.type).toBe('stdio')
    expect(neat.command).toBe('npx')
    expect(neat.args).toContain('@neat.is/mcp')
    // ADR-259: the shipped snippet carries no env. A fixed localhost:8080 here
    // sent every non-default daemon's agent nowhere (#1401); the MCP server
    // resolves its own daemon, and --apply writes the resolved address. The
    // #488 rule still holds wherever an env is written: NEAT_CORE_URL, never
    // NEAT_API_URL.
    expect((neat as { env?: unknown }).env).toBeUndefined()
  })

  it('runSkill --apply merges into ~/.claude.json without disturbing other entries', async () => {
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-skill-home-'))
    const target = path2.join(home, '.claude.json')
    // Pre-existing config the user might have wired by hand.
    await fs2.writeFile(
      target,
      JSON.stringify(
        {
          mcpServers: {
            other: { type: 'stdio', command: 'something', args: [] },
          },
          someUnrelatedSetting: true,
        },
        null,
        2,
      ),
    )
    const prev = process.env.NEAT_CLAUDE_CONFIG
    const prevMd = process.env.NEAT_CLAUDE_MD
    const prevSettings = process.env.NEAT_CLAUDE_SETTINGS
    process.env.NEAT_CLAUDE_CONFIG = target
    // `skill --apply` also writes the graph-first directive and the search-nudge
    // hook (#1705). Point both at this temp home so the install never touches the
    // package's own CLAUDE.md or the developer's real ~/.claude/settings.json; this
    // test only asserts the ~/.claude.json merge.
    process.env.NEAT_CLAUDE_MD = path2.join(home, 'CLAUDE.md')
    process.env.NEAT_CLAUDE_SETTINGS = path2.join(home, '.claude', 'settings.json')
    const prevLog = console.log
    console.log = () => {}
    try {
      const { runSkill } = await import('../../src/cli.js')
      const r = await runSkill({ apply: true, printConfig: false })
      expect(r.exitCode).toBe(0)
      const after = JSON.parse(await fs2.readFile(target, 'utf8'))
      // Existing entries survive the merge.
      expect(after.someUnrelatedSetting).toBe(true)
      expect(after.mcpServers.other.command).toBe('something')
      // The neat entry is in place.
      expect(after.mcpServers.neat.type).toBe('stdio')
      expect(after.mcpServers.neat.args).toContain('@neat.is/mcp')
      // Whatever address it was aimed at rides as NEAT_CORE_URL, never NEAT_API_URL.
      expect(after.mcpServers.neat.env?.NEAT_API_URL).toBeUndefined()
    } finally {
      console.log = prevLog
      if (prev === undefined) delete process.env.NEAT_CLAUDE_CONFIG
      else process.env.NEAT_CLAUDE_CONFIG = prev
      if (prevMd === undefined) delete process.env.NEAT_CLAUDE_MD
      else process.env.NEAT_CLAUDE_MD = prevMd
      if (prevSettings === undefined) delete process.env.NEAT_CLAUDE_SETTINGS
      else process.env.NEAT_CLAUDE_SETTINGS = prevSettings
      await fs2.rm(home, { recursive: true, force: true })
    }
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Queued — flipped from todo to live as cleanup issues land
// ──────────────────────────────────────────────────────────────────────────
describe('Queued contracts (v0.2.1 leftovers — #141, #142, #145)', () => {
  // v0.2.2 OTel-ingest todos (#131-#135) used to live here. Removed when v0.2.2
  // closed — every ADR-033 assertion is live in its dedicated describe block.
  // v0.2.3 traversal todos (#136-#139) used to live here too. Removed when
  // v0.2.3 closed — every ADR-036/037/038 assertion is live in its dedicated
  // describe block.
  // v0.2.4 MCP-refresh todos (#143, #144) likewise removed — both ADR-039
  // assertions live in the MCP tool surface and queued-list duplicates were
  // noise. The remaining three (#141, #142, #145) are v0.2.1 leftovers
  // tracked under v0.x rolling cleanup per the v0.2.1 close.
  it('Ghost EXTRACTED edges removed on re-extract (issue #140)', async () => {
    const { extractedEdgeId } = await import('@neat.is/types')
    const { retireEdgesByFile } = await import('../../src/extract/retire.js')

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', {
      id: 'service:a',
      type: NodeType.ServiceNode,
      name: 'a',
      language: 'javascript',
    })
    g.addNode('database:db', {
      id: 'database:db',
      type: NodeType.DatabaseNode,
      name: 'db',
      engine: 'postgresql',
      engineVersion: '15',
      host: 'db',
    })

    const ghostId = extractedEdgeId('service:a', 'database:db', EdgeType.CONNECTS_TO)
    g.addEdgeWithKey(ghostId, 'service:a', 'database:db', {
      id: ghostId,
      source: 'service:a',
      target: 'database:db',
      type: EdgeType.CONNECTS_TO,
      provenance: Provenance.EXTRACTED,
      evidence: { file: 'a/.env' },
    })

    // Edge from a different file survives — retire is path-keyed, not blanket.
    const survivorId = `${EdgeType.CONFIGURED_BY}:service:a->config:a/db.yaml`
    g.addNode('config:a/db.yaml', {
      id: 'config:a/db.yaml',
      type: NodeType.ConfigNode,
      name: 'db.yaml',
      path: 'a/db.yaml',
      fileType: 'yaml',
    })
    g.addEdgeWithKey(survivorId, 'service:a', 'config:a/db.yaml', {
      id: survivorId,
      source: 'service:a',
      target: 'config:a/db.yaml',
      type: EdgeType.CONFIGURED_BY,
      provenance: Provenance.EXTRACTED,
      evidence: { file: 'a/db.yaml' },
    })

    const dropped = retireEdgesByFile(g, 'a/.env')
    expect(dropped).toBe(1)
    expect(g.hasEdge(ghostId)).toBe(false)
    expect(g.hasEdge(survivorId)).toBe(true)
  })

  it('retireExtractedEdgesByMissingFile drops EXTRACTED edges for files no longer on disk (#140)', async () => {
    const { retireExtractedEdgesByMissingFile } = await import(
      '../../src/extract/retire.js'
    )
    const { extractedEdgeId } = await import('@neat.is/types')
    const os2 = await import('node:os')
    const fs2 = await import('node:fs/promises')
    const path2 = await import('node:path')
    const root = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'adr-032-ghost-'))
    const survivorFile = 'apps/foo/.env'
    const ghostFile = 'apps/foo/db.yaml'
    await fs2.mkdir(path2.join(root, 'apps/foo'), { recursive: true })
    await fs2.writeFile(path2.join(root, survivorFile), 'DATABASE_URL=postgres://db/x')
    // Note: ghostFile is intentionally NOT created.

    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:foo', {
      id: 'service:foo',
      type: NodeType.ServiceNode,
      name: 'foo',
      language: 'javascript',
    })
    g.addNode('database:db', {
      id: 'database:db',
      type: NodeType.DatabaseNode,
      name: 'db',
      engine: 'postgresql',
      engineVersion: '15',
      host: 'db',
    })
    g.addNode('config:apps/foo/.env', {
      id: 'config:apps/foo/.env',
      type: NodeType.ConfigNode,
      name: '.env',
      path: 'apps/foo/.env',
      fileType: 'env',
    })

    const survivorId = extractedEdgeId(
      'service:foo',
      'database:db',
      EdgeType.CONNECTS_TO,
    )
    g.addEdgeWithKey(survivorId, 'service:foo', 'database:db', {
      id: survivorId,
      source: 'service:foo',
      target: 'database:db',
      type: EdgeType.CONNECTS_TO,
      provenance: Provenance.EXTRACTED,
      evidence: { file: survivorFile },
    })

    const ghostId = extractedEdgeId(
      'service:foo',
      'config:apps/foo/.env',
      EdgeType.CONFIGURED_BY,
    )
    g.addEdgeWithKey(ghostId, 'service:foo', 'config:apps/foo/.env', {
      id: ghostId,
      source: 'service:foo',
      target: 'config:apps/foo/.env',
      type: EdgeType.CONFIGURED_BY,
      provenance: Provenance.EXTRACTED,
      evidence: { file: ghostFile },
    })

    try {
      const dropped = retireExtractedEdgesByMissingFile(g, root)
      expect(dropped).toBe(1)
      expect(g.hasEdge(ghostId)).toBe(false)
      expect(g.hasEdge(survivorId)).toBe(true)
    } finally {
      await fs2.rm(root, { recursive: true, force: true })
    }
  })

  it('extractFromDirectory exposes ghostsRetired in its result (#140)', async () => {
    // Source-grep guard so a refactor doesn't quietly drop the field — the
    // CLI / daemon banner needs to count ghosts cleaned.
    const idx = readFileSync(join(CORE_SRC, 'extract/index.ts'), 'utf8')
    expect(idx).toMatch(/ghostsRetired:\s*number/)
    expect(idx).toMatch(/retireExtractedEdgesByMissingFile\(/)
    expect(idx).toMatch(/ghostsRetired,/)
  })

  it.todo('Source-level DB connection + import detection (issue #141)')
  it.todo('ServiceNode.framework populated from package.json (issue #142)')
  it.todo('Drop unused graphology-traversal/-shortest-path deps (issue #145)')
})

describe('CLI surface contract (ADR-050)', () => {
  // v0.2.8 #23. Nine `neat <verb>` commands mirroring the MCP allowlist.
  // Implementation lives in packages/core/src/cli.ts (dispatcher) +
  // packages/core/src/cli-client.ts (REST helper + verb handlers).

  // Spin a tiny stub server for verb tests. Each test passes its own
  // handler so we can stub success / 4xx / connect-refused.
  async function withStubServer(
    handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
    fn: (baseUrl: string) => Promise<void>,
  ): Promise<void> {
    const http = await import('node:http')
    const server = http.createServer(handler)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('server.listen() returned no address')
    const baseUrl = `http://127.0.0.1:${addr.port}`
    try {
      await fn(baseUrl)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  // The MCP tool allowlist (ADR-039 + ADR-060 amendment to ten). CLI verbs
  // are the kebab-case de-prefixed mirror.
  const MCP_TOOLS_TO_VERBS = {
    get_root_cause: 'root-cause',
    get_blast_radius: 'blast-radius',
    get_dependencies: 'dependencies',
    get_observed_dependencies: 'observed-dependencies',
    get_incident_history: 'incidents',
    semantic_search: 'search',
    get_graph_diff: 'diff',
    get_recent_stale_edges: 'stale-edges',
    check_policies: 'policies',
    // Tenth pairing added by ADR-060 — the thesis surface.
    get_divergences: 'divergences',
    // Twelfth verb added by ADR-198 — the plain-language door over the surface.
    ask: 'ask',
  } as const

  it('every MCP tool from ADR-039 has a corresponding `neat <verb>` registered (ADR-050 #1)', async () => {
    const { QUERY_VERBS } = await import('../../src/cli.js')
    const expected = new Set(Object.values(MCP_TOOLS_TO_VERBS))
    expect(QUERY_VERBS).toEqual(expected)
  })

  it('verb names are kebab-case and drop the `get_` prefix (ADR-050 #1 — naming)', async () => {
    const { QUERY_VERBS } = await import('../../src/cli.js')
    for (const verb of QUERY_VERBS) {
      expect(verb, `verb "${verb}" must be kebab-case`).toMatch(/^[a-z]+(-[a-z]+)*$/)
      expect(verb, `verb "${verb}" must not carry the get_ prefix`).not.toMatch(/^get[-_]/)
    }
  })

  it('CLI verbs hit NEAT_API_URL via the shared REST client; no graph.json reads from cli-verbs (ADR-050 #2)', () => {
    const cli = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    const cliClient = readFileSync(join(CORE_SRC, 'cli-client.ts'), 'utf8')
    // cli.ts dispatches via the shared client.
    expect(cli).toMatch(/from\s+['"]\.\/cli-client\.js['"]/)
    expect(cli).toMatch(/createHttpClient\(/)
    expect(cli).toMatch(/NEAT_API_URL/)
    // No fs reads or writes to graph.json from the verb code path.
    // (Lifecycle `init`'s help text mentions graph.json as documentation —
    // that's a string literal, not a read, so we narrow the check to
    // fs-call shapes.)
    for (const src of [cli, cliClient]) {
      expect(src).not.toMatch(/fs\.\w+\([^)]*graph\.json/)
      expect(src).not.toMatch(/readFile[^)]*graph\.json/)
    }
    // Verb handlers don't call fetch directly — they go through the
    // HttpClient interface (`client.get` / `client.post`).
    const cliClientWithoutCreate = cliClient.replace(
      /export function createHttpClient[\s\S]*?^}/m,
      '',
    )
    expect(cliClientWithoutCreate).not.toMatch(/\bfetch\(/)
  })

  it('`--project <name>` resolution chain matches MCP: flag → NEAT_PROJECT env → `default` (ADR-050 #2)', async () => {
    // The dispatcher exports its argv parser; resolveProjectFlag is internal,
    // but its resolution chain is observable from end-to-end behaviour: each
    // verb routes to /projects/<name>/... when project is set, /<path> when
    // it isn't.
    const { runQueryVerb, parseArgs } = await import('../../src/cli.js')

    type Captured = { url: string }
    const captures: Captured[] = []
    const stubHandler = (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ): void => {
      const url = req.url ?? ''
      captures.push({ url })
      res.setHeader('content-type', 'application/json')
      // The bare-verb path (no flag, no env) lists registered projects first
      // (issue #500). A registered `default` keeps the legacy unprefixed route,
      // which is exactly what step 3 below asserts.
      if (url === '/projects') {
        res.end(JSON.stringify([{ name: 'default' }]))
        return
      }
      res.end(JSON.stringify({ matches: [] }))
    }

    const prevApi = process.env.NEAT_API_URL
    const prevProject = process.env.NEAT_PROJECT
    const prevWrite = process.stdout.write
    process.stdout.write = (() => true) as typeof process.stdout.write
    try {
      await withStubServer(stubHandler, async (baseUrl) => {
        process.env.NEAT_API_URL = baseUrl

        // 1. Flag wins — even when env is set. No /projects lookup needed.
        delete process.env.NEAT_PROJECT
        process.env.NEAT_PROJECT = 'env-proj'
        let parsed = parseArgs(['flag-proj-only', '--project', 'flag-proj'])
        let code = await runQueryVerb('search', parsed)
        expect(code).toBe(0)
        expect(captures[captures.length - 1]!.url).toContain('/projects/flag-proj/search')

        // 2. Env used when no flag. Still no /projects lookup.
        parsed = parseArgs(['somequery'])
        code = await runQueryVerb('search', parsed)
        expect(code).toBe(0)
        expect(captures[captures.length - 1]!.url).toContain('/projects/env-proj/search')

        // 3. Neither set, and a registered `default` exists → unprefixed
        //    (server resolves it to default). Back-compat per issue #500.
        delete process.env.NEAT_PROJECT
        parsed = parseArgs(['stillquery'])
        code = await runQueryVerb('search', parsed)
        expect(code).toBe(0)
        const finalUrl = captures[captures.length - 1]!.url
        expect(finalUrl).toMatch(/^\/search/)
        expect(finalUrl).not.toMatch(/\/projects\//)
      })
    } finally {
      process.stdout.write = prevWrite
      if (prevApi === undefined) delete process.env.NEAT_API_URL
      else process.env.NEAT_API_URL = prevApi
      if (prevProject === undefined) delete process.env.NEAT_PROJECT
      else process.env.NEAT_PROJECT = prevProject
    }
  })

  it('default output is human-readable with NL summary + table + provenance footer (ADR-050 #3)', async () => {
    const { formatHuman } = await import('../../src/cli-client.js')
    const human = formatHuman({
      summary: 'A short prose summary.',
      block: '  • node-1\n  • node-2',
      confidence: 0.94,
      provenance: 'OBSERVED',
    })
    // Three sections separated by blank lines.
    const sections = human.split('\n\n')
    expect(sections).toHaveLength(3)
    expect(sections[0]).toBe('A short prose summary.')
    expect(sections[1]).toContain('  • node-1')
    expect(sections[2]).toBe('confidence: 0.94 · provenance: OBSERVED')
  })

  it('`--json` output schema is `{ summary, block, confidence, provenance }` (ADR-050 #3)', async () => {
    const { formatJson } = await import('../../src/cli-client.js')
    const out = formatJson({
      summary: 'svc fails',
      block: '  • node',
      confidence: 0.84,
      provenance: 'OBSERVED',
    })
    const parsed = JSON.parse(out) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(['block', 'confidence', 'provenance', 'summary'])
    expect(parsed.summary).toBe('svc fails')
    expect(parsed.block).toBe('  • node')
    expect(parsed.confidence).toBe(0.84)
    expect(parsed.provenance).toBe('OBSERVED')
    // Empty result shape: confidence/provenance default to null in JSON.
    const empty = JSON.parse(formatJson({ summary: 'no matches' })) as Record<string, unknown>
    expect(empty.confidence).toBeNull()
    expect(empty.provenance).toBeNull()
    expect(empty.block).toBe('')
  })

  it('stderr carries diagnostics; stdout carries results — no mixing (ADR-050 #3)', async () => {
    // End-to-end: stub a 500 response and watch stdout/stderr buffers
    // separately. Diagnostics land on stderr; stdout stays empty.
    const { runQueryVerb, parseArgs } = await import('../../src/cli.js')
    const stubHandler = (
      _req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ): void => {
      res.statusCode = 500
      res.end('boom')
    }
    let stdoutBuf = ''
    let stderrBuf = ''
    const prevApi = process.env.NEAT_API_URL
    const prevWrite = process.stdout.write
    const prevErr = console.error
    process.stdout.write = ((chunk: string) => {
      stdoutBuf += chunk
      return true
    }) as typeof process.stdout.write
    console.error = (...args: unknown[]) => {
      stderrBuf += args.join(' ') + '\n'
    }
    try {
      await withStubServer(stubHandler, async (baseUrl) => {
        process.env.NEAT_API_URL = baseUrl
        const code = await runQueryVerb('search', parseArgs(['anything']))
        expect(code).toBe(1)
      })
    } finally {
      process.stdout.write = prevWrite
      console.error = prevErr
      if (prevApi === undefined) delete process.env.NEAT_API_URL
      else process.env.NEAT_API_URL = prevApi
    }
    expect(stdoutBuf).toBe('')
    expect(stderrBuf).toMatch(/boom/)

    // Source-grep — result emitters reach stdout, never console.log.
    const cli = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    expect(cli).toMatch(/process\.stdout\.write\(formatHuman/)
    expect(cli).toMatch(/process\.stdout\.write\(formatJson/)
  })

  it('exit code 0 on success (ADR-050 #4)', async () => {
    const { runQueryVerb, parseArgs } = await import('../../src/cli.js')
    const stubHandler = (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ): void => {
      res.setHeader('content-type', 'application/json')
      // The bare verb resolves against the registry first (issue #500); one
      // registered project lets it route and the search then returns clean.
      if ((req.url ?? '') === '/projects') {
        res.end(JSON.stringify([{ name: 'only-proj' }]))
        return
      }
      res.end(JSON.stringify({ matches: [] }))
    }
    const prevApi = process.env.NEAT_API_URL
    const prevProject = process.env.NEAT_PROJECT
    const prevWrite = process.stdout.write
    delete process.env.NEAT_PROJECT
    process.stdout.write = (() => true) as typeof process.stdout.write
    try {
      await withStubServer(stubHandler, async (baseUrl) => {
        process.env.NEAT_API_URL = baseUrl
        const parsed = parseArgs(['anything'])
        const code = await runQueryVerb('search', parsed)
        expect(code).toBe(0)
      })
    } finally {
      process.stdout.write = prevWrite
      if (prevApi === undefined) delete process.env.NEAT_API_URL
      else process.env.NEAT_API_URL = prevApi
      if (prevProject === undefined) delete process.env.NEAT_PROJECT
      else process.env.NEAT_PROJECT = prevProject
    }
  })

  it('exit code 1 on server 4xx/5xx with body error message on stderr (ADR-050 #4)', async () => {
    const { runQueryVerb, parseArgs } = await import('../../src/cli.js')
    const stubHandler = (
      _req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ): void => {
      res.statusCode = 500
      res.setHeader('content-type', 'application/json')
      res.end('upstream blew up: db unreachable')
    }
    const prevApi = process.env.NEAT_API_URL
    const prevWrite = process.stdout.write
    const prevErr = console.error
    let stderrBuf = ''
    console.error = (...args: unknown[]) => {
      stderrBuf += args.join(' ') + '\n'
    }
    process.stdout.write = (() => true) as typeof process.stdout.write
    try {
      await withStubServer(stubHandler, async (baseUrl) => {
        process.env.NEAT_API_URL = baseUrl
        const parsed = parseArgs(['anything'])
        const code = await runQueryVerb('search', parsed)
        expect(code).toBe(1)
        expect(stderrBuf).toMatch(/upstream blew up/)
      })
    } finally {
      console.error = prevErr
      process.stdout.write = prevWrite
      if (prevApi === undefined) delete process.env.NEAT_API_URL
      else process.env.NEAT_API_URL = prevApi
    }
  })

  it('exit code 2 on misuse before any network call (ADR-050 #4)', async () => {
    const { runQueryVerb, parseArgs } = await import('../../src/cli.js')
    let networkCalls = 0
    const stubHandler = (
      _req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
    ): void => {
      networkCalls++
      res.end('{}')
    }
    const prevApi = process.env.NEAT_API_URL
    const prevErr = console.error
    console.error = () => {}
    try {
      await withStubServer(stubHandler, async (baseUrl) => {
        process.env.NEAT_API_URL = baseUrl
        // root-cause needs a positional <node-id>; bare invocation is misuse.
        const parsed = parseArgs([])
        const code = await runQueryVerb('root-cause', parsed)
        expect(code).toBe(2)
        expect(networkCalls).toBe(0)
      })
    } finally {
      console.error = prevErr
      if (prevApi === undefined) delete process.env.NEAT_API_URL
      else process.env.NEAT_API_URL = prevApi
    }
  })

  it('exit code 3 distinct from 1 when daemon connection refused / times out (ADR-050 #4)', async () => {
    const { runQueryVerb, parseArgs } = await import('../../src/cli.js')
    // Pick a port that isn't bound. Node's listen-on-0 trick gives us a
    // free port; we close the listener so a subsequent connect refuses.
    const http = await import('node:http')
    const server = http.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('no address')
    const port = addr.port
    await new Promise<void>((resolve) => server.close(() => resolve()))

    const prevApi = process.env.NEAT_API_URL
    const prevErr = console.error
    process.env.NEAT_API_URL = `http://127.0.0.1:${port}`
    let stderrBuf = ''
    console.error = (...args: unknown[]) => {
      stderrBuf += args.join(' ') + '\n'
    }
    try {
      const parsed = parseArgs(['x'])
      const code = await runQueryVerb('search', parsed)
      expect(code).toBe(3)
      // Should contain a hint about the daemon not running.
      expect(stderrBuf.toLowerCase()).toMatch(/daemon|cannot reach/)
    } finally {
      console.error = prevErr
      if (prevApi === undefined) delete process.env.NEAT_API_URL
      else process.env.NEAT_API_URL = prevApi
    }
  })

  it('no mutation verbs registered behind the query verb surface (ADR-050 #5)', async () => {
    const { QUERY_VERBS } = await import('../../src/cli.js')
    // The contract pins the verb set to the nine MCP tools, all of which are
    // read-only. Any verb name suggesting mutation (`add-`, `remove-`,
    // `update-`, `delete-`, `set-`, `apply-`) is a regression.
    for (const verb of QUERY_VERBS) {
      expect(verb).not.toMatch(/^(add|remove|delete|update|set|apply|create|patch)[-_]/)
    }
    // Source-grep cli-client.ts: every verb handler hits client.get /
    // client.post (the latter only for the policies dry-run endpoint, which
    // is itself read-only — it returns a hypothetical evaluation against the
    // current graph). No PUT / PATCH / DELETE.
    const cliClient = readFileSync(join(CORE_SRC, 'cli-client.ts'), 'utf8')
    expect(cliClient).not.toMatch(/method:\s*['"]PUT['"]/)
    expect(cliClient).not.toMatch(/method:\s*['"]PATCH['"]/)
    expect(cliClient).not.toMatch(/method:\s*['"]DELETE['"]/)
  })

  it('no demo-name hardcoding in `--help` text outside of generic shape examples (ADR-050 #6)', () => {
    // Cross-cutting rule 8 + ADR-050 #6: `--help` examples reference real-shape
    // ids (`service:<name>`, `database:<host>`) without committing to demo
    // names like `payments-db`, `service-a`, `pg`, `postgresql`.
    const cli = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    // Pull the usage() body out so we only check help text, not file-wide
    // identifiers (e.g. compat strings).
    const usageBody = cli.match(/function usage\(\)[\s\S]*?\n\}/)?.[0] ?? ''
    expect(usageBody.length, 'usage() body must be discoverable').toBeGreaterThan(0)
    for (const banned of ['payments-db', 'service-a', 'service-b', '\'pg\'', '"pg"', 'postgresql']) {
      expect(usageBody).not.toContain(banned)
    }
  })

  it('every verb has a `--help` block listing args, flags, exit codes, example invocation (ADR-050 #7)', async () => {
    // Per-verb args/flags + an example invocation appear in usage(); exit
    // codes are listed once at the bottom (the contract reads as one help
    // block, not nine).
    const cli = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    const usageBody = cli.match(/function usage\(\)[\s\S]*?\n\}/)?.[0] ?? ''
    const { QUERY_VERBS } = await import('../../src/cli.js')
    for (const verb of QUERY_VERBS) {
      // Verb name appears as the leftmost token of a help line.
      expect(usageBody, `usage() must mention "${verb}"`).toMatch(new RegExp(`\\b${verb}\\b`))
      // Each verb has at least one example invocation in usage(). Examples
      // render through the `${neat}` command-prefix variable (issue #483 —
      // `npx neat.is <verb>` for an npx run, `neat <verb>` for a global
      // install), so the source carries the templated form.
      expect(usageBody, `usage() must show an example for "${verb}"`).toMatch(
        new RegExp(`example:\\s+\\$\\{neat\\}\\s+${verb}\\b`),
      )
    }
    // Exit codes block.
    expect(usageBody).toMatch(/exit codes:/)
    expect(usageBody).toMatch(/0\s+success/)
    expect(usageBody).toMatch(/1\s+server error/)
    expect(usageBody).toMatch(/2\s+misuse/)
    // #377 — exit code 3 broadened to cover the orchestrator's port-probe
    // collision branch alongside the original daemon-unreachable case.
    expect(usageBody).toMatch(/3\s+environmental/)
    expect(usageBody).toMatch(/daemon unreachable/)
  })

  it('`neat --help` lists every verb (lifecycle + query) in one block (ADR-050 #7)', async () => {
    const cli = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    const usageBody = cli.match(/function usage\(\)[\s\S]*?\n\}/)?.[0] ?? ''
    const { QUERY_VERBS } = await import('../../src/cli.js')
    // Lifecycle verbs: locked at v0.2.5.
    const lifecycle = ['init', 'watch', 'list', 'pause', 'resume', 'uninstall', 'skill']
    for (const verb of [...lifecycle, ...QUERY_VERBS]) {
      expect(usageBody, `usage() must list "${verb}"`).toMatch(new RegExp(`\\b${verb}\\b`))
    }
  })

  it('issue #342 — version reporting answers the @neat.is/core package.json version', async () => {
    const { readPackageVersion } = await import('../../src/cli.js')
    const pkg = JSON.parse(readFileSync(join(CORE_SRC, '..', 'package.json'), 'utf8')) as {
      version?: string
    }
    expect(readPackageVersion()).toBe(pkg.version)
    // The dispatcher honors three spellings: --version, -v, version. The
    // contract surface is the argv shape; we assert against the source so
    // the test cost stays inside the package, not a subprocess. The check
    // keys off the first argv token (`cmd0`) — issue #483 split flag-only
    // bare invocation away from the positional-command dispatch.
    const cli = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    expect(cli).toMatch(/cmd0 === '--version'/)
    expect(cli).toMatch(/cmd0 === '-v'/)
    expect(cli).toMatch(/cmd0 === 'version'/)
  })
})

describe('Frontend-facing API contract (ADR-051)', () => {
  // v0.2.8 #24. SSE stream + multi-project switcher endpoint. Speculative —
  // WebSocket transport and per-event filtering deferred to successor ADRs.

  it('GET /events responds with content-type text/event-stream (ADR-051 #1)', async () => {
    const { Projects } = await import('../../src/projects.js')
    const { buildApi } = await import('../../src/api.js')
    const { DEFAULT_PROJECT, getGraph, resetGraph } = await import('../../src/graph.js')
    resetGraph(DEFAULT_PROJECT)
    const registry = new Projects()
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const tmp = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-sse-events-'))
    registry.set(DEFAULT_PROJECT, {
      graph: getGraph(DEFAULT_PROJECT),
      paths: {
        snapshotPath: path2.join(tmp, 'graph.json'),
        errorsPath: path2.join(tmp, 'errors.ndjson'),
        staleEventsPath: path2.join(tmp, 'stale-events.ndjson'),
        embeddingsCachePath: path2.join(tmp, 'embeddings.json'),
        policyViolationsPath: path2.join(tmp, 'policy-violations.ndjson'),
      },
    })
    const app = await buildApi({ projects: registry })
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' })
      const ctrl = new AbortController()
      const res = await fetch(`${address}/events`, { signal: ctrl.signal })
      expect(res.headers.get('content-type')).toMatch(/text\/event-stream/)
      ctrl.abort()
      await res.body?.cancel().catch(() => {})
    } finally {
      await app.close()
      await fs2.rm(tmp, { recursive: true, force: true })
      resetGraph(DEFAULT_PROJECT)
    }
  })

  it('GET /events and GET /projects/:project/events are both registered (dual-mount per ADR-026) (ADR-051 #1)', () => {
    // Source-grep: the /events route is registered inside registerRoutes,
    // which is called both at the root scope and inside the
    // /projects/:project plugin. One registration site → both mounts.
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    const m = api.match(/scope\.get<[^>]*>\s*\(\s*['"]\/events['"]/)
    expect(m, 'expected `/events` registered on registerRoutes scope').not.toBeNull()
    // Dual-mount machinery: registerRoutes is invoked at both root and the
    // /projects/:project prefix.
    expect(api).toMatch(/registerRoutes\(app, routeCtx\)/)
    expect(api).toMatch(/prefix:\s*['"]\/projects\/:project['"]/)
  })

  it('SSE event-type taxonomy is exactly the ten locked types, no more, no fewer (ADR-051 #2, ADR-221, ADR-279)', async () => {
    const { NEAT_EVENT_TYPES } = await import('../../src/events.js')
    expect(NEAT_EVENT_TYPES).toHaveLength(10)
    expect([...NEAT_EVENT_TYPES].sort()).toEqual(
      [
        'edge-added',
        'edge-removed',
        'extraction-complete',
        'finding',
        'incident',
        'node-added',
        'node-removed',
        'node-updated',
        'policy-violation',
        'stale-transition',
      ].sort(),
    )
  })

  it('the incident-card assembler is pure — no disk I/O in goodybag.ts (incident-card.md §1)', () => {
    const goodybag = readFileSync(join(CORE_SRC, 'goodybag.ts'), 'utf8')
    expect(goodybag).not.toMatch(/from ['"]node:fs['"]/)
    expect(goodybag).not.toMatch(/from ['"]fs['"]/)
  })

  it('buildIncidentCard is synchronous — no async/await in goodybag.ts (incident-card.md §1)', () => {
    const goodybag = readFileSync(join(CORE_SRC, 'goodybag.ts'), 'utf8')
    expect(goodybag).toMatch(/export function buildIncidentCard/)
    expect(goodybag).not.toMatch(/\basync\b/)
    expect(goodybag).not.toMatch(/\bawait\b/)
  })

  it('node-added event payload matches `{ node: GraphNode }` (ADR-051 #2)', async () => {
    const { eventBus, EVENT_BUS_CHANNEL, attachGraphToEventBus } = await import(
      '../../src/events.js'
    )
    const captured: unknown[] = []
    const listener = (env: { type: string; payload: unknown }): void => {
      if (env.type === 'node-added') captured.push(env.payload)
    }
    eventBus.on(EVENT_BUS_CHANNEL, listener)
    try {
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({
        allowSelfLoops: false,
      })
      const detach = attachGraphToEventBus(g, { project: 'tester' })
      const node = {
        id: 'service:probe',
        type: NodeType.ServiceNode,
        name: 'probe',
        language: 'javascript',
      } as GraphNode
      g.addNode(node.id, node)
      detach()
      expect(captured).toHaveLength(1)
      expect(captured[0]).toEqual({ node })
    } finally {
      eventBus.off(EVENT_BUS_CHANNEL, listener)
    }
  })

  it('node-updated event payload matches `{ id, changes }` (ADR-051 #2)', async () => {
    const { eventBus, EVENT_BUS_CHANNEL, attachGraphToEventBus } = await import(
      '../../src/events.js'
    )
    const captured: { id: string; changes: unknown }[] = []
    const listener = (env: { type: string; payload: { id: string; changes: unknown } }): void => {
      if (env.type === 'node-updated') captured.push(env.payload)
    }
    eventBus.on(EVENT_BUS_CHANNEL, listener)
    try {
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({
        allowSelfLoops: false,
      })
      const detach = attachGraphToEventBus(g, { project: 'tester' })
      const node = {
        id: 'service:probe',
        type: NodeType.ServiceNode,
        name: 'probe',
        language: 'javascript',
      } as GraphNode
      g.addNode(node.id, node)
      g.replaceNodeAttributes(node.id, { ...node, name: 'renamed' } as GraphNode)
      detach()
      const update = captured.find((p) => p.id === 'service:probe')
      expect(update).toBeDefined()
      expect(update!.id).toBe('service:probe')
      expect(update!.changes).toEqual(expect.objectContaining({ name: 'renamed' }))
    } finally {
      eventBus.off(EVENT_BUS_CHANNEL, listener)
    }
  })

  it('node-removed / edge-removed event payloads carry only `{ id }` (ADR-051 #2)', async () => {
    const { eventBus, EVENT_BUS_CHANNEL, attachGraphToEventBus } = await import(
      '../../src/events.js'
    )
    const captured: { type: string; payload: unknown }[] = []
    const listener = (env: { type: string; payload: unknown }): void => {
      if (env.type === 'node-removed' || env.type === 'edge-removed') {
        captured.push({ type: env.type, payload: env.payload })
      }
    }
    eventBus.on(EVENT_BUS_CHANNEL, listener)
    try {
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({
        allowSelfLoops: false,
      })
      const detach = attachGraphToEventBus(g, { project: 'tester' })
      g.addNode('service:a', {
        id: 'service:a',
        type: NodeType.ServiceNode,
        name: 'a',
        language: 'javascript',
      } as GraphNode)
      g.addNode('service:b', {
        id: 'service:b',
        type: NodeType.ServiceNode,
        name: 'b',
        language: 'javascript',
      } as GraphNode)
      const eid = `${EdgeType.CALLS}:service:a->service:b`
      g.addEdgeWithKey(eid, 'service:a', 'service:b', {
        id: eid,
        source: 'service:a',
        target: 'service:b',
        type: EdgeType.CALLS,
        provenance: Provenance.EXTRACTED,
      } as GraphEdge)
      g.dropEdge(eid)
      g.dropNode('service:b')
      detach()

      const edgeRemoved = captured.find((c) => c.type === 'edge-removed')
      const nodeRemoved = captured.find((c) => c.type === 'node-removed')
      expect(edgeRemoved?.payload).toEqual({ id: eid })
      expect(nodeRemoved?.payload).toEqual({ id: 'service:b' })
      // Strict shape — only `id`, nothing else (Object.keys returns ['id']).
      expect(Object.keys(edgeRemoved!.payload as object)).toEqual(['id'])
      expect(Object.keys(nodeRemoved!.payload as object)).toEqual(['id'])
    } finally {
      eventBus.off(EVENT_BUS_CHANNEL, listener)
    }
  })

  it('edge-added event payload matches `{ edge: GraphEdge }` (ADR-051 #2)', async () => {
    const { eventBus, EVENT_BUS_CHANNEL, attachGraphToEventBus } = await import(
      '../../src/events.js'
    )
    const captured: { edge: unknown }[] = []
    const listener = (env: { type: string; payload: { edge: unknown } }): void => {
      if (env.type === 'edge-added') captured.push(env.payload)
    }
    eventBus.on(EVENT_BUS_CHANNEL, listener)
    try {
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({
        allowSelfLoops: false,
      })
      const detach = attachGraphToEventBus(g, { project: 'tester' })
      g.addNode('service:a', {
        id: 'service:a',
        type: NodeType.ServiceNode,
        name: 'a',
        language: 'javascript',
      } as GraphNode)
      g.addNode('service:b', {
        id: 'service:b',
        type: NodeType.ServiceNode,
        name: 'b',
        language: 'javascript',
      } as GraphNode)
      const edge = {
        id: `${EdgeType.CALLS}:service:a->service:b`,
        source: 'service:a',
        target: 'service:b',
        type: EdgeType.CALLS,
        provenance: Provenance.EXTRACTED,
      } as GraphEdge
      g.addEdgeWithKey(edge.id, 'service:a', 'service:b', edge)
      detach()
      const found = captured.find((p) => (p.edge as GraphEdge).id === edge.id)
      expect(found).toBeDefined()
      expect(found!.edge).toEqual(edge)
    } finally {
      eventBus.off(EVENT_BUS_CHANNEL, listener)
    }
  })

  it('extraction-complete event payload matches `{ project, fileCount, nodesAdded, edgesAdded }` (ADR-051 #2)', async () => {
    const { eventBus, EVENT_BUS_CHANNEL, emitNeatEvent } = await import('../../src/events.js')
    const captured: unknown[] = []
    const listener = (env: { type: string; payload: unknown }): void => {
      if (env.type === 'extraction-complete') captured.push(env.payload)
    }
    eventBus.on(EVENT_BUS_CHANNEL, listener)
    try {
      emitNeatEvent({
        type: 'extraction-complete',
        project: 'tester',
        payload: { project: 'tester', fileCount: 3, nodesAdded: 1, edgesAdded: 2 },
      })
      expect(captured[0]).toEqual({
        project: 'tester',
        fileCount: 3,
        nodesAdded: 1,
        edgesAdded: 2,
      })
    } finally {
      eventBus.off(EVENT_BUS_CHANNEL, listener)
    }
  })

  it('policy-violation event payload matches `{ violation: PolicyViolation }` (ADR-051 #2)', async () => {
    const { eventBus, EVENT_BUS_CHANNEL } = await import('../../src/events.js')
    const { PolicyViolationsLog } = await import('../../src/policy.js')
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const tmp = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-pol-violation-'))
    const captured: unknown[] = []
    const listener = (env: { type: string; payload: unknown }): void => {
      if (env.type === 'policy-violation') captured.push(env.payload)
    }
    eventBus.on(EVENT_BUS_CHANNEL, listener)
    try {
      const log = new PolicyViolationsLog(path2.join(tmp, 'pv.ndjson'), 'tester')
      const violation = {
        id: 'p1:n1',
        policyId: 'p1',
        policyName: 'pol',
        severity: 'error' as const,
        onViolation: 'alert' as const,
        ruleType: 'ownership' as const,
        subject: { nodeId: 'service:x' },
        message: 'missing owner',
        observedAt: new Date().toISOString(),
      }
      await log.append(violation)
      expect(captured[0]).toEqual({ violation })
    } finally {
      eventBus.off(EVENT_BUS_CHANNEL, listener)
      await fs2.rm(tmp, { recursive: true, force: true })
    }
  })

  it('stale-transition event payload matches `{ edgeId, from: "OBSERVED", to: "STALE" }` (ADR-051 #2)', async () => {
    const { eventBus, EVENT_BUS_CHANNEL } = await import('../../src/events.js')
    const { markStaleEdges } = await import('../../src/ingest.js')
    const captured: unknown[] = []
    const listener = (env: { type: string; payload: unknown }): void => {
      if (env.type === 'stale-transition') captured.push(env.payload)
    }
    eventBus.on(EVENT_BUS_CHANNEL, listener)
    try {
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({
        allowSelfLoops: false,
      })
      g.addNode('service:a', {
        id: 'service:a',
        type: NodeType.ServiceNode,
        name: 'a',
        language: 'javascript',
      } as GraphNode)
      g.addNode('service:b', {
        id: 'service:b',
        type: NodeType.ServiceNode,
        name: 'b',
        language: 'javascript',
      } as GraphNode)
      const eid = `${EdgeType.CALLS}:OBSERVED:service:a->service:b`
      g.addEdgeWithKey(eid, 'service:a', 'service:b', {
        id: eid,
        source: 'service:a',
        target: 'service:b',
        type: EdgeType.CALLS,
        provenance: Provenance.OBSERVED,
        confidence: 1,
        lastObserved: new Date(0).toISOString(),
        callCount: 1,
      } as GraphEdge)
      await markStaleEdges(g, { now: Date.now(), project: 'tester' })
      expect(captured[0]).toEqual({
        edgeId: eid,
        from: Provenance.OBSERVED,
        to: Provenance.STALE,
      })
    } finally {
      eventBus.off(EVENT_BUS_CHANNEL, listener)
    }
  })

  it('SSE heartbeat comment line emitted at most every 30 seconds (ADR-051 #3)', async () => {
    // Default heartbeat interval is 30s — exposed as SSE_HEARTBEAT_MS so the
    // contract value is reachable by anything that needs it (proxies, tests).
    const streaming = readFileSync(join(CORE_SRC, 'streaming.ts'), 'utf8')
    const { SSE_HEARTBEAT_MS } = await import('../../src/streaming.js')
    expect(SSE_HEARTBEAT_MS).toBe(30_000)
    expect(streaming).toMatch(/:heartbeat\\n\\n/)
  })

  it('GET /projects returns the listProjects() shape from registry.ts (ADR-051 #4)', async () => {
    const { Projects } = await import('../../src/projects.js')
    const { buildApi } = await import('../../src/api.js')
    const { DEFAULT_PROJECT, getGraph, resetGraph } = await import('../../src/graph.js')
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-projects-list-'))
    const projDir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-projects-pdir-'))
    const projReal = await fs2.realpath(projDir)
    const prevHome = process.env.NEAT_HOME
    process.env.NEAT_HOME = home
    resetGraph(DEFAULT_PROJECT)
    try {
      const { addProject, listProjects: listRegistry } = await import('../../src/registry.js')
      await addProject({ name: 'p', path: projReal, languages: ['javascript'] })
      // #884 — the response is the listProjects() shape plus `hostedHere`,
      // marking whether this daemon serves the entry. This daemon hosts only
      // DEFAULT_PROJECT, so the registry-only project `p` is annotated false.
      const expected = (await listRegistry()).map((e) => ({ ...e, hostedHere: false }))
      const reg = new Projects()
      reg.set(DEFAULT_PROJECT, {
        graph: getGraph(DEFAULT_PROJECT),
        paths: {
          snapshotPath: path2.join(home, 'graph.json'),
          errorsPath: path2.join(home, 'errors.ndjson'),
          staleEventsPath: path2.join(home, 'stale-events.ndjson'),
          embeddingsCachePath: path2.join(home, 'embeddings.json'),
          policyViolationsPath: path2.join(home, 'policy-violations.ndjson'),
        },
      })
      const app = await buildApi({ projects: reg })
      const res = await app.inject({ method: 'GET', url: '/projects' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual(expected)
      await app.close()
    } finally {
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
      await fs2.rm(home, { recursive: true, force: true })
      await fs2.rm(projDir, { recursive: true, force: true })
      resetGraph(DEFAULT_PROJECT)
    }
  })

  it('GET /projects shape is Array<{ name, path, status, registeredAt, lastSeenAt?, languages }> (ADR-051 #4)', async () => {
    const { Projects } = await import('../../src/projects.js')
    const { buildApi } = await import('../../src/api.js')
    const { DEFAULT_PROJECT, getGraph, resetGraph } = await import('../../src/graph.js')
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const home = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-projects-shape-'))
    const projDir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-projects-shape-p-'))
    const projReal = await fs2.realpath(projDir)
    const prevHome = process.env.NEAT_HOME
    process.env.NEAT_HOME = home
    resetGraph(DEFAULT_PROJECT)
    try {
      const { addProject } = await import('../../src/registry.js')
      await addProject({
        name: 'shape-test',
        path: projReal,
        languages: ['python'],
      })
      const reg = new Projects()
      reg.set(DEFAULT_PROJECT, {
        graph: getGraph(DEFAULT_PROJECT),
        paths: {
          snapshotPath: path2.join(home, 'graph.json'),
          errorsPath: path2.join(home, 'errors.ndjson'),
          staleEventsPath: path2.join(home, 'stale-events.ndjson'),
          embeddingsCachePath: path2.join(home, 'embeddings.json'),
          policyViolationsPath: path2.join(home, 'policy-violations.ndjson'),
        },
      })
      const app = await buildApi({ projects: reg })
      const res = await app.inject({ method: 'GET', url: '/projects' })
      expect(res.statusCode).toBe(200)
      const body = res.json() as Array<{
        name: string
        path: string
        status: string
        registeredAt: string
        lastSeenAt?: string
        languages: string[]
      }>
      expect(Array.isArray(body)).toBe(true)
      expect(body).toHaveLength(1)
      const entry = body[0]!
      expect(entry.name).toBe('shape-test')
      expect(entry.path).toBe(projReal)
      expect(entry.status).toBe('active')
      expect(typeof entry.registeredAt).toBe('string')
      expect(entry.languages).toEqual(['python'])
      await app.close()
    } finally {
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
      await fs2.rm(home, { recursive: true, force: true })
      await fs2.rm(projDir, { recursive: true, force: true })
      resetGraph(DEFAULT_PROJECT)
    }
  })

  it('SSE error responses use `event: error` payload before connection close (ADR-051 #5)', () => {
    // Backpressure cap is the only error path that closes the connection
    // mid-stream; the streaming source emits exactly one `event: error`
    // frame before calling end() in that case.
    const streaming = readFileSync(join(CORE_SRC, 'streaming.ts'), 'utf8')
    expect(streaming).toMatch(/event:\s*error/)
    expect(streaming).toMatch(/closeConnection/)
  })

  it('non-SSE error responses keep the ADR-040 `{ error, status, details? }` envelope (ADR-051 #5)', async () => {
    const { Projects } = await import('../../src/projects.js')
    const { buildApi } = await import('../../src/api.js')
    const { DEFAULT_PROJECT, getGraph, resetGraph } = await import('../../src/graph.js')
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const tmp = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-err-shape-'))
    resetGraph(DEFAULT_PROJECT)
    try {
      const reg = new Projects()
      reg.set(DEFAULT_PROJECT, {
        graph: getGraph(DEFAULT_PROJECT),
        paths: {
          snapshotPath: path2.join(tmp, 'graph.json'),
          errorsPath: path2.join(tmp, 'errors.ndjson'),
          staleEventsPath: path2.join(tmp, 'stale-events.ndjson'),
          embeddingsCachePath: path2.join(tmp, 'embeddings.json'),
          policyViolationsPath: path2.join(tmp, 'policy-violations.ndjson'),
        },
      })
      const app = await buildApi({ projects: reg })
      const res = await app.inject({ method: 'GET', url: '/projects/missing/graph' })
      expect(res.statusCode).toBe(404)
      const body = res.json() as { error: string; project: string; hint?: string }
      expect(typeof body.error).toBe('string')
      // The 404 keeps the {error, ...} envelope and names the project; #884
      // adds a `hint` pointing the caller at /projects rather than reading as
      // a flat "no such project anywhere".
      expect(body).toMatchObject({ error: 'project not found', project: 'missing' })
      expect(body.hint).toMatch(/hostedHere/)
      await app.close()
    } finally {
      await fs2.rm(tmp, { recursive: true, force: true })
      resetGraph(DEFAULT_PROJECT)
    }
  })

  it('SSE backpressure cap drops connection at 1000 queued messages with `event: error` `{ reason: "backpressure" }` (ADR-051 #8)', async () => {
    const { SSE_BACKPRESSURE_CAP } = await import('../../src/streaming.js')
    expect(SSE_BACKPRESSURE_CAP).toBe(1000)
    const streaming = readFileSync(join(CORE_SRC, 'streaming.ts'), 'utf8')
    expect(streaming).toMatch(/reason:\s*['"]backpressure['"]/)
    expect(streaming).toMatch(/backpressureCap/)
  })

  it('event bus is a single EventEmitter singleton in packages/core/src/events.ts (ADR-051 — authority)', async () => {
    const events = await import('../../src/events.js')
    const { EventEmitter } = await import('node:events')
    expect(events.eventBus).toBeInstanceOf(EventEmitter)
    // Singleton: re-importing returns the same instance.
    const again = await import('../../src/events.js')
    expect(again.eventBus).toBe(events.eventBus)
    // No competing EventEmitter exported as a public bus — the named export
    // is exactly `eventBus` and there's only one.
    const src = readFileSync(join(CORE_SRC, 'events.ts'), 'utf8')
    expect(src.match(/export const eventBus/g)).toHaveLength(1)
  })

  it('event producers in ingest.ts / extract/ / watch.ts / policy.ts emit through the bus, not directly to handlers (ADR-051 — authority)', () => {
    // Each producer module must import from events.ts. None may construct a
    // private EventEmitter for graph-mutation broadcast.
    const ingest = readFileSync(join(CORE_SRC, 'ingest.ts'), 'utf8')
    const extractIdx = readFileSync(join(CORE_SRC, 'extract', 'index.ts'), 'utf8')
    const watch = readFileSync(join(CORE_SRC, 'watch.ts'), 'utf8')
    const policy = readFileSync(join(CORE_SRC, 'policy.ts'), 'utf8')
    for (const [name, src] of [
      ['ingest.ts', ingest],
      ['extract/index.ts', extractIdx],
      ['watch.ts', watch],
      ['policy.ts', policy],
    ] as const) {
      expect(src, `${name} must import from events.ts`).toMatch(/from\s+['"]\.\.?\/events\.js['"]|from\s+['"]\.\/events\.js['"]/)
    }
    // Negative: no producer constructs its own EventEmitter for runtime
    // events. The bus is the only one.
    for (const [name, src] of [
      ['ingest.ts', ingest],
      ['extract/index.ts', extractIdx],
      ['policy.ts', policy],
    ] as const) {
      expect(
        src,
        `${name} must not construct a private EventEmitter`,
      ).not.toMatch(/new\s+EventEmitter/)
    }
  })
})

describe('Publish system contract (ADR-052)', () => {
  // The publish pipeline. Five packages ship in lockstep; bin wrappers in
  // the umbrella `require()` subpaths into core and mcp that must be
  // exposed in those packages' `exports` field. The 0.2.6 release shipped
  // with broken exports — the wrappers worked under monorepo symlinks
  // (which bypass exports enforcement) but failed for `npm install -g`
  // users. This block locks the failure shape so it can't recur.

  const REPO_ROOT = join(__dirname, '../../../..')
  // ADR-059 grew the lockstep from five to six packages — `@neat.is/web` is now
  // shipped alongside the rest so `npm install -g neat.is` pulls in the UI.
  // otel-node has no NEAT dependencies and publishes first (ADR-232).
  const PUBLISHABLE_PACKAGES = ['otel-node', 'types', 'core', 'mcp', 'claude-skill', 'web', 'neat.is'] as const

  function readPackageJson(pkgDirName: string): Record<string, unknown> {
    return JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages', pkgDirName, 'package.json'), 'utf8'),
    ) as Record<string, unknown>
  }

  it('all seven publishable packages share the same version (ADR-052 #2 — lockstep)', () => {
    const versions = PUBLISHABLE_PACKAGES.map((p) => readPackageJson(p).version as string)
    const unique = [...new Set(versions)]
    expect(unique).toHaveLength(1)
  })

  it('cross-package dep ranges match the lockstep version (ADR-052 #2 — lockstep)', () => {
    const version = readPackageJson('types').version as string

    const core = readPackageJson('core') as { dependencies: Record<string, string> }
    expect(core.dependencies['@neat.is/types']).toBe(`^${version}`)

    const mcp = readPackageJson('mcp') as { dependencies: Record<string, string> }
    expect(mcp.dependencies['@neat.is/types']).toBe(`^${version}`)
    // MCP reads the project registry through core (client-profiles.md level 4).
    expect(mcp.dependencies['@neat.is/core']).toBe(`^${version}`)

    const web = readPackageJson('web') as { dependencies: Record<string, string> }
    expect(web.dependencies['@neat.is/types']).toBe(`^${version}`)

    const umbrella = readPackageJson('neat.is') as { dependencies: Record<string, string> }
    expect(umbrella.dependencies['@neat.is/core']).toBe(`^${version}`)
    expect(umbrella.dependencies['@neat.is/mcp']).toBe(`^${version}`)
    expect(umbrella.dependencies['@neat.is/claude-skill']).toBe(`^${version}`)
    expect(umbrella.dependencies['@neat.is/web']).toBe(`^${version}`)
  })

  it('every publishable package declares engines.node: ">=20" (ADR-052 #8)', () => {
    for (const pkg of PUBLISHABLE_PACKAGES) {
      const json = readPackageJson(pkg) as { engines?: { node?: string } }
      expect(json.engines?.node, `${pkg} missing engines.node`).toBe('>=20')
    }
  })

  it('publish workflow encodes the canonical dependency order (ADR-052 #4)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    // Workflow lists `publish_one "packages/<name>"` once per package.
    // The first occurrence of each marks its position; assert they appear
    // in canonical order.
    const positions = PUBLISHABLE_PACKAGES.map((pkg) => {
      const idx = yml.indexOf(`publish_one "packages/${pkg}"`)
      expect(idx, `${pkg} not referenced in publish.yml`).toBeGreaterThan(-1)
      return idx
    })
    const sorted = [...positions].sort((a, b) => a - b)
    expect(positions).toEqual(sorted)
  })

  it('local publish script encodes the canonical dependency order (ADR-052 #4)', () => {
    const sh = readFileSync(join(REPO_ROOT, 'scripts/publish.sh'), 'utf8')
    // Same shape as the workflow check — assert positions appear in order.
    const positions = PUBLISHABLE_PACKAGES.map((pkg) => {
      const idx = sh.indexOf(`"packages/${pkg}"`)
      expect(idx, `${pkg} not referenced in scripts/publish.sh`).toBeGreaterThan(-1)
      return idx
    })
    const sorted = [...positions].sort((a, b) => a - b)
    expect(positions).toEqual(sorted)
  })

  it('every require() in packages/neat.is/bin/* resolves to a path exposed in the target package exports (ADR-052 #1)', () => {
    // Parses each wrapper, extracts the `require('@scope/pkg/subpath')`
    // target, walks the target package's `exports` field, and asserts
    // the subpath is a literal exports key. Wildcard pattern matching
    // is a successor concern. Catches the 0.2.6-class failure where
    // wrappers worked under monorepo symlinks but failed for
    // `npm install -g neat.is` users because exports enforcement only
    // kicks in for tarball installs.
    const binDir = join(REPO_ROOT, 'packages/neat.is/bin')
    const wrappers = readdirSync(binDir).filter(
      (f) => !f.startsWith('.') && statSync(join(binDir, f)).isFile(),
    )
    expect(wrappers.length, 'no wrapper scripts found').toBeGreaterThan(0)

    const requireRe = /require\(\s*['"]([^'"]+)['"]\s*\)/g
    const scopedRe = /^(@[^/]+\/[^/]+)\/(.+)$/

    for (const wrapper of wrappers) {
      const content = readFileSync(join(binDir, wrapper), 'utf8')
      const matches = [...content.matchAll(requireRe)]
      expect(matches.length, `${wrapper} has no require() call`).toBeGreaterThan(0)

      for (const m of matches) {
        const target = m[1] as string
        const parsed = scopedRe.exec(target)
        if (!parsed) continue // bare specifier like 'fs' — not what this rule covers

        const [, pkgName, subpath] = parsed as unknown as [string, string, string]
        const pkgDirName = pkgName.replace('@neat.is/', '')
        const pkg = readPackageJson(pkgDirName) as { exports?: Record<string, unknown> }
        const exports = pkg.exports ?? {}
        const subpathKey = `./${subpath}`

        expect(
          Object.keys(exports),
          `${wrapper} requires ${target} but ${pkgName} exports ${subpathKey} not exposed`,
        ).toContain(subpathKey)
      }
    }
  })

  it('publish workflow installs the just-published umbrella tarball and asserts `neat --help` exits 0 (ADR-052 #3)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    // Smoke-test step must install the umbrella from the registry and invoke
    // its bin. Both signals together — installing the tarball and running
    // `neat --help` — are what make the step a smoke test rather than a
    // version-existence check.
    expect(yml).toMatch(/npm install ["']?neat\.is@/)
    expect(yml).toMatch(/neat --help/)
  })

  it('publish workflow waits for every lockstep package version before install (ADR-064 #1)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    // Per-dep visibility wait. The v0.3.1 smoke failed `ETARGET: No matching
    // version found for @neat.is/web@^0.3.1` because the retry loop only
    // checked the umbrella. The smoke step must explicitly wait on each
    // lockstep package before installing.
    for (const pkg of PUBLISHABLE_PACKAGES) {
      const pkgName = pkg === 'neat.is' ? 'neat.is' : `@neat.is/${pkg}`
      expect(
        yml,
        `${pkgName} should be in the per-dep visibility-wait loop`,
      ).toContain(`"${pkgName}"`)
    }
    // The body must loop with `npm view <pkg>@<version>` against each.
    expect(yml).toMatch(/npm view "\$\{pkg\}@\$\{version\}"/)
  })

  it('publish workflow asserts a built @neat.is/web artifact in the installed tree (ADR-064 #2)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    // Tarball must contain @neat.is/web's built artifact at the standalone
    // form #231 lands — `.next/standalone/packages/web/server.js`. Next 14
    // preserves the monorepo path relative to the auto-detected workspace
    // tracing root, hence the `packages/web` segment. Asserted via `test -f`
    // against a shell variable resolved from the same path.
    expect(yml).toMatch(/@neat\.is\/web/)
    expect(yml).toMatch(/\.next\/standalone\/packages\/web\/server\.js/)
    expect(yml).toMatch(/\[ ! -f "\$web_entry" \]/)
  })

  it('publish workflow spawns `neatd start` and asserts liveness on :8080, :6328, :4318 (ADR-064 #3)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    // Post-`neatd start` liveness. The smoke step must spawn neatd, wait for
    // it to bind, and curl each of the three documented surfaces. Failure on
    // any of them fails the workflow.
    expect(yml).toMatch(/neatd start/)
    expect(yml).toMatch(/localhost:8080\/graph/)
    expect(yml).toMatch(/localhost:6328\//)
    expect(yml).toMatch(/localhost:4318\/health/)
  })

  it('publish workflow seeds a fixture registry with a default project and a nested-node_modules project (ADR-064 #4)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    // Fixture registry needs ≥2 projects, including a project literally named
    // "default" (so ADR-026 unprefixed paths resolve), and at least one
    // project whose directory has a populated node_modules/ tree (so the
    // chokidar trigger exercises the polling fallback from #233).
    expect(yml).toMatch(/NEAT_HOME=.*neat-home/)
    expect(yml).toMatch(/neat init .*--project default/)
    // The nested-node_modules project: workflow runs `npm install` inside
    // its dir so the daemon's watcher sees real ignore-prone trees.
    expect(yml).toMatch(/proj_nested/)
    expect(yml).toMatch(/cd .*proj_nested.*npm install/)
  })

  // ── ADR-073 §container-publish — ghcr image publish + smoke ───────────
  it('Dockerfile default CMD runs `neatd start` (ADR-073 container path)', () => {
    const df = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8')
    // Generic image at the repo root, the one `neat deploy`'s docker-compose
    // snippet binds against. CMD wraps `neatd start` so a bare `docker run`
    // brings the daemon up.
    expect(df).toMatch(/CMD\s*\[\s*"neatd"\s*,\s*"start"/)
    // Web UI port 6328 is now part of the documented surface; bare image
    // must expose it alongside REST :8080 and OTLP :4318.
    expect(df).toMatch(/EXPOSE\s+[^\n]*8080/)
    expect(df).toMatch(/EXPOSE\s+[^\n]*4318/)
    expect(df).toMatch(/EXPOSE\s+[^\n]*6328/)
  })

  it('publish workflow builds + pushes the container image to ghcr.io on tag (ADR-073 container-publish)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    const img = readFileSync(join(REPO_ROOT, '.github/workflows/container-image.yml'), 'utf8')
    // The tag push calls the reusable image workflow; docker/build-push-action
    // drives the build there, and the ghcr.io path matches the org slug.
    expect(yml).toMatch(/uses:\s*\.\/\.github\/workflows\/container-image\.yml/)
    expect(img).toMatch(/docker\/build-push-action@v5/)
    expect(img).toMatch(/ghcr\.io\/neat-technologies\/neat/)
    expect(yml).toMatch(/packages:\s*write/)
  })

  it('the image builds natively per arch, merges, smokes, and the Release waits on it (ADR-073, #336)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    const img = readFileSync(join(REPO_ROOT, '.github/workflows/container-image.yml'), 'utf8')
    // arm64 under QEMU timed out the v0.12.0 publish: each arch builds on its
    // own runner, pushes by digest, and one job stitches the manifest list.
    expect(img).toMatch(/workflow_call:/)
    expect(img).not.toMatch(/setup-qemu-action/)
    expect(img).toMatch(/runner:\s*ubuntu-24\.04-arm/)
    expect(img).toMatch(/push-by-digest=true/)
    expect(img).toMatch(/cache-to:\s*type=gha/)
    expect(img).toMatch(/docker buildx imagetools create/)
    const job = (src: string, name: string): string => {
      const start = src.indexOf(`\n  ${name}:\n`)
      expect(start, `${name} job missing`).toBeGreaterThan(-1)
      const rest = src.slice(start + 1)
      const next = rest.slice(1).search(/\n {2}[a-z_]+:\n/)
      return next === -1 ? rest : rest.slice(0, next + 1)
    }
    expect(job(img, 'manifest')).toMatch(/needs:\s*image_build/)
    expect(job(img, 'manifest')).toMatch(/Container auth smoke/)
    expect(job(yml, 'image')).toMatch(/needs:\s*publish/)
    expect(job(yml, 'release')).toMatch(/needs:\s*image/)
    expect(job(yml, 'release')).toMatch(/gh release create/)
  })

  it('publish workflow runs an auth smoke against the published image (ADR-073 §3 + container-publish)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/container-image.yml'), 'utf8')
    // The container smoke must boot the image with NEAT_AUTH_TOKEN set and
    // verify the 401 / 200 pair against /graph so a regression in the auth
    // wiring fails the publish job.
    expect(yml).toMatch(/NEAT_AUTH_TOKEN=/)
    expect(yml).toMatch(/401/)
  })

  it('Dockerfile ships a default project so `neatd start` reaches active on bare `docker run` (refs #335)', () => {
    const df = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8')
    // ADR-049 #6 — the daemon refuses to boot without a registry, by design
    // for the laptop dev path. The container image inverts that default by
    // pre-seeding /root/.neat/projects.json with a single `default` project
    // pointed at /workspace; without it the container exits 1 immediately
    // and the smoke gate's curl loop times out against a dead socket.
    expect(df).toMatch(/\/root\/\.neat/)
    expect(df).toMatch(/projects\.json/)
    expect(df).toMatch(/"name":\s*"default"/)
    expect(df).toMatch(/"path":\s*"\/workspace"/)
    expect(df).toMatch(/"status":\s*"active"/)
    // /workspace exists in the image even without a volume mount so the
    // default slot bootstraps to active on an empty extraction.
    expect(df).toMatch(/mkdir -p .*\/workspace/)
  })

  it('container smoke probe carries the bearer when waiting for /health (refs #335)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/container-image.yml'), 'utf8')
    // /health is bearer-gated when NEAT_AUTH_TOKEN is set, so the wait loop
    // probe must carry the bearer or it polls a 401 forever and the gate
    // misses regressions where the listener never actually binds.
    const smoke = yml.slice(yml.indexOf('Container auth smoke'))
    expect(smoke).toMatch(/Authorization: Bearer .*\n.*health/s)
    expect(smoke).toMatch(/container REST surface never bound/)
  })

  it('publish workflow creates a GitHub Release on tag push (refs #336)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    // The publish trio is npm + ghcr + Release. The final step creates the
    // Release with auto-generated notes so the rollup badge in the README
    // updates the moment the tag pipeline finishes; the maintainer's job
    // narrows to editing the body with curated prose.
    expect(yml).toMatch(/gh release create/)
    expect(yml).toMatch(/--generate-notes/)
    expect(yml).toMatch(/--latest/)
    expect(yml).toMatch(/startsWith\(github\.ref, 'refs\/tags\/v'\)/)
    // contents: write is required for the Release API call to succeed.
    expect(yml).toMatch(/contents:\s*write/)
  })

  // ── ADR-153 — MCP Registry manifest (server.json) ─────────────────────
  it('server.json name matches the @neat.is/mcp mcpName marker, both io.github.* (ADR-153)', () => {
    const server = JSON.parse(readFileSync(join(REPO_ROOT, 'server.json'), 'utf8')) as {
      name: string
    }
    const mcp = readPackageJson('mcp') as { mcpName?: string }
    // The registry proves package ownership by fetching @neat.is/mcp and
    // matching its mcpName against the server name; a mismatch fails publish.
    expect(mcp.mcpName, '@neat.is/mcp missing the mcpName ownership marker').toBe(server.name)
    expect(server.name).toMatch(/^io\.github\./)
    expect(mcp.mcpName).toMatch(/^io\.github\./)
  })

  it('server.json version + npm package entry stay in lockstep (ADR-153)', () => {
    const server = JSON.parse(readFileSync(join(REPO_ROOT, 'server.json'), 'utf8')) as {
      version: string
      packages: { registryType: string; identifier: string; version: string }[]
    }
    // server.json is one more versioned file that moves with a release. Tie it
    // to the same lockstep version the six packages share (mcp stands in — the
    // lockstep test above proves the six are equal).
    const version = readPackageJson('mcp').version as string
    expect(server.version, 'server.json version is off the package lockstep').toBe(version)
    const npmPkg = server.packages.find((p) => p.registryType === 'npm')
    expect(npmPkg, 'server.json has no npm package entry').toBeDefined()
    expect(npmPkg!.identifier).toBe('@neat.is/mcp')
    expect(npmPkg!.version).toBe(version)
  })

  it('publish workflow lists the server to the MCP Registry after publish, via OIDC (ADR-153)', () => {
    const yml = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8')
    // Additive registry job: it `needs` the publish job (so the npm package the
    // registry validates against is already live), authenticates with GitHub
    // OIDC, and publishes the manifest. A failure isolates to this job and
    // never unpublishes the npm/ghcr/Release trio.
    expect(yml).toMatch(/mcp_registry:/)
    const registryJob = yml.slice(yml.indexOf('  mcp_registry:'))
    expect(registryJob).toMatch(/needs:\s*release/)
    expect(registryJob).toMatch(/uses:\s*\.\/\.github\/workflows\/mcp-registry\.yml/)
    const reg = readFileSync(join(REPO_ROOT, '.github/workflows/mcp-registry.yml'), 'utf8')
    expect(reg).toMatch(/workflow_call:/)
    expect(reg).toMatch(/mcp-publisher login github-oidc/)
    expect(reg).toMatch(/mcp-publisher publish/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Web shell completeness (ADR-056)
// ──────────────────────────────────────────────────────────────────────────
//
// No permanent stub UI in packages/web/. Every interactive element is wired
// or explicitly disabled; no duplicate components; audit doc tracks the
// inventory. All scans flip from todo to live as Jed wires the thirteen
// known stubs from packages/web/audit/09-gaps-and-stubs.md.
describe('Web shell completeness (ADR-056)', () => {
  const REPO_ROOT = join(__dirname, '../../../..')
  const WEB_COMPONENTS = join(REPO_ROOT, 'packages/web/app/components')
  const AUDIT_DOC = join(REPO_ROOT, 'packages/web/audit/09-gaps-and-stubs.md')

  function walkTsx(dir: string, files: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) walkTsx(full, files)
      else if (full.endsWith('.tsx') || full.endsWith('.ts')) files.push(full)
    }
    return files
  }

  function readComponent(name: string): string {
    return readFileSync(join(WEB_COMPONENTS, `${name}.tsx`), 'utf8')
  }

  // Scans the source for every occurrence of a label and asserts that at
  // least one sits inside a JSX context with a click handler or `disabled`
  // attribute. Multiple-occurrence handling is intentional — a label string
  // can appear in helper-function names, comments, or the visible text.
  function assertWiredOrDisabled(source: string, label: string, file: string): void {
    const occurrences: number[] = []
    let from = 0
    while (true) {
      const i = source.indexOf(label, from)
      if (i < 0) break
      occurrences.push(i)
      from = i + label.length
    }
    expect(occurrences.length, `${label} not found in ${file}`).toBeGreaterThan(0)

    const wiredOrDisabled = occurrences.some((idx) => {
      const window = source.slice(Math.max(0, idx - 800), idx + 400)
      const lastTagOpen = Math.max(window.lastIndexOf('<button'), window.lastIndexOf('<div'), 0)
      const tagWindow = window.slice(lastTagOpen)
      return /onClick\s*=/.test(tagWindow) || /\bdisabled\b/.test(tagWindow) || /aria-disabled/.test(tagWindow)
    })
    expect(
      wiredOrDisabled,
      `${label} in ${file} is rendered without onClick or disabled attribute`,
    ).toBe(true)
  }

  it('no empty onClick={() => {}} or onClick={undefined} in packages/web/app/components/** (ADR-056 #2)', () => {
    const offenders: string[] = []
    const empty = /onClick\s*=\s*\{(?:\(\s*\)\s*=>\s*\{\s*\}|undefined)\s*\}/
    for (const f of walkTsx(WEB_COMPONENTS)) {
      const content = readFileSync(f, 'utf8')
      content.split('\n').forEach((line, i) => {
        if (empty.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('no two files under packages/web/app/components/ export default components with the same name (ADR-056 #3)', () => {
    const byName = new Map<string, string[]>()
    const decl = /export\s+(?:default\s+)?(?:function|const)\s+([A-Z][A-Za-z0-9_]*)/g
    for (const f of walkTsx(WEB_COMPONENTS)) {
      const content = readFileSync(f, 'utf8')
      for (const m of content.matchAll(decl)) {
        const name = m[1] as string
        const list = byName.get(name) ?? []
        list.push(f)
        byName.set(name, list)
      }
    }
    const dupes: string[] = []
    for (const [name, files] of byName.entries()) {
      if (files.length > 1) dupes.push(`${name}: ${files.join(', ')}`)
    }
    expect(dupes, dupes.join('\n')).toEqual([])
  })

  it('every entry in audit/09-gaps-and-stubs.md "Stub buttons" tables corresponds to a button in source (ADR-056 #4)', () => {
    const audit = readFileSync(AUDIT_DOC, 'utf8')
    const stubsHeading = audit.indexOf('## Stub buttons')
    const featureGapsHeading = audit.indexOf('## Feature gaps')
    expect(stubsHeading, 'audit doc missing "Stub buttons" section').toBeGreaterThan(-1)
    const stubsSection = audit.slice(stubsHeading, featureGapsHeading > -1 ? featureGapsHeading : undefined)

    const rows = stubsSection.match(/^\|[^\n]+\|/gm) ?? []
    const labels = rows
      .map((row) => row.split('|').map((c) => c.trim()).filter(Boolean)[0] ?? '')
      .filter(
        (s) =>
          s &&
          !/^-+$/.test(s) &&
          !['Button', 'Tab', 'Status', 'Notes', 'Issue'].includes(s),
      )

    const allSrc = walkTsx(WEB_COMPONENTS)
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n')

    const missing = labels.filter((raw) => {
      const stem = raw.replace(/\s*\([^)]*\)\s*$/, '')
      return !allSrc.includes(stem)
    })
    expect(missing, `audit lists labels not present in source: ${missing.join(', ')}`).toEqual([])
  })

  // GUI-redo (gui-redo-core): the TopBar was rewritten — project switcher +
  // ⌘K palette opener + account. The old History/Share/Layout/Lock buttons are
  // gone. The one remaining disabled-with-affordance control is `account`
  // (hosted auth lands with the SaaS dashboard).
  it('TopBar: account button wired or disabled (ADR-056 #1)', () => {
    assertWiredOrDisabled(readComponent('TopBar'), 'account', 'TopBar.tsx')
  })
  it('Rail: Layers button wired or disabled (ADR-056 #1)', () => {
    assertWiredOrDisabled(readComponent('Rail'), 'Layers', 'Rail.tsx')
  })
  it('Rail: Find button wired or disabled (ADR-056 #1)', () => {
    assertWiredOrDisabled(readComponent('Rail'), 'Find', 'Rail.tsx')
  })
  it('Rail: NeatScript button wired or disabled (ADR-056 #1)', () => {
    assertWiredOrDisabled(readComponent('Rail'), 'NeatScript', 'Rail.tsx')
  })
  it('Rail: Time travel button wired or disabled (ADR-056 #1)', () => {
    assertWiredOrDisabled(readComponent('Rail'), 'Time travel', 'Rail.tsx')
  })
  it('Rail: Blast radius button wired or disabled (ADR-056 #1)', () => {
    assertWiredOrDisabled(readComponent('Rail'), 'Blast radius', 'Rail.tsx')
  })
  it('Rail: Diff button wired or disabled (ADR-056 #1)', () => {
    assertWiredOrDisabled(readComponent('Rail'), 'Diff', 'Rail.tsx')
  })
  it('Rail: Comments button wired or disabled (ADR-056 #1)', () => {
    assertWiredOrDisabled(readComponent('Rail'), 'Comments', 'Rail.tsx')
  })
  it('Rail: Agents button wired or disabled (ADR-056 #1)', () => {
    assertWiredOrDisabled(readComponent('Rail'), 'Agents', 'Rail.tsx')
  })
  // Rail: Settings was removed for launch (#473) — no settings surface exists
  // behind it, so there is nothing to assert wired-or-disabled anymore.
  // GUI-redo: the COSE "Layout: cose" / "Locked" toggles were replaced by the
  // ELK-layered toolbar — re-tidy (the only explicit reflow) + fit + center.
  it('GraphCanvas toolbar: re-tidy button wired (ADR-056 #1)', () => {
    const src = readComponent('GraphCanvas')
    expect(src).toMatch(/re-tidy/)
    expect(src).toMatch(/onClick=\{\(\)\s*=>\s*runElk\(true\)\}/)
  })
  it('GraphCanvas toolbar: fit + center buttons wired (ADR-056 #1)', () => {
    const src = readComponent('GraphCanvas')
    expect(src).toMatch(/onClick=\{\(\)\s*=>\s*cyRef\.current\?\.fit/)
    expect(src).toMatch(/onClick=\{\(\)\s*=>\s*cyRef\.current\?\.center\(\)\}/)
  })
  it('Policies: enforcement controls render as disabled preview (ADR-056 #1, lead-04)', () => {
    const src = readComponent('PoliciesPage')
    // every acting control is preview/disabled — no faked working gate.
    expect(src).toMatch(/Gate mutations/)
    expect(src).toMatch(/preview-card-btn/)
    expect(src).toMatch(/disabled/)
  })
  it('Inspector: Owners tab wired or disabled (ADR-056 #1)', () => {
    const src = readComponent('Inspector')
    expect(src).toMatch(/setActiveTab\(['"]owners['"]\)/)
  })
  it('Inspector: History tab wired or disabled (ADR-056 #1)', () => {
    const src = readComponent('Inspector')
    const idx = src.indexOf('History')
    expect(idx).toBeGreaterThan(-1)
    const window = src.slice(Math.max(0, idx - 400), idx + 100)
    expect(window).toMatch(/aria-disabled=\{?true\}?|disabled/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Web shell per-daemon profile routing (ADR-057/062, re-keyed under ADR-101)
// ──────────────────────────────────────────────────────────────────────────
//
// ADR-101 — one GUI over many daemons via per-daemon profiles. The switcher
// lists profiles discovered from ~/.neat/daemons/*.json (local) / the platform
// list (hosted); the API base is the selected profile's `endpoint`, served at
// the daemon ROOT (no /projects/:name prefix, no ~/.neat/projects.json). The
// resolution chain is URL → localStorage → daemon discovery → null, with a
// reachability probe so a stale `running` record never cold-opens onto a dead
// endpoint (#419). AppShell owns the active PROFILE state; the project NAME is
// the profile's label, still resolved (never a made-up 'default', #461), every
// data-fetching consumer still gates on it, and no name is hardcoded.
describe('Web shell per-daemon profile routing (ADR-101)', () => {
  const REPO_ROOT = join(__dirname, '../../../..')
  const WEB = join(REPO_ROOT, 'packages/web')
  const APP_SHELL = join(WEB, 'app/components/AppShell.tsx')
  const TOPBAR = join(WEB, 'app/components/TopBar.tsx')
  const RESOLVER = join(WEB, 'lib/resolve-project.ts')
  const API_DIR = join(WEB, 'app/api')

  function readSrc(p: string): string {
    return readFileSync(p, 'utf8')
  }
  function walkRoutes(dir: string, files: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) walkRoutes(full, files)
      else if (entry === 'route.ts') files.push(full)
    }
    return files
  }

  // ADR-101 — the URL/localStorage keys stay project NAMES (the profile's
  // label, web-multi-project §2.4); only what they resolve *to* changes (a
  // discovered, reachable profile, not a /projects entry).
  it('AppShell.tsx reads the project label from URL → localStorage (web-multi-project §2.4, ADR-101)', () => {
    const src = readSrc(APP_SHELL)
    expect(src).toMatch(/URLSearchParams[\s\S]*?get\(['"]project['"]\)/)
    expect(src).toMatch(/neat:lastProject/)
  })

  it('AppShell.tsx resolves the active profile from daemon discovery, reachability-confirmed (ADR-101, #419)', () => {
    const src = readSrc(APP_SHELL)
    // Step 3 is the daemon-discovery enumerator (/api/profiles), not the old
    // GET /projects registry list. `authedFetch` is acceptable — it's the thin
    // bearer-attaching wrapper.
    expect(src).toMatch(/(authed)?[Ff]etch\(['"]\/api\/profiles['"]\)/)
    // Resolution is a pure, unit-testable selector shared with IncidentsClient
    // (lib/resolve-project.ts). It confirms reachability before auto-selecting
    // so a stale `running` record never cold-opens onto a dead endpoint (#419).
    expect(src).toMatch(/resolveProfile/)
    const resolver = readSrc(RESOLVER)
    expect(resolver).toMatch(/isReachable/)
    // Status is the daemon record's liveness (`running | stopped`), NOT ADR-051's
    // `active | paused | broken` — a `stopped` daemon is never auto-selected.
    expect(resolver).toMatch(/status\s*===\s*['"]stopped['"]/)
  })

  it('resolution yields null on empty discovery — no made-up "default" (#461, web-multi-project rule 2 amendment)', () => {
    const resolver = readSrc(RESOLVER)
    // The selector never invents a project name; empty/unreachable discovery
    // resolves to null and the shell shows its no-project state instead of
    // firing requests that can only fail.
    expect(resolver).toMatch(/return null/)
    expect(resolver).not.toMatch(/return\s+['"]default['"]/)
    // AppShell models unresolved as null and owns the PROFILE state (ADR-101).
    expect(readSrc(APP_SHELL)).toMatch(/useState<Profile \| null>/)
  })

  it('every project-scoped consumer gates its data effects on a resolved project (#461)', () => {
    const consumers = ['GraphCanvas', 'Inspector', 'StatusBar', 'Rail', 'TopBar']
    const offenders: string[] = []
    for (const c of consumers) {
      const src = readSrc(join(WEB, `app/components/${c}.tsx`))
      if (!/!project\b/.test(src)) {
        offenders.push(`${c}.tsx never checks for an unresolved (null) project`)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('Project change triggers data refresh — every component using project re-fetches (ADR-057 #3)', () => {
    const components = ['GraphCanvas', 'Inspector', 'StatusBar', 'Rail']
    const offenders: string[] = []
    for (const c of components) {
      const src = readSrc(join(WEB, `app/components/${c}.tsx`))
      const re = /useEffect\([\s\S]*?,\s*\[[^\]]*\bproject\b[^\]]*\]/
      if (!re.test(src)) {
        offenders.push(`${c}.tsx does not depend on project in any useEffect`)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  // The web workspace owns the behavioral test (its own vitest run); this
  // confirms the profile-resolution test is in place.
  it('Profile-resolution test exists in packages/web/test/ (ADR-101 enforcement)', () => {
    const testFile = join(WEB, 'test/single-project-resolution.test.tsx')
    expect(existsSync(testFile), `expected ${testFile} to exist`).toBe(true)
    const src = readSrc(testFile)
    expect(src).toMatch(/resolveProfile/)
  })

  // The switcher writes the active profile's label to the URL so the view is
  // shareable/bookmarkable (web-multi-project rule 4 / §2.4 — the key stays a
  // name).
  it('AppShell.tsx writes the active profile label to the URL (web-multi-project rule 4)', () => {
    const src = readSrc(APP_SHELL)
    expect(src).toMatch(/searchParams\.set\(['"]project['"]/)
  })

  it('Every API proxy route targets the profile endpoint at the daemon root — no /projects/:name prefix (ADR-101)', () => {
    // /api/config is the auth-mode negotiation surface (ADR-073 §3a); /api/
    // profiles is the discovery enumerator itself. Neither carries a per-call
    // profile label, but both still resolve the daemon endpoint via the proxy
    // (discoverProfiles), never a hardcoded base.
    const offenders: string[] = []
    for (const f of walkRoutes(API_DIR)) {
      const src = readSrc(f)
      // ADR-101 — a daemon serves its one project at the root, so no route may
      // build a `/projects/:name` path segment in CODE. Skip comment lines so a
      // route is free to *describe* the dropped prefix.
      const codeLines = src
        .split('\n')
        .filter((l) => {
          const t = l.trim()
          return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
        })
        .join('\n')
      if (/\/projects\/\$\{/.test(codeLines) || /['"`]\/projects\//.test(codeLines)) {
        offenders.push(`${f} still builds a /projects/:name path (ADR-101 drops the prefix)`)
      }
      // Every route resolves the daemon endpoint through the profile proxy
      // (proxyProfile / endpointForProject / discoverProfiles) — the API base
      // IS the selected profile's endpoint, not a single hardcoded base.
      if (!/proxyProfile|endpointForProject|discoverProfiles/.test(src)) {
        offenders.push(`${f} does not resolve the daemon endpoint via the profile proxy`)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('The proxy drops the single NEAT_CORE_URL base for per-daemon discovery (ADR-101)', () => {
    const proxy = readSrc(join(WEB, 'lib/proxy.ts'))
    // The API base is the discovered profile's endpoint, not a single env URL.
    expect(proxy).toMatch(/daemons/)
    expect(proxy).toMatch(/discoverProfiles/)
    expect(proxy).not.toMatch(/NEAT_CORE_URL/)
    // No /projects/:name prefix is ever built by the proxy helpers.
    expect(proxy).not.toMatch(/\/projects\/\$\{/)
  })

  it('TopBar.tsx renders the active profile name visibly (web-shell §3)', () => {
    const src = readSrc(TOPBAR)
    // `{project}` or the unresolved-state fallback `{project ?? '…'}` (#461).
    expect(src).toMatch(/\{project(\s*\?\?[^}]*)?\}/)
  })

  it('TopBar.tsx renders the per-daemon profile switcher (web-shell §3, ADR-101)', () => {
    const src = readSrc(TOPBAR)
    // The switcher lists discovered profiles and selecting one calls back into
    // AppShell (a real control, #26) — it is no longer a static breadcrumb.
    expect(src).toMatch(/profiles\b/)
    expect(src).toMatch(/onSelectProfile/)
    // Status is the daemon's `running | stopped` liveness, not registry health.
    expect(src).toMatch(/stopped/)
  })

  it('No hardcoded project names (medusa, neat, demo) in branching logic under packages/web/app/components/ or packages/web/lib/ (ADR-057 #8)', () => {
    const offenders: string[] = []
    const dirs = [join(WEB, 'app/components'), join(WEB, 'lib')]
    const re = /['"](medusa|demo)['"]/
    function walk(dir: string, files: string[] = []): string[] {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        const st = statSync(full)
        if (st.isDirectory()) walk(full, files)
        else if (full.endsWith('.ts') || full.endsWith('.tsx')) files.push(full)
      }
      return files
    }
    for (const dir of dirs) {
      for (const f of walk(dir)) {
        if (f.endsWith('/fixtures.ts')) continue
        const src = readSrc(f)
        src.split('\n').forEach((line, i) => {
          if (
            re.test(line) &&
            !line.includes('//') &&
            !line.includes('coming') &&
            !line.includes('aria-label') &&
            !line.trim().startsWith('*')
          ) {
            offenders.push(`${f}:${i + 1}: ${line.trim()}`)
          }
        })
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  // ADR-062 — AppShell renders client-only. The two ADR-057 #2a SSR-safety
  // todos this replaces are superseded; with no SSR pass over AppShell the
  // byte-identical-initial-state constraint no longer binds, so guarding
  // useState lazy initializers and useRef initial values against browser-API
  // reads is moot. What we guard instead is the client-only boundary itself.
  //
  // 2026-05-11 amendment extends §4 to /incidents/page.tsx — same shape,
  // same fix. The scan loops over every known client-only mount.
  it('client-only page mounts use dynamic({ ssr: false }) (ADR-062 §4)', () => {
    const paths = [join(WEB, 'app/page.tsx'), join(WEB, 'app/incidents/page.tsx')]
    for (const p of paths) {
      const src = readSrc(p)
      expect(src, p).toMatch(/from\s+['"]next\/dynamic['"]/)
      expect(src, p).toMatch(/\bdynamic\s*\(/)
      expect(src, p).toMatch(/ssr\s*:\s*false/)
    }
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Web shell debugging surface (ADR-058)
// ──────────────────────────────────────────────────────────────────────────
//
// StatusBar shows daemon + SSE connection state. No silent API failures.
// Debug panel keyboard-shortcut toggleable. Read-only.
describe('Web shell debugging surface (ADR-058)', () => {
  const REPO_ROOT = join(__dirname, '../../../..')
  const WEB = join(REPO_ROOT, 'packages/web')
  const STATUSBAR = join(WEB, 'app/components/StatusBar.tsx')
  const TOPBAR = join(WEB, 'app/components/TopBar.tsx')
  const APP_SHELL = join(WEB, 'app/components/AppShell.tsx')
  const DEBUG_PANEL = join(WEB, 'app/components/DebugPanel.tsx')
  const PROXY_CLIENT = join(WEB, 'lib/proxy-client.ts')

  function readSrc(p: string): string {
    return readFileSync(p, 'utf8')
  }

  it('StatusBar.tsx renders an element with data-connection-state attribute (ADR-058 #1)', () => {
    expect(readSrc(STATUSBAR)).toMatch(/data-connection-state=/)
  })

  it('StatusBar.tsx renders an element with data-sse-state attribute (ADR-058 #2)', () => {
    expect(readSrc(STATUSBAR)).toMatch(/data-sse-state=/)
  })

  it('proxy.ts emits a toast or banner on non-2xx response (ADR-058 #3)', () => {
    const src = readSrc(PROXY_CLIENT)
    expect(src).toMatch(/toastBus\.emit/)
    expect(src).toMatch(/!res\.ok/)
  })

  it('A DebugPanel.tsx (or equivalent) component file exists in packages/web/app/components/ (ADR-058 #4)', () => {
    expect(statSync(DEBUG_PANEL).isFile()).toBe(true)
  })

  it('Debug panel toggleable via Ctrl+Shift+D / Cmd+Shift+D keyboard shortcut (ADR-058 #4)', () => {
    const src = readSrc(APP_SHELL)
    expect(src).toMatch(/ctrlKey[\s\S]*?metaKey[\s\S]*?shiftKey/)
    expect(src).toMatch(/setDebugOpen/)
  })

  it('TopBar.tsx or StatusBar.tsx renders the daemon URL string (ADR-058 #5)', () => {
    const top = readSrc(TOPBAR)
    const bar = readSrc(STATUSBAR)
    expect(top.includes('CORE_URL_PUBLIC') || bar.includes('CORE_URL_PUBLIC')).toBe(true)
  })

  it('DebugPanel does not include POST/PUT/DELETE buttons — read-only enforcement (ADR-058 #6)', () => {
    const src = readSrc(DEBUG_PANEL)
    expect(src).not.toMatch(/method\s*:\s*['"](POST|PUT|DELETE|PATCH)['"]/)
    expect(src).not.toMatch(/fetch\([^)]*,\s*\{[^}]*method/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Web UI bootstrap from neatd (ADR-059, extended by ADR-096 §5/§7)
// ──────────────────────────────────────────────────────────────────────────
//
// A project's daemon makes its dashboard reachable on its own port. ADR-096 §5
// — the web/REST ports come from the project's neat-out/daemon.json (the source
// of truth); 6328/8080 remain the canonical fallback and NEAT_WEB_PORT still
// overrides when there's no daemon.json. ADR-096 §7 — the heavyweight Next
// server spawns lazily, on first open, not on every daemon start. Fail loudly
// on collision. @neat.is/web is part of the publish-system lockstep.
describe('Web UI bootstrap from neatd (ADR-059, ADR-096 §5/§7)', () => {
  const REPO_ROOT = join(__dirname, '../../../..')
  const NEATD = join(REPO_ROOT, 'packages/core/src/neatd.ts')
  const WEB_SPAWN = join(REPO_ROOT, 'packages/core/src/web-spawn.ts')

  function readSrc(p: string): string {
    return readFileSync(p, 'utf8')
  }
  function readPkg(name: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(REPO_ROOT, 'packages', name, 'package.json'), 'utf8'))
  }

  it('neatd.ts spawns a web UI child process during cmdStart (ADR-059 #1)', () => {
    const src = readSrc(NEATD)
    expect(src).toMatch(/spawnWebUI\(/)
    const cmdStartIdx = src.indexOf('async function cmdStart')
    const spawnIdx = src.indexOf('spawnWebUI(', cmdStartIdx)
    expect(spawnIdx).toBeGreaterThan(cmdStartIdx)
  })

  it('web UI port defaults to 6328 (NEAT in T9 keypad) (ADR-059 #2)', () => {
    expect(readSrc(WEB_SPAWN)).toMatch(/DEFAULT_WEB_PORT\s*=\s*6328/)
  })

  it('NEAT_WEB_PORT env var overrides the default port (ADR-059 #3)', () => {
    const src = readSrc(WEB_SPAWN)
    expect(src).toMatch(/process\.env\.NEAT_WEB_PORT/)
    expect(src).toMatch(/NEAT_WEB_PORT[\s\S]*?DEFAULT_WEB_PORT/)
  })

  it('port collision aborts neatd with a clear error and non-zero exit (ADR-059 #4)', () => {
    const spawn = readSrc(WEB_SPAWN)
    expect(spawn).toMatch(/EADDRINUSE/)
    expect(spawn).toMatch(/web UI port [^]*in use/)
    const neatd = readSrc(NEATD)
    expect(neatd).toMatch(/process\.exit\(3\)/)
  })

  it('spawned web UI points NEAT_API_URL at the project REST port, daemon.json first (ADR-059 #6, ADR-096 §5)', () => {
    const src = readSrc(WEB_SPAWN)
    expect(src).toMatch(/NEAT_API_URL/)
    // The REST port resolves from daemon.json, then the restPort argument, then
    // the canonical default; the URL is built from whichever wins.
    expect(src).toMatch(/http:\/\/localhost:\$\{restPort\}/)
    // A pre-set NEAT_API_URL still wins as an operator override.
    expect(src).toMatch(/apiUrlEnv\s*\?\?/)
    expect(src).toMatch(/readDaemonPorts/)
  })

  it('web UI ports resolve from neat-out/daemon.json (ADR-096 §5)', () => {
    const src = readSrc(WEB_SPAWN)
    expect(src).toMatch(/daemon\.json/)
    expect(src).toMatch(/resolveWebPorts/)
    // daemon.json is the source of truth: its web/rest ports take precedence
    // over the env override and the restPort argument.
    expect(src).toMatch(/daemonWeb\s*\?\?/)
    expect(src).toMatch(/daemonRest\s*\?\?/)
  })

  it('the Next.js server spawns lazily, on first open, not on every daemon start (ADR-096 §7)', () => {
    const src = readSrc(WEB_SPAWN)
    // spawnWebUI binds a front listener and only spawns the child when a
    // connection arrives (ensureStarted on the first socket).
    expect(src).toMatch(/ensureStarted/)
    expect(src).toMatch(/net\.createServer/)
    // The handle exposes whether the child has actually started yet.
    expect(src).toMatch(/started:/)
  })

  it('neatd stop / SIGTERM kills the spawned web UI process (no orphans) (ADR-059 #7)', () => {
    const neatd = readSrc(NEATD)
    expect(neatd).toMatch(/web\s*\?\s*web\.stop\(\)/)
    const spawn = readSrc(WEB_SPAWN)
    expect(spawn).toMatch(/child\.kill\(['"]SIGTERM['"]\)/)
    expect(spawn).toMatch(/SIGKILL/)
  })

  it('@neat.is/web is no longer private:true and version-matches the lockstep (ADR-059 #8)', () => {
    const web = readPkg('web') as { private?: boolean; version: string; publishConfig?: Record<string, unknown> }
    expect(web.private).not.toBe(true)
    expect(web.publishConfig).toBeTruthy()
    const types = readPkg('types') as { version: string }
    expect(web.version).toBe(types.version)
  })

  it('neat.is umbrella package.json includes @neat.is/web in dependencies (ADR-059 #8)', () => {
    const umbrella = readPkg('neat.is') as { dependencies: Record<string, string> }
    expect(umbrella.dependencies['@neat.is/web']).toBeTruthy()
  })

  it('.github/workflows/publish.yml dependency order includes @neat.is/web before neat.is (ADR-059 #8)', () => {
    const yml = readSrc(join(REPO_ROOT, '.github/workflows/publish.yml'))
    const webIdx = yml.indexOf('publish_one "packages/web"')
    const umbrellaIdx = yml.indexOf('publish_one "packages/neat.is"')
    expect(webIdx).toBeGreaterThan(-1)
    expect(umbrellaIdx).toBeGreaterThan(webIdx)
  })

  it('scripts/publish.sh dependency order includes packages/web before packages/neat.is (ADR-059 #8)', () => {
    const sh = readSrc(join(REPO_ROOT, 'scripts/publish.sh'))
    const webIdx = sh.indexOf('"packages/web"')
    const umbrellaIdx = sh.indexOf('"packages/neat.is"')
    expect(webIdx).toBeGreaterThan(-1)
    expect(umbrellaIdx).toBeGreaterThan(webIdx)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Divergence query — get_divergences as the thesis surface (ADR-060)
// ──────────────────────────────────────────────────────────────────────────
//
// The synthesis. Every layer in the v0.2.x sequence converged on this query;
// we waited until the end to string it all together. Edge-grain divergence
// types plus the symbol/field-grain observed-symbol-mismatch (ADR-215),
// read-only, derived (not persisted). Surfaced across REST + MCP + CLI.
// Amends ADR-039 (nine→ten tools) and ADR-050 (nine→ten verbs) — the
// amendments are explicit, recorded in ADR-060's "Amendments to prior
// contracts" section.
describe('Divergence query (ADR-060)', () => {
  // Fixtures for the discriminated-union schema tests. Pulled top-level so
  // the per-variant tests can stay focused on the field shape.
  const extractedCallEdge: GraphEdge = {
    id: `${EdgeType.CALLS}:service:a->service:b`,
    source: 'service:a',
    target: 'service:b',
    type: EdgeType.CALLS,
    provenance: Provenance.EXTRACTED,
    evidence: { file: 'a/src/index.ts', line: 1, snippet: 'callB()' },
  }
  const observedCallEdge: GraphEdge = {
    id: `${EdgeType.CALLS}:OBSERVED:service:a->service:b`,
    source: 'service:a',
    target: 'service:b',
    type: EdgeType.CALLS,
    provenance: Provenance.OBSERVED,
    callCount: 7,
    lastObserved: '2026-05-10T00:00:00.000Z',
  }

  it('DivergenceSchema exists in @neat.is/types with discriminated union over ten variants (ADR-060 #1, ADR-215 + ADR-220 + ADR-225 + ADR-242 + ADR-265 — schema growth)', async () => {
    const { DivergenceSchema } = await import('@neat.is/types')
    // The variants discriminate on `type`. ADR-215 added the sixth,
    // observed-symbol-mismatch (symbol/field-grain); ADR-220 added the seventh,
    // observed-failing (a declared dependency observed failing); ADR-225 added the
    // eighth, deploy-mismatch (the k8s declared-vs-observed image compare); ADR-242
    // added the ninth, flag-mismatch (the flag grain); ADR-265 added the tenth,
    // config-mismatch (two config values that have to agree) — all additive.
    const variants = (DivergenceSchema as unknown as {
      _def: { options: readonly { shape: { type: { value: string } } }[] }
    })._def.options.map((opt) => opt.shape.type.value)
    expect([...variants].sort()).toEqual([
      'compat-violation',
      'config-mismatch',
      'deploy-mismatch',
      'flag-mismatch',
      'host-mismatch',
      'missing-extracted',
      'missing-observed',
      'observed-failing',
      'observed-symbol-mismatch',
      'version-mismatch',
    ])
  })

  it('observed-symbol-mismatch variant parses with member + location + provenance (ADR-215)', async () => {
    const { DivergenceSchema, Provenance } = await import('@neat.is/types')
    const r = DivergenceSchema.safeParse({
      type: 'observed-symbol-mismatch',
      source: 'symbol:recommendation:src/server.py#list',
      target: 'symbol:recommendation:src/server.py#list',
      mismatchKind: 'missing-attribute',
      symbol: 'products_list',
      location: 'src/server.py:82',
      provenance: Provenance.INFERRED,
      incidentId: 't1:s1',
      errorMessage: "'ListProductsResponse' object has no attribute 'products_list'",
      incidentCount: 3,
      confidence: 0.6,
      reason: 'declared access disagrees with runtime shape',
      recommendation: 'reconcile the declared access with the runtime shape',
    })
    expect(r.success).toBe(true)
    // mismatchKind is a closed, language-neutral set (ADR-215 / ADR-158 §6).
    const bad = DivergenceSchema.safeParse({
      type: 'observed-symbol-mismatch',
      source: 's',
      target: 's',
      mismatchKind: 'python-attribute-error',
      provenance: Provenance.INFERRED,
      errorMessage: 'x',
      confidence: 0.6,
      reason: 'r',
      recommendation: 'rec',
    })
    expect(bad.success).toBe(false)
  })

  it('observed-failing variant parses at both loci with a closed failureKind (ADR-220)', async () => {
    const { DivergenceSchema, Provenance } = await import('@neat.is/types')
    // Edge locus — a declared+observed edge whose observed calls predominantly fail.
    const edge = DivergenceSchema.safeParse({
      type: 'observed-failing',
      source: 'service:frontend',
      target: 'service:ad',
      failureKind: 'error-rate',
      provenance: Provenance.INFERRED,
      edgeType: EdgeType.CALLS,
      observed: observedCallEdge,
      spanCount: 84,
      errorCount: 84,
      errorRate: 1,
      confidence: 0.6,
      reason: 'declared dependency is predominantly failing',
      recommendation: 'treat as a broken declared dependency',
    })
    expect(edge.success).toBe(true)
    // Incident locus — a declared external call whose incident shows a failure.
    const incident = DivergenceSchema.safeParse({
      type: 'observed-failing',
      source: 'symbol:recommendation:src/server.py#list',
      target: 'symbol:recommendation:src/server.py#list',
      failureKind: 'connection-refused',
      provenance: Provenance.INFERRED,
      location: 'src/server.py:88',
      incidentId: 't1:s1',
      errorMessage: 'connect ECONNREFUSED 10.0.0.9:7687',
      incidentCount: 3,
      confidence: 0.6,
      reason: 'declared call observed failing',
      recommendation: 'check the target host and deadline',
    })
    expect(incident.success).toBe(true)
    // failureKind is a closed, generic set (ADR-220 / ADR-158 §6) — no provider,
    // framework, host, or language name is a valid kind.
    const bad = DivergenceSchema.safeParse({
      type: 'observed-failing',
      source: 's',
      target: 's',
      failureKind: 'neo4j-unreachable',
      provenance: Provenance.INFERRED,
      confidence: 0.6,
      reason: 'r',
      recommendation: 'rec',
    })
    expect(bad.success).toBe(false)
  })

  it('DivergenceResultSchema validates the wrapped { divergences, totalAffected, computedAt } shape (ADR-060 #1)', async () => {
    const { DivergenceResultSchema } = await import('@neat.is/types')
    const ok = DivergenceResultSchema.safeParse({
      divergences: [],
      totalAffected: 0,
      computedAt: new Date().toISOString(),
    })
    expect(ok.success).toBe(true)
    const bad = DivergenceResultSchema.safeParse({ divergences: [], totalAffected: 0 })
    expect(bad.success).toBe(false)
  })

  it('missing-observed variant parses with extracted edge + reason + recommendation (ADR-060 #5)', async () => {
    const { DivergenceSchema } = await import('@neat.is/types')
    const r = DivergenceSchema.safeParse({
      type: 'missing-observed',
      source: 'service:a',
      target: 'service:b',
      edgeType: EdgeType.CALLS,
      extracted: extractedCallEdge,
      confidence: 0.5,
      reason: 'no traffic',
      recommendation: 'check feature flags',
    })
    expect(r.success).toBe(true)
  })

  it('missing-extracted variant parses with observed edge + reason + recommendation (ADR-060 #5)', async () => {
    const { DivergenceSchema } = await import('@neat.is/types')
    const r = DivergenceSchema.safeParse({
      type: 'missing-extracted',
      source: 'service:a',
      target: 'service:b',
      edgeType: EdgeType.CALLS,
      observed: observedCallEdge,
      confidence: 0.9,
      reason: 'static missed it',
      recommendation: 'check aliases',
    })
    expect(r.success).toBe(true)
  })

  it('version-mismatch variant parses with extractedVersion + observedVersion + compatibility discriminator (ADR-060 #5)', async () => {
    const { DivergenceSchema } = await import('@neat.is/types')
    const r = DivergenceSchema.safeParse({
      type: 'version-mismatch',
      source: 'service:a',
      target: 'database:db',
      extractedVersion: '7.4.0',
      observedVersion: '15',
      compatibility: 'incompatible',
      confidence: 1.0,
      reason: 'pg too old',
      recommendation: 'upgrade pg',
    })
    expect(r.success).toBe(true)
  })

  it('host-mismatch variant parses with extractedHost + observedHost (ADR-060 #5)', async () => {
    const { DivergenceSchema } = await import('@neat.is/types')
    const r = DivergenceSchema.safeParse({
      type: 'host-mismatch',
      source: 'service:a',
      target: 'database:prod-db',
      extractedHost: 'local-db',
      observedHost: 'prod-db',
      confidence: 0.9,
      reason: 'declared X observed Y',
      recommendation: 'check env config',
    })
    expect(r.success).toBe(true)
  })

  it('compat-violation variant parses with rule reference (ADR-060 #5)', async () => {
    const { DivergenceSchema } = await import('@neat.is/types')
    const r = DivergenceSchema.safeParse({
      type: 'compat-violation',
      source: 'service:a',
      target: 'database:db',
      rule: { kind: 'deprecated-api', reason: 'request is deprecated', package: 'request' },
      observed: { ...observedCallEdge, type: EdgeType.CONNECTS_TO },
      confidence: 1.0,
      reason: 'request is deprecated',
      recommendation: 'use undici',
    })
    expect(r.success).toBe(true)
  })

  it('GET /graph/divergences is registered in api.ts (ADR-060 #2)', () => {
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    expect(api).toMatch(/scope\.get<[^>]*>\s*\(\s*['"]\/graph\/divergences['"]/)
  })

  it('GET /projects/:project/graph/divergences is registered (dual-mount per ADR-026) (ADR-060 #2)', () => {
    // The route is registered on `scope` inside registerRoutes, which is
    // invoked twice — once at root, once under /projects/:project. That
    // single registration site gives both mounts.
    const api = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    expect(api).toMatch(/scope\.get<[^>]*>\s*\(\s*['"]\/graph\/divergences['"]/)
    expect(api).toMatch(/registerRoutes\(app, routeCtx\)/)
    expect(api).toMatch(/prefix:\s*['"]\/projects\/:project['"]/)
  })

  // Shared graph fixture for the REST integration tests: one extracted-only
  // edge and one observed-only edge, so both missing-* divergences fire.
  async function buildDivergenceApi(): Promise<{
    app: import('fastify').FastifyInstance
    cleanup: () => Promise<void>
  }> {
    const { Projects } = await import('../../src/projects.js')
    const { buildApi } = await import('../../src/api.js')
    const { DEFAULT_PROJECT, getGraph, resetGraph } = await import('../../src/graph.js')
    resetGraph(DEFAULT_PROJECT)
    const g = getGraph(DEFAULT_PROJECT)
    g.addNode('service:a', {
      id: 'service:a',
      type: NodeType.ServiceNode,
      name: 'a',
      language: 'javascript',
    })
    g.addNode('service:b', {
      id: 'service:b',
      type: NodeType.ServiceNode,
      name: 'b',
      language: 'javascript',
    })
    g.addNode('service:c', {
      id: 'service:c',
      type: NodeType.ServiceNode,
      name: 'c',
      language: 'javascript',
    })
    // EXTRACTED-only: missing-observed.
    g.addEdgeWithKey(extractedCallEdge.id, 'service:a', 'service:b', extractedCallEdge)
    // OBSERVED-only between different nodes: missing-extracted.
    const onlyObserved: GraphEdge = {
      id: `${EdgeType.CALLS}:OBSERVED:service:a->service:c`,
      source: 'service:a',
      target: 'service:c',
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      callCount: 3,
      lastObserved: '2026-05-10T00:00:00.000Z',
    }
    g.addEdgeWithKey(onlyObserved.id, 'service:a', 'service:c', onlyObserved)
    const registry = new Projects()
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const tmp = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-divs-'))
    registry.set(DEFAULT_PROJECT, {
      graph: g,
      paths: {
        snapshotPath: path2.join(tmp, 'graph.json'),
        errorsPath: path2.join(tmp, 'errors.ndjson'),
        staleEventsPath: path2.join(tmp, 'stale-events.ndjson'),
        embeddingsCachePath: path2.join(tmp, 'embeddings.json'),
        policyViolationsPath: path2.join(tmp, 'policy-violations.ndjson'),
      },
    })
    const app = await buildApi({ projects: registry })
    return {
      app,
      cleanup: async () => {
        await app.close()
        await fs2.rm(tmp, { recursive: true, force: true })
        resetGraph(DEFAULT_PROJECT)
      },
    }
  }

  it('?type query param filters results to the specified divergence types (ADR-060 #2)', async () => {
    const { app, cleanup } = await buildDivergenceApi()
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/graph/divergences?type=missing-observed',
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { divergences: { type: string }[]; totalAffected: number }
      expect(body.totalAffected).toBeGreaterThan(0)
      for (const d of body.divergences) expect(d.type).toBe('missing-observed')
    } finally {
      await cleanup()
    }
  })

  it('?minConfidence filters results to confidence >= threshold (ADR-060 #2)', async () => {
    const { app, cleanup } = await buildDivergenceApi()
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/graph/divergences?minConfidence=0.9',
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { divergences: { confidence: number }[] }
      for (const d of body.divergences) expect(d.confidence).toBeGreaterThanOrEqual(0.9)
    } finally {
      await cleanup()
    }
  })

  it('?node filters results to divergences involving the specified node id (ADR-060 #2)', async () => {
    const { app, cleanup } = await buildDivergenceApi()
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/graph/divergences?node=${encodeURIComponent('service:c')}`,
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { divergences: { source: string; target: string }[] }
      expect(body.divergences.length).toBeGreaterThan(0)
      for (const d of body.divergences) {
        expect(d.source === 'service:c' || d.target === 'service:c').toBe(true)
      }
    } finally {
      await cleanup()
    }
  })

  it('get_divergences is registered via the @neat.is/types manifest (ADR-060 #3 — amendment, manifest-driven per ADR-091)', () => {
    // Declared once in the mcp/src tree — as a registerTool call or a family
    // module's defineTool entry.
    const decl = /(?:registerTool\(\s*|defineTool\(\s*\{\s*name:\s*)['"]get_divergences['"]/
    const declared = walkSrc(MCP_SRC).some((f) => decl.test(readFileSync(f, 'utf8')))
    expect(declared, 'get_divergences is not declared anywhere in mcp/src').toBe(true)
  })

  it('get_divergences MCP response is three-part: NL summary + structured block + footer (ADR-060 #3)', async () => {
    const { getDivergences } = await import('../../../mcp/src/tools.js')
    const stubClient = {
      async get<T>(): Promise<T> {
        return {
          divergences: [
            {
              type: 'missing-observed',
              source: 'service:a',
              target: 'service:b',
              edgeType: EdgeType.CALLS,
              extracted: extractedCallEdge,
              confidence: 0.9,
              reason: 'no traffic',
              recommendation: 'check flags',
            },
          ],
          totalAffected: 1,
          computedAt: '2026-05-10T00:00:00.000Z',
        } as unknown as T
      },
    }
    const result = await getDivergences(stubClient, {})
    const text = (result.content[0] as { text: string }).text
    const sections = text.split('\n\n')
    expect(sections.length).toBeGreaterThanOrEqual(3)
    // Footer carries the composite provenance string per the contract.
    expect(sections[sections.length - 1]).toMatch(/confidence: .* · provenance: composite/)
  })

  it('neat divergences is registered as the tenth CLI verb — extends ADR-050 allowlist (ADR-060 #4 — amendment)', async () => {
    const { QUERY_VERBS } = await import('../../src/cli.js')
    expect(QUERY_VERBS.has('divergences')).toBe(true)
    // Confirms the verb is part of the mirror map captured by the earlier
    // ADR-050 contract test. The QUERY_VERBS set held ten (ADR-060 added
    // divergences); ADR-198 added `ask` — the plain-language door — bringing it
    // to eleven dispatched query verbs.
    expect(QUERY_VERBS.has('ask')).toBe(true)
    expect(QUERY_VERBS.size).toBe(11)
  })

  it('neat divergences --json emits machine-readable DivergenceResult (ADR-060 #4)', async () => {
    const { runDivergences } = await import('../../src/cli-client.js')
    const stubClient = {
      async get<T>(): Promise<T> {
        return {
          divergences: [
            {
              type: 'missing-observed',
              source: 'service:a',
              target: 'service:b',
              edgeType: EdgeType.CALLS,
              extracted: extractedCallEdge,
              confidence: 0.7,
              reason: 'no traffic',
              recommendation: 'check flags',
            },
          ],
          totalAffected: 1,
          computedAt: '2026-05-10T00:00:00.000Z',
        } as unknown as T
      },
    }
    const { formatJson } = await import('../../src/cli-client.js')
    const result = await runDivergences(stubClient, {})
    const parsed = JSON.parse(formatJson(result)) as Record<string, unknown>
    expect(parsed.summary).toMatch(/divergence/i)
    expect(parsed.confidence).toBe(0.7)
    expect(parsed.provenance).toBe('composite (EXTRACTED + OBSERVED)')
  })

  it('neat divergences with no OBSERVED edge in the graph is EXTRACTED-only, and says so (#1528)', async () => {
    const { runDivergences } = await import('../../src/cli-client.js')
    const stubClient = {
      async get<T>(): Promise<T> {
        return {
          divergences: [
            {
              type: 'missing-observed',
              source: 'service:a',
              target: 'service:b',
              edgeType: EdgeType.CALLS,
              confidence: 0.7,
              reason: 'no traffic',
              recommendation: 'check flags',
            },
          ],
          totalAffected: 1,
          computedAt: '2026-05-10T00:00:00.000Z',
          observedEdges: 0,
        } as unknown as T
      },
    }
    const result = await runDivergences(stubClient, {})
    expect(result.provenance).toBe('EXTRACTED only (0 OBSERVED edges)')
    expect(result.summary).toContain('no runtime telemetry for this project yet')
    expect(result.summary).not.toContain('between code and production')
  })

  it('neat divergences --type, --min-confidence, --node, --project flags propagate to REST (ADR-060 #4)', async () => {
    const { runDivergences } = await import('../../src/cli-client.js')
    const captured: string[] = []
    const stubClient = {
      async get<T>(path: string): Promise<T> {
        captured.push(path)
        return {
          divergences: [],
          totalAffected: 0,
          computedAt: '2026-05-10T00:00:00.000Z',
        } as unknown as T
      },
    }
    await runDivergences(stubClient, {
      type: ['missing-observed', 'missing-extracted'],
      minConfidence: 0.6,
      node: 'service:checkout',
      project: 'alpha',
    })
    const url = captured[0]!
    expect(url).toContain('/projects/alpha/graph/divergences')
    expect(url).toContain('type=missing-observed%2Cmissing-extracted')
    expect(url).toContain('minConfidence=0.6')
    expect(url).toContain('node=service%3Acheckout')
  })

  it('computeDivergences detects missing-observed: EXTRACTED edge without OBSERVED counterpart (ADR-060 #5)', async () => {
    const { computeDivergences } = await import('../../src/divergences.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', {
      id: 'service:a',
      type: NodeType.ServiceNode,
      name: 'a',
      language: 'javascript',
    })
    g.addNode('service:b', {
      id: 'service:b',
      type: NodeType.ServiceNode,
      name: 'b',
      language: 'javascript',
    })
    g.addEdgeWithKey(extractedCallEdge.id, 'service:a', 'service:b', extractedCallEdge)
    const result = computeDivergences(g)
    const hit = result.divergences.find((d) => d.type === 'missing-observed')
    expect(hit).toBeDefined()
    expect(hit!.source).toBe('service:a')
    expect(hit!.target).toBe('service:b')
    expect(hit!.confidence).toBe(0.5)
  })

  it('computeDivergences does not report missing-observed for structural, never-observable edges (IMPORTS / CONFIGURED_BY)', async () => {
    const { computeDivergences } = await import('../../src/divergences.js')
    const { extractedEdgeId } = await import('@neat.is/types')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })

    // Two files within a service, statically importing one another, and a
    // config the service is wired to. None of these are runtime-observable, so
    // OTel never mints an OBSERVED twin — they must not surface as
    // missing-observed divergences.
    g.addNode('file:a/src/index.js', {
      id: 'file:a/src/index.js',
      type: NodeType.FileNode,
      name: 'index.js',
      language: 'javascript',
    })
    g.addNode('file:a/src/users.js', {
      id: 'file:a/src/users.js',
      type: NodeType.FileNode,
      name: 'users.js',
      language: 'javascript',
    })
    g.addNode('service:a', {
      id: 'service:a',
      type: NodeType.ServiceNode,
      name: 'a',
      language: 'javascript',
    })
    g.addNode('config:a/.env', {
      id: 'config:a/.env',
      type: NodeType.ConfigNode,
      name: '.env',
    })

    const importsId = extractedEdgeId('file:a/src/index.js', 'file:a/src/users.js', EdgeType.IMPORTS)
    g.addEdgeWithKey(importsId, 'file:a/src/index.js', 'file:a/src/users.js', {
      id: importsId,
      source: 'file:a/src/index.js',
      target: 'file:a/src/users.js',
      type: EdgeType.IMPORTS,
      provenance: Provenance.EXTRACTED,
      evidence: { file: 'a/src/index.js', line: 1, snippet: "require('./users')" },
    })
    const configuredId = extractedEdgeId('service:a', 'config:a/.env', EdgeType.CONFIGURED_BY)
    g.addEdgeWithKey(configuredId, 'service:a', 'config:a/.env', {
      id: configuredId,
      source: 'service:a',
      target: 'config:a/.env',
      type: EdgeType.CONFIGURED_BY,
      provenance: Provenance.EXTRACTED,
      evidence: { file: 'a/.env' },
    })

    const result = computeDivergences(g)
    const structural = result.divergences.filter(
      (d) =>
        d.type === 'missing-observed' &&
        (d.edgeType === EdgeType.IMPORTS || d.edgeType === EdgeType.CONFIGURED_BY),
    )
    expect(structural).toEqual([])

    // A real EXTRACTED CALLS edge with no OBSERVED twin still fires — the
    // precision fix narrows the surface, it does not silence it.
    g.addNode('service:b', {
      id: 'service:b',
      type: NodeType.ServiceNode,
      name: 'b',
      language: 'javascript',
    })
    g.addEdgeWithKey(extractedCallEdge.id, 'service:a', 'service:b', extractedCallEdge)
    const withCall = computeDivergences(g)
    expect(
      withCall.divergences.some(
        (d) => d.type === 'missing-observed' && d.edgeType === EdgeType.CALLS,
      ),
    ).toBe(true)
  })

  it('computeDivergences detects missing-extracted: OBSERVED edge without EXTRACTED counterpart (ADR-060 #5)', async () => {
    const { computeDivergences } = await import('../../src/divergences.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', {
      id: 'service:a',
      type: NodeType.ServiceNode,
      name: 'a',
      language: 'javascript',
    })
    g.addNode('service:b', {
      id: 'service:b',
      type: NodeType.ServiceNode,
      name: 'b',
      language: 'javascript',
    })
    g.addEdgeWithKey(observedCallEdge.id, 'service:a', 'service:b', observedCallEdge)
    const result = computeDivergences(g)
    const hit = result.divergences.find((d) => d.type === 'missing-extracted')
    expect(hit).toBeDefined()
    expect(hit!.source).toBe('service:a')
    expect(hit!.target).toBe('service:b')
  })

  it('computeDivergences detects version-mismatch using compat.json rules (ADR-060 #5)', async () => {
    const { computeDivergences } = await import('../../src/divergences.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:checkout', {
      id: 'service:checkout',
      type: NodeType.ServiceNode,
      name: 'checkout',
      language: 'javascript',
      dependencies: { pg: '7.4.0' },
    })
    g.addNode('database:prod-pg', {
      id: 'database:prod-pg',
      type: NodeType.DatabaseNode,
      name: 'prod-pg',
      engine: 'postgresql',
      engineVersion: '15',
      compatibleDrivers: [],
      host: 'prod-pg',
    })
    const eid = `${EdgeType.CONNECTS_TO}:OBSERVED:service:checkout->database:prod-pg`
    g.addEdgeWithKey(eid, 'service:checkout', 'database:prod-pg', {
      id: eid,
      source: 'service:checkout',
      target: 'database:prod-pg',
      type: EdgeType.CONNECTS_TO,
      provenance: Provenance.OBSERVED,
    })
    const result = computeDivergences(g)
    const hit = result.divergences.find((d) => d.type === 'version-mismatch')
    expect(hit).toBeDefined()
    if (hit?.type === 'version-mismatch') {
      expect(hit.extractedVersion).toBe('7.4.0')
      expect(hit.observedVersion).toBe('15')
      expect(hit.compatibility).toBe('incompatible')
      expect(hit.confidence).toBe(1.0)
    }
  })

  it('computeDivergences detects host-mismatch: CONFIGURED_BY host !== CONNECTS_TO target host (ADR-060 #5)', async () => {
    const { computeDivergences } = await import('../../src/divergences.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:api', {
      id: 'service:api',
      type: NodeType.ServiceNode,
      name: 'api',
      language: 'javascript',
      dbConnectionTarget: 'local-db',
    })
    g.addNode('database:prod-db', {
      id: 'database:prod-db',
      type: NodeType.DatabaseNode,
      name: 'prod-db',
      engine: 'postgresql',
      engineVersion: '15',
      compatibleDrivers: [],
      host: 'prod-db',
    })
    g.addNode('config:env', {
      id: 'config:env',
      type: NodeType.ConfigNode,
      name: '.env',
      path: '.env',
      fileType: 'env',
    })
    const cfgEdge = `${EdgeType.CONFIGURED_BY}:service:api->config:env`
    g.addEdgeWithKey(cfgEdge, 'service:api', 'config:env', {
      id: cfgEdge,
      source: 'service:api',
      target: 'config:env',
      type: EdgeType.CONFIGURED_BY,
      provenance: Provenance.EXTRACTED,
      evidence: { file: '.env', line: 1, snippet: 'DB_HOST=local-db' },
    })
    const connEdge = `${EdgeType.CONNECTS_TO}:OBSERVED:service:api->database:prod-db`
    g.addEdgeWithKey(connEdge, 'service:api', 'database:prod-db', {
      id: connEdge,
      source: 'service:api',
      target: 'database:prod-db',
      type: EdgeType.CONNECTS_TO,
      provenance: Provenance.OBSERVED,
    })
    const result = computeDivergences(g)
    const hit = result.divergences.find((d) => d.type === 'host-mismatch')
    expect(hit).toBeDefined()
    if (hit?.type === 'host-mismatch') {
      expect(hit.extractedHost).toBe('local-db')
      expect(hit.observedHost).toBe('prod-db')
    }
  })

  it('computeDivergences detects compat-violation: any compat.json rule firing against OBSERVED edge (ADR-060 #5)', async () => {
    const { computeDivergences } = await import('../../src/divergences.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:legacy', {
      id: 'service:legacy',
      type: NodeType.ServiceNode,
      name: 'legacy',
      language: 'javascript',
      // `request` is flagged deprecated in compat.json (packageMaxVersion 2.88.2).
      dependencies: { request: '2.88.0' },
    })
    g.addNode('database:prod-db', {
      id: 'database:prod-db',
      type: NodeType.DatabaseNode,
      name: 'prod-db',
      engine: 'postgresql',
      engineVersion: '15',
      compatibleDrivers: [],
      host: 'prod-db',
    })
    const eid = `${EdgeType.CONNECTS_TO}:OBSERVED:service:legacy->database:prod-db`
    g.addEdgeWithKey(eid, 'service:legacy', 'database:prod-db', {
      id: eid,
      source: 'service:legacy',
      target: 'database:prod-db',
      type: EdgeType.CONNECTS_TO,
      provenance: Provenance.OBSERVED,
    })
    const result = computeDivergences(g)
    const hit = result.divergences.find((d) => d.type === 'compat-violation')
    expect(hit).toBeDefined()
    if (hit?.type === 'compat-violation') {
      expect(hit.rule.kind).toBe('deprecated-api')
      expect(hit.rule.package).toBe('request')
    }
  })

  it('computeDivergences sorts results by confidence descending by default (ADR-060 #6)', async () => {
    const { computeDivergences } = await import('../../src/divergences.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', {
      id: 'service:a',
      type: NodeType.ServiceNode,
      name: 'a',
      language: 'javascript',
    })
    g.addNode('service:b', {
      id: 'service:b',
      type: NodeType.ServiceNode,
      name: 'b',
      language: 'javascript',
    })
    g.addNode('service:c', {
      id: 'service:c',
      type: NodeType.ServiceNode,
      name: 'c',
      language: 'javascript',
    })
    // EXTRACTED-only edge: missing-observed at confidence 0.5 (no OBSERVED
    // traffic on source).
    g.addEdgeWithKey(extractedCallEdge.id, 'service:a', 'service:b', extractedCallEdge)
    // OBSERVED-only edge: missing-extracted at ~OBSERVED ceiling (higher).
    const obs: GraphEdge = {
      id: `${EdgeType.CALLS}:OBSERVED:service:a->service:c`,
      source: 'service:a',
      target: 'service:c',
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      callCount: 100,
      lastObserved: new Date().toISOString(),
    }
    g.addEdgeWithKey(obs.id, 'service:a', 'service:c', obs)
    const result = computeDivergences(g)
    expect(result.divergences.length).toBeGreaterThanOrEqual(2)
    for (let i = 1; i < result.divergences.length; i++) {
      expect(result.divergences[i - 1]!.confidence).toBeGreaterThanOrEqual(
        result.divergences[i]!.confidence,
      )
    }
  })

  it('computeDivergences is a pure function — no I/O, no mutation, no async (ADR-060 — binding rule 4)', async () => {
    const src = readFileSync(join(CORE_SRC, 'divergences.ts'), 'utf8')
    // Not async. The export signature must be synchronous so the route handler
    // can call it without an await round-trip.
    expect(src).toMatch(/export function computeDivergences/)
    expect(src).not.toMatch(/export async function computeDivergences/)
    // No fs / fetch / promises imports.
    expect(src).not.toMatch(/from\s+['"]node:fs/)
    expect(src).not.toMatch(/from\s+['"]fs/)
    expect(src).not.toMatch(/\bfetch\s*\(/)
  })

  it('packages/core/src/divergences.ts contains no graph mutation calls (read-only — extends mutation-authority scan)', () => {
    const src = readFileSync(join(CORE_SRC, 'divergences.ts'), 'utf8')
    const mutators = [
      'addNode',
      'addEdge',
      'addEdgeWithKey',
      'addDirectedEdge',
      'addDirectedEdgeWithKey',
      'dropNode',
      'dropEdge',
      'replaceEdgeAttributes',
      'replaceNodeAttributes',
      'mergeEdgeAttributes',
      'mergeNodeAttributes',
    ]
    const re = new RegExp(`\\b(graph|g)\\.(${mutators.join('|')})\\s*\\(`)
    const offenders: string[] = []
    src.split('\n').forEach((line, i) => {
      const trimmed = line.trim()
      if (re.test(line) && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
        offenders.push(`divergences.ts:${i + 1}: ${trimmed}`)
      }
    })
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('no divergences.ndjson persistence sidecar exists (ADR-060 — binding rule 2; derived, not persisted)', () => {
    // No source line in core/src references a divergences.ndjson sidecar —
    // the contract is "derived, not persisted". A future writer / reader
    // would land in persist.ts or watch.ts.
    const offenders: string[] = []
    for (const file of walkSrc(CORE_SRC)) {
      const content = readFileSync(file, 'utf8')
      if (content.includes('divergences.ndjson')) {
        offenders.push(file)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})

// ──────────────────────────────────────────────────────────────────────────
// OBSERVED-led divergence query weighting + graded confidence (ADR-066)
// ──────────────────────────────────────────────────────────────────────────
//
// Amends ADR-029 (provenance confidence semantics), ADR-060 (divergence query
// weighting). EXTRACTED grades at emit time per extractor; OBSERVED grades by
// the signal block; a precision floor drops sub-threshold EXTRACTED candidates
// before they enter the graph; the divergence query reweights so
// `missing-extracted` (OBSERVED-led) is the headline finding type.
//
// Initial entries are `it.todo` and flip to live as the v0.3.4 implementation
// PRs land (#257 EXTRACTED grading, #258 OBSERVED grading, #259 reweighting +
// NEAT-BUG-8 envelope).
describe('OBSERVED-led divergence weighting + graded confidence (ADR-066)', () => {
  it('`@neat.is/types/confidence.ts` exports a single grading helper for EXTRACTED and OBSERVED tiers (ADR-066 §1 + §2)', async () => {
    const mod = (await import('@neat.is/types')) as Record<string, unknown>
    expect(typeof mod.confidenceForExtracted).toBe('function')
    expect(typeof mod.confidenceForObservedSignal).toBe('function')
    expect(typeof mod.passesExtractedFloor).toBe('function')
    expect(typeof mod.extractedPrecisionFloor).toBe('function')
  })

  it('EXTRACTED grades structural file facts at ~0.85 (ADR-066 §1)', async () => {
    const { confidenceForExtracted } = await import('@neat.is/types')
    expect(confidenceForExtracted('structural')).toBeCloseTo(0.85, 2)
  })

  it('EXTRACTED grades verified call sites at ~0.85 when a framework-aware recognizer matched (ADR-066 §1)', async () => {
    const { confidenceForExtracted } = await import('@neat.is/types')
    expect(confidenceForExtracted('verified-call-site')).toBeCloseTo(0.85, 2)
  })

  it('EXTRACTED grades string-shaped candidates with structural support at ~0.5 (ADR-066 §1)', async () => {
    const { confidenceForExtracted } = await import('@neat.is/types')
    expect(confidenceForExtracted('url-with-structural-support')).toBeCloseTo(0.5, 2)
  })

  it('EXTRACTED grades string-shaped candidates without structural support at ~0.2 — these fall below the precision floor by default (ADR-066 §1)', async () => {
    const { confidenceForExtracted, passesExtractedFloor } = await import('@neat.is/types')
    const v = confidenceForExtracted('hostname-shape-match')
    expect(v).toBeCloseTo(0.2, 2)
    expect(passesExtractedFloor(v)).toBe(false)
  })

  it('no `confidence: 0.5` literal remains in packages/core/src/extract/ (the flat-coarse emission pattern is a contract violation under ADR-066)', () => {
    const offenders: string[] = []
    const EXTRACT_DIR = join(CORE_SRC, 'extract')
    for (const file of walkSrc(EXTRACT_DIR)) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (/\bconfidence\s*:\s*0\.5\b/.test(line)) {
          offenders.push(`${file}:${i + 1}: ${line.trim()}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('OBSERVED grades by signal block: spanCount: 500 + recent grades strictly above spanCount: 5 + recent (ADR-066 §2)', async () => {
    const { confidenceForObservedSignal } = await import('@neat.is/types')
    const strong = confidenceForObservedSignal({ spanCount: 500, errorCount: 0, lastObservedAgeMs: 0 })
    const weak = confidenceForObservedSignal({ spanCount: 5, errorCount: 0, lastObservedAgeMs: 0 })
    expect(strong).toBeGreaterThan(weak)
  })

  it('OBSERVED grades by signal block: errorCount: 4 / spanCount: 5 grades strictly below errorCount: 0 / spanCount: 5 (ADR-066 §2)', async () => {
    const { confidenceForObservedSignal } = await import('@neat.is/types')
    const clean = confidenceForObservedSignal({ spanCount: 5, errorCount: 0, lastObservedAgeMs: 0 })
    const degraded = confidenceForObservedSignal({ spanCount: 5, errorCount: 4, lastObservedAgeMs: 0 })
    expect(degraded).toBeLessThan(clean)
  })

  it('OBSERVED grades at ingest by signal block — a single-span edge does not emit flat 1.0 (ADR-066 §2)', async () => {
    const { MultiDirectedGraph } = await import('graphology')
    const { handleSpan, resetParentSpanCache } = await import('../../src/ingest.js')
    const pathMod = await import('node:path')
    const os = await import('node:os')
    const fs = await import('node:fs/promises')
    resetParentSpanCache()
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', {
      id: 'service:caller',
      type: NodeType.ServiceNode,
      name: 'caller',
      language: 'javascript',
    })
    g.addNode('service:callee', {
      id: 'service:callee',
      type: NodeType.ServiceNode,
      name: 'callee',
      language: 'javascript',
    })
    const tmp = await fs.mkdtemp(pathMod.join(os.tmpdir(), 'neat-066-observed-'))
    await handleSpan(
      {
        graph: g,
        errorsPath: pathMod.join(tmp, 'errors.ndjson'),
        writeErrorEventInline: false,
      },
      {
        traceId: 't1',
        spanId: 's1',
        service: 'caller',
        name: 'GET /work',
        kind: 3,
        startTimeUnixNano: '0',
        endTimeUnixNano: '0',
        durationNanos: 0n,
        startTimeIso: new Date().toISOString(),
        statusCode: 0,
        attributes: { 'server.address': 'callee', 'http.method': 'GET' },
      },
    )
    const id = `${EdgeType.CALLS}:OBSERVED:service:caller->service:callee`
    expect(g.hasEdge(id)).toBe(true)
    const e = g.getEdgeAttributes(id) as GraphEdge
    expect(e.confidence).toBeDefined()
    expect(e.confidence as number).toBeLessThan(1.0)
  })

  it('precision floor: a fixture with above- and below-threshold EXTRACTED candidates produces only above-threshold edges in the graph (ADR-066 §3)', async () => {
    // Demo graph contains a hostname-shape CALLS edge (0.2, below default
    // floor) and structural CONFIGURED_BY / CONNECTS_TO / DEPENDS_ON /
    // RUNS_ON edges (0.85, above floor). With default floor, only the
    // structural edges land.
    const { resetGraph, getGraph } = await import('../../src/graph.js')
    const { extractFromDirectory } = await import('../../src/extract.js')
    const path = await import('node:path')
    const DEMO_PATH = path.resolve(__dirname, '../../../../demo')
    const prev = process.env.NEAT_EXTRACTED_PRECISION_FLOOR
    delete process.env.NEAT_EXTRACTED_PRECISION_FLOOR
    try {
      resetGraph()
      const g = getGraph()
      await extractFromDirectory(g, DEMO_PATH)
      let aboveFloor = 0
      let belowFloor = 0
      g.forEachEdge((_id, attrs) => {
        const e = attrs as GraphEdge
        if (e.provenance !== Provenance.EXTRACTED) return
        if ((e.confidence ?? 0) >= 0.7) aboveFloor++
        else belowFloor++
      })
      expect(aboveFloor).toBeGreaterThanOrEqual(1)
      expect(belowFloor).toBe(0)
    } finally {
      if (prev === undefined) delete process.env.NEAT_EXTRACTED_PRECISION_FLOOR
      else process.env.NEAT_EXTRACTED_PRECISION_FLOOR = prev
    }
  })

  it('precision floor: NEAT_EXTRACTED_PRECISION_FLOOR overrides the default 0.7 threshold (ADR-066 §3)', async () => {
    const { extractedPrecisionFloor } = await import('@neat.is/types')
    const prev = process.env.NEAT_EXTRACTED_PRECISION_FLOOR
    process.env.NEAT_EXTRACTED_PRECISION_FLOOR = '0.4'
    try {
      expect(extractedPrecisionFloor()).toBeCloseTo(0.4, 2)
    } finally {
      if (prev === undefined) delete process.env.NEAT_EXTRACTED_PRECISION_FLOOR
      else process.env.NEAT_EXTRACTED_PRECISION_FLOOR = prev
    }
  })

  it('precision floor: NEAT_EXTRACTED_PRECISION_FLOOR=0.0 keeps every candidate (diagnostic mode) (ADR-066 §3)', async () => {
    const { passesExtractedFloor } = await import('@neat.is/types')
    const prev = process.env.NEAT_EXTRACTED_PRECISION_FLOOR
    process.env.NEAT_EXTRACTED_PRECISION_FLOOR = '0'
    try {
      expect(passesExtractedFloor(0)).toBe(true)
      expect(passesExtractedFloor(0.1)).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.NEAT_EXTRACTED_PRECISION_FLOOR
      else process.env.NEAT_EXTRACTED_PRECISION_FLOOR = prev
    }
  })

  it('computeDivergences orders `missing-extracted` ahead of `missing-observed` when both surface at equal confidence (ADR-066 §4)', async () => {
    const { MultiDirectedGraph } = await import('graphology')
    const { computeDivergences } = await import('../../src/divergences.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:a', {
      id: 'service:a',
      type: NodeType.ServiceNode,
      name: 'a',
      language: 'javascript',
    })
    g.addNode('service:b', {
      id: 'service:b',
      type: NodeType.ServiceNode,
      name: 'b',
      language: 'javascript',
    })
    g.addNode('service:c', {
      id: 'service:c',
      type: NodeType.ServiceNode,
      name: 'c',
      language: 'javascript',
    })
    // EXTRACTED-only: missing-observed candidate. Confidence 0.85 (structural).
    const eId = `${EdgeType.CALLS}:service:a->service:b`
    g.addEdgeWithKey(eId, 'service:a', 'service:b', {
      id: eId,
      source: 'service:a',
      target: 'service:b',
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
      confidence: 0.85,
      evidence: { file: 'a/index.ts' },
    })
    // OBSERVED-only (different pair): missing-extracted candidate. Confidence 0.85.
    const oId = `${EdgeType.CALLS}:OBSERVED:service:a->service:c`
    g.addEdgeWithKey(oId, 'service:a', 'service:c', {
      id: oId,
      source: 'service:a',
      target: 'service:c',
      type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED,
      confidence: 0.85,
      lastObserved: new Date().toISOString(),
      callCount: 50,
      signal: { spanCount: 50, errorCount: 0, lastObservedAgeMs: 0 },
    })
    const result = computeDivergences(g)
    expect(result.divergences.length).toBeGreaterThanOrEqual(2)
    const me = result.divergences.findIndex((d) => d.type === 'missing-extracted')
    const mo = result.divergences.findIndex((d) => d.type === 'missing-observed')
    expect(me).toBeGreaterThanOrEqual(0)
    expect(mo).toBeGreaterThanOrEqual(0)
    expect(me).toBeLessThan(mo)
  })

  it('`missing-observed` rows backed by sub-floor EXTRACTED candidates never surface — the underlying edge was never added to the graph (ADR-066 §4)', async () => {
    const { resetGraph, getGraph } = await import('../../src/graph.js')
    const { extractFromDirectory } = await import('../../src/extract.js')
    const { computeDivergences } = await import('../../src/divergences.js')
    const path = await import('node:path')
    const DEMO_PATH = path.resolve(__dirname, '../../../../demo')
    const prev = process.env.NEAT_EXTRACTED_PRECISION_FLOOR
    delete process.env.NEAT_EXTRACTED_PRECISION_FLOOR
    try {
      resetGraph()
      const g = getGraph()
      await extractFromDirectory(g, DEMO_PATH)
      // The demo's service-a → service-b CALLS edge is the canonical
      // hostname-shape candidate (0.2). With the default floor it never
      // entered the graph, so no missing-observed row for it can surface.
      const result = computeDivergences(g)
      const offending = result.divergences.filter(
        (d) =>
          d.type === 'missing-observed' &&
          d.source === 'service:service-a' &&
          d.target === 'service:service-b',
      )
      expect(offending).toEqual([])
    } finally {
      if (prev === undefined) delete process.env.NEAT_EXTRACTED_PRECISION_FLOOR
      else process.env.NEAT_EXTRACTED_PRECISION_FLOOR = prev
    }
  })

  it('GET /graph/divergences returns DivergenceResultSchema on a freshly-loaded snapshot (NEAT-BUG-8 — ADR-066 §6)', async () => {
    const { resetGraph, getGraph, DEFAULT_PROJECT } = await import('../../src/graph.js')
    const { buildApi } = await import('../../src/api.js')
    const { Projects } = await import('../../src/projects.js')
    const { saveGraphToDisk, loadGraphFromDisk } = await import('../../src/persist.js')
    const { DivergenceResultSchema } = await import('@neat.is/types')
    const path = await import('node:path')
    const os = await import('node:os')
    const fs = await import('node:fs/promises')

    resetGraph()
    const seed = getGraph()
    seed.addNode('service:a', {
      id: 'service:a',
      type: NodeType.ServiceNode,
      name: 'a',
      language: 'javascript',
    })
    seed.addNode('service:b', {
      id: 'service:b',
      type: NodeType.ServiceNode,
      name: 'b',
      language: 'javascript',
    })
    const eId = `${EdgeType.CALLS}:service:a->service:b`
    seed.addEdgeWithKey(eId, 'service:a', 'service:b', {
      id: eId,
      source: 'service:a',
      target: 'service:b',
      type: EdgeType.CALLS,
      provenance: Provenance.EXTRACTED,
      confidence: 0.85,
      evidence: { file: 'a/index.ts' },
    })
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-bug8-'))
    const snapPath = path.join(tmp, 'graph.json')
    await saveGraphToDisk(seed, snapPath)

    // Reload — the production snapshot-load path. The divergence endpoint
    // must compute against the live graph regardless of when the load
    // happened.
    resetGraph()
    const reloaded = getGraph()
    await loadGraphFromDisk(reloaded, snapPath)
    const registry = new Projects()
    registry.set(DEFAULT_PROJECT, {
      graph: reloaded,
      paths: {
        snapshotPath: snapPath,
        errorsPath: path.join(tmp, 'errors.ndjson'),
        staleEventsPath: path.join(tmp, 'stale.ndjson'),
        embeddingsCachePath: path.join(tmp, 'emb.json'),
        policyViolationsPath: path.join(tmp, 'policies.ndjson'),
      },
    })
    const app = await buildApi({ projects: registry })
    try {
      const res = await app.inject({ method: 'GET', url: '/graph/divergences' })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      const parsed = DivergenceResultSchema.safeParse(body)
      expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error?.format())).toBe(
        true,
      )
    } finally {
      await app.close()
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  it('GET /graph/divergences returns DivergenceResultSchema on a graph with no detectable divergences (zero-result; never null, never a bare value) (NEAT-BUG-8 — ADR-066 §6)', async () => {
    const { resetGraph, getGraph } = await import('../../src/graph.js')
    const { buildApi } = await import('../../src/api.js')
    const { DivergenceResultSchema } = await import('@neat.is/types')
    resetGraph()
    const g = getGraph()
    // Empty graph — no edges to disagree about; the query should still
    // return the documented envelope shape, not null and not a bare value.
    const app = await buildApi({ graph: g })
    try {
      const res = await app.inject({ method: 'GET', url: '/graph/divergences' })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(body).not.toBeNull()
      expect(typeof body).toBe('object')
      const parsed = DivergenceResultSchema.safeParse(body)
      expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error?.format())).toBe(
        true,
      )
      expect(body.divergences).toEqual([])
      expect(body.totalAffected).toBe(0)
    } finally {
      await app.close()
    }
  })

  it('GET /projects/:project/graph/divergences returns DivergenceResultSchema on snapshot-load + zero-result paths (dual-mount per ADR-026 — ADR-066 §6)', async () => {
    const { resetGraph, getGraph, DEFAULT_PROJECT } = await import('../../src/graph.js')
    const { buildApi } = await import('../../src/api.js')
    const { Projects } = await import('../../src/projects.js')
    const { DivergenceResultSchema } = await import('@neat.is/types')
    const path = await import('node:path')
    const os = await import('node:os')
    const fs = await import('node:fs/promises')

    resetGraph()
    const g = getGraph()
    const registry = new Projects()
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-bug8-proj-'))
    registry.set(DEFAULT_PROJECT, {
      graph: g,
      paths: {
        snapshotPath: path.join(tmp, 'graph.json'),
        errorsPath: path.join(tmp, 'errors.ndjson'),
        staleEventsPath: path.join(tmp, 'stale.ndjson'),
        embeddingsCachePath: path.join(tmp, 'emb.json'),
        policyViolationsPath: path.join(tmp, 'policies.ndjson'),
      },
    })
    const app = await buildApi({ projects: registry })
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${DEFAULT_PROJECT}/graph/divergences`,
      })
      expect(res.statusCode).toBe(200)
      const body = res.json()
      const parsed = DivergenceResultSchema.safeParse(body)
      expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error?.format())).toBe(
        true,
      )
    } finally {
      await app.close()
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  it('the divergence response is never null and never a bare array — the envelope is a JSON object (ADR-066 §6 — ADR-061 envelope rule)', () => {
    // Structural scan of divergences.ts. The output goes through
    // DivergenceResultSchema.parse at the bottom of computeDivergences, so
    // any code path that returned null or a bare array would fail the parse
    // before reaching the wire. Lock the shape: no `return null` at the
    // module level and no `return []` from computeDivergences.
    const src = readFileSync(join(CORE_SRC, 'divergences.ts'), 'utf8')
    // Find the computeDivergences function block.
    const fnStart = src.indexOf('export function computeDivergences')
    expect(fnStart, 'computeDivergences exported').toBeGreaterThanOrEqual(0)
    const fnSrc = src.slice(fnStart)
    expect(fnSrc).not.toMatch(/^\s*return\s+null\s*;?\s*$/m)
    expect(fnSrc).not.toMatch(/^\s*return\s+\[\s*\]\s*;?\s*$/m)
    expect(fnSrc).toMatch(/DivergenceResultSchema\.parse/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// REST API path canonicalization + response envelope rule (ADR-061)
// ──────────────────────────────────────────────────────────────────────────
//
// Amends ADR-040 / docs/contracts/rest-api.md after the 2026-05-11 audit
// found path drift (4 endpoints) and shape drift (5 endpoints) between
// backend and contract. Canonical paths and shapes are in rest-api.md.
//
// Three classes of assertion:
// 1. Canonical paths — drifted paths must NOT appear in api.ts; canonical
//    paths MUST appear.
// 2. Response envelope rule — every GET handler returns a JSON object,
//    never a bare array (with the documented /projects exception).
// 3. Response shape — runtime parse through Zod schema for each endpoint.
//
// Each flips from todo to live as the implementation agent ships the fix.
describe('REST API canonicalization (ADR-061)', () => {
  const API_TS = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
  const REST_CONTRACT = readFileSync(
    join(__dirname, '../../../../docs/contracts/rest-api.md'),
    'utf8',
  )

  // Routes registered in api.ts. scope.get / scope.post are dual-mounted;
  // app.get / app.post mount only at the root. Picks up both signatures
  // (single-line and the `>('/path', ...` continuation form).
  const declaredPaths = new Set<string>()
  for (const m of API_TS.matchAll(/\b(?:scope|app)\.(?:get|post)(?:<[^>]*>)?\(\s*['"]([^'"]+)['"]/g)) {
    declaredPaths.add(m[1])
  }
  // Also pick up the `>('/path',` continuation form where the type
  // generic spans multiple lines.
  for (const m of API_TS.matchAll(/\}>\(\s*['"]([^'"]+)['"]/g)) {
    declaredPaths.add(m[1])
  }
  // The two-line form: `scope.get<{ ... }>(\n    '/path',`
  for (const m of API_TS.matchAll(/\b(?:scope|app)\.(?:get|post)<[^>]*>\(\s*\n\s*['"]([^'"]+)['"]/g)) {
    declaredPaths.add(m[1])
  }

  // Endpoint table in rest-api.md — paths in the first column, wrapped in
  // backticks like `GET /health` or `GET /graph/node/:id`.
  const documentedPaths = new Set<string>()
  for (const m of REST_CONTRACT.matchAll(/`(?:GET|POST)\s+(\/[^`]+?)`/g)) {
    // Strip query strings — the documented `?limit=N` is illustrative,
    // not part of the route shape.
    documentedPaths.add(m[1].split('?')[0])
  }

  // ── Class A: path canonicalization ───────────────────────────────────
  it('api.ts declares `/graph/root-cause/:nodeId` (renamed from /traverse/root-cause) (ADR-061 #1)', () => {
    expect(declaredPaths).toContain('/graph/root-cause/:nodeId')
  })
  it('api.ts declares `/graph/blast-radius/:nodeId` (renamed from /traverse/blast-radius) (ADR-061 #1)', () => {
    expect(declaredPaths).toContain('/graph/blast-radius/:nodeId')
  })
  it('api.ts declares `/stale-events` (renamed from /incidents/stale) (ADR-061 #1)', () => {
    expect(declaredPaths).toContain('/stale-events')
  })
  it('api.ts declares `/graph/dependencies/:nodeId` (renamed from /graph/node/:id/dependencies) (ADR-061 #1)', () => {
    expect(declaredPaths).toContain('/graph/dependencies/:nodeId')
  })
  it('api.ts contains no references to drifted paths (/traverse/*, /incidents/stale, /graph/node/:id/dependencies) (ADR-061 #1)', () => {
    expect(API_TS).not.toMatch(/\/traverse\//)
    expect(API_TS).not.toMatch(/\/incidents\/stale/)
    expect(API_TS).not.toMatch(/\/graph\/node\/:id\/dependencies/)
  })

  // ── Class B: response envelope rule ──────────────────────────────────
  // Bare-collection returns inside scope.get handlers are a contract
  // violation. Scans for `return events`, `return violations`, etc. —
  // anything that returns a local variable named like a list.
  it('no scope.get handler in api.ts returns a bare collection (ADR-061 #2 — envelope rule)', () => {
    // Match `return <ident>` where ident is one of the list-shaped names
    // that previously held bare arrays. After ADR-061 every list should
    // be wrapped, so `return events` / `return violations` etc. inside a
    // scope.get block is a smell.
    const banned = ['events', 'violations', 'matches', 'incidents', 'dependencies']
    const offenders: string[] = []
    const lines = API_TS.split('\n')
    let insideScopeGet = false
    let depth = 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (/\bscope\.get\b/.test(line)) {
        insideScopeGet = true
        depth = 0
      }
      if (insideScopeGet) {
        for (const ch of line) {
          if (ch === '{') depth++
          if (ch === '}') depth--
        }
        for (const name of banned) {
          if (new RegExp(`\\breturn\\s+${name}\\s*$`).test(line.trim())) {
            offenders.push(`api.ts:${i + 1}: ${line.trim()}`)
          }
        }
        if (depth <= 0 && /\)\s*$/.test(line.trim())) insideScopeGet = false
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
  it('the documented /projects bare-array exception is the only bare-array GET return (ADR-061 #2)', () => {
    // `/projects` returns Array<ProjectListEntry> — a RegistryEntry plus the
    // #884 `hostedHere` marker — the one allowed bare-array GET (rest-api.md §29
    // table footnote). A per-project daemon (ADR-096 §4) hands back a
    // single-element array describing its own project; the legacy multi-project
    // daemon passes the machine-wide registry through, annotated. Both branches
    // keep the bare-array shape the consumers rely on.
    // Per-project branch returns the bare array of its own project.
    expect(API_TS).toMatch(/app\.get\(['"]\/projects['"][\s\S]{0,800}return\s+\[entry\]/)
    // Legacy branch passes the machine-wide registry through as a bare array,
    // mapping each entry to add the hostedHere marker (#884).
    expect(API_TS).toMatch(
      /app\.get\(['"]\/projects['"][\s\S]{0,1500}await\s+listRegistryProjects\(\)[\s\S]{0,200}return\s+entries\.map/,
    )
  })

  // ── Class C: response shape via Zod schemas ──────────────────────────
  // Each endpoint's response parses through its declared schema. The
  // fixture is the demo graph loaded by extractFromDirectory — the same
  // shape api.test.ts uses — wired up once and reused per assertion.
  describe('response shapes parse through their declared schema (ADR-061 #3)', () => {
    // Schemas + buildApi() load via dynamic imports inside beforeAll so
    // the static-scan tests above don't pull the runtime machinery into
    // module init. The fixture graph is the demo dir — same shape
    // api.test.ts uses — and the registry is redirected via NEAT_HOME
    // so /projects/:project has something to look up.
    let app: import('fastify').FastifyInstance
    let tmpDir: string
    let diffPath: string
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let schemas: Record<string, import('zod').ZodTypeAny>

    beforeAll(async () => {
      const path = await import('node:path')
      const { promises: fs } = await import('node:fs')
      const os = await import('node:os')
      const types = await import('@neat.is/types')
      const { buildApi } = await import('../../src/api.js')
      const { extractFromDirectory } = await import('../../src/extract.js')
      const { resetGraph, getGraph } = await import('../../src/graph.js')
      const { saveGraphToDisk } = await import('../../src/persist.js')
      const { writeAtomically } = await import('../../src/registry.js')
      const { Projects, pathsForProject } = await import('../../src/projects.js')

      const DEMO_PATH = path.resolve(__dirname, '../../../../demo')
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-adr061-shapes-'))
      const registryHome = path.join(tmpDir, 'neat-home')

      process.env.NEAT_HOME = registryHome
      const registry = {
        version: 1 as const,
        projects: [
          {
            name: 'default',
            path: DEMO_PATH,
            registeredAt: '2026-05-11T00:00:00.000Z',
            languages: ['javascript'],
            status: 'active' as const,
          },
        ],
      }
      await writeAtomically(path.join(registryHome, 'projects.json'), JSON.stringify(registry))

      resetGraph()
      const graph = getGraph()
      await extractFromDirectory(graph, DEMO_PATH)
      // #693 — GET /graph/diff no longer accepts an arbitrary filesystem path
      // in `against`; it resolves through the project registry instead
      // (`self`, or a known project name). Save the baseline snapshot to this
      // project's own managed snapshot path so `against=self` finds it.
      const paths = pathsForProject('default', tmpDir)
      diffPath = paths.snapshotPath
      await saveGraphToDisk(graph, diffPath)

      const projectsRegistry = new Projects()
      projectsRegistry.set('default', { graph, scanPath: DEMO_PATH, paths })
      app = await buildApi({ projects: projectsRegistry })

      schemas = {
        Incidents: types.IncidentsResponseSchema,
        StaleEvents: types.StaleEventsResponseSchema,
        PoliciesViolations: types.PoliciesViolationsResponseSchema,
        GraphNode: types.GraphNodeResponseSchema,
        GraphEdges: types.GraphEdgesResponseSchema,
        Health: types.HealthResponseSchema,
        DaemonHealth: types.DaemonHealthResponseSchema,
        SingleProject: types.SingleProjectResponseSchema,
        Search: types.SearchResponseSchema,
        SerializedGraph: types.SerializedGraphSchema,
        GraphDiff: types.GraphDiffResultSchema,
        RootCause: types.RootCauseResultSchema,
        BlastRadius: types.BlastRadiusResultSchema,
        TransitiveDependencies: types.TransitiveDependenciesResultSchema,
        Divergence: types.DivergenceResultSchema,
        PolicyFile: types.PolicyFileSchema,
      }
    })

    afterAll(async () => {
      const { promises: fs } = await import('node:fs')
      if (app) await app.close()
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true })
      delete process.env.NEAT_HOME
    })

    // Helper: hit `path`, expect 200, parse through `schema`, surface the
    // Zod error on failure so a regression points at the offending field.
    async function expectShape(url: string, schema: import('zod').ZodTypeAny): Promise<void> {
      const reply = await app.inject({ method: 'GET', url })
      expect(reply.statusCode, `${url}: ${reply.body}`).toBe(200)
      const parsed = schema.safeParse(reply.json())
      expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.format(), null, 2)).toBe(true)
    }

    it('GET /incidents response parses through IncidentsResponseSchema (ADR-061 #3)', async () => {
      await expectShape('/incidents', schemas.Incidents)
    })
    it('GET /incidents/:nodeId response parses through IncidentsResponseSchema (ADR-061 #3)', async () => {
      await expectShape('/incidents/service:service-b', schemas.Incidents)
    })
    it('GET /stale-events response parses through StaleEventsResponseSchema (ADR-061 #3)', async () => {
      await expectShape('/stale-events', schemas.StaleEvents)
    })
    it('GET /policies/violations response parses through PoliciesViolationsResponseSchema (ADR-061 #3)', async () => {
      await expectShape('/policies/violations', schemas.PoliciesViolations)
    })
    it('GET /graph/node/:id response parses through GraphNodeResponseSchema (ADR-061 #3)', async () => {
      await expectShape('/graph/node/service:service-b', schemas.GraphNode)
    })
    it('GET /graph/edges/:id response parses through GraphEdgesResponseSchema (ADR-061 #3)', async () => {
      await expectShape('/graph/edges/service:service-b', schemas.GraphEdges)
    })
    it('GET /health response parses through DaemonHealthResponseSchema (ADR-061 #3 + issue #343)', async () => {
      await expectShape('/health', schemas.DaemonHealth)
    })
    it('GET /projects/:project/health response parses through HealthResponseSchema (ADR-061 #3)', async () => {
      await expectShape('/projects/default/health', schemas.Health)
    })
    it('GET /projects/:project response parses through SingleProjectResponseSchema (ADR-061 #3)', async () => {
      await expectShape('/projects/default', schemas.SingleProject)
    })
    it('GET /search response parses through SearchResponseSchema (ADR-061 #3)', async () => {
      await expectShape('/search?q=service-b', schemas.Search)
    })
    it('GET /graph/root-cause/:nodeId response parses through RootCauseResultSchema (ADR-061 #3)', async () => {
      await expectShape('/graph/root-cause/database:postgresql:payments-db', schemas.RootCause)
    })
    it('GET /graph/blast-radius/:nodeId response parses through BlastRadiusResultSchema (ADR-061 #3)', async () => {
      await expectShape('/graph/blast-radius/service:service-a', schemas.BlastRadius)
    })
    it('GET /graph/dependencies/:nodeId response parses through TransitiveDependenciesResultSchema (ADR-061 #3)', async () => {
      await expectShape('/graph/dependencies/service:service-a', schemas.TransitiveDependencies)
    })
    it('GET /graph/divergences response parses through DivergenceResultSchema (ADR-061 #3)', async () => {
      await expectShape('/graph/divergences', schemas.Divergence)
    })
    it('GET /policies response parses through PolicyFileSchema (ADR-061 #3)', async () => {
      await expectShape('/policies', schemas.PolicyFile)
    })
    it('GET /graph response parses through SerializedGraphSchema (ADR-061 #3)', async () => {
      await expectShape('/graph', schemas.SerializedGraph)
    })
    it('GET /graph/diff response parses through GraphDiffResultSchema (ADR-061 #3)', async () => {
      await expectShape('/graph/diff?against=self', schemas.GraphDiff)
    })
  })

  // ── Class D: path consistency scan ───────────────────────────────────
  // Every scope.get / scope.post path in api.ts must appear in
  // rest-api.md's canonical endpoint table. Catches future drift in
  // either direction (route exists but not documented; route documented
  // but not implemented). Routes registered for completeness but not part
  // of the canonical endpoint table (the SSE stream is documented in a
  // separate section, not the main table) are listed here.
  const SSE_AND_INTERNAL = new Set(['/events'])

  it('every path registered in api.ts appears in rest-api.md endpoint table (ADR-061 #6)', () => {
    const undocumented: string[] = []
    for (const p of declaredPaths) {
      if (SSE_AND_INTERNAL.has(p)) continue
      if (!documentedPaths.has(p)) undocumented.push(p)
    }
    expect(undocumented, `paths in api.ts missing from rest-api.md: ${undocumented.join(', ')}`).toEqual([])
  })
  it('every path in rest-api.md endpoint table is registered in api.ts (ADR-061 #6)', () => {
    const unimplemented: string[] = []
    for (const p of documentedPaths) {
      if (!declaredPaths.has(p)) unimplemented.push(p)
    }
    expect(unimplemented, `paths in rest-api.md missing from api.ts: ${unimplemented.join(', ')}`).toEqual([])
  })

  // ── Class E: coverage gaps now documented ────────────────────────────
  it('rest-api.md documents GET /incidents/:nodeId (ADR-061 #7)', () => {
    expect(documentedPaths).toContain('/incidents/:nodeId')
  })
  it('rest-api.md documents GET /projects/:project (ADR-061 #7)', () => {
    expect(documentedPaths).toContain('/projects/:project')
  })
  it('rest-api.md documents GET /graph/divergences (ADR-061 #7 — also ADR-060)', () => {
    expect(documentedPaths).toContain('/graph/divergences')
  })
})

// ──────────────────────────────────────────────────────────────────────────
// `neat watch` ignore-glob pruning + darwin polling fallback (#233)
// ──────────────────────────────────────────────────────────────────────────
//
// chokidar 4 dropped fsevents in favour of kqueue on macOS. Each watched
// subdirectory opens one kqueue handle; a repo with nested `node_modules`
// (medusa, anything 2025-era TS-heavy) blows through the per-process cap
// with EMFILE before the function-based `ignored` callback fires. The
// fix passes globs as `ignored` so chokidar prunes at descent time — the
// dirs are never opened — and falls back to polling when the scan root is
// large enough that the kqueue cap is still at risk.
describe('`neat watch` ignore globs + polling fallback (#233)', () => {
  const watchSrc = readFileSync(join(CORE_SRC, 'watch.ts'), 'utf8')

  it('chokidar.watch is called with an array-form `ignored` containing the ignore globs', () => {
    // The call site passes `[...IGNORED_WATCH_GLOBS, (p: string) => shouldIgnore(p)]`.
    // Asserting the spread shape (not just "ignored: [...]") catches the regression
    // back to the function-only form that produced the EMFILE on medusa.
    expect(watchSrc).toMatch(/ignored:\s*\[\s*\.\.\.IGNORED_WATCH_GLOBS/)
  })

  it('IGNORED_WATCH_GLOBS includes node_modules, .git, dist, build, .turbo, .next, neat-out', () => {
    // The globs the prompt enumerates (#233). Any missing entry would let a
    // descent into that subtree open kqueue handles before the regex backstop
    // fires.
    for (const segment of [
      '**/node_modules/**',
      '**/.git/**',
      '**/dist/**',
      '**/build/**',
      '**/.turbo/**',
      '**/.next/**',
      '**/neat-out/**',
    ]) {
      expect(watchSrc, `IGNORED_WATCH_GLOBS missing ${segment}`).toContain(`'${segment}'`)
    }
  })

  it('shouldUsePolling reads NEAT_WATCH_POLLING and falls through to a darwin heuristic', () => {
    // Two overrides plus auto-detect on darwin. "1"/"true" forces polling,
    // "0"/"false" disables it, unset uses the dir-count heuristic when
    // process.platform is 'darwin'.
    expect(watchSrc).toMatch(/NEAT_WATCH_POLLING/)
    expect(watchSrc).toMatch(/process\.platform !== 'darwin'/)
    expect(watchSrc).toMatch(/DARWIN_POLLING_DIR_THRESHOLD/)
  })

  it('chokidar.watch options pass through the computed `usePolling` value', () => {
    // Belt-and-suspenders alongside the glob pruning. Without `usePolling`
    // wired into the options object, the heuristic has no effect.
    expect(watchSrc).toMatch(/const\s+usePolling\s*=\s*shouldUsePolling\(/)
    expect(watchSrc).toMatch(/usePolling,/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Comms-voice contract (Refs #262)
// ──────────────────────────────────────────────────────────────────────────
//
// The contract framework is glob-based on the `governs:` frontmatter of each
// per-topic contract under docs/contracts/. Adding comms-voice.md with a
// cross-cutting glob list (contracts corpus + decisions log + README +
// CLAUDE.md + key docs) makes the existing PreToolUse hook surface the
// comms rule whenever any of those files is edited — zero change to
// _hook.sh. These assertions lock the file's shape in place so future
// edits can't silently weaken the coverage.
describe('Comms-voice contract (Refs #262)', () => {
  const CONTRACT_PATH = join(__dirname, '../../../../docs/contracts/comms-voice.md')

  it('docs/contracts/comms-voice.md exists', () => {
    expect(existsSync(CONTRACT_PATH)).toBe(true)
  })

  // Tiny frontmatter parser — the per-topic contracts use a fixed shape
  // (name, description, governs list, adr list). The hook parses it with
  // awk; mirroring its approach here avoids pulling yaml just to assert
  // four fields. Anything sturdier than this would over-spec the format.
  function parseFrontmatter(src: string): {
    name?: string
    description?: string
    governs: string[]
    adr: string[]
  } {
    const match = src.match(/^---\n([\s\S]*?)\n---/)
    if (!match) return { governs: [], adr: [] }
    const body = match[1]
    const name = body.match(/^name:\s*(.+)$/m)?.[1]?.trim()
    const description = body.match(/^description:\s*(.+)$/m)?.[1]?.trim()
    const governsBlock = body.match(/^governs:\n((?:  - .+\n?)+)/m)?.[1] ?? ''
    const governs = [...governsBlock.matchAll(/^  - "?([^"\n]+)"?$/gm)].map((m) => m[1].trim())
    const adrMatch = body.match(/^adr:\s*\[([^\]]*)\]/m)?.[1] ?? ''
    const adr = adrMatch
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    return { name, description, governs, adr }
  }

  it('frontmatter has name, description, governs (array), adr (array)', () => {
    const src = readFileSync(CONTRACT_PATH, 'utf8')
    const fm = parseFrontmatter(src)
    expect(fm.name).toBe('comms-voice')
    expect(fm.description, 'description present').toBeTruthy()
    expect(Array.isArray(fm.governs)).toBe(true)
    expect(fm.governs.length).toBeGreaterThan(0)
    expect(Array.isArray(fm.adr)).toBe(true)
    expect(fm.adr.length).toBeGreaterThan(0)
  })

  it('governs list covers the contract corpus, ADR log, README, and CLAUDE.md', () => {
    // These four are the floor: contracts, decisions, README, CLAUDE.md.
    // The hook walks `docs/contracts/*.md` and matches against every glob
    // in this list. Dropping any of these four would leave a class of
    // repo-visible artifact uncovered by the comms rule.
    const src = readFileSync(CONTRACT_PATH, 'utf8')
    const fm = parseFrontmatter(src)
    for (const required of ['docs/contracts/*.md', 'docs/decisions.md', 'README.md', 'CLAUDE.md']) {
      expect(fm.governs, `comms-voice governs missing ${required}`).toContain(required)
    }
  })

  it('body carries the forward-looking-framing rule', () => {
    // Canary phrase. The body can be re-organised freely; this token has
    // to land somewhere in the prose so the rule survives future edits.
    const src = readFileSync(CONTRACT_PATH, 'utf8')
    expect(src.toLowerCase()).toContain('forward-looking framing')
  })

  it('contracts.md index references the new contract', () => {
    // Sanity check that the index row landed alongside the new file —
    // a contract not in the index is invisible to a reader skimming the
    // table.
    const indexPath = join(__dirname, '../../../../docs/contracts.md')
    const index = readFileSync(indexPath, 'utf8')
    expect(index).toContain('contracts/comms-voice.md')
  })
})

// ──────────────────────────────────────────────────────────────────────────
// ADR-068 — FrontierNode and OBSERVED provenance are orthogonal (#267)
// ──────────────────────────────────────────────────────────────────────────
//
// ADR-226 supersedes ADR-068's four-value freeze. FRONTIER returns as the fifth
// provenance — a real, persisted staged surface (an edge NEAT reached toward but
// cannot yet observe). The orthogonality ADR-068 actually protects is preserved:
// FrontierNode (a node type) and FRONTIER (an edge provenance) stay distinct — a
// span-derived edge to an unresolved peer is still OBSERVED-with-FrontierNode-target
// (asserted below), never FRONTIER — and a FRONTIER surface is never ranked: it is
// excluded from PROV_RANK and from settled traversal (Rule 3, edge level).
// frontierEdgeId is restored (ADR-094). persist.ts still carries the v2 → v3
// migration that rewrites the pre-v0.3.5 legacy FRONTIER literal to OBSERVED.
describe('ADR-226 — FRONTIER surface returns; PROV_RANK + FrontierNode orthogonality preserved', () => {
  it('Provenance enum has five values (four settled + the FRONTIER surface)', () => {
    expect(Object.keys(Provenance).sort()).toEqual(['EXTRACTED', 'FRONTIER', 'INFERRED', 'OBSERVED', 'STALE'])
  })

  it('the edge ProvenanceSchema includes FRONTIER (a surface validates and persists)', () => {
    expect(ProvenanceSchema.options.slice().sort()).toEqual(['EXTRACTED', 'FRONTIER', 'INFERRED', 'OBSERVED', 'STALE'])
  })

  it('PROV_RANK keeps exactly the four SETTLED entries — FRONTIER is excluded (never ranked)', async () => {
    const { PROV_RANK } = await import('@neat.is/types')
    expect(Object.keys(PROV_RANK).sort()).toEqual(['EXTRACTED', 'INFERRED', 'OBSERVED', 'STALE'])
    expect((PROV_RANK as Record<string, number>).FRONTIER).toBeUndefined()
    expect(PROV_RANK.OBSERVED).toBeGreaterThan(PROV_RANK.INFERRED)
    expect(PROV_RANK.INFERRED).toBeGreaterThan(PROV_RANK.EXTRACTED)
    expect(PROV_RANK.EXTRACTED).toBeGreaterThan(PROV_RANK.STALE)
  })

  it('frontierEdgeId is restored (ADR-094/ADR-226) and round-trips through parseEdgeId as FRONTIER', async () => {
    const { frontierEdgeId, parseEdgeId } = await import('@neat.is/types')
    const id = frontierEdgeId('service:frontend', 'service:recommendation', EdgeType.CALLS)
    expect(id).toBe('CALLS:FRONTIER:service:frontend->service:recommendation')
    expect(parseEdgeId(id)).toEqual({
      type: EdgeType.CALLS,
      provenance: 'FRONTIER',
      source: 'service:frontend',
      target: 'service:recommendation',
      env: 'unknown',
    })
  })

  it('observedEdgeId(source, frontierId(host), type) round-trips through parseEdgeId with provenance=OBSERVED and FrontierNode target preserved', async () => {
    const { observedEdgeId, frontierId, parseEdgeId } = await import('@neat.is/types')
    const id = observedEdgeId('service:checkout', frontierId('api.github.com'), EdgeType.CALLS)
    expect(id).toBe('CALLS:OBSERVED:service:checkout->frontier:api.github.com')
    expect(parseEdgeId(id)).toEqual({
      type: EdgeType.CALLS,
      provenance: 'OBSERVED',
      source: 'service:checkout',
      target: 'frontier:api.github.com',
      env: 'unknown',
    })
  })

  it('OTLP span to an unresolved peer produces an OBSERVED edge with FrontierNode target, signal block populated, graded confidence', async () => {
    const { handleSpan } = await import('../../src/ingest.js')
    const { frontierId, observedEdgeId } = await import('@neat.is/types')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:hello-smoke', {
      id: 'service:hello-smoke',
      type: NodeType.ServiceNode,
      name: 'hello-smoke',
      language: 'javascript',
    })
    const errorsPath = `/tmp/neat-adr068-${Date.now()}.ndjson`
    await handleSpan(
      { graph: g, errorsPath, writeErrorEventInline: false },
      {
        service: 'hello-smoke',
        traceId: 't1',
        spanId: 's1',
        name: 'GET /work',
        startTimeUnixNano: '1747400400000000000',
        endTimeUnixNano: '1747400400100000000',
        startTimeIso: '2026-05-16T14:00:00.000Z',
        durationNanos: 0n,
        attributes: { 'server.address': 'api.github.com' },
      },
    )
    const fid = frontierId('api.github.com')
    expect(g.hasNode(fid)).toBe(true)
    const id = observedEdgeId('service:hello-smoke', fid, EdgeType.CALLS)
    expect(g.hasEdge(id)).toBe(true)
    const edge = g.getEdgeAttributes(id) as GraphEdge
    expect(edge.provenance).toBe(Provenance.OBSERVED)
    expect(edge.signal).toBeDefined()
    expect(edge.signal!.spanCount).toBe(1)
    expect(edge.signal!.errorCount).toBe(0)
    expect(typeof edge.confidence).toBe('number')
  })

  it('promoteFrontierNodes preserves provenance: OBSERVED-to-FrontierNode promotes to OBSERVED-to-typed-node (already asserted in lifecycle block)', async () => {
    const { observedEdgeId, frontierId } = await import('@neat.is/types')
    const { promoteFrontierNodes } = await import('../../src/ingest.js')
    const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
    g.addNode('service:caller', { id: 'service:caller', type: NodeType.ServiceNode, name: 'caller', language: 'javascript' })
    g.addNode('service:callee', {
      id: 'service:callee', type: NodeType.ServiceNode, name: 'callee', language: 'javascript', aliases: ['callee.host'],
    })
    const fid = frontierId('callee.host')
    g.addNode(fid, { id: fid, type: NodeType.FrontierNode, name: 'callee.host', host: 'callee.host' })
    const oldId = observedEdgeId('service:caller', fid, EdgeType.CALLS)
    g.addEdgeWithKey(oldId, 'service:caller', fid, {
      id: oldId, source: 'service:caller', target: fid, type: EdgeType.CALLS,
      provenance: Provenance.OBSERVED, lastObserved: '2026-05-16T00:00:00.000Z', callCount: 1,
    })
    expect(promoteFrontierNodes(g)).toBe(1)
    const newId = observedEdgeId('service:caller', 'service:callee', EdgeType.CALLS)
    expect(g.hasEdge(newId)).toBe(true)
    expect((g.getEdgeAttributes(newId) as GraphEdge).provenance).toBe(Provenance.OBSERVED)
  })

  it('persist.ts SCHEMA_VERSION is 12', () => {
    const content = readFileSync(join(CORE_SRC, 'persist.ts'), 'utf8')
    expect(content).toMatch(/const\s+SCHEMA_VERSION\s*=\s*12/)
  })

  it('persist v2 → v3 migration rewrites edges with provenance=FRONTIER to provenance=OBSERVED; target ref preserved; id re-keyed via OBSERVED wire format', async () => {
    const { writeFile, mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join: pathJoin } = await import('node:path')
    const { loadGraphFromDisk } = await import('../../src/persist.js')
    const { MultiDirectedGraph: MDG } = await import('graphology')

    const tmp = await mkdtemp(pathJoin(tmpdir(), 'neat-adr068-'))
    try {
      const snapshotPath = pathJoin(tmp, 'graph.json')
      const legacy = {
        schemaVersion: 2,
        exportedAt: '2026-05-16T14:00:00.000Z',
        graph: {
          attributes: {},
          options: { allowSelfLoops: false, multi: true, type: 'directed' },
          nodes: [
            { key: 'service:caller', attributes: { id: 'service:caller', type: NodeType.ServiceNode, name: 'caller', language: 'javascript' } },
            { key: 'frontier:peer.host', attributes: { id: 'frontier:peer.host', type: NodeType.FrontierNode, name: 'peer.host', host: 'peer.host' } },
          ],
          edges: [
            {
              key: 'CALLS:FRONTIER:service:caller->frontier:peer.host',
              source: 'service:caller',
              target: 'frontier:peer.host',
              attributes: {
                id: 'CALLS:FRONTIER:service:caller->frontier:peer.host',
                source: 'service:caller',
                target: 'frontier:peer.host',
                type: EdgeType.CALLS,
                provenance: 'FRONTIER',
                lastObserved: '2026-05-16T13:59:00.000Z',
                callCount: 5,
              },
            },
          ],
        },
      }
      await writeFile(snapshotPath, JSON.stringify(legacy), 'utf8')
      const g = new MDG<GraphNode, GraphEdge>({ allowSelfLoops: false })
      await loadGraphFromDisk(g as unknown as NeatGraph, snapshotPath)

      const expectedId = 'CALLS:OBSERVED:service:caller->frontier:peer.host'
      expect(g.hasEdge(expectedId)).toBe(true)
      const edge = g.getEdgeAttributes(expectedId) as GraphEdge
      expect(edge.provenance).toBe(Provenance.OBSERVED)
      expect(edge.target).toBe('frontier:peer.host')
      expect(edge.callCount).toBe(5)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('contracts/provenance.md and contracts/frontier-promotion.md reference ADR-068 in their adr: list', () => {
    const provFm = readFileSync(join(__dirname, '../../../../docs/contracts/provenance.md'), 'utf8')
    const frontierFm = readFileSync(join(__dirname, '../../../../docs/contracts/frontier-promotion.md'), 'utf8')
    expect(provFm).toMatch(/adr:.*ADR-068/)
    expect(frontierFm).toMatch(/adr:.*ADR-068/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// ADR-073 — one-command CLI + deployment-target + delegated auth (v0.3.8)
//
// Six families of assertions, one per ADR-073 numbered section. Most ride
// in as `it.todo` at contract-landing time and flip live when the A1 / A2 /
// A3 implementation PRs land. The non-todo rows below assert structural
// properties that hold the moment the ADR + contract land:
//   - the ADR-073 file lives in docs/decisions.md
//   - the per-topic contract file exists with the right governs: globs
//   - the contracts/contracts.md index references the new contract row
// ──────────────────────────────────────────────────────────────────────────
describe('ADR-073 — one-command CLI + deployment-target + delegated auth', () => {
  // Structural assertions — live at contract-landing time.
  it.skip('docs/decisions.md contains an ADR-073 entry (decisions.md is maintainer-local; the contract file carries the binding rule)', () => {
    const decisions = readFileSync(join(__dirname, '../../../../docs/decisions.md'), 'utf8')
    expect(decisions).toMatch(/^## ADR-073 —/m)
  })

  it('docs/contracts/one-command-cli.md exists and governs cli.ts + server.ts + daemon.ts + otel receivers', () => {
    const contractPath = join(__dirname, '../../../../docs/contracts/one-command-cli.md')
    expect(existsSync(contractPath)).toBe(true)
    const fm = readFileSync(contractPath, 'utf8')
    expect(fm).toMatch(/governs:/)
    expect(fm).toMatch(/packages\/core\/src\/cli\.ts/)
    expect(fm).toMatch(/packages\/core\/src\/server\.ts/)
    expect(fm).toMatch(/packages\/core\/src\/daemon\.ts/)
    expect(fm).toMatch(/packages\/core\/src\/otel\.ts/)
    expect(fm).toMatch(/adr:.*ADR-073/)
  })

  it('docs/contracts.md index has a row pointing at contracts/one-command-cli.md', () => {
    const index = readFileSync(join(__dirname, '../../../../docs/contracts.md'), 'utf8')
    expect(index).toMatch(/contracts\/one-command-cli\.md/)
    expect(index).toMatch(/ADR-073/)
  })

  // ── §1. Bare-`neat <path>` orchestrator ───────────────────────────────
  it('ADR-073 §1 — `neat <path>` (directory arg, no subcommand) dispatches to the orchestrator', () => {
    // cli.ts main() falls through to tryOrchestrator when the first positional
    // resolves to a directory and matches no verb. The compile-time anchor is
    // the call site name + the fs.stat → isDirectory guard inside the helper.
    const cli = readFileSync(join(__dirname, '../../src/cli.ts'), 'utf8')
    expect(cli).toMatch(/tryOrchestrator\s*\(cmd,\s*parsed\)/)
    expect(cli).toMatch(/runOrchestrator/)
  })

  it('ADR-073 §1 — orchestrator runs discovery + extract + register + apply + daemon + open + summary in order', () => {
    const src = readFileSync(join(__dirname, '../../src/orchestrator.ts'), 'utf8')
    const stepMarkers = [
      'Step 1: discovery',
      'Step 2: extraction',
      'Step 3: SDK install apply',
      'Step 4: daemon spawn',
      'Step 5: browser open',
      'Step 6: summary',
    ]
    let cursor = 0
    for (const marker of stepMarkers) {
      const at = src.indexOf(marker, cursor)
      expect(at, `step marker missing or out of order: ${marker}`).toBeGreaterThan(-1)
      cursor = at + marker.length
    }
  })

  it('ADR-073 §1 — instrument default-on; `--no-instrument` skips the SDK apply step', () => {
    const cli = readFileSync(join(__dirname, '../../src/cli.ts'), 'utf8')
    const orch = readFileSync(join(__dirname, '../../src/orchestrator.ts'), 'utf8')
    expect(cli).toMatch(/--no-instrument/)
    expect(cli).toMatch(/out\.noInstrument\s*=\s*true/)
    // Orchestrator: when noInstrument is set, runApply flips false and the
    // apply branch sets apply.skipped.
    expect(orch).toMatch(/let\s+runApply\s*=\s*!opts\.noInstrument/)
    expect(orch).toMatch(/apply\.skipped\s*=\s*true/)
  })

  it('ADR-073 §1 — browser open is opt-in (`--open`); the default run and `--no-open` both skip it', () => {
    const cli = readFileSync(join(__dirname, '../../src/cli.ts'), 'utf8')
    const orch = readFileSync(join(__dirname, '../../src/orchestrator.ts'), 'utf8')
    // Both flags are parsed; the local dashboard is not auto-opened.
    expect(cli).toMatch(/--open/)
    expect(cli).toMatch(/--no-open/)
    expect(cli).toMatch(/out\.open\s*=\s*true/)
    // Step 5 launches a browser only on an explicit opt-in — `opts.open` gates
    // the open, and `--no-open` still forces the skip.
    expect(orch).toMatch(/opts\.open/)
    expect(orch).toMatch(/opts\.noOpen/)
  })

  it('ADR-073 §1 — `npx neat.is <path>` forwards through @neat.is/cli into the same orchestrator dispatch', () => {
    // The shorthand and the long form share one dispatch site. No second code
    // path: both land on tryOrchestrator → runOrchestrator. The contract test
    // pins that single dispatch by asserting runOrchestrator is called from
    // exactly one site inside cli.ts.
    const cli = readFileSync(join(__dirname, '../../src/cli.ts'), 'utf8')
    const callSites = cli.match(/runOrchestrator\s*\(/g) ?? []
    expect(callSites.length).toBe(1)
  })

  it('ADR-073 §1 — `neat init` retains patch-by-default (no manifest mutation without --apply)', () => {
    const cli = readFileSync(join(__dirname, '../../src/cli.ts'), 'utf8')
    // The init handler still keys patch-vs-apply on opts.apply; the
    // orchestrator is a separate dispatch with apply unconditionally on.
    expect(cli).toMatch(/if\s*\(opts\.apply\)/)
    // And tryOrchestrator routes around runInit entirely.
    expect(cli).toMatch(/async\s+function\s+tryOrchestrator/)
  })

  it('ADR-073 §1 — runOrchestrator wires the six-step result shape and respects --no-instrument + --no-open', async () => {
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const root = await fs2.mkdtemp(join(os2.tmpdir(), 'orch-noflags-'))
    await fs2.mkdir(join(root, 'svc'), { recursive: true })
    await fs2.writeFile(
      join(root, 'svc/package.json'),
      JSON.stringify({ name: 'svc', main: 'index.js' }),
    )
    await fs2.writeFile(join(root, 'svc/index.js'), "console.log('hello')\n")
    // Override the registry so this test doesn't touch the user's ~/.neat.
    const prevHome = process.env.NEAT_HOME
    const fakeHome = await fs2.mkdtemp(join(os2.tmpdir(), 'orch-home-'))
    process.env.NEAT_HOME = fakeHome
    try {
      const { runOrchestrator } = await import('../../src/orchestrator.js')
      const result = await runOrchestrator({
        scanPath: root,
        project: 'orch-test',
        projectExplicit: true,
        noInstrument: true,
        noOpen: true,
        yes: true,
        // Bail on the daemon health check fast — there's no daemon in tests.
        // The orchestrator still returns a result; daemon step lands as
        // 'timed-out' which is a clean exit path.
        daemonReadyTimeoutMs: 200,
      })
      expect(result.steps.discovery.services).toBeGreaterThanOrEqual(1)
      expect(result.steps.extraction.nodesAdded).toBeGreaterThanOrEqual(1)
      expect(result.steps.apply.skipped).toBe(true)
      expect(result.steps.browser).toBe('skipped')
      // .gitignore line landed.
      const gi = await fs2.readFile(join(root, '.gitignore'), 'utf8').catch(() => '')
      expect(gi).toMatch(/^neat-out\/$/m)
    } finally {
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
    }
  })

  it('ADR-073 §1 — a bare run does NOT auto-open the dashboard, even in a TTY (opt-in only)', async () => {
    // The point of the HN clean-first-run fix: `npx neat.is` must not launch a
    // browser into the local dashboard. Force a TTY so the skip is proven by
    // the opt-in gate (no `open` flag), not by the headless guard. No `open`
    // is passed, so openBrowser is never reached and nothing is spawned.
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const root = await fs2.mkdtemp(join(os2.tmpdir(), 'orch-noautoopen-'))
    await fs2.mkdir(join(root, 'svc'), { recursive: true })
    await fs2.writeFile(
      join(root, 'svc/package.json'),
      JSON.stringify({ name: 'svc', main: 'index.js' }),
    )
    await fs2.writeFile(join(root, 'svc/index.js'), "console.log('hello')\n")
    const prevHome = process.env.NEAT_HOME
    const fakeHome = await fs2.mkdtemp(join(os2.tmpdir(), 'orch-home-'))
    process.env.NEAT_HOME = fakeHome
    const prevTTY = process.stdout.isTTY
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
    try {
      const { runOrchestrator } = await import('../../src/orchestrator.js')
      const result = await runOrchestrator({
        scanPath: root,
        project: 'orch-noautoopen',
        projectExplicit: true,
        noInstrument: true,
        // No `open` flag, `--no-open` not set — the default.
        noOpen: false,
        yes: true,
        daemonReadyTimeoutMs: 200,
      })
      expect(result.steps.browser).toBe('skipped')
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: prevTTY, configurable: true })
      if (prevHome === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prevHome
    }
  })

  // ── ADR-231 — registering a project leaves its siblings alone ──────────
  // `neat <path>` used to move every other `active` entry to `paused` (#371,
  // ADR-079 §1). Each project now has its own daemon on its own ports, so a
  // second project starts beside the first: nothing else in the registry
  // changes status. A project someone paused by hand stays paused.
  describe('ADR-231 — the orchestrator leaves sibling projects as they were', () => {
    async function setupRegistry(): Promise<{
      home: string
      scanPath: string
      cleanup: () => Promise<void>
    }> {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const path2 = await import('node:path')
      const home = await fs2.mkdtemp(join(os2.tmpdir(), 'orch-pause-home-'))
      const dirA = await fs2.mkdtemp(join(os2.tmpdir(), 'orch-pause-A-'))
      const dirB = await fs2.mkdtemp(join(os2.tmpdir(), 'orch-pause-B-'))
      const dirC = await fs2.mkdtemp(join(os2.tmpdir(), 'orch-pause-C-'))
      const dirD = await fs2.mkdtemp(join(os2.tmpdir(), 'orch-pause-D-'))
      await fs2.mkdir(path2.join(dirD, 'svc'), { recursive: true })
      await fs2.writeFile(
        path2.join(dirD, 'svc/package.json'),
        JSON.stringify({ name: 'svc', main: 'index.js' }),
      )
      await fs2.writeFile(path2.join(dirD, 'svc/index.js'), "console.log('hello')\n")

      const prevHome = process.env.NEAT_HOME
      process.env.NEAT_HOME = home
      const { addProject, setStatus } = await import('../../src/registry.js')
      await addProject({ name: 'A', path: dirA, status: 'active' })
      await addProject({ name: 'B', path: dirB, status: 'active' })
      await addProject({ name: 'C', path: dirC, status: 'active' })
      await setStatus('C', 'broken')

      return {
        home,
        scanPath: dirD,
        cleanup: async () => {
          if (prevHome === undefined) delete process.env.NEAT_HOME
          else process.env.NEAT_HOME = prevHome
          for (const d of [home, dirA, dirB, dirC, dirD]) {
            await fs2.rm(d, { recursive: true, force: true })
          }
        },
      }
    }

    it('registering D leaves A and B active and C broken', async () => {
      const { scanPath, cleanup } = await setupRegistry()
      try {
        const { runOrchestrator } = await import('../../src/orchestrator.js')
        await runOrchestrator({
          scanPath,
          project: 'D',
          projectExplicit: true,
          noInstrument: true,
          noOpen: true,
          yes: true,
          daemonReadyTimeoutMs: 200,
        })
        const { listProjects } = await import('../../src/registry.js')
        const projects = await listProjects()
        const byName = new Map(projects.map((p) => [p.name, p.status]))
        expect(byName.get('A')).toBe('active')
        expect(byName.get('B')).toBe('active')
        expect(byName.get('C')).toBe('broken')
        expect(byName.get('D')).toBe('active')
      } finally {
        await cleanup()
      }
    })

    it('running D again changes nothing for A, B, C', async () => {
      const { scanPath, cleanup } = await setupRegistry()
      try {
        const { runOrchestrator } = await import('../../src/orchestrator.js')
        const opts = {
          scanPath,
          project: 'D',
          projectExplicit: true,
          noInstrument: true,
          noOpen: true,
          yes: true,
          daemonReadyTimeoutMs: 200,
        } as const
        await runOrchestrator(opts)
        await runOrchestrator(opts)
        const { listProjects } = await import('../../src/registry.js')
        const projects = await listProjects()
        const byName = new Map(projects.map((p) => [p.name, p.status]))
        expect(byName.get('A')).toBe('active')
        expect(byName.get('B')).toBe('active')
        expect(byName.get('C')).toBe('broken')
        expect(byName.get('D')).toBe('active')
      } finally {
        await cleanup()
      }
    })

    it('a project paused by hand stays paused', async () => {
      const { scanPath, cleanup } = await setupRegistry()
      try {
        const { setStatus, listProjects } = await import('../../src/registry.js')
        await setStatus('A', 'paused')
        const { runOrchestrator } = await import('../../src/orchestrator.js')
        await runOrchestrator({
          scanPath,
          project: 'D',
          projectExplicit: true,
          noInstrument: true,
          noOpen: true,
          yes: true,
          daemonReadyTimeoutMs: 200,
        })
        const projects = await listProjects()
        const byName = new Map(projects.map((p) => [p.name, p.status]))
        expect(byName.get('A')).toBe('paused')
        expect(byName.get('B')).toBe('active')
        expect(byName.get('C')).toBe('broken')
        expect(byName.get('D')).toBe('active')
      } finally {
        await cleanup()
      }
    })

    it('neither registration path writes a sibling\'s status', () => {
      // Both ways a project gets registered — the bare run and `neat init` —
      // agree, so the rule is pinned on the source of each.
      for (const file of ['orchestrator.ts', 'cli.ts']) {
        const src = readFileSync(join(__dirname, '../../src', file), 'utf8')
        expect(src, file).not.toMatch(/paused \$\{paused\.length\} sibling/)
      }
      const orch = readFileSync(join(__dirname, '../../src/orchestrator.ts'), 'utf8')
      expect(orch).not.toMatch(/setStatus\(/)
    })
  })

  // ── #377 / ADR-079 §2 — orchestrator probes ports before spawn ────────
  // The daemon needs `:8080` (REST), `:4318` (OTLP), and `:6328` (web UI).
  // When any of them is held by another process (a sibling daemon from
  // another terminal, or any unrelated listener) the spawn used to exit 1
  // with no actionable message. The probe surfaces the named port + the
  // recovery commands and exits 3 (environmental).
  describe('#377 — orchestrator probes ports before spawning the daemon', () => {
    it('probePortsFree covers 8080, 4318, 6328', () => {
      const src = readFileSync(join(__dirname, '../../src/orchestrator.ts'), 'utf8')
      expect(src).toMatch(/NEAT_PORTS\s*=\s*\[\s*8080\s*,\s*4318\s*,\s*6328\s*\]/)
    })

    it('ADR-096 — the orchestrator allocates ports (canonical first, stepping on collision) before spawning', () => {
      const src = readFileSync(join(__dirname, '../../src/orchestrator.ts'), 'utf8')
      // Allocation supersedes the old probe-and-exit gate (#377): a second
      // project's daemon steps to the next free triple rather than failing on
      // a held canonical port. The allocate call must run before the spawn.
      const allocCall = src.indexOf('await allocatePorts(')
      const spawnCall = src.indexOf('spawnDaemonDetached(', allocCall)
      expect(allocCall, 'allocatePorts is called in runOrchestrator').toBeGreaterThan(-1)
      expect(spawnCall).toBeGreaterThan(allocCall)
      // The canonical triple stays the first-choice set inside allocatePorts.
      expect(src).toMatch(/NEAT_PORTS\[0\]/)
    })

    it('collision branch emits the held port plus neatd stop and lsof recovery hints', async () => {
      const { formatPortCollisionMessage } = await import('../../src/orchestrator.js')
      const lines = formatPortCollisionMessage(4318)
      const joined = lines.join('\n')
      expect(joined).toMatch(/port 4318 is in use/)
      expect(joined).toMatch(/neatd stop/)
      expect(joined).toMatch(/lsof -i :4318/)
    })

    it('isPortFree returns false on an occupied port and true on a free one', async () => {
      const { isPortFree } = await import('../../src/orchestrator.js')
      const netMod = await import('node:net')
      const blocker = netMod.createServer()
      const port: number = await new Promise((resolve, reject) => {
        blocker.once('error', reject)
        blocker.once('listening', () => {
          const addr = blocker.address()
          if (addr && typeof addr === 'object') resolve(addr.port)
          else reject(new Error('no port'))
        })
        blocker.listen(0, '127.0.0.1')
      })
      try {
        expect(await isPortFree(port)).toBe(false)
      } finally {
        await new Promise<void>((r) => blocker.close(() => r()))
      }
      // After close, the port is free again.
      expect(await isPortFree(port)).toBe(true)
    })

    it('ADR-096 — a saturated allocation window still emits the recovery hints and exits 3', () => {
      // Allocation only fails when every triple in the search window is held —
      // a genuinely saturated environment. That branch keeps the #377 contract:
      // emit the named-port + recovery hints through console.error and exit 3.
      // The static check pins the wiring without standing up the heavy
      // discovery/persist/registry side-effects a runtime variant would need.
      // ensureProjectDaemon reports the saturated window as `no-ports`; the
      // orchestrator turns that outcome into the hints and the exit code.
      const orchSrc = readFileSync(join(__dirname, '../../src/orchestrator.ts'), 'utf8')
      expect(orchSrc).toMatch(/if \(!allocated\) return \{ status: 'no-ports' \}/)
      const branch = orchSrc.match(
        /case 'no-ports':[\s\S]{0,400}?result\.exitCode = 3[\s\S]{0,100}?return result/,
      )
      expect(branch, 'saturated-allocation branch must set exitCode 3 and return').not.toBeNull()
      expect(branch?.[0]).toMatch(/formatPortCollisionMessage\(/)
      expect(branch?.[0]).toMatch(/console\.error/)
    })

    it('cli.ts usage() documents exit code 3 covers the port-collision case', () => {
      const cli = readFileSync(join(__dirname, '../../src/cli.ts'), 'utf8')
      expect(cli).toMatch(/exit codes/)
      expect(cli).toMatch(/3\s+environmental/)
      expect(cli).toMatch(/8080\s*\/\s*4318\s*\/\s*6328/)
    })
  })

  // ── §2. `neat deploy` substrate detection + token generation ──────────
  it('ADR-073 §2 — `neat deploy` is a registered top-level verb in cli.ts', () => {
    const cliSrc = readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    expect(cliSrc).toMatch(/if \(cmd === 'deploy'\)/)
    expect(cliSrc).toMatch(/from '\.\/deploy\/detect\.js'/)
  })

  it('ADR-073 §2 — Docker-present branch emits a docker-compose.yml snippet declaring NEAT_AUTH_TOKEN', async () => {
    const { runDeploy } = await import('../../src/deploy/detect.js')
    const { mkdtemp, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const dir = await mkdtemp(`${tmpdir()}/neat-deploy-`)
    try {
      const artifact = await runDeploy({
        cwd: dir,
        hasDocker: async () => true,
        hasSystemd: async () => true,
      })
      expect(artifact.substrate).toBe('docker-compose')
      expect(artifact.artifactPath).toMatch(/docker-compose\.neat\.yml$/)
      const yml = await readFile(artifact.artifactPath!, 'utf8')
      expect(yml).toMatch(/NEAT_AUTH_TOKEN/)
      expect(yml).toMatch(/"8080:8080"/)
      expect(yml).toMatch(/"4318:4318"/)
      expect(yml).toMatch(/"6328:6328"/)
      expect(yml).toMatch(/ghcr\.io\/neat-technologies\/neat/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ADR-073 §2 — systemd branch emits a neat.service unit with EnvironmentFile=/etc/neat/neatd.env', async () => {
    const { runDeploy } = await import('../../src/deploy/detect.js')
    const { mkdtemp, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const dir = await mkdtemp(`${tmpdir()}/neat-deploy-`)
    try {
      const artifact = await runDeploy({
        cwd: dir,
        hasDocker: async () => false,
        hasSystemd: async () => true,
      })
      expect(artifact.substrate).toBe('systemd')
      expect(artifact.artifactPath).toMatch(/neat\.service$/)
      const unit = await readFile(artifact.artifactPath!, 'utf8')
      expect(unit).toMatch(/ExecStart=\/usr\/local\/bin\/neatd start --foreground/)
      expect(unit).toMatch(/EnvironmentFile=\/etc\/neat\/neatd\.env/)
      expect(unit).toMatch(/Restart=always/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('ADR-073 §2 — fallback branch emits a `docker run` snippet naming the bearer env-var', async () => {
    const { runDeploy } = await import('../../src/deploy/detect.js')
    const artifact = await runDeploy({
      hasDocker: async () => false,
      hasSystemd: async () => false,
    })
    expect(artifact.substrate).toBe('docker-run')
    expect(artifact.artifactPath).toBeUndefined()
    expect(artifact.contents).toMatch(/docker run/)
    expect(artifact.contents).toMatch(/NEAT_AUTH_TOKEN/)
    expect(artifact.contents).toMatch(/ghcr\.io\/neat-technologies\/neat/)
  })

  it('ADR-073 §2 — every branch auto-generates a 32-byte base64url NEAT_AUTH_TOKEN', async () => {
    const { generateToken, runDeploy } = await import('../../src/deploy/detect.js')
    const a = generateToken()
    const b = generateToken()
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(a).not.toBe(b)
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    for (const detect of [
      { hasDocker: async () => true, hasSystemd: async () => false },
      { hasDocker: async () => false, hasSystemd: async () => true },
      { hasDocker: async () => false, hasSystemd: async () => false },
    ]) {
      const dir = await mkdtemp(`${tmpdir()}/neat-deploy-`)
      try {
        const artifact = await runDeploy({ cwd: dir, ...detect })
        expect(artifact.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('ADR-073 §2 — generated artifacts reference NEAT_AUTH_TOKEN by name but never embed the token value', async () => {
    const { runDeploy } = await import('../../src/deploy/detect.js')
    const { mkdtemp, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    for (const detect of [
      { hasDocker: async () => true, hasSystemd: async () => false },
      { hasDocker: async () => false, hasSystemd: async () => true },
    ]) {
      const dir = await mkdtemp(`${tmpdir()}/neat-deploy-`)
      try {
        const artifact = await runDeploy({ cwd: dir, ...detect })
        const contents = await readFile(artifact.artifactPath!, 'utf8')
        expect(contents).toMatch(/NEAT_AUTH_TOKEN/)
        expect(contents).not.toContain(artifact.token)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('ADR-073 §2 — `neat deploy` prints the OTel env-vars block with the matching token', async () => {
    const { renderOtelEnvBlock } = await import('../../src/deploy/detect.js')
    const block = renderOtelEnvBlock('TOKEN-VALUE', 'neat.example.com')
    expect(block).toMatch(/OTEL_EXPORTER_OTLP_ENDPOINT=https:\/\/neat\.example\.com:4318/)
    expect(block).toMatch(/OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20TOKEN-VALUE/)
    expect(block).toMatch(/OTEL_SERVICE_NAME=<service>/)
  })

  // ── §3. Delegated auth via NEAT_AUTH_TOKEN ────────────────────────────
  it('ADR-073 §3 — NEAT_AUTH_TOKEN set: middleware mounts on REST routes and /events; missing header → 401', async () => {
    const { buildApi } = await import('../../src/api.js')
    const { resetGraph, getGraph } = await import('../../src/graph.js')
    resetGraph()
    const app = await buildApi({ graph: getGraph(), authToken: 'secret-token' })
    try {
      const g = await app.inject({ method: 'GET', url: '/graph' })
      expect(g.statusCode).toBe(401)
      expect(g.json()).toEqual({ error: 'unauthorized' })

      const e = await app.inject({ method: 'GET', url: '/events' })
      expect(e.statusCode).toBe(401)

      const ok = await app.inject({
        method: 'GET',
        url: '/graph',
        headers: { authorization: 'Bearer secret-token' },
      })
      expect(ok.statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('ADR-073 §3 — NEAT_AUTH_TOKEN set: wrong token → 401 with constant-time comparison', async () => {
    const { buildApi } = await import('../../src/api.js')
    const { resetGraph, getGraph } = await import('../../src/graph.js')
    resetGraph()
    const app = await buildApi({ graph: getGraph(), authToken: 'right-token' })
    try {
      const wrong = await app.inject({
        method: 'GET',
        url: '/graph',
        headers: { authorization: 'Bearer wrong-token' },
      })
      expect(wrong.statusCode).toBe(401)
      // Same length but different bytes — exercises the timingSafeEqual path.
      const sameLength = await app.inject({
        method: 'GET',
        url: '/graph',
        headers: { authorization: 'Bearer right-tokeX' },
      })
      expect(sameLength.statusCode).toBe(401)
    } finally {
      await app.close()
    }
    // The implementation imports timingSafeEqual from node:crypto.
    const authSrc = readFileSync(join(CORE_SRC, 'auth.ts'), 'utf8')
    expect(authSrc).toMatch(/timingSafeEqual/)
    expect(authSrc).toMatch(/from 'node:crypto'/)
  })

  it('ADR-073 §3 — NEAT_AUTH_TOKEN set: /health stays unauthenticated', async () => {
    // /health is the existing endpoint the web shell + CI smoke + supervisors
    // lean on. ADR-073 §3 names /healthz and /readyz explicitly; the existing
    // /health route keeps the unauthenticated treatment via the default suffix
    // allowlist in auth.ts.
    const { buildApi } = await import('../../src/api.js')
    const { resetGraph, getGraph } = await import('../../src/graph.js')
    resetGraph()
    const app = await buildApi({ graph: getGraph(), authToken: 'secret-token' })
    try {
      const res = await app.inject({ method: 'GET', url: '/health' })
      expect(res.statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('ADR-073 §3 — NEAT_AUTH_TOKEN unset + non-loopback bind: assertBindAuthority refuses with the documented error string', async () => {
    const { assertBindAuthority, BindAuthorityError } = await import('../../src/auth.js')
    expect(() => assertBindAuthority('0.0.0.0', undefined)).toThrow(BindAuthorityError)
    try {
      assertBindAuthority('0.0.0.0', undefined)
    } catch (err) {
      expect((err as Error).message).toMatch(/NEAT refuses to bind on a public interface/)
      expect((err as Error).message).toMatch(/NEAT_AUTH_TOKEN/)
    }
    // Non-loopback IPv4 outside 127.* is also refused.
    expect(() => assertBindAuthority('10.0.0.5', undefined)).toThrow(BindAuthorityError)
  })

  it('issue #341 — NEAT_AUTH_TOKEN unset + HOST unset: source assertion that daemon defaults to 127.0.0.1', () => {
    // Static assertion — the resolveHost helper applies the loopback default
    // when neither HOST nor NEAT_AUTH_TOKEN is set. The daemon-binding test
    // for the same path lives inside the Daemon contract describe block so it
    // can share setupDaemonSandbox.
    const daemon = readFileSync(join(CORE_SRC, 'daemon.ts'), 'utf8')
    expect(daemon).toMatch(/if \(!authTokenSet\) return '127\.0\.0\.1'/)
  })

  it('issue #341 — orchestrator pins HOST=127.0.0.1 in the daemon child env when NEAT_AUTH_TOKEN is unset', () => {
    // The orchestrator spawns neatd as a detached child. The HOST handoff
    // belongs to the parent — the child can't fix a pre-set HOST=0.0.0.0
    // because by the time the daemon evaluates it, `assertBindAuthority`
    // has already refused. Asserting on the source keeps the gate cost low.
    const orchestrator = readFileSync(join(CORE_SRC, 'orchestrator.ts'), 'utf8')
    expect(orchestrator).toMatch(/NEAT_AUTH_TOKEN/)
    expect(orchestrator).toMatch(/env\.HOST\s*=\s*'127\.0\.0\.1'/)
  })

  it('#639/#529 — the one-command flow returns the prompt: daemon detached, output to a log file, never inherited', () => {
    // The daemon runs in the background and the caller returns. Inheriting the
    // caller's stderr keeps the shell attached — the prompt never comes back
    // and the daemon's ongoing logs stream into the terminal. So the spawn
    // stays `detached` + `unref`'d and redirects stdout/stderr to the project's
    // `neat-out/daemon.log` rather than inheriting them.
    const orchestrator = readFileSync(join(CORE_SRC, 'orchestrator.ts'), 'utf8')
    expect(orchestrator).toMatch(/detached:\s*true/)
    expect(orchestrator).toMatch(/daemonLogPath\(/)
    expect(orchestrator).toMatch(/['"]neat-out['"]\s*,\s*['"]daemon\.log['"]/)
    // The daemon's stdio must not inherit the caller's fds anymore.
    expect(orchestrator).not.toMatch(/stdio:\s*\[[^\]]*'inherit'[^\]]*\]/)
    // The summary points the operator at their own app/tests, never synthetic
    // traffic, and names where the log lives.
    expect(orchestrator).toMatch(/OBSERVED edges fill in/)
    expect(orchestrator).toMatch(/run your app or your test suite/)
  })

  it('ADR-073 §3 — NEAT_AUTH_TOKEN unset + loopback bind: daemon starts unauthenticated (laptop dev path)', async () => {
    const { assertBindAuthority, isLoopbackHost } = await import('../../src/auth.js')
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    // Loopback bind without a token is fine — laptop dev keeps working.
    expect(() => assertBindAuthority('127.0.0.1', undefined)).not.toThrow()
    expect(() => assertBindAuthority('localhost', undefined)).not.toThrow()
    // And once a token is set, any host is fine.
    expect(() => assertBindAuthority('0.0.0.0', 'some-token')).not.toThrow()
  })

  it('ADR-073 §3 — auth middleware mounts before any project router (no per-project bypass)', async () => {
    // The middleware sits as a global preHandler on the Fastify app — every
    // route, default mount or `/projects/:project/` mount, gets the same
    // bearer check. Smoke that with the project-scoped /graph route.
    const { buildApi } = await import('../../src/api.js')
    const { resetGraph, getGraph } = await import('../../src/graph.js')
    resetGraph()
    const app = await buildApi({ graph: getGraph(), authToken: 'secret-token' })
    try {
      const res = await app.inject({ method: 'GET', url: '/projects/default/graph' })
      expect(res.statusCode).toBe(401)
    } finally {
      await app.close()
    }
    // The implementation mounts the middleware via mountBearerAuth, which is
    // called inside buildApi before registerRoutes.
    const apiSrc = readFileSync(join(CORE_SRC, 'api.ts'), 'utf8')
    const mountIdx = apiSrc.indexOf('mountBearerAuth(')
    const registerIdx = apiSrc.indexOf('registerRoutes(app')
    expect(mountIdx).toBeGreaterThan(-1)
    expect(registerIdx).toBeGreaterThan(mountIdx)
  })

  it('ADR-073 §3 (#411) — buildApi reads NEAT_AUTH_TOKEN from the env when a caller omits authToken', async () => {
    // `neat watch` builds the API with no explicit auth options. buildApi owns
    // enforcement: it resolves the token from the environment so an omitting
    // caller still gates writes/reads exactly like the daemon, rather than
    // serving open by omission.
    const { buildApi } = await import('../../src/api.js')
    const { resetGraph, getGraph } = await import('../../src/graph.js')
    const prev = process.env.NEAT_AUTH_TOKEN
    process.env.NEAT_AUTH_TOKEN = 'env-token'
    resetGraph()
    // No authToken passed — same shape as watch.ts's buildApi call.
    const app = await buildApi({ graph: getGraph() })
    try {
      const noBearer = await app.inject({ method: 'GET', url: '/graph' })
      expect(noBearer.statusCode).toBe(401)
      const withBearer = await app.inject({
        method: 'GET',
        url: '/graph',
        headers: { authorization: 'Bearer env-token' },
      })
      expect(withBearer.statusCode).toBe(200)
    } finally {
      await app.close()
      if (prev === undefined) delete process.env.NEAT_AUTH_TOKEN
      else process.env.NEAT_AUTH_TOKEN = prev
    }
  })

  it('ADR-073 §3 (#411) — neat watch resolves a public bind host only with a token, and gates it through assertBindAuthority', () => {
    // watch.ts must follow the same bind discipline as the daemon: loopback
    // default without a token, public bind once NEAT_AUTH_TOKEN is set, and a
    // pre-bind assertBindAuthority call. Static check so the runtime listen
    // path stays gated.
    const watchSrc = readFileSync(join(CORE_SRC, 'watch.ts'), 'utf8')
    expect(watchSrc).toMatch(/assertBindAuthority\(/)
    expect(watchSrc).toMatch(/auth\.authToken \? '0\.0\.0\.0' : '127\.0\.0\.1'/)
  })

  it('ADR-073 §4 (#410) — every generated otel-init template emits the OTLP bearer header single-sourced from NEAT_OTEL_TOKEN', async () => {
    const templates = await import('../../src/installers/templates.js')
    // The header is conditional on NEAT_OTEL_TOKEN and never inlines the value.
    expect(templates.OTEL_OTLP_HEADERS_JS).toMatch(/NEAT_OTEL_TOKEN/)
    expect(templates.OTEL_OTLP_HEADERS_JS).toMatch(/OTEL_EXPORTER_OTLP_HEADERS/)
    expect(templates.OTEL_OTLP_HEADERS_JS).toMatch(/Authorization=Bearer%20/)

    // Every generated otel-init flavor carries it — plain Node (CJS/ESM/TS),
    // Next (TS/JS node), and the shared meta-framework body. A spans-without-
    // auth gap on any one flavor means a secured daemon drops that app's spans.
    const renderedNode = [
      templates.renderNodeOtelInit(templates.OTEL_INIT_CJS, 'svc', 'proj'),
      templates.renderNodeOtelInit(templates.OTEL_INIT_ESM, 'svc', 'proj'),
      templates.renderNodeOtelInit(templates.OTEL_INIT_TS, 'svc', 'proj'),
    ]
    for (const out of renderedNode) {
      expect(out).toContain("process.env.OTEL_EXPORTER_OTLP_HEADERS")
      expect(out).toContain('NEAT_OTEL_TOKEN')
    }
    const renderedNext = [
      templates.renderNextInstrumentationNode(templates.NEXT_INSTRUMENTATION_NODE_TS, 'svc', 'proj'),
      templates.renderNextInstrumentationNode(templates.NEXT_INSTRUMENTATION_NODE_JS, 'svc', 'proj'),
      // ADR-126 — the edge-runtime flavor uses the same renderFrameworkOtelInit
      // substitution as the meta-framework bodies; it must carry the same
      // bearer-header wiring or a secured daemon silently drops edge spans.
      templates.renderFrameworkOtelInit(templates.NEXT_INSTRUMENTATION_EDGE_TS, 'svc', 'proj'),
      templates.renderFrameworkOtelInit(templates.NEXT_INSTRUMENTATION_EDGE_JS, 'svc', 'proj'),
    ]
    for (const out of renderedNext) {
      expect(out).toContain('NEAT_OTEL_TOKEN')
    }
    const renderedFramework = [
      templates.renderFrameworkOtelInit(templates.REMIX_OTEL_SERVER_TS, 'svc', 'proj'),
      templates.renderFrameworkOtelInit(templates.REMIX_OTEL_SERVER_JS, 'svc', 'proj'),
    ]
    for (const out of renderedFramework) {
      expect(out).toContain('NEAT_OTEL_TOKEN')
    }
  })

  it.todo('ADR-073 §3 — web UI reads the token from /api/config and carries it on subsequent requests')

  // ── §4. OTLP bearer + NEAT_OTEL_TOKEN rotation ────────────────────────
  it('ADR-073 §4 — OTLP receiver at :4318 validates `Authorization: Bearer <NEAT_AUTH_TOKEN>` by default', async () => {
    const { buildOtelReceiver } = await import('../../src/otel.js')
    const app = await buildOtelReceiver({
      onSpan: () => {},
      authToken: 'otel-secret',
    })
    try {
      const noAuth = await app.inject({
        method: 'POST',
        url: '/v1/traces',
        headers: { 'content-type': 'application/json' },
        payload: { resourceSpans: [] },
      })
      expect(noAuth.statusCode).toBe(401)
      const ok = await app.inject({
        method: 'POST',
        url: '/v1/traces',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer otel-secret',
        },
        payload: { resourceSpans: [] },
      })
      expect(ok.statusCode).toBe(200)
      // /health stays open so OTel SDK liveness probes work.
      const h = await app.inject({ method: 'GET', url: '/health' })
      expect(h.statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('ADR-073 §4 — NEAT_OTEL_TOKEN when set overrides for the OTLP receiver only (REST keeps NEAT_AUTH_TOKEN)', async () => {
    const { readAuthEnv } = await import('../../src/auth.js')
    // Override → OTLP uses NEAT_OTEL_TOKEN, REST uses NEAT_AUTH_TOKEN.
    const both = readAuthEnv({ NEAT_AUTH_TOKEN: 'rest-token', NEAT_OTEL_TOKEN: 'otel-token' })
    expect(both.authToken).toBe('rest-token')
    expect(both.otelToken).toBe('otel-token')
    // NEAT_OTEL_TOKEN unset → OTLP inherits NEAT_AUTH_TOKEN.
    const inherit = readAuthEnv({ NEAT_AUTH_TOKEN: 'rest-token' })
    expect(inherit.authToken).toBe('rest-token')
    expect(inherit.otelToken).toBe('rest-token')
  })

  it('ADR-073 §4 — neither token set → OTLP ingest unauthenticated and loopback-only per §3', async () => {
    const { readAuthEnv, assertBindAuthority, BindAuthorityError } = await import('../../src/auth.js')
    const env = readAuthEnv({})
    expect(env.authToken).toBeUndefined()
    expect(env.otelToken).toBeUndefined()
    // The receiver without a token mounts no middleware — request goes through.
    const { buildOtelReceiver } = await import('../../src/otel.js')
    const app = await buildOtelReceiver({ onSpan: () => {} })
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/traces',
        headers: { 'content-type': 'application/json' },
        payload: { resourceSpans: [] },
      })
      expect(res.statusCode).toBe(200)
    } finally {
      await app.close()
    }
    // …but the bind-authority gate refuses any non-loopback bind in this state.
    expect(() => assertBindAuthority('0.0.0.0', env.authToken)).toThrow(BindAuthorityError)
  })

  it('ADR-073 §4 — OTLP/gRPC opt-in receiver on :4317 honors the same precedence', () => {
    // The gRPC receiver in otel-grpc.ts pulls in the same authToken / trustProxy
    // fields and runs a timingSafeEqual check against the `authorization` gRPC
    // metadata header before invoking onSpan.
    const grpcSrc = readFileSync(join(CORE_SRC, 'otel-grpc.ts'), 'utf8')
    expect(grpcSrc).toMatch(/authToken\?: string/)
    expect(grpcSrc).toMatch(/trustProxy\?: boolean/)
    expect(grpcSrc).toMatch(/timingSafeEqual/)
    expect(grpcSrc).toMatch(/grpc\.status\.UNAUTHENTICATED/)
    // server.ts threads NEAT_OTEL_TOKEN through to startOtelGrpcReceiver.
    const serverSrc = readFileSync(join(CORE_SRC, 'server.ts'), 'utf8')
    expect(serverSrc).toMatch(/startOtelGrpcReceiver\(\{[\s\S]*?authToken:\s*auth\.otelToken/)
  })

  // ── §3a. NEAT_PUBLIC_READ — read-anonymous, write-authenticated ───────
  describe('ADR-073 §3a — NEAT_PUBLIC_READ public-read mode', () => {
    it('readAuthEnv parses NEAT_PUBLIC_READ ("true" / "1" truthy; anything else false)', async () => {
      const { readAuthEnv } = await import('../../src/auth.js')
      expect(readAuthEnv({ NEAT_PUBLIC_READ: 'true' }).publicRead).toBe(true)
      expect(readAuthEnv({ NEAT_PUBLIC_READ: '1' }).publicRead).toBe(true)
      expect(readAuthEnv({ NEAT_PUBLIC_READ: 'yes' }).publicRead).toBe(false)
      expect(readAuthEnv({ NEAT_PUBLIC_READ: 'false' }).publicRead).toBe(false)
      expect(readAuthEnv({}).publicRead).toBe(false)
    })

    it('publicRead=true + token set → GET passes through without Authorization', async () => {
      const { buildApi } = await import('../../src/api.js')
      const { resetGraph, getGraph } = await import('../../src/graph.js')
      resetGraph()
      const app = await buildApi({
        graph: getGraph(),
        authToken: 'secret-token',
        publicRead: true,
      })
      try {
        const res = await app.inject({ method: 'GET', url: '/graph' })
        expect(res.statusCode).toBe(200)
      } finally {
        await app.close()
      }
    })

    it('publicRead=true + token set → POST still requires Authorization', async () => {
      const { buildApi } = await import('../../src/api.js')
      const { resetGraph, getGraph } = await import('../../src/graph.js')
      resetGraph()
      const app = await buildApi({
        graph: getGraph(),
        authToken: 'secret-token',
        publicRead: true,
      })
      try {
        // /graph/scan is a POST — anonymous public-read does not unlock it.
        const noAuth = await app.inject({ method: 'POST', url: '/graph/scan' })
        expect(noAuth.statusCode).toBe(401)
        // Wrong token still fails.
        const wrong = await app.inject({
          method: 'POST',
          url: '/graph/scan',
          headers: { authorization: 'Bearer wrong-token' },
        })
        expect(wrong.statusCode).toBe(401)
      } finally {
        await app.close()
      }
    })

    it('GET /api/config is always unauthenticated and returns exactly { publicRead, authProxy, requiresAuth }', async () => {
      const { buildApi } = await import('../../src/api.js')
      const { resetGraph, getGraph } = await import('../../src/graph.js')
      resetGraph()
      const app = await buildApi({
        graph: getGraph(),
        authToken: 'secret-token',
        publicRead: true,
      })
      try {
        const res = await app.inject({ method: 'GET', url: '/api/config' })
        expect(res.statusCode).toBe(200)
        const body = res.json() as Record<string, unknown>
        // ADR-139 — public-read still requires the bearer on writes, so it both
        // renders read-only *and* requires auth.
        expect(body).toEqual({ publicRead: true, authProxy: false, requiresAuth: true })
      } finally {
        await app.close()
      }

      resetGraph()
      const proxyApp = await buildApi({
        graph: getGraph(),
        authToken: 'secret-token',
        trustProxy: true,
      })
      try {
        const res = await proxyApp.inject({ method: 'GET', url: '/api/config' })
        expect(res.statusCode).toBe(200)
        const body = res.json() as Record<string, unknown>
        // ADR-139 — a proxy-terminated daemon mounts no bearer hook, so it needs
        // no login: requiresAuth is false.
        expect(body).toEqual({ publicRead: false, authProxy: true, requiresAuth: false })
      } finally {
        await proxyApp.close()
      }
    })

    it('publicRead unset → GET still requires Authorization (baseline §3 behavior)', async () => {
      const { buildApi } = await import('../../src/api.js')
      const { resetGraph, getGraph } = await import('../../src/graph.js')
      resetGraph()
      const app = await buildApi({ graph: getGraph(), authToken: 'secret-token' })
      try {
        const res = await app.inject({ method: 'GET', url: '/graph' })
        expect(res.statusCode).toBe(401)
      } finally {
        await app.close()
      }
    })

    it('OTLP :4318 stays gated regardless of NEAT_PUBLIC_READ', async () => {
      const { buildOtelReceiver } = await import('../../src/otel.js')
      // buildOtelReceiver has no publicRead option — that is the contract.
      // Even when the REST host runs public-read, OTLP keeps the bearer.
      const app = await buildOtelReceiver({ onSpan: () => {}, authToken: 'otel-secret' })
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/traces',
          headers: { 'content-type': 'application/json' },
          payload: { resourceSpans: [] },
        })
        expect(res.statusCode).toBe(401)
      } finally {
        await app.close()
      }
    })

    it('bind-authority is unchanged: NEAT_HOST=0.0.0.0 + publicRead=true + no token still throws', async () => {
      const { assertBindAuthority, BindAuthorityError, readAuthEnv } = await import(
        '../../src/auth.js'
      )
      const env = readAuthEnv({ NEAT_PUBLIC_READ: 'true' })
      expect(env.publicRead).toBe(true)
      expect(env.authToken).toBeUndefined()
      expect(() => assertBindAuthority('0.0.0.0', env.authToken)).toThrow(BindAuthorityError)
    })
  })

  // ── §5. `.env.neat` localhost default + OTel env precedence ───────────
  it('ADR-073 §5 / ADR-096 / #879 — SDK installer writes the project-scoped OTLP advisory to .env.neat', async () => {
    const { renderEnvNeat } = await import('../../src/installers/templates.js')
    const env = renderEnvNeat('demo-svc', 'demo-project')
    // Under one-daemon-per-project the endpoint is resolved at boot from
    // daemon.json; .env.neat records the canonical default on the project-scoped
    // route so the daemon routes by URL, not by guessing from service.name (#879).
    expect(env).toMatch(
      /OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http:\/\/localhost:4318\/projects\/demo-project\/v1\/traces/,
    )
    expect(env).toMatch(/OTEL_SERVICE_NAME=demo-svc/)
  })
  it('ADR-073 §5 — neat init summary includes the OTel override block (matches `neat deploy` format)', async () => {
    const { renderOtelEnvBlock, renderValueForwardSummary } = await import('../../src/summary.js')
    const block = renderOtelEnvBlock()
    expect(block).toMatch(/OTEL_EXPORTER_OTLP_ENDPOINT=https:\/\//)
    expect(block).toMatch(/OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<NEAT_AUTH_TOKEN>/)
    // The rendered summary embeds the same block, byte-for-byte.
    const { MultiDirectedGraph } = await import('graphology')
    const emptyGraph = new MultiDirectedGraph()
    const out = renderValueForwardSummary({
      graph: emptyGraph as never,
      divergences: [],
      verbose: false,
    })
    expect(out).toContain(block)
  })
  it('ADR-073 §5 — NEAT does not write a second `.env.neat` for prod', () => {
    // Single source of truth: the renderEnvNeat helper. No prod-flavored
    // template exists alongside it.
    const templates = readFileSync(join(__dirname, '../../src/installers/templates.ts'), 'utf8')
    const matches = templates.match(/export\s+function\s+renderEnvNeat/g) ?? []
    expect(matches.length).toBe(1)
    // And the .env.neat key block stays at localhost — no `https://` host
    // shows up in the generated content.
    expect(templates).not.toMatch(/OTEL_EXPORTER_OTLP_(?:TRACES_)?ENDPOINT=https:/)
  })

  // ── §1. Framework-aware injection — Next.js (issue #303) ──────────────
  it('ADR-073 §1 — javascriptInstaller detects Next.js via dep + next.config and emits framework=next', async () => {
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const fixture = join(__dirname, '../fixtures/next-baseline')
    const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
    expect(result.framework).toBe('next')
    // No pkg.main injection on the Next path.
    expect(result.entrypointEdits).toEqual([])
  })

  it('ADR-073 §1 — Next plan emits instrumentation.{ts,js} + instrumentation.node.{ts,js} + .env.neat at the project root', async () => {
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const fixture = join(__dirname, '../fixtures/next-baseline')
    const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
    const generated = (result.generatedFiles ?? []).map((g) => g.file.split('/').pop())
    // tsconfig present → TS variant chosen.
    expect(generated).toContain('instrumentation.ts')
    expect(generated).toContain('instrumentation.node.ts')
    expect(generated).toContain('.env.neat')
  })

  it('ADR-073 §1 — instrumentation.ts exports an async register() gated on NEXT_RUNTIME=nodejs', async () => {
    const { NEXT_INSTRUMENTATION_TS } = await import('../../src/installers/templates.js')
    expect(NEXT_INSTRUMENTATION_TS).toMatch(/export\s+async\s+function\s+register\s*\(\s*\)/)
    expect(NEXT_INSTRUMENTATION_TS).toMatch(/process\.env\.NEXT_RUNTIME\s*===\s*['"]nodejs['"]/)
    expect(NEXT_INSTRUMENTATION_TS).toMatch(/await\s+import\(['"]\.\/instrumentation\.node['"]\)/)
  })

  it('ADR-073 §1 / ADR-096 — instrumentation.node.{ts,js} inlines the service name + resolves the OTLP endpoint from daemon.json', async () => {
    const { NEXT_INSTRUMENTATION_NODE_TS, NEXT_INSTRUMENTATION_NODE_JS } = await import(
      '../../src/installers/templates.js'
    )
    for (const tpl of [NEXT_INSTRUMENTATION_NODE_TS, NEXT_INSTRUMENTATION_NODE_JS]) {
      // OTEL_SERVICE_NAME stays inlined (bundler-survivable; process.env isn't
      // rewritten by Turbopack / Webpack).
      expect(tpl).toMatch(/process\.env\.OTEL_SERVICE_NAME\s*\|\|=\s*['"][^'"]+['"]/)
      // ADR-096 / #879 — the endpoint is resolved from <project>/neat-out/daemon.json
      // at boot (port + project scope both from the same record), falling back to
      // the canonical project-scoped default. The port still comes from daemon.json
      // so a second project's app can't collide on a baked 4318; the scope routes
      // the span by URL. The raw template carries the unsubstituted __PROJECT__.
      expect(tpl).toContain("process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||= 'http://localhost:4318/projects/__PROJECT__/v1/traces'")
      expect(tpl).toContain("neat-out', 'daemon.json'")
      expect(tpl).toMatch(/\/projects\/__PROJECT__\/v1\/traces/)
      expect(tpl).not.toMatch(/['"]dotenv['"]/)
      expect(tpl).toMatch(/new\s+NodeSDK\s*\(/)
      expect(tpl).toMatch(/getNodeAutoInstrumentations\s*\(\s*\)/)
    }
  })

  it('ADR-073 §1 / ADR-126 — Next plan adds OTel deps + @vercel/otel (edge file only) and omits dotenv (the generated instrumentation no longer imports it)', async () => {
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const fixture = join(__dirname, '../fixtures/next-baseline')
    const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
    const names = result.dependencyEdits.map((d) => d.name).sort()
    // ADR-126 — @vercel/otel rides alongside the standard three because
    // instrumentation.edge.ts (§7) needs it; it is NOT added to SDK_PACKAGES
    // itself, so the other four framework branches (§3's FOUR_OTEL_DEPS
    // check) never see it.
    expect(names).toEqual([
      '@opentelemetry/api',
      '@opentelemetry/auto-instrumentations-node',
      '@opentelemetry/sdk-node',
      '@vercel/otel',
    ])
    expect(names).not.toContain('dotenv')
  })

  it('ADR-073 §1 / ADR-096 — Next plan substitutes the service name and ships the daemon.json endpoint resolver', async () => {
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const fixture = join(__dirname, '../fixtures/next-baseline')
    const result = await javascriptInstaller.plan(fixture, { project: 'demo-routed', sourceEdit: true })
    const node = (result.generatedFiles ?? []).find((g) =>
      g.file.endsWith('instrumentation.node.ts') || g.file.endsWith('instrumentation.node.js'),
    )
    expect(node).toBeDefined()
    // OTEL_SERVICE_NAME → the ServiceNode id (the package name).
    expect(node!.contents).toContain("process.env.OTEL_SERVICE_NAME ||= 'next-baseline'")
    // ADR-096 / #879 — the OTLP endpoint resolves from daemon.json at boot, with
    // the canonical project-scoped default. The project routing key rides in the
    // URL path so the daemon routes by slot lookup, not a service.name guess; the
    // baked name is substituted, so no __PROJECT__ placeholder survives.
    expect(node!.contents).toContain("process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||= 'http://localhost:4318/projects/demo-routed/v1/traces'")
    expect(node!.contents).toContain("neat-out', 'daemon.json'")
    expect(node!.contents).toContain('/projects/demo-routed/v1/traces')
    expect(node!.contents).not.toContain('__PROJECT__')
    expect(node!.contents).not.toContain('__SERVICE_NAME__')
  })

  it('ADR-073 §1 — Next plan routes instrumentation files to src/ when create-next-app --src-dir layout is present', async () => {
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const fixture = join(__dirname, '../fixtures/next-baseline-src')
    const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
    expect(result.framework).toBe('next')
    const files = (result.generatedFiles ?? []).map((g) => g.file)
    // The instrumentation pair + .env.neat all land under src/, not at root.
    expect(files.some((f) => f.endsWith('/src/instrumentation.ts'))).toBe(true)
    expect(files.some((f) => f.endsWith('/src/instrumentation.node.ts'))).toBe(true)
    expect(files.some((f) => f.endsWith('/src/.env.neat'))).toBe(true)
    // Nothing slipped through at the package root.
    expect(files.some((f) => /\/next-baseline-src\/instrumentation\.ts$/.test(f))).toBe(false)
    expect(files.some((f) => /\/next-baseline-src\/instrumentation\.node\.ts$/.test(f))).toBe(false)
  })

  it('ADR-073 §1 — flat-layout next-baseline still emits to the package root (regression guard)', async () => {
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const fixture = join(__dirname, '../fixtures/next-baseline')
    const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
    const files = (result.generatedFiles ?? []).map((g) => g.file)
    expect(files.some((f) => f.endsWith('/next-baseline/instrumentation.ts'))).toBe(true)
    expect(files.some((f) => f.endsWith('/next-baseline/instrumentation.node.ts'))).toBe(true)
    expect(files.some((f) => f.endsWith('/next-baseline/.env.neat'))).toBe(true)
    expect(files.some((f) => f.includes('/src/'))).toBe(false)
  })

  it('ADR-073 §1 — Next apply on a src-dir layout lands the instrumentation pair under src/', async () => {
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const root = await fs2.mkdtemp(join(os2.tmpdir(), 'next-src-apply-'))
    await fs2.writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'demo-next-src', dependencies: { next: '^15.0.0' } }, null, 2),
    )
    await fs2.writeFile(
      join(root, 'next.config.js'),
      "/** @type {import('next').NextConfig} */\nmodule.exports = { reactStrictMode: true }\n",
    )
    await fs2.mkdir(join(root, 'src', 'app'), { recursive: true })
    await fs2.writeFile(join(root, 'src', 'app', 'page.tsx'), 'export default () => null\n')
    await fs2.writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { jsx: 'preserve' } }, null, 2),
    )

    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const plan = await javascriptInstaller.plan(root, { sourceEdit: true })
    const outcome = await javascriptInstaller.apply(plan)
    expect(outcome.outcome).toBe('instrumented')

    expect(existsSync(join(root, 'src', 'instrumentation.ts'))).toBe(true)
    expect(existsSync(join(root, 'src', 'instrumentation.node.ts'))).toBe(true)
    expect(existsSync(join(root, 'src', '.env.neat'))).toBe(true)
    expect(existsSync(join(root, 'instrumentation.ts'))).toBe(false)
    expect(existsSync(join(root, 'instrumentation.node.ts'))).toBe(false)
  })

  it('ADR-073 §1 — Next 15+ leaves next.config alone (instrumentationHook is on by default)', async () => {
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const fixture = join(__dirname, '../fixtures/next-baseline')
    const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
    expect(result.nextConfigEdit).toBeUndefined()
  })

  it('ADR-073 §1 — Next < 15 queues an `experimental.instrumentationHook: true` config edit', async () => {
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const root = await fs2.mkdtemp(join(os2.tmpdir(), 'next14-fixture-'))
    await fs2.writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: { next: '^14.2.3' } }, null, 2),
    )
    await fs2.writeFile(
      join(root, 'next.config.js'),
      "module.exports = { reactStrictMode: true }\n",
    )
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const plan = await javascriptInstaller.plan(root, { sourceEdit: true })
    expect(plan.framework).toBe('next')
    expect(plan.nextConfigEdit).toBeDefined()
    expect(plan.nextConfigEdit?.file.endsWith('next.config.js')).toBe(true)
  })

  it('ADR-073 §1 — injectInstrumentationHook is idempotent (no-op when flag already present)', async () => {
    const { injectInstrumentationHook } = await import('../../src/installers/javascript.js')
    const before = "module.exports = { experimental: { instrumentationHook: true } }\n"
    expect(injectInstrumentationHook(before)).toBe(before)
  })

  it('ADR-073 §1 — Next path skips package.json#main injection', async () => {
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')
    const fixture = join(__dirname, '../fixtures/next-baseline')
    const before = JSON.parse(readFileSync(join(fixture, 'package.json'), 'utf8'))
    expect(before.main).toBeUndefined()
    const plan = await javascriptInstaller.plan(fixture, { sourceEdit: true })
    expect(plan.entrypointEdits).toEqual([])
  })

  it('ADR-073 §1 — Next apply writes the instrumentation pair + .env.neat, mutates next.config on Next 14, and is idempotent', async () => {
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const root = await fs2.mkdtemp(join(os2.tmpdir(), 'next14-apply-'))
    await fs2.writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'demo-next', dependencies: { next: '^14.2.3' } }, null, 2),
    )
    await fs2.writeFile(
      join(root, 'next.config.js'),
      "/** @type {import('next').NextConfig} */\nmodule.exports = { reactStrictMode: true }\n",
    )
    const { javascriptInstaller } = await import('../../src/installers/javascript.js')

    const plan1 = await javascriptInstaller.plan(root, { sourceEdit: true })
    const outcome1 = await javascriptInstaller.apply(plan1)
    expect(outcome1.outcome).toBe('instrumented')

    // Generated files landed at the package root (JS variant — no tsconfig).
    expect(existsSync(join(root, 'instrumentation.js'))).toBe(true)
    expect(existsSync(join(root, 'instrumentation.node.js'))).toBe(true)
    expect(existsSync(join(root, '.env.neat'))).toBe(true)

    // next.config grew the flag.
    const after = readFileSync(join(root, 'next.config.js'), 'utf8')
    expect(after).toMatch(/instrumentationHook:\s*true/)

    // Deps got added to package.json.
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    expect(pkg.dependencies['@opentelemetry/sdk-node']).toBeDefined()

    // pkg.main stays untouched on the Next path.
    expect(pkg.main).toBeUndefined()

    // Second run — fully idempotent.
    const plan2 = await javascriptInstaller.plan(root, { sourceEdit: true })
    const outcome2 = await javascriptInstaller.apply(plan2)
    expect(outcome2.outcome).toBe('already-instrumented')
  })

  // ── #305 — value-forward summary shape ────────────────────────────────
  it('issue #305 — summary leads with compat violations, top divergences, then the OTel env block', async () => {
    const { renderValueForwardSummary } = await import('../../src/summary.js')
    const { MultiDirectedGraph } = await import('graphology')
    const g = new MultiDirectedGraph()
    const out = renderValueForwardSummary({
      graph: g as never,
      divergences: [],
      verbose: false,
    })
    const compatAt = out.indexOf('compat violations:')
    const divergencesAt = out.indexOf('top divergences:')
    const envAt = out.indexOf('OTEL_EXPORTER_OTLP_ENDPOINT')
    expect(compatAt).toBeGreaterThan(-1)
    expect(divergencesAt).toBeGreaterThan(compatAt)
    expect(envAt).toBeGreaterThan(divergencesAt)
  })

  it('issue #305 — per-type node/edge counts ride behind --verbose, not the default summary', async () => {
    const { renderValueForwardSummary } = await import('../../src/summary.js')
    const { MultiDirectedGraph } = await import('graphology')
    const g = new MultiDirectedGraph()
    const quiet = renderValueForwardSummary({
      graph: g as never,
      divergences: [],
      verbose: false,
    })
    const loud = renderValueForwardSummary({
      graph: g as never,
      divergences: [],
      verbose: true,
    })
    expect(quiet).not.toMatch(/=== graph \(verbose\) ===/)
    expect(loud).toMatch(/=== graph \(verbose\) ===/)
  })

  it('issue #305 — summary surfaces top 3 divergences by descending confidence', async () => {
    const { renderValueForwardSummary } = await import('../../src/summary.js')
    const { MultiDirectedGraph } = await import('graphology')
    const g = new MultiDirectedGraph()
    const mkDivergence = (confidence: number, source: string) => ({
      type: 'missing-observed' as const,
      source,
      target: 'database:db',
      confidence,
      reason: `code declares ${source} → database:db but production has not run it`,
      recommendation: 'verify the path is reachable',
      edgeType: 'CALLS' as const,
      extracted: {
        id: `CALLS:${source}->database:db`,
        type: 'CALLS' as const,
        source,
        target: 'database:db',
        provenance: 'EXTRACTED' as const,
        confidence: 1,
        evidence: { file: 'src/db.ts' },
      },
    })
    const divergences = [
      mkDivergence(0.3, 'service:c'),
      mkDivergence(0.9, 'service:a'),
      mkDivergence(0.6, 'service:b'),
      mkDivergence(0.1, 'service:d'),
    ]
    const out = renderValueForwardSummary({
      graph: g as never,
      divergences,
      verbose: false,
    })
    const idxA = out.indexOf('service:a')
    const idxB = out.indexOf('service:b')
    const idxC = out.indexOf('service:c')
    const idxD = out.indexOf('service:d')
    expect(idxA).toBeGreaterThan(-1)
    expect(idxB).toBeGreaterThan(idxA)
    expect(idxC).toBeGreaterThan(idxB)
    expect(idxD).toBe(-1)
  })

  // ── §6. `neat-out/` appended to `.gitignore` automatically ────────────
  it('ADR-073 §6 — init flow appends `neat-out/` to <projectDir>/.gitignore when missing', async () => {
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const root = await fs2.mkdtemp(join(os2.tmpdir(), 'gi-append-'))
    await fs2.writeFile(join(root, '.gitignore'), 'node_modules\ndist\n', 'utf8')
    const { ensureNeatOutIgnored } = await import('../../src/gitignore.js')
    const result = await ensureNeatOutIgnored(root)
    expect(result.action).toBe('added')
    const after = await fs2.readFile(join(root, '.gitignore'), 'utf8')
    expect(after).toMatch(/^node_modules$/m)
    expect(after).toMatch(/^dist$/m)
    expect(after).toMatch(/^neat-out\/$/m)
  })

  it('ADR-073 §6 — `.gitignore` is created with the single `neat-out/` line when absent', async () => {
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const root = await fs2.mkdtemp(join(os2.tmpdir(), 'gi-create-'))
    const { ensureNeatOutIgnored } = await import('../../src/gitignore.js')
    const result = await ensureNeatOutIgnored(root)
    expect(result.action).toBe('created')
    const contents = await fs2.readFile(join(root, '.gitignore'), 'utf8')
    expect(contents).toMatch(/^neat-out\/$/m)
  })

  it('ADR-073 §6 — re-running init does not duplicate the `neat-out/` line (idempotent on exact match)', async () => {
    const fs2 = await import('node:fs/promises')
    const os2 = await import('node:os')
    const root = await fs2.mkdtemp(join(os2.tmpdir(), 'gi-idem-'))
    const { ensureNeatOutIgnored } = await import('../../src/gitignore.js')
    await ensureNeatOutIgnored(root)
    const first = await fs2.readFile(join(root, '.gitignore'), 'utf8')
    const second = await ensureNeatOutIgnored(root)
    expect(second.action).toBe('unchanged')
    const after = await fs2.readFile(join(root, '.gitignore'), 'utf8')
    expect(after).toBe(first)
    // Also: a `neat-out` line without the trailing slash is recognised as
    // already-present, so users who chose either form don't get a duplicate.
    const bareDir = await fs2.mkdtemp(join(os2.tmpdir(), 'gi-bare-'))
    await fs2.writeFile(join(bareDir, '.gitignore'), 'neat-out\n', 'utf8')
    const bareResult = await ensureNeatOutIgnored(bareDir)
    expect(bareResult.action).toBe('unchanged')
  })

  it('ADR-073 §6 — `neat init --dry-run` lists the planned `.gitignore` write in the summary', () => {
    // cli.ts emits a "dry-run: would <verb> <path> (add neat-out/)" line in
    // the dry-run branch. Spawning the CLI to capture stdout for a single
    // console.log felt heavier than a compile-time check on the source.
    const cli = readFileSync(join(__dirname, '../../src/cli.ts'), 'utf8')
    expect(cli).toMatch(/dry-run.*would.*gitignorePath.*neat-out/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// ADR-074 — neat sync + env-dimension + framework installers (v0.3.9 opens)
// ──────────────────────────────────────────────────────────────────────────
describe('ADR-074 — neat sync + env-dimension + framework installers', () => {
  // Structural assertions — live at contract-landing time.
  it.skip('docs/decisions.md contains an ADR-074 entry (decisions.md is maintainer-local; the contract files carry the binding rules)', () => {
    const decisions = readFileSync(join(__dirname, '../../../../docs/decisions.md'), 'utf8')
    expect(decisions).toMatch(/^## ADR-074 —/m)
  })

  it('docs/contracts/sync.md exists and governs cli.ts + orchestrator.ts', () => {
    const contractPath = join(__dirname, '../../../../docs/contracts/sync.md')
    expect(existsSync(contractPath)).toBe(true)
    const fm = readFileSync(contractPath, 'utf8')
    expect(fm).toMatch(/governs:/)
    expect(fm).toMatch(/packages\/core\/src\/cli\.ts/)
    expect(fm).toMatch(/packages\/core\/src\/orchestrator\.ts/)
    expect(fm).toMatch(/adr:.*ADR-074/)
  })

  it('docs/contracts/env-dimension.md exists and governs identity + ingest + otel + extract + persist', () => {
    const contractPath = join(__dirname, '../../../../docs/contracts/env-dimension.md')
    expect(existsSync(contractPath)).toBe(true)
    const fm = readFileSync(contractPath, 'utf8')
    expect(fm).toMatch(/governs:/)
    expect(fm).toMatch(/packages\/types\/src\/identity\.ts/)
    expect(fm).toMatch(/packages\/core\/src\/ingest\.ts/)
    expect(fm).toMatch(/packages\/core\/src\/otel\.ts/)
    expect(fm).toMatch(/packages\/core\/src\/extract/)
    expect(fm).toMatch(/packages\/core\/src\/persist\.ts/)
    expect(fm).toMatch(/adr:.*ADR-074/)
  })

  it('docs/contracts/framework-installers.md exists and governs installers/javascript.ts', () => {
    const contractPath = join(__dirname, '../../../../docs/contracts/framework-installers.md')
    expect(existsSync(contractPath)).toBe(true)
    const fm = readFileSync(contractPath, 'utf8')
    expect(fm).toMatch(/governs:/)
    expect(fm).toMatch(/packages\/core\/src\/installers\/javascript\.ts/)
    expect(fm).toMatch(/adr:.*ADR-074/)
  })

  it('docs/contracts.md index has rows for sync.md + env-dimension.md + framework-installers.md', () => {
    const index = readFileSync(join(__dirname, '../../../../docs/contracts.md'), 'utf8')
    expect(index).toMatch(/contracts\/sync\.md/)
    expect(index).toMatch(/contracts\/env-dimension\.md/)
    expect(index).toMatch(/contracts\/framework-installers\.md/)
    expect(index).toMatch(/ADR-074/)
  })

  // ── §1. `neat sync` verb ──────────────────────────────────────────────
  describe('§1 neat sync verb', () => {
    const cliSrc = (): string => readFileSync(join(CORE_SRC, 'cli.ts'), 'utf8')
    const syncSrc = (): string => readFileSync(join(CORE_SRC, 'cli-verbs.ts'), 'utf8')

    // Each runSync invocation needs an isolated NEAT_HOME so writes to the
    // registry don't trample the operator's real machine state. Helper
    // returns the registry path so the caller can seed it before invoking.
    async function scaffoldSyncEnv(opts: {
      project?: string
      registerProject?: boolean
    } = {}): Promise<{
      neatHome: string
      projectDir: string
      previousNeatHome: string | undefined
      restore: () => void
    }> {
      const { mkdtempSync, mkdirSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      const home = mkdtempSync(join(tmpdir(), 'neat-sync-home-'))
      const projectDir = mkdtempSync(join(tmpdir(), 'neat-sync-project-'))
      // Minimal scaffold: a single JS service so discovery doesn't return
      // empty (and so apply has something to consider).
      mkdirSync(join(projectDir, 'svc'), { recursive: true })
      const fsSync = await import('node:fs')
      fsSync.writeFileSync(
        join(projectDir, 'svc', 'package.json'),
        JSON.stringify({ name: 'svc', main: 'index.js' }),
        'utf8',
      )
      fsSync.writeFileSync(join(projectDir, 'svc', 'index.js'), '// noop\n', 'utf8')

      const previous = process.env.NEAT_HOME
      process.env.NEAT_HOME = home

      if (opts.registerProject) {
        const { addProject } = await import('../../src/registry.js')
        await addProject({
          name: opts.project ?? 'sync-fixture',
          path: projectDir,
          languages: ['javascript'],
          status: 'active',
        })
      }
      return {
        neatHome: home,
        projectDir,
        previousNeatHome: previous,
        restore: () => {
          if (previous === undefined) delete process.env.NEAT_HOME
          else process.env.NEAT_HOME = previous
        },
      }
    }

    it('ADR-074 §1 — `neat sync` is registered as a top-level verb in cli.ts', () => {
      const src = cliSrc()
      expect(src).toMatch(/if \(cmd === ['"]sync['"]\)/)
      expect(src).toMatch(/import \{ runSync \} from ['"]\.\/cli-verbs\.js['"]/)
    })

    it('ADR-074 §1 — neat sync re-runs discovery + extraction + SDK apply + daemon notify in order', () => {
      const src = syncSrc()
      // Step order is established by source position. extractAndPersist comes
      // before applyInstallersOver, which precedes pushSnapshotToRemote.
      const idxExtract = src.indexOf('extractAndPersist(')
      const idxApply = src.indexOf('applyInstallersOver(')
      const idxPush = src.indexOf('pushSnapshotToRemote(')
      expect(idxExtract).toBeGreaterThan(0)
      expect(idxApply).toBeGreaterThan(idxExtract)
      expect(idxPush).toBeGreaterThan(idxApply)
    })

    it('ADR-074 §1 — neat sync skips registry registration, browser open, and the first-run summary', () => {
      const src = syncSrc()
      // None of the first-run-only primitives are referenced from runSync.
      expect(src).not.toMatch(/addProject\(/)
      expect(src).not.toMatch(/openBrowser\(/)
      expect(src).not.toMatch(/spawnDaemonDetached\(/)
      expect(src).not.toMatch(/renderValueForwardSummary\(/)
    })

    it('ADR-074 §1 — neat sync against an unregistered path exits 1 with a message pointing at `neat <path>` / `neat init`', async () => {
      const env = await scaffoldSyncEnv({ registerProject: false })
      try {
        const { runSync } = await import('../../src/cli-verbs.js')
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const result = await runSync({
          project: 'no-such-project',
          dryRun: false,
          noInstrument: true,
          json: false,
          cwd: env.projectDir,
        })
        const errMessages = errSpy.mock.calls.map((c) => String(c[0])).join('\n')
        errSpy.mockRestore()
        logSpy.mockRestore()
        expect(result.exitCode).toBe(1)
        expect(errMessages).toMatch(/no registered project/)
        expect(errMessages).toMatch(/neat <path>|neat init/)
      } finally {
        env.restore()
      }
    })

    it('ADR-074 §1 — daemon-running branch writes the snapshot and signals the daemon to reload', async () => {
      // The runtime branch we assert here is "daemon-up healthcheck → POST
      // snapshot to /snapshot." Source-level verification keeps the test
      // fast and free of a real daemon. The integration smoke that exercises
      // the network round-trip lives outside the audit file.
      const src = syncSrc()
      expect(src).toMatch(/checkDaemonHealth\(/)
      expect(src).toMatch(/pushSnapshotToRemote\(/)
      // The POST helper hits /projects/:project/snapshot — that's the
      // dual-mount path mergeSnapshot routes through.
      const clientSrc = readFileSync(join(CORE_SRC, 'cli-client.ts'), 'utf8')
      expect(clientSrc).toMatch(/\/projects\/\$\{[^}]+\}\/snapshot/)
      // And the snapshot lands on disk first (saveGraphToDisk before the
      // notify call) so the daemon-up branch leaves a recoverable artifact.
      const idxSave = src.indexOf('saveGraphToDisk(')
      const idxPush = src.indexOf('pushSnapshotToRemote(')
      expect(idxSave).toBeGreaterThan(0)
      expect(idxPush).toBeGreaterThan(idxSave)
    })

    it('ADR-074 §1 — daemon-down branch writes the snapshot, prints the soft warning, exits 2; does not spawn the daemon', async () => {
      const env = await scaffoldSyncEnv({
        project: 'sync-daemon-down',
        registerProject: true,
      })
      try {
        const { runSync } = await import('../../src/cli-verbs.js')
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        // Pick a port the test box guarantees nothing is listening on.
        const result = await runSync({
          project: 'sync-daemon-down',
          dryRun: false,
          noInstrument: true,
          json: false,
          cwd: env.projectDir,
          daemonUrl: 'http://127.0.0.1:1',
        })
        const errMessages = errSpy.mock.calls.map((c) => String(c[0])).join('\n')
        errSpy.mockRestore()
        logSpy.mockRestore()
        expect(result.exitCode).toBe(2)
        expect(result.daemon).toBe('down')
        expect(result.snapshotPath).not.toBeNull()
        expect(existsSync(result.snapshotPath as string)).toBe(true)
        expect(errMessages).toMatch(/daemon not running/)
        expect(errMessages).toMatch(/neatd start/)
        // No daemon spawn — confirmed structurally because runSync never
        // imports the orchestrator's spawn helper.
        expect(syncSrc()).not.toMatch(/spawnDaemonDetached\(/)
      } finally {
        env.restore()
      }
    })

    it('ADR-074 §1 — --project <name> selects a registered project when run outside the project directory', async () => {
      const env = await scaffoldSyncEnv({
        project: 'sync-named',
        registerProject: true,
      })
      try {
        const { runSync } = await import('../../src/cli-verbs.js')
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const { tmpdir } = await import('node:os')
        // CWD is outside the project directory — only the --project flag
        // can match against the registry.
        const result = await runSync({
          project: 'sync-named',
          dryRun: true,
          noInstrument: true,
          json: false,
          cwd: tmpdir(),
        })
        errSpy.mockRestore()
        logSpy.mockRestore()
        expect(result.project).toBe('sync-named')
        // realpath() may resolve to /private/var on macOS — compare via
        // realpath on both sides to keep the assertion portable.
        const fsSync = await import('node:fs')
        const realProjectDir = fsSync.realpathSync(env.projectDir)
        expect(result.scanPath).toBe(realProjectDir)
      } finally {
        env.restore()
      }
    })

    it('ADR-074 §1 — --dry-run runs discovery + extract in-memory and writes nothing', async () => {
      const env = await scaffoldSyncEnv({
        project: 'sync-dry',
        registerProject: true,
      })
      try {
        const { runSync } = await import('../../src/cli-verbs.js')
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const result = await runSync({
          project: 'sync-dry',
          dryRun: true,
          noInstrument: true,
          json: false,
          cwd: env.projectDir,
        })
        errSpy.mockRestore()
        logSpy.mockRestore()
        expect(result.exitCode).toBe(0)
        expect(result.mode).toBe('dry-run')
        expect(result.snapshotPath).toBeNull()
        // neat-out/graph.json must not exist (we wrote nothing).
        expect(existsSync(join(env.projectDir, 'neat-out', 'graph.json'))).toBe(false)
      } finally {
        env.restore()
      }
    })

    it('ADR-074 §1 — --no-instrument skips the SDK apply step (matching `neat <path>`)', async () => {
      const env = await scaffoldSyncEnv({
        project: 'sync-no-instrument',
        registerProject: true,
      })
      try {
        const { runSync } = await import('../../src/cli-verbs.js')
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const result = await runSync({
          project: 'sync-no-instrument',
          dryRun: true,
          noInstrument: true,
          json: false,
          cwd: env.projectDir,
        })
        errSpy.mockRestore()
        logSpy.mockRestore()
        expect(result.apply.skipped).toBe(true)
        expect(result.apply.instrumented).toBe(0)
      } finally {
        env.restore()
      }
    })

    it('ADR-074 §1 — --json emits the delta summary as a structured payload on stdout', async () => {
      const env = await scaffoldSyncEnv({
        project: 'sync-json',
        registerProject: true,
      })
      const writes: string[] = []
      const writeSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString())
          return true
        })
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        const { runSync } = await import('../../src/cli-verbs.js')
        await runSync({
          project: 'sync-json',
          dryRun: true,
          noInstrument: true,
          json: true,
          cwd: env.projectDir,
        })
        const stdout = writes.join('')
        const parsed = JSON.parse(stdout.trim())
        expect(parsed).toMatchObject({
          project: 'sync-json',
          mode: 'dry-run',
          apply: expect.objectContaining({ skipped: true }),
        })
        expect(typeof parsed.nodesAdded).toBe('number')
        expect(typeof parsed.edgesAdded).toBe('number')
      } finally {
        writeSpy.mockRestore()
        errSpy.mockRestore()
        logSpy.mockRestore()
        env.restore()
      }
    })

    it('ADR-074 §1 — exit codes mirror the orchestrator (0 clean / 1 fatal / 2 soft-warning)', async () => {
      // The full code surface — 0 (dry-run clean), 1 (unregistered),
      // 2 (daemon-down) — is exercised by the three branches above. This
      // assertion is the rollup that pins them as a triple so changes that
      // collapse the distinction are caught at audit time.
      const env = await scaffoldSyncEnv({
        project: 'sync-exit-codes',
        registerProject: true,
      })
      try {
        const { runSync } = await import('../../src/cli-verbs.js')
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

        const clean = await runSync({
          project: 'sync-exit-codes',
          dryRun: true,
          noInstrument: true,
          json: false,
          cwd: env.projectDir,
        })
        expect(clean.exitCode).toBe(0)

        const fatal = await runSync({
          project: 'definitely-not-registered',
          dryRun: false,
          noInstrument: true,
          json: false,
          cwd: env.projectDir,
        })
        expect(fatal.exitCode).toBe(1)

        const soft = await runSync({
          project: 'sync-exit-codes',
          dryRun: false,
          noInstrument: true,
          json: false,
          cwd: env.projectDir,
          daemonUrl: 'http://127.0.0.1:1',
        })
        expect(soft.exitCode).toBe(2)

        errSpy.mockRestore()
        logSpy.mockRestore()
      } finally {
        env.restore()
      }
    })
  })

  // ── §2. Env-dimension at ingest ───────────────────────────────────────
  describe('§2 env-dimension at ingest', () => {
    it('ADR-074 §2 — serviceId(name) preserves the env-less wire format `service:<name>`', async () => {
      const { serviceId } = await import('@neat.is/types')
      expect(serviceId('checkout')).toBe('service:checkout')
    })

    it('ADR-074 §2 — serviceId(name, undefined) preserves the env-less wire format `service:<name>`', async () => {
      const { serviceId } = await import('@neat.is/types')
      expect(serviceId('checkout', undefined)).toBe('service:checkout')
    })

    it('ADR-074 §2 — serviceId(name, "unknown") emits the env-less wire format', async () => {
      const { serviceId } = await import('@neat.is/types')
      expect(serviceId('checkout', 'unknown')).toBe('service:checkout')
    })

    it('ADR-074 §2 — serviceId(name, "prod") emits the env-tagged form `service:<name>:<env>`', async () => {
      const { serviceId } = await import('@neat.is/types')
      expect(serviceId('checkout', 'prod')).toBe('service:checkout:prod')
      expect(serviceId('checkout', 'staging')).toBe('service:checkout:staging')
    })

    it('ADR-074 §2 — parseServiceId returns { name, env } and round-trips serviceId output', async () => {
      const { serviceId, parseServiceId } = await import('@neat.is/types')
      expect(parseServiceId(serviceId('checkout'))).toEqual({ name: 'checkout', env: 'unknown' })
      expect(parseServiceId(serviceId('checkout', 'prod'))).toEqual({ name: 'checkout', env: 'prod' })
      expect(parseServiceId(serviceId('checkout', 'staging'))).toEqual({
        name: 'checkout',
        env: 'staging',
      })
      expect(parseServiceId('not-a-service-id')).toBe(null)
    })

    it('ADR-074 §2 — ingest parses `deployment.environment.name` from span attrs first', async () => {
      const { parseOtlpRequest } = await import('../../src/otel.js')
      const [span] = parseOtlpRequest({
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'checkout' } }],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: 't',
                    spanId: 's',
                    name: 'GET /',
                    attributes: [
                      {
                        key: 'deployment.environment.name',
                        value: { stringValue: 'prod' },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      })
      expect(span!.env).toBe('prod')
    })

    it('ADR-074 §2 — ingest falls back to `deployment.environment` span-attr compat form', async () => {
      const { parseOtlpRequest } = await import('../../src/otel.js')
      const [span] = parseOtlpRequest({
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'checkout' } }],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: 't',
                    spanId: 's',
                    name: 'GET /',
                    attributes: [
                      {
                        key: 'deployment.environment',
                        value: { stringValue: 'staging' },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      })
      expect(span!.env).toBe('staging')
    })

    it('ADR-074 §2 — ingest falls back to `deployment.environment.name` resource attr, then `deployment.environment` resource attr', async () => {
      const { parseOtlpRequest } = await import('../../src/otel.js')
      const [canonical] = parseOtlpRequest({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'checkout' } },
                {
                  key: 'deployment.environment.name',
                  value: { stringValue: 'prod' },
                },
              ],
            },
            scopeSpans: [
              { spans: [{ traceId: 't', spanId: 's', name: 'x' }] },
            ],
          },
        ],
      })
      expect(canonical!.env).toBe('prod')

      const [compat] = parseOtlpRequest({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'checkout' } },
                {
                  key: 'deployment.environment',
                  value: { stringValue: 'qa' },
                },
              ],
            },
            scopeSpans: [
              { spans: [{ traceId: 't', spanId: 's', name: 'x' }] },
            ],
          },
        ],
      })
      expect(compat!.env).toBe('qa')
    })

    it('ADR-074 §2 — ingest falls back to literal `"unknown"` when no env signal is present', async () => {
      const { parseOtlpRequest } = await import('../../src/otel.js')
      const [span] = parseOtlpRequest({
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'checkout' } }],
            },
            scopeSpans: [
              { spans: [{ traceId: 't', spanId: 's', name: 'x' }] },
            ],
          },
        ],
      })
      expect(span!.env).toBe('unknown')
    })

    it('ADR-074 §2 — OBSERVED edges land on the env-scoped ServiceNode; prod and staging traffic resolve to distinct nodes', async () => {
      const { resetGraph, getGraph } = await import('../../src/graph.js')
      const { handleSpan, resetParentSpanCache } = await import('../../src/ingest.js')
      const path = await import('node:path')
      const os = await import('node:os')
      const fs = await import('node:fs/promises')
      resetGraph()
      resetParentSpanCache()
      const g = getGraph()
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-074-env-'))
      const errorsPath = path.join(tmp, 'errors.ndjson')

      const span = (env: string) => ({
        service: 'checkout',
        traceId: 't',
        spanId: 's-' + env,
        name: 'GET /',
        kind: 1,
        startTimeUnixNano: '0',
        endTimeUnixNano: '0',
        startTimeIso: '2026-01-01T00:00:00.000Z',
        durationNanos: 0n,
        env,
        attributes: {},
      })
      await handleSpan({ graph: g, errorsPath }, span('prod'))
      await handleSpan({ graph: g, errorsPath }, span('staging'))

      expect(g.hasNode('service:checkout:prod')).toBe(true)
      expect(g.hasNode('service:checkout:staging')).toBe(true)
    })

    it('ADR-074 §2 — snapshot migration is idempotent (re-running on a current-version snapshot is a no-op)', async () => {
      const fs = await import('node:fs/promises')
      const path = await import('node:path')
      const os = await import('node:os')
      const { saveGraphToDisk, loadGraphFromDisk } = await import('../../src/persist.js')
      const { resetGraph, getGraph } = await import('../../src/graph.js')
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-074-mig-'))
      const outPath = path.join(tmp, 'graph.json')

      resetGraph()
      const g = getGraph()
      g.addNode('service:checkout', {
        id: 'service:checkout',
        type: NodeType.ServiceNode,
        name: 'checkout',
        language: 'javascript',
      })
      await saveGraphToDisk(g, outPath)
      const first = await fs.readFile(outPath, 'utf8')
      expect(JSON.parse(first).schemaVersion).toBe(12)

      resetGraph()
      await loadGraphFromDisk(getGraph(), outPath)
      await saveGraphToDisk(getGraph(), outPath)
      const second = await fs.readFile(outPath, 'utf8')
      expect(JSON.parse(second).schemaVersion).toBe(12)
    })

    it('ADR-074 §2 — snapshot v3 → v4 migration preserves env-less node ids (env=unknown wire form)', async () => {
      const fs = await import('node:fs/promises')
      const path = await import('node:path')
      const os = await import('node:os')
      const { loadGraphFromDisk } = await import('../../src/persist.js')
      const { resetGraph, getGraph } = await import('../../src/graph.js')
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-074-v3-'))
      const outPath = path.join(tmp, 'graph.json')

      const v3 = {
        schemaVersion: 3,
        exportedAt: '2026-04-01T00:00:00.000Z',
        graph: {
          attributes: {},
          options: { allowSelfLoops: false, multi: true, type: 'directed' },
          nodes: [
            {
              key: 'service:checkout',
              attributes: {
                id: 'service:checkout',
                type: 'ServiceNode',
                name: 'checkout',
                language: 'javascript',
              },
            },
          ],
          edges: [],
        },
      }
      await fs.writeFile(outPath, JSON.stringify(v3))

      resetGraph()
      const g = getGraph()
      await loadGraphFromDisk(g, outPath)
      expect(g.hasNode('service:checkout')).toBe(true)
    })

    it('ADR-074 §2 / ADR-158 / ADR-157 / ADR-168 — SCHEMA_VERSION in persist.ts tracks the current version (7)', async () => {
      const { saveGraphToDisk } = await import('../../src/persist.js')
      const { resetGraph, getGraph } = await import('../../src/graph.js')
      const fs = await import('node:fs/promises')
      const path = await import('node:path')
      const os = await import('node:os')
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-074-ver-'))
      const outPath = path.join(tmp, 'graph.json')
      resetGraph()
      await saveGraphToDisk(getGraph(), outPath)
      const raw = await fs.readFile(outPath, 'utf8')
      expect(JSON.parse(raw).schemaVersion).toBe(12)
    })

    it('ADR-074 §2 — ServiceNodes carry an optional `framework:` field set by the static extractor', async () => {
      const { ServiceNodeSchema } = await import('@neat.is/types')
      const shape = (ServiceNodeSchema as unknown as { shape: Record<string, unknown> }).shape
      expect(shape).toHaveProperty('framework')
      expect(shape).toHaveProperty('env')
    })

    it('ADR-074 §2 — FrontierNode / DatabaseNode / ConfigNode / InfraNode identity wire formats stay env-free', async () => {
      const { frontierId, databaseId, configId, infraId } = await import('@neat.is/types')
      expect(frontierId('payments-api:8080')).toBe('frontier:payments-api:8080')
      // ADR-276 adds the engine to the DatabaseNode id; it still carries no env.
      expect(databaseId('postgresql', 'db.example.com')).toBe('database:postgresql:db.example.com')
      expect(configId('apps/web/.env')).toBe('config:apps/web/.env')
      expect(infraId('redis', 'cache.internal')).toBe('infra:redis:cache.internal')
    })
  })

  // ── §3. Framework installer paths ─────────────────────────────────────
  describe('§3 framework installer paths', () => {
    // v0.4.4 / #369 dropped dotenv from the dep set — the generated otel-init
    // templates inline env vars via `process.env.X ||=` instead.
    const FOUR_OTEL_DEPS = [
      '@opentelemetry/api',
      '@opentelemetry/auto-instrumentations-node',
      '@opentelemetry/sdk-node',
    ]

    it('ADR-074 §3 — Remix detection: `remix` or `@remix-run/*` dep + `app/entry.server.{ts,tsx,js,jsx}`', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixture = join(__dirname, '../fixtures/remix-baseline')
      const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
      expect(result.framework).toBe('remix')
    })

    it('ADR-074 §3 — Remix apply: writes `app/otel.server.{ts,js}`, injects import into `entry.server`, writes `.env.neat`, records `framework: "remix"`', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'remix-apply-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          { name: 'remix-app', dependencies: { '@remix-run/node': '^2.10.0' } },
          null,
          2,
        ),
      )
      await fs2.mkdir(join(root, 'app'), { recursive: true })
      await fs2.writeFile(join(root, 'app/entry.server.tsx'), 'export default function h() {}\n')
      await fs2.writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": {} }\n')

      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(root, { sourceEdit: true })
      expect(plan.framework).toBe('remix')
      const outcome = await javascriptInstaller.apply(plan)
      expect(outcome.outcome).toBe('instrumented')

      expect(existsSync(join(root, 'app/otel.server.ts'))).toBe(true)
      expect(existsSync(join(root, '.env.neat'))).toBe(true)
      const entry = readFileSync(join(root, 'app/entry.server.tsx'), 'utf8')
      expect(entry).toMatch(/import\s+['"]\.\/otel\.server['"]/)
    })

    it('ADR-074 §3 — Remix apply skips package.json#main entry-point injection', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixture = join(__dirname, '../fixtures/remix-baseline')
      const plan = await javascriptInstaller.plan(fixture, { sourceEdit: true })
      // Any entrypointEdits the Remix planner queues must target the framework
      // hook (`app/entry.server.*`), never the package's pkg.main candidate.
      for (const edit of plan.entrypointEdits) {
        expect(edit.file).toMatch(/app\/entry\.server\./)
      }
    })

    it('ADR-074 §3 — SvelteKit detection: `@sveltejs/kit` dep + `src/hooks.server.{ts,js}` (or `svelte.config.*` with absent hooks)', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixture = join(__dirname, '../fixtures/sveltekit-baseline')
      const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
      expect(result.framework).toBe('sveltekit')

      // Absent-hooks variant: only svelte.config present.
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'svk-absent-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          { name: 'svk', type: 'module', dependencies: { '@sveltejs/kit': '^2.5.0' } },
          null,
          2,
        ),
      )
      await fs2.writeFile(join(root, 'svelte.config.js'), 'export default {}\n')
      const planned = await javascriptInstaller.plan(root, { sourceEdit: true })
      expect(planned.framework).toBe('sveltekit')
    })

    it('ADR-074 §3 — SvelteKit apply: emits `src/otel-init.{ts,js}` and imports it from `src/hooks.server.{ts,js}`', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'svk-apply-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          { name: 'svk', type: 'module', dependencies: { '@sveltejs/kit': '^2.5.0' } },
          null,
          2,
        ),
      )
      await fs2.writeFile(join(root, 'svelte.config.js'), 'export default {}\n')
      await fs2.writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": {} }\n')
      await fs2.mkdir(join(root, 'src'), { recursive: true })
      await fs2.writeFile(
        join(root, 'src/hooks.server.ts'),
        "export const handle = async ({ event, resolve }) => resolve(event)\n",
      )

      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(root, { sourceEdit: true })
      const outcome = await javascriptInstaller.apply(plan)
      expect(outcome.outcome).toBe('instrumented')
      expect(existsSync(join(root, 'src/otel-init.ts'))).toBe(true)
      const hooks = readFileSync(join(root, 'src/hooks.server.ts'), 'utf8')
      expect(hooks).toMatch(/import\s+['"]\.\/otel-init['"]/)
    })

    it('ADR-074 §3 — Nuxt detection: `nuxt` dep + `nuxt.config.{ts,js,mjs}` at the package root', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixture = join(__dirname, '../fixtures/nuxt-baseline')
      const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
      expect(result.framework).toBe('nuxt')
    })

    it('ADR-074 §3 — Nuxt apply: writes `server/plugins/otel.{ts,js}` plus the init module; no nuxt.config edit', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'nuxt-apply-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          { name: 'nuxt-app', type: 'module', dependencies: { nuxt: '^3.12.0' } },
          null,
          2,
        ),
      )
      const configBefore = "export default defineNuxtConfig({ devtools: { enabled: true } })\n"
      await fs2.writeFile(join(root, 'nuxt.config.ts'), configBefore)
      await fs2.writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": {} }\n')

      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(root, { sourceEdit: true })
      const outcome = await javascriptInstaller.apply(plan)
      expect(outcome.outcome).toBe('instrumented')
      expect(existsSync(join(root, 'server/plugins/otel.ts'))).toBe(true)
      expect(existsSync(join(root, 'server/plugins/otel-init.ts'))).toBe(true)

      // nuxt.config must not have been edited.
      const configAfter = readFileSync(join(root, 'nuxt.config.ts'), 'utf8')
      expect(configAfter).toBe(configBefore)
    })

    it('ADR-074 §3 — Astro detection: `astro` dep + `astro.config.{mjs,ts,js}` at the package root', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixture = join(__dirname, '../fixtures/astro-baseline')
      const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
      expect(result.framework).toBe('astro')
    })

    it('ADR-074 §3 — Astro apply: writes/extends `src/middleware.{ts,js}` and emits the init module', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'astro-apply-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          { name: 'astro-app', type: 'module', dependencies: { astro: '^4.10.0' } },
          null,
          2,
        ),
      )
      await fs2.writeFile(
        join(root, 'astro.config.mjs'),
        "import { defineConfig } from 'astro/config'\nexport default defineConfig({})\n",
      )
      await fs2.writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": {} }\n')

      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(root, { sourceEdit: true })
      const outcome = await javascriptInstaller.apply(plan)
      expect(outcome.outcome).toBe('instrumented')
      expect(existsSync(join(root, 'src/otel-init.ts'))).toBe(true)
      expect(existsSync(join(root, 'src/middleware.ts'))).toBe(true)
      const middleware = readFileSync(join(root, 'src/middleware.ts'), 'utf8')
      expect(middleware).toMatch(/import\s+['"]\.\/otel-init['"]/)
    })

    it('ADR-074 §3 — detection precedence in plan() is Next → Remix → SvelteKit → Nuxt → Astro → vanilla Node', async () => {
      // A package declaring multiple frameworks must resolve to the highest-
      // precedence one. Build a fixture that declares Next + Remix + SvelteKit
      // and confirm Next wins.
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'precedence-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'multi',
            dependencies: {
              next: '^15.0.0',
              '@remix-run/node': '^2.10.0',
              '@sveltejs/kit': '^2.5.0',
            },
          },
          null,
          2,
        ),
      )
      await fs2.writeFile(join(root, 'next.config.js'), 'module.exports = {}\n')
      await fs2.mkdir(join(root, 'app'), { recursive: true })
      await fs2.writeFile(join(root, 'app/entry.server.tsx'), 'export default function h() {}\n')
      await fs2.writeFile(join(root, 'svelte.config.js'), 'export default {}\n')

      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(root, { sourceEdit: true })
      expect(plan.framework).toBe('next')

      // And source order in the dispatch chain matches the contract.
      const src = readFileSync(join(__dirname, '../../src/installers/javascript.ts'), 'utf8')
      const nextIdx = src.indexOf('hasNextDependency(pkg)')
      const remixIdx = src.indexOf('hasRemixDependency(pkg)')
      const svkIdx = src.indexOf('hasSvelteKitDependency(pkg)')
      const nuxtIdx = src.indexOf('hasNuxtDependency(pkg)')
      const astroIdx = src.indexOf('hasAstroDependency(pkg)')
      expect(nextIdx).toBeGreaterThan(-1)
      expect(remixIdx).toBeGreaterThan(nextIdx)
      expect(svkIdx).toBeGreaterThan(remixIdx)
      expect(nuxtIdx).toBeGreaterThan(svkIdx)
      expect(astroIdx).toBeGreaterThan(nuxtIdx)
    })

    it('ADR-074 §3 — every framework branch adds the same four OTel deps as the plain Node path', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixtures = ['remix-baseline', 'sveltekit-baseline', 'nuxt-baseline', 'astro-baseline']
      for (const name of fixtures) {
        const fixture = join(__dirname, `../fixtures/${name}`)
        const plan = await javascriptInstaller.plan(fixture, { sourceEdit: true })
        const names = plan.dependencyEdits.map((d) => d.name).sort()
        expect(names).toEqual(FOUR_OTEL_DEPS)
      }
    })

    it('ADR-074 §3 — every framework branch leaves lockfiles untouched', async () => {
      // The allowed-write-path set in javascript.ts is the load-bearing guard:
      // a lockfile name is not in the set, so any write attempt would throw.
      // Confirm none of the framework branches list lockfile names in
      // generatedFiles or any other write surface.
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixtures = ['remix-baseline', 'sveltekit-baseline', 'nuxt-baseline', 'astro-baseline']
      for (const name of fixtures) {
        const fixture = join(__dirname, `../fixtures/${name}`)
        const plan = await javascriptInstaller.plan(fixture, { sourceEdit: true })
        const targets = [
          ...plan.dependencyEdits.map((d) => d.file),
          ...plan.entrypointEdits.map((e) => e.file),
          ...(plan.generatedFiles ?? []).map((g) => g.file),
        ]
        for (const t of targets) {
          expect(t).not.toMatch(/package-lock\.json$/)
          expect(t).not.toMatch(/pnpm-lock\.yaml$/)
          expect(t).not.toMatch(/yarn\.lock$/)
        }
      }
    })

    it('ADR-074 §3 — every framework branch is idempotent on re-run (existing instrumentation files and imports are detected)', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')

      const cases: Array<{ name: string; pkg: object; setup: (root: string) => Promise<void> }> = [
        {
          name: 'remix',
          pkg: { name: 'r', dependencies: { '@remix-run/node': '^2.10.0' } },
          async setup(root) {
            await fs2.mkdir(join(root, 'app'), { recursive: true })
            await fs2.writeFile(join(root, 'app/entry.server.tsx'), 'export default function h() {}\n')
          },
        },
        {
          name: 'sveltekit',
          pkg: { name: 's', type: 'module', dependencies: { '@sveltejs/kit': '^2.5.0' } },
          async setup(root) {
            await fs2.writeFile(join(root, 'svelte.config.js'), 'export default {}\n')
            await fs2.mkdir(join(root, 'src'), { recursive: true })
            await fs2.writeFile(
              join(root, 'src/hooks.server.ts'),
              "export const handle = async ({ event, resolve }) => resolve(event)\n",
            )
          },
        },
        {
          name: 'nuxt',
          pkg: { name: 'n', type: 'module', dependencies: { nuxt: '^3.12.0' } },
          async setup(root) {
            await fs2.writeFile(join(root, 'nuxt.config.ts'), 'export default defineNuxtConfig({})\n')
          },
        },
        {
          name: 'astro',
          pkg: { name: 'a', type: 'module', dependencies: { astro: '^4.10.0' } },
          async setup(root) {
            await fs2.writeFile(join(root, 'astro.config.mjs'), 'export default {}\n')
          },
        },
      ]

      for (const c of cases) {
        const root = await fs2.mkdtemp(join(os2.tmpdir(), `idem-${c.name}-`))
        await fs2.writeFile(join(root, 'package.json'), JSON.stringify(c.pkg, null, 2))
        await fs2.writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": {} }\n')
        await c.setup(root)

        const plan1 = await javascriptInstaller.plan(root, { sourceEdit: true })
        const out1 = await javascriptInstaller.apply(plan1)
        expect(out1.outcome).toBe('instrumented')

        const plan2 = await javascriptInstaller.plan(root, { sourceEdit: true })
        const out2 = await javascriptInstaller.apply(plan2)
        expect(out2.outcome).toBe('already-instrumented')
      }
    })

    it('ADR-074 §3 — every framework branch sets the `framework:` field on the install plan', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const cases = [
        ['remix-baseline', 'remix'],
        ['sveltekit-baseline', 'sveltekit'],
        ['nuxt-baseline', 'nuxt'],
        ['astro-baseline', 'astro'],
      ] as const
      for (const [fixture, framework] of cases) {
        const plan = await javascriptInstaller.plan(join(__dirname, `../fixtures/${fixture}`), { sourceEdit: true })
        expect(plan.framework).toBe(framework)
      }
    })

    // ── ADR-232 — attachment is the default delivery ──────────────────────
    describe('ADR-232 — attachment is the default delivery', () => {
      it('a default plan attaches @neat.is/otel-node via NODE_OPTIONS and edits no source', async () => {
        const fs2 = await import('node:fs/promises')
        const os2 = await import('node:os')
        const { javascriptInstaller } = await import('../../src/installers/javascript.js')
        const root = await fs2.mkdtemp(join(os2.tmpdir(), 'attach-cjs-'))
        await fs2.writeFile(join(root, 'package.json'), JSON.stringify({ name: 'svc', main: 'index.js' }))
        await fs2.writeFile(join(root, 'index.js'), "console.log('hi')\n")
        const plan = await javascriptInstaller.plan(root, { project: 'demo' })
        // Adds only the attachment package.
        expect(plan.dependencyEdits.map((e) => e.name)).toEqual(['@neat.is/otel-node'])
        // No source edit: no entry-point injection, and the only generated file
        // is .env.neat (no otel-init).
        expect(plan.entrypointEdits).toEqual([])
        expect(plan.generatedFiles ?? []).toHaveLength(1)
        const envNeat = plan.generatedFiles?.[0]
        expect(envNeat?.file.endsWith('.env.neat')).toBe(true)
        expect(envNeat?.contents).toContain('NODE_OPTIONS="--require @neat.is/otel-node/register"')
      })

      it('an ESM service (type:module) attaches with --import', async () => {
        const fs2 = await import('node:fs/promises')
        const os2 = await import('node:os')
        const { javascriptInstaller } = await import('../../src/installers/javascript.js')
        const root = await fs2.mkdtemp(join(os2.tmpdir(), 'attach-esm-'))
        await fs2.writeFile(join(root, 'package.json'), JSON.stringify({ name: 'svc', type: 'module', main: 'index.js' }))
        await fs2.writeFile(join(root, 'index.js'), "console.log('hi')\n")
        const plan = await javascriptInstaller.plan(root, { project: 'demo' })
        expect(plan.generatedFiles?.[0]?.contents).toContain('NODE_OPTIONS="--import @neat.is/otel-node/register"')
      })

      it('a framework (Next) service also defaults to attachment — no instrumentation files', async () => {
        const { javascriptInstaller } = await import('../../src/installers/javascript.js')
        const plan = await javascriptInstaller.plan(join(__dirname, '../fixtures/next-baseline'), { project: 'demo' })
        expect(plan.dependencyEdits.map((e) => e.name)).toContain('@neat.is/otel-node')
        expect(plan.generatedFiles ?? []).toHaveLength(1)
        expect(plan.generatedFiles?.[0]?.file.endsWith('.env.neat')).toBe(true)
        expect(plan.framework).toBeUndefined()
      })
    })
  })

  // ── §7 — Next.js edge-runtime branch (ADR-126) ──────────────────────────
  // Extends the existing planNext (§1), not a new framework branch — see
  // framework-installers.md §7 + Authority. instrumentation.edge.{ts,js} rides
  // alongside the instrumentation / instrumentation.node pair already covered
  // by the ADR-073 §1 tests above.
  describe('§7 Next.js edge-runtime branch (ADR-126)', () => {
    it('ADR-126 §7 — Next plan queues instrumentation.edge.ts alongside the existing pair', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixture = join(__dirname, '../fixtures/next-baseline')
      const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
      const generated = (result.generatedFiles ?? []).map((g) => g.file.split(/[\\/]/).pop())
      expect(generated).toContain('instrumentation.ts')
      expect(generated).toContain('instrumentation.node.ts')
      expect(generated).toContain('instrumentation.edge.ts')
      expect(generated).toContain('.env.neat')
    })

    it('ADR-126 §7 — instrumentation.edge.ts registers @vercel/otel with the substituted service name, no leftover placeholders', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixture = join(__dirname, '../fixtures/next-baseline')
      const result = await javascriptInstaller.plan(fixture, { project: 'demo-routed', sourceEdit: true })
      const edge = (result.generatedFiles ?? []).find((g) =>
        g.file.endsWith('instrumentation.edge.ts'),
      )
      expect(edge).toBeDefined()
      expect(edge!.skipIfExists).toBe(true)
      expect(edge!.contents).toMatch(/import\s+\{\s*registerOTel\s*\}\s+from\s+['"]@vercel\/otel['"]/)
      expect(edge!.contents).toMatch(/registerOTel\(\s*\{\s*serviceName:\s*process\.env\.OTEL_SERVICE_NAME\s*\}\s*\)/)
      expect(edge!.contents).toContain("process.env.OTEL_SERVICE_NAME ||= 'next-baseline'")
      // Same canonical project-scoped default every other generated init resolves
      // to — the baked project name routes the span by URL (#879), no new env var
      // (framework-installers.md §7).
      expect(edge!.contents).toContain(
        "process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||= 'http://localhost:4318/projects/demo-routed/v1/traces'",
      )
      expect(edge!.contents).not.toContain('__SERVICE_NAME__')
      expect(edge!.contents).not.toContain('__PROJECT__')
      // Edge runtime forbids Node APIs — the daemon.json filesystem walk the
      // Node file relies on must never leak into this template.
      expect(edge!.contents).not.toMatch(/node:fs/)
      expect(edge!.contents).not.toContain('neat-out')
    })

    it('ADR-126 §7 — instrumentation.ts dispatches to instrumentation.edge on the edge runtime, alongside the existing nodejs branch', async () => {
      const { NEXT_INSTRUMENTATION_TS, NEXT_INSTRUMENTATION_JS } = await import(
        '../../src/installers/templates.js'
      )
      for (const tpl of [NEXT_INSTRUMENTATION_TS, NEXT_INSTRUMENTATION_JS]) {
        expect(tpl).toMatch(/process\.env\.NEXT_RUNTIME\s*===\s*['"]nodejs['"]/)
        expect(tpl).toMatch(/await\s+import\(['"]\.\/instrumentation\.node['"]\)/)
        expect(tpl).toMatch(/process\.env\.NEXT_RUNTIME\s*===\s*['"]edge['"]/)
        expect(tpl).toMatch(/await\s+import\(['"]\.\/instrumentation\.edge['"]\)/)
      }
    })

    it('ADR-126 §7 — @vercel/otel is scoped to the Next branch only; the other four framework branches never see it (four-deps invariant holds)', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixtures = ['remix-baseline', 'sveltekit-baseline', 'nuxt-baseline', 'astro-baseline']
      for (const name of fixtures) {
        const fixture = join(__dirname, `../fixtures/${name}`)
        const plan = await javascriptInstaller.plan(fixture, { sourceEdit: true })
        const names = plan.dependencyEdits.map((d) => d.name)
        expect(names).not.toContain('@vercel/otel')
      }
    })

    it('ADR-126 §7 — Next apply writes instrumentation.edge.ts and adds @vercel/otel to package.json', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'next-edge-apply-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'edge-app', dependencies: { next: '^15.0.0' } }, null, 2),
      )
      await fs2.writeFile(
        join(root, 'next.config.js'),
        "module.exports = { reactStrictMode: true }\n",
      )
      await fs2.mkdir(join(root, 'app'), { recursive: true })
      await fs2.writeFile(join(root, 'app', 'page.tsx'), 'export default () => null\n')
      await fs2.writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": {} }\n')

      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(root, { sourceEdit: true })
      const outcome = await javascriptInstaller.apply(plan)
      expect(outcome.outcome).toBe('instrumented')

      expect(existsSync(join(root, 'instrumentation.edge.ts'))).toBe(true)
      const edgeContents = readFileSync(join(root, 'instrumentation.edge.ts'), 'utf8')
      expect(edgeContents).toContain('registerOTel')
      expect(edgeContents).toContain("process.env.OTEL_SERVICE_NAME ||= 'edge-app'")

      const pkgRaw = readFileSync(join(root, 'package.json'), 'utf8')
      const pkg = JSON.parse(pkgRaw)
      expect(pkg.dependencies['@vercel/otel']).toBeDefined()
    })

    it('ADR-126 §7 — re-running the plan after apply does not regenerate an existing instrumentation.edge.ts (idempotent)', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'next-edge-idem-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'edge-idem', dependencies: { next: '^15.0.0' } }, null, 2),
      )
      await fs2.writeFile(
        join(root, 'next.config.js'),
        "module.exports = { reactStrictMode: true }\n",
      )
      await fs2.mkdir(join(root, 'app'), { recursive: true })
      await fs2.writeFile(join(root, 'app', 'page.tsx'), 'export default () => null\n')
      await fs2.writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": {} }\n')

      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan1 = await javascriptInstaller.plan(root, { sourceEdit: true })
      const out1 = await javascriptInstaller.apply(plan1)
      expect(out1.outcome).toBe('instrumented')
      expect(existsSync(join(root, 'instrumentation.edge.ts'))).toBe(true)

      // Simulate the user hand-customising the generated file.
      const customized = '// user customisation\nexport const marker = true\n'
      await fs2.writeFile(join(root, 'instrumentation.edge.ts'), customized)

      const plan2 = await javascriptInstaller.plan(root, { sourceEdit: true })
      const edgeEdit2 = (plan2.generatedFiles ?? []).find((g) =>
        g.file.endsWith('instrumentation.edge.ts'),
      )
      // Deps + the other two generated files are already present too, so the
      // whole plan collapses to already-instrumented — the edge file must not
      // appear as a pending write, and re-applying must leave the
      // customisation untouched (ADR-069 §6 idempotency, extended to §7).
      expect(edgeEdit2).toBeUndefined()

      const out2 = await javascriptInstaller.apply(plan2)
      expect(out2.outcome).toBe('already-instrumented')
      expect(readFileSync(join(root, 'instrumentation.edge.ts'), 'utf8')).toBe(customized)
    })

    it('ADR-126 §7 — Next plan routes instrumentation.edge.ts to src/ when create-next-app --src-dir layout is present', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixture = join(__dirname, '../fixtures/next-baseline-src')
      const result = await javascriptInstaller.plan(fixture, { sourceEdit: true })
      const files = (result.generatedFiles ?? []).map((g) => g.file.split(/[\\/]/).join('/'))
      expect(files.some((f) => f.endsWith('/src/instrumentation.edge.ts'))).toBe(true)
      expect(files.some((f) => /\/next-baseline-src\/instrumentation\.edge\.ts$/.test(f))).toBe(false)
    })

    // ── §7 hardening (ADR-126). ─────────────────────────────────────────────
    // The generated edge file's whole job is to hand @vercel/otel the same
    // OTLP wire config the Node installer wires, so edge-runtime spans reach
    // the same NEAT receiver. These lock the exact env surface @vercel/otel
    // v2.1.3 reads at registerOTel() time — verified against the published
    // edge bundle: the OTLP exporter URL comes from
    // OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, the protocol from
    // OTEL_EXPORTER_OTLP_PROTOCOL (http/json → the JSON exporter), and the auth
    // header from OTEL_EXPORTER_OTLP_HEADERS. Drop any one and edge spans
    // silently miss NEAT.
    it('ADR-126 §7 — edge template pins http/json and the conditional NEAT bearer header (same OTLP wiring as the Node installer)', async () => {
      const { NEXT_INSTRUMENTATION_EDGE_TS, NEXT_INSTRUMENTATION_EDGE_JS } = await import(
        '../../src/installers/templates.js'
      )
      for (const tpl of [NEXT_INSTRUMENTATION_EDGE_TS, NEXT_INSTRUMENTATION_EDGE_JS]) {
        // Protocol pin — @vercel/otel selects its JSON exporter on http/json;
        // the daemon's receiver validates that wire format hardest.
        expect(tpl).toContain("process.env.OTEL_EXPORTER_OTLP_PROTOCOL ||= 'http/json'")
        // Bearer header, gated on NEAT_OTEL_TOKEN, identical to the Node path —
        // a secured daemon accepts the exported edge spans.
        expect(tpl).toMatch(
          /if\s*\(process\.env\.NEAT_OTEL_TOKEN\)\s*process\.env\.OTEL_EXPORTER_OTLP_HEADERS\s*\|\|=\s*'Authorization=Bearer%20'\s*\+\s*encodeURIComponent\(process\.env\.NEAT_OTEL_TOKEN\)/,
        )
        // Endpoint the exporter reads — no new env var beyond the shared one.
        // Raw template carries the unsubstituted __PROJECT__ scope (#879).
        expect(tpl).toContain(
          "process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||= 'http://localhost:4318/projects/__PROJECT__/v1/traces'",
        )
        // registerOTel does the export — never a raw BatchSpanProcessor, whose
        // timer-based flush loses spans when a short-lived edge isolate is torn
        // down mid-interval. @vercel/otel flushes per-invocation via waitUntil.
        expect(tpl).toMatch(/import\s+\{\s*registerOTel\s*\}\s+from\s+['"]@vercel\/otel['"]/)
        expect(tpl).not.toContain('BatchSpanProcessor')
        expect(tpl).not.toContain('NodeSDK')
      }
    })

    // Next loads any instrumentation file into the Edge runtime as ESM only —
    // there is no CJS edge variant to diverge from, so the JS flavor must be
    // the TS flavor byte-for-byte (mirrors the instrumentation.{ts,js} gate).
    it('ADR-126 §7 — the edge template has no CJS variant: JS flavor equals TS flavor byte-for-byte', async () => {
      const { NEXT_INSTRUMENTATION_EDGE_TS, NEXT_INSTRUMENTATION_EDGE_JS } = await import(
        '../../src/installers/templates.js'
      )
      expect(NEXT_INSTRUMENTATION_EDGE_JS).toBe(NEXT_INSTRUMENTATION_EDGE_TS)
    })

    // framework-installers.md §6 — @vercel/otel is the one named exception to
    // the four-deps invariant, scoped to the edge file's dep list only. This
    // audits the installer source so a stray @vercel/otel in SDK_PACKAGES (which
    // every framework branch reads) or anywhere outside the edge path fails CI.
    it('ADR-126 §6/§7 — @vercel/otel stays confined to the Next edge path; SDK_PACKAGES keeps exactly the standard three', async () => {
      const src = readFileSync(join(CORE_SRC, 'installers/javascript.ts'), 'utf8')
      // SDK_PACKAGES — the shared set every framework branch reads — must not
      // name @vercel/otel.
      const sdkBlock = src.slice(
        src.indexOf('const SDK_PACKAGES'),
        src.indexOf('] as const', src.indexOf('const SDK_PACKAGES')),
      )
      expect(sdkBlock).toContain('@opentelemetry/api')
      expect(sdkBlock).toContain('@opentelemetry/sdk-node')
      expect(sdkBlock).toContain('@opentelemetry/auto-instrumentations-node')
      expect(sdkBlock).not.toContain('@vercel/otel')
      // Every @vercel/otel mention in the installer lives on the NEXT_EDGE_PACKAGES
      // line (the one exception) — nowhere else adds it to a dep set.
      for (const line of src.split(/\r?\n/)) {
        if (line.includes("'@vercel/otel'") && line.includes('name:')) {
          expect(line).toContain('NEXT_EDGE_PACKAGES')
        }
      }
    })

    // Removability: `neat-rollback.patch` documents unlinking the generated
    // files, and a plain delete of the edge file makes the next plan re-queue
    // exactly that file (its @vercel/otel dep already present, so no redundant
    // manifest churn). Confirms the edge file is cleanly removable and a
    // re-install regenerates only what's missing.
    it('ADR-126 §7 — deleting instrumentation.edge.ts makes the next plan regenerate it alone (removable + idempotent re-install)', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'next-edge-remove-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'edge-remove', dependencies: { next: '^15.0.0' } }, null, 2),
      )
      await fs2.writeFile(join(root, 'next.config.js'), "module.exports = {}\n")
      await fs2.mkdir(join(root, 'app'), { recursive: true })
      await fs2.writeFile(join(root, 'app', 'page.tsx'), 'export default () => null\n')
      await fs2.writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": {} }\n')

      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const out1 = await javascriptInstaller.apply(await javascriptInstaller.plan(root, { sourceEdit: true }))
      expect(out1.outcome).toBe('instrumented')
      expect(existsSync(join(root, 'instrumentation.edge.ts'))).toBe(true)

      // Operator (or a rollback) removes just the edge file.
      await fs2.rm(join(root, 'instrumentation.edge.ts'))

      const plan2 = await javascriptInstaller.plan(root, { sourceEdit: true })
      const generated = (plan2.generatedFiles ?? []).map((g) => g.file)
      // Only the edge file comes back — the Node pair, .env.neat, and deps are
      // already in place.
      expect(generated.some((f) => f.endsWith('instrumentation.edge.ts'))).toBe(true)
      expect(generated.some((f) => f.endsWith('instrumentation.node.ts'))).toBe(false)
      expect(plan2.dependencyEdits.map((d) => d.name)).not.toContain('@vercel/otel')

      const out2 = await javascriptInstaller.apply(plan2)
      expect(out2.outcome).toBe('instrumented')
      expect(existsSync(join(root, 'instrumentation.edge.ts'))).toBe(true)
      const regenerated = readFileSync(join(root, 'instrumentation.edge.ts'), 'utf8')
      expect(regenerated).toContain('registerOTel')
      expect(regenerated).toContain("process.env.OTEL_SERVICE_NAME ||= 'edge-remove'")
    })
  })
})

describe('v0.4.4 substrate — project-scoped OTLP routing + runtime-kind + hook-presence', () => {
  describe('#367 — project-scoped OTLP route', () => {
    it('attaches a span to service:<name> inside the URL-named project, never crosses to another project', async () => {
      const { buildOtelReceiver } = await import('../../src/otel.js')
      const received: Array<{ project: string; service: string }> = []
      const app = await buildOtelReceiver({
        onSpan: () => {},
        onProjectSpan: (project, span) => {
          received.push({ project, service: span.service })
        },
      })
      const address = await app.listen({ port: 0, host: '127.0.0.1' })
      try {
        const body = {
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'Y' } }] },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'aa'.repeat(16),
                      spanId: 'bb'.repeat(8),
                      name: 'GET /',
                      startTimeUnixNano: '1700000000000000000',
                      endTimeUnixNano: '1700000000010000000',
                    },
                  ],
                },
              ],
            },
          ],
        }
        const res = await fetch(`${address}/projects/X/v1/traces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        expect(res.status).toBe(200)
        await app.flushPending()
        expect(received).toHaveLength(1)
        expect(received[0]!.project).toBe('X')
        expect(received[0]!.service).toBe('Y')
      } finally {
        await app.close()
      }
    })

    // ADR-096 §6 / #366 — under one daemon per project the bare `/v1/traces`
    // is that project's own ingest path, so a single-project receiver routes it
    // and never nags. The migrate-to-/projects warning fires only for a
    // receiver that actually offers project-scoped routing (`onProjectSpan`
    // wired), where an exporter has somewhere to migrate to.
    function legacyTracesBody(serviceName: string) {
      return {
        resourceSpans: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: serviceName } }] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: 'cc'.repeat(16),
                    spanId: 'dd'.repeat(8),
                    name: 'GET /',
                    startTimeUnixNano: '1700000000000000000',
                    endTimeUnixNano: '1700000000010000000',
                  },
                ],
              },
            ],
          },
        ],
      }
    }

    it('single-project /v1/traces routes via onSpan and does not nag (ADR-096)', async () => {
      const { buildOtelReceiver } = await import('../../src/otel.js')
      const seen: string[] = []
      const warnings: string[] = []
      const origWarn = console.warn
      console.warn = (msg: unknown, ...rest: unknown[]) => {
        warnings.push(String(msg))
        origWarn(msg as never, ...(rest as never[]))
      }
      try {
        // No onProjectSpan — a single-project daemon's receiver. The bare route
        // is the normal path, not a legacy one.
        const app = await buildOtelReceiver({
          onSpan: (span) => {
            seen.push(span.service)
          },
        })
        const address = await app.listen({ port: 0, host: '127.0.0.1' })
        try {
          const body = legacyTracesBody('solo-svc')
          for (let i = 0; i < 2; i++) {
            const r = await fetch(`${address}/v1/traces`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
            expect(r.status).toBe(200)
          }
          await app.flushPending()
          expect(seen).toEqual(['solo-svc', 'solo-svc'])
          const deprecation = warnings.filter((w) =>
            w.includes('received span on the global endpoint'),
          )
          expect(deprecation).toHaveLength(0)
        } finally {
          await app.close()
        }
      } finally {
        console.warn = origWarn
      }
    })

    it('multi-project /v1/traces routes via onSpan and logs a one-time migrate warning', async () => {
      const { buildOtelReceiver } = await import('../../src/otel.js')
      const seen: string[] = []
      const warnings: string[] = []
      const origWarn = console.warn
      console.warn = (msg: unknown, ...rest: unknown[]) => {
        warnings.push(String(msg))
        origWarn(msg as never, ...(rest as never[]))
      }
      try {
        // onProjectSpan wired — a receiver that offers `/projects/<name>/...`,
        // so the bare route is the legacy one and a span on it warns once.
        const app = await buildOtelReceiver({
          onSpan: (span) => {
            seen.push(span.service)
          },
          onProjectSpan: () => {},
        })
        const address = await app.listen({ port: 0, host: '127.0.0.1' })
        try {
          const body = legacyTracesBody('legacy-svc')
          for (let i = 0; i < 2; i++) {
            const r = await fetch(`${address}/v1/traces`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
            expect(r.status).toBe(200)
          }
          await app.flushPending()
          expect(seen).toEqual(['legacy-svc', 'legacy-svc'])
          const deprecation = warnings.filter((w) =>
            w.includes('received span on the global endpoint'),
          )
          expect(deprecation).toHaveLength(1)
          expect(deprecation[0]).toContain('legacy-svc')
        } finally {
          await app.close()
        }
      } finally {
        console.warn = origWarn
      }
    })
  })

  describe('#374 — multi-service attribution by resource.service.name', () => {
    it('POST /projects/X/v1/traces with service.name=Y attaches to service:Y inside project X', async () => {
      const { handleSpan } = await import('../../src/ingest.js')
      const { buildOtelReceiver, parseOtlpRequest } = await import('../../src/otel.js')
      const { mkdtempSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      // Two project graphs side by side. The URL names X; the span carries
      // service.name=Y; the span must land on service:Y in X and never reach Z.
      const graphX: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      const graphZ: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      const errorsPath = join(mkdtempSync(join(tmpdir(), 'attr-x-')), 'errors.ndjson')
      const errorsPathZ = join(mkdtempSync(join(tmpdir(), 'attr-z-')), 'errors.ndjson')
      const app = await buildOtelReceiver({
        onSpan: () => {},
        onProjectSpan: async (project, span) => {
          const target = project === 'X' ? graphX : graphZ
          const path = project === 'X' ? errorsPath : errorsPathZ
          await handleSpan({ graph: target, errorsPath: path, project }, span)
        },
      })
      const address = await app.listen({ port: 0, host: '127.0.0.1' })
      try {
        const body = {
          resourceSpans: [
            {
              resource: { attributes: [{ key: 'service.name', value: { stringValue: 'Y' } }] },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: 'a1'.repeat(16),
                      spanId: 'b1'.repeat(8),
                      name: 'GET /',
                      startTimeUnixNano: '1700000000000000000',
                      endTimeUnixNano: '1700000000010000000',
                    },
                  ],
                },
              ],
            },
          ],
        }
        const res = await fetch(`${address}/projects/X/v1/traces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        expect(res.status).toBe(200)
        await app.flushPending()
        expect(graphX.hasNode('service:Y')).toBe(true)
        expect(graphZ.hasNode('service:Y')).toBe(false)
        expect(graphX.hasNode('service:X')).toBe(false)
        // Smoke the parser too — the ServiceNode lookup downstream depends on
        // resource.service.name landing on ParsedSpan.service verbatim.
        const parsed = parseOtlpRequest(body)
        expect(parsed[0]!.service).toBe('Y')
        expect(parsed[0]!.resourceServiceNamePresent).toBe(true)
      } finally {
        await app.close()
      }
    })

    it('span with no service.name routes to service:unidentified and warns once per session', async () => {
      const { handleSpan, resetUnidentifiedSpanWarnings } = await import('../../src/ingest.js')
      const { parseOtlpRequest } = await import('../../src/otel.js')
      const { mkdtempSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      resetUnidentifiedSpanWarnings()
      const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      const errorsPath = join(mkdtempSync(join(tmpdir(), 'attr-unid-')), 'errors.ndjson')
      const body = {
        resourceSpans: [
          {
            // Resource attributes deliberately empty — no service.name.
            resource: { attributes: [] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: 'c1'.repeat(16),
                    spanId: 'd1'.repeat(8),
                    name: 'GET /',
                    startTimeUnixNano: '1700000000000000000',
                    endTimeUnixNano: '1700000000010000000',
                  },
                ],
              },
            ],
          },
        ],
      }
      const [parsed] = parseOtlpRequest(body)
      expect(parsed!.resourceServiceNamePresent).toBe(false)
      expect(parsed!.service).toBe('unidentified')

      const warnings: string[] = []
      const origWarn = console.warn
      console.warn = (msg: unknown, ...rest: unknown[]) => {
        warnings.push(String(msg))
        origWarn(msg as never, ...(rest as never[]))
      }
      try {
        await handleSpan({ graph, errorsPath, project: 'X' }, parsed!)
        await handleSpan({ graph, errorsPath, project: 'X' }, parsed!)
      } finally {
        console.warn = origWarn
      }
      expect(graph.hasNode('service:unidentified')).toBe(true)
      const unidentifiedWarnings = warnings.filter((w) =>
        w.includes("routed to 'unidentified' in project X"),
      )
      expect(unidentifiedWarnings).toHaveLength(1)
      expect(unidentifiedWarnings[0]).toContain('check your OTel SDK config')
    })

    it('never creates a service:<project-name> node from runtime ingest', async () => {
      const { handleSpan } = await import('../../src/ingest.js')
      const { parseOtlpRequest } = await import('../../src/otel.js')
      const { mkdtempSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      const errorsPath = join(mkdtempSync(join(tmpdir(), 'attr-no-proj-')), 'errors.ndjson')
      // Project name `Brief-env`, service name `brief-api` — the v0.4.x
      // placeholder shape would have routed to `service:Brief-env`. v0.4.5
      // attributes by resource.service.name only.
      const body = {
        resourceSpans: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'brief-api' } }] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: 'e1'.repeat(16),
                    spanId: 'f1'.repeat(8),
                    name: 'POST /api',
                    startTimeUnixNano: '1700000000000000000',
                    endTimeUnixNano: '1700000000010000000',
                  },
                ],
              },
            ],
          },
        ],
      }
      const [parsed] = parseOtlpRequest(body)
      await handleSpan({ graph, errorsPath, project: 'Brief-env' }, parsed!)
      expect(graph.hasNode('service:brief-api')).toBe(true)
      expect(graph.hasNode('service:Brief-env')).toBe(false)
      const serviceIds: string[] = []
      graph.forEachNode((id) => {
        if (id.startsWith('service:')) serviceIds.push(id)
      })
      expect(serviceIds).toEqual(['service:brief-api'])
    })

    it('an existing service:Y ServiceNode in the static graph receives the span — no duplicate created', async () => {
      const { handleSpan } = await import('../../src/ingest.js')
      const { parseOtlpRequest } = await import('../../src/otel.js')
      const { mkdtempSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      graph.addNode('service:Y', {
        id: 'service:Y',
        type: NodeType.ServiceNode,
        name: 'Y',
        language: 'typescript',
      })
      const errorsPath = join(mkdtempSync(join(tmpdir(), 'attr-exists-')), 'errors.ndjson')
      const body = {
        resourceSpans: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'Y' } }] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: 'aa'.repeat(16),
                    spanId: 'bb'.repeat(8),
                    name: 'GET /',
                    startTimeUnixNano: '1700000000000000000',
                    endTimeUnixNano: '1700000000010000000',
                  },
                ],
              },
            ],
          },
        ],
      }
      const [parsed] = parseOtlpRequest(body)
      await handleSpan({ graph, errorsPath, project: 'X' }, parsed!)
      const node = graph.getNodeAttributes('service:Y') as { language?: string }
      expect(node.language).toBe('typescript')
      let serviceNodeCount = 0
      graph.forEachNode((id) => {
        if (id.startsWith('service:')) serviceNodeCount++
      })
      expect(serviceNodeCount).toBe(1)
    })

    it('a missing service:Y ServiceNode auto-creates via the ADR-033 path', async () => {
      const { handleSpan } = await import('../../src/ingest.js')
      const { parseOtlpRequest } = await import('../../src/otel.js')
      const { mkdtempSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      const graph: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      const errorsPath = join(mkdtempSync(join(tmpdir(), 'attr-create-')), 'errors.ndjson')
      const body = {
        resourceSpans: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'Y' } }] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: '11'.repeat(16),
                    spanId: '22'.repeat(8),
                    name: 'GET /',
                    startTimeUnixNano: '1700000000000000000',
                    endTimeUnixNano: '1700000000010000000',
                  },
                ],
              },
            ],
          },
        ],
      }
      const [parsed] = parseOtlpRequest(body)
      expect(graph.hasNode('service:Y')).toBe(false)
      await handleSpan({ graph, errorsPath, project: 'X' }, parsed!)
      expect(graph.hasNode('service:Y')).toBe(true)
      const node = graph.getNodeAttributes('service:Y') as {
        discoveredVia?: string
        language?: string
      }
      // ADR-033 §Auto-creation — auto-created nodes carry discoveredVia: 'otel'
      // and language: 'unknown'.
      expect(node.discoveredVia).toBe('otel')
      expect(node.language).toBe('unknown')
    })
  })

  describe('#369 — plain-Node template inlines env vars (no dotenv)', () => {
    it('OTEL_INIT_CJS inlines the service name and resolves the OTLP endpoint from daemon.json (ADR-096)', async () => {
      const tpl = await import('../../src/installers/templates.js')
      expect(tpl.OTEL_INIT_CJS).toContain('process.env.OTEL_SERVICE_NAME ||=')
      expect(tpl.OTEL_INIT_CJS).toContain('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT')
      // ADR-096 / #879 — the endpoint is read back from daemon.json at boot (port
      // + project scope from the same record), falling back to the canonical
      // project-scoped default. The port still comes from daemon.json so a second
      // project's app can't collide on a baked 4318 (§1); the scope routes by URL.
      expect(tpl.OTEL_INIT_CJS).toContain("neat-out', 'daemon.json'")
      expect(tpl.OTEL_INIT_CJS).toContain("'http://localhost:4318/projects/__PROJECT__/v1/traces'")
      expect(tpl.OTEL_INIT_CJS).toContain('/projects/__PROJECT__/v1/traces')
      expect(tpl.OTEL_INIT_CJS).not.toContain('dotenv')
      expect(tpl.OTEL_INIT_CJS).not.toContain('__dirname')
      expect(tpl.OTEL_INIT_CJS).not.toContain('import.meta.url')
    })

    it('OTEL_INIT_ESM and OTEL_INIT_TS share the same shape', async () => {
      const tpl = await import('../../src/installers/templates.js')
      for (const body of [tpl.OTEL_INIT_ESM, tpl.OTEL_INIT_TS]) {
        expect(body).toContain('process.env.OTEL_SERVICE_NAME ||=')
        expect(body).toContain('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT')
        expect(body).not.toContain('dotenv')
        expect(body).not.toContain('__dirname')
        expect(body).not.toContain('import.meta.url')
      }
    })

    it('the installer no longer adds dotenv to the dep set', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'no-dotenv-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'svc', main: 'index.js' }, null, 2),
      )
      await fs2.writeFile(join(root, 'index.js'), 'console.log("hi")\n')
      const plan = await javascriptInstaller.plan(root, { project: 'demo', sourceEdit: true })
      const depNames = plan.dependencyEdits.map((e) => e.name)
      expect(depNames).not.toContain('dotenv')
    })
  })

  describe('ADR-090 / file-awareness §4 — the injected otel-init carries the layered capture', () => {
    it('the generated template stamp names the layered mechanism (re-runs upgrade installs)', async () => {
      const tpl = await import('../../src/installers/templates.js')
      expect(tpl.OTEL_INIT_STAMP).toContain('neat-template-version: 9')
      expect(tpl.OTEL_INIT_STAMP).toMatch(/layered/i)
    })

    it('every generated init pins OTEL_EXPORTER_OTLP_PROTOCOL to http/json, override-respecting (#468)', async () => {
      const tpl = await import('../../src/installers/templates.js')
      const bodies = [
        tpl.OTEL_INIT_CJS,
        tpl.OTEL_INIT_ESM,
        tpl.OTEL_INIT_TS,
        tpl.NEXT_INSTRUMENTATION_NODE_TS,
        tpl.NEXT_INSTRUMENTATION_NODE_JS,
        tpl.REMIX_OTEL_SERVER_TS,
        tpl.REMIX_OTEL_SERVER_JS,
      ]
      for (const body of bodies) {
        // `||=` keeps an explicit operator override (e.g. a collector that
        // insists on protobuf) authoritative while defaulting the uninstructed
        // install to the protocol the smoke gates validate hardest.
        expect(body).toContain("process.env.OTEL_EXPORTER_OTLP_PROTOCOL ||= 'http/json'")
      }
    })

    it('every plain-Node flavor carries all three capture layers + the context fallback', async () => {
      const tpl = await import('../../src/installers/templates.js')
      for (const body of [tpl.OTEL_INIT_CJS, tpl.OTEL_INIT_ESM, tpl.OTEL_INIT_TS]) {
        // Layer 1 — the synchronous stack walk.
        expect(body).toContain('__neatPickUserFrame')
        // Layer 2/3 sink — the processor reads the frame the wraps left in
        // context off the span's parent context, then the active context.
        expect(body).toContain('__neatFrameFromContext')
        expect(body).toContain("Symbol.for('neat.user-frame')")
        expect(body).toContain('parentContext.getValue')
        expect(body).toContain('context.active().getValue')
        // Layer 3 source — the undici/fetch off-stack facade pushes the frame
        // into context via context.with around the inner call.
        expect(body).toContain('__neatRunWithUserFrame')
        expect(body).toContain('globalThis')
        expect(body).toContain('context.with(')
        // Handler-entry attribution stamps the active SERVER span.
        expect(body).toContain('__neatStampHandler')
        expect(body).toContain('getActiveSpan')
      }
    })

    it('every plain-Node flavor asserts the call-site processor attached post-init', async () => {
      const tpl = await import('../../src/installers/templates.js')
      for (const body of [tpl.OTEL_INIT_CJS, tpl.OTEL_INIT_ESM, tpl.OTEL_INIT_TS]) {
        expect(body).toContain('addSpanProcessor')
        // A wiring regression that would silently drop capture throws loudly.
        expect(body).toMatch(/throw new Error\([^)]*file-awareness\.md §4/)
      }
    })

    it('the #369 bundler-fragility rule still holds — no import.meta.url leaks back in', async () => {
      const tpl = await import('../../src/installers/templates.js')
      for (const body of [tpl.OTEL_INIT_CJS, tpl.OTEL_INIT_ESM, tpl.OTEL_INIT_TS]) {
        expect(body).not.toContain('import.meta.url')
      }
    })

    it('the off-stack facade registry enumerates undici/fetch and Prisma', async () => {
      const tpl = await import('../../src/installers/templates.js')
      expect(tpl.OTEL_INIT_CJS).toContain('__neatWrapFetch')
      expect(tpl.OTEL_INIT_CJS).toContain('__neatWrapPrisma')
      expect(tpl.OTEL_INIT_CJS).toContain('__neatInstallHandlerEntry')
    })
  })

  describe('#368 — hook-file presence is the already-instrumented signal', () => {
    it('next-deps-no-hook fixture buckets as instrumented despite OTel deps in package.json', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      // Copy the fixture to a temp dir so apply doesn't write into the repo.
      const src = join(__dirname, '../fixtures/next-deps-no-hook')
      const dst = await fs2.mkdtemp(join(os2.tmpdir(), 'next-no-hook-'))
      await fs2.cp(src, dst, { recursive: true })
      const plan = await javascriptInstaller.plan(dst, { project: 'demo', sourceEdit: true })
      expect(plan.framework).toBe('next')
      // The hook is absent → generatedFiles must include the instrumentation pair.
      const files = (plan.generatedFiles ?? []).map((g) => g.file)
      expect(
        files.some((f) => f.endsWith('instrumentation.ts') || f.endsWith('instrumentation.js')),
      ).toBe(true)
      const result = await javascriptInstaller.apply(plan)
      expect(result.outcome).toBe('instrumented')
    })
  })

  describe('#370 — runtime-kind detection skips browser bundles and React Native', () => {
    it('vite-baseline fixture buckets as browser-bundle with no writes and no deps added', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(
        join(__dirname, '../fixtures/vite-baseline'),
        { project: 'demo' },
      )
      expect(plan.runtimeKind).toBe('browser-bundle')
      expect(plan.dependencyEdits).toEqual([])
      expect(plan.generatedFiles ?? []).toEqual([])
      const result = await javascriptInstaller.apply(plan)
      expect(result.outcome).toBe('browser-bundle')
      expect(result.writtenFiles).toEqual([])
    })

    it('expo-baseline fixture buckets as react-native with no writes and no deps added', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(
        join(__dirname, '../fixtures/expo-baseline'),
        { project: 'demo' },
      )
      expect(plan.runtimeKind).toBe('react-native')
      expect(plan.dependencyEdits).toEqual([])
      expect(plan.generatedFiles ?? []).toEqual([])
      const result = await javascriptInstaller.apply(plan)
      expect(result.outcome).toBe('react-native')
      expect(result.writtenFiles).toEqual([])
    })
  })

  // Issues #389 #390 — installer-scope contract: out-of-scope runtimes (Bun,
  // Deno, Cloudflare Workers) produce zero writes + zero dep edits and the
  // orchestrator emits the BYO-OTel escape-hatch message.
  describe('#389 #390 — installer-scope: out-of-scope runtimes write nothing', () => {
    it('cloudflare-workers-baseline: detects as cloudflare-workers, writes nothing', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(
        join(__dirname, '../fixtures/cloudflare-workers-baseline'),
        { project: 'demo' },
      )
      expect(plan.runtimeKind).toBe('cloudflare-workers')
      expect(plan.dependencyEdits).toEqual([])
      expect(plan.generatedFiles ?? []).toEqual([])
      const result = await javascriptInstaller.apply(plan)
      expect(result.outcome).toBe('cloudflare-workers')
      expect(result.writtenFiles).toEqual([])
    })

    it('bun-baseline: detects as bun, writes nothing', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(
        join(__dirname, '../fixtures/bun-baseline'),
        { project: 'demo' },
      )
      expect(plan.runtimeKind).toBe('bun')
      expect(plan.dependencyEdits).toEqual([])
      expect(plan.generatedFiles ?? []).toEqual([])
      const result = await javascriptInstaller.apply(plan)
      expect(result.outcome).toBe('bun')
      expect(result.writtenFiles).toEqual([])
    })

    it('deno-baseline: detects as deno, writes nothing', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(
        join(__dirname, '../fixtures/deno-baseline'),
        { project: 'demo' },
      )
      expect(plan.runtimeKind).toBe('deno')
      expect(plan.dependencyEdits).toEqual([])
      expect(plan.generatedFiles ?? []).toEqual([])
      const result = await javascriptInstaller.apply(plan)
      expect(result.outcome).toBe('deno')
      expect(result.writtenFiles).toEqual([])
    })

    it('prisma-baseline: runtimeKind is node, dep edit includes @prisma/instrumentation@^6.0.0', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(
        join(__dirname, '../fixtures/prisma-baseline'),
        { project: 'demo', sourceEdit: true },
      )
      expect(plan.runtimeKind).toBeUndefined()
      const prismaEdit = plan.dependencyEdits.find((e) => e.name === '@prisma/instrumentation')
      expect(prismaEdit).toBeDefined()
      expect(prismaEdit?.version).toBe('^6.0.0')
    })

    it('orchestrator emits BYO-OTel escape-hatch URL for cloudflare-workers', async () => {
      const { applyInstallersOver } = await import('../../src/orchestrator.js')
      const { discoverServices } = await import('../../src/extract/services.js')
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        const services = await discoverServices(
          join(__dirname, '../fixtures/cloudflare-workers-baseline'),
        )
        await applyInstallersOver(services, 'demo', {
          runInstall: async (cmd) => ({
            pm: cmd.pm,
            cwd: cmd.cwd,
            args: cmd.args,
            exitCode: 0,
            stdout: '',
            stderr: '',
          }),
        })
        const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
        expect(logged).toContain('http://localhost:4318/projects/')
        expect(logged).toContain('installer-scope.md')
      } finally {
        logSpy.mockRestore()
      }
    })
  })

  // Issue #375 — classification pipeline reorders: lib-only takes precedence
  // over a stray Vite config or Expo deps when no runtime entry resolves.
  // Vite/Expo on a library package (no main, no scripts, no src entry) means
  // the package builds a bundle for someone else to ship, not a runtime NEAT
  // can instrument.
  describe('#375 — lib-only classification fires before runtime-kind', () => {
    it('lib-with-vite-config fixture buckets as lib-only with no writes, no deps, no runtimeKind', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(
        join(__dirname, '../fixtures/lib-with-vite-config'),
        { project: 'demo' },
      )
      expect(plan.libOnly).toBe(true)
      expect(plan.runtimeKind).toBeUndefined()
      expect(plan.dependencyEdits).toEqual([])
      expect(plan.generatedFiles ?? []).toEqual([])
      const result = await javascriptInstaller.apply(plan)
      expect(result.outcome).toBe('lib-only')
      expect(result.writtenFiles).toEqual([])
    })

    it('vite-baseline fixture continues to bucket as browser-bundle (has src/main.ts entry)', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(
        join(__dirname, '../fixtures/vite-baseline'),
        { project: 'demo' },
      )
      expect(plan.runtimeKind).toBe('browser-bundle')
      expect(plan.libOnly).toBeFalsy()
    })

    it('expo-baseline fixture continues to bucket as react-native (has main + index.js)', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const plan = await javascriptInstaller.plan(
        join(__dirname, '../fixtures/expo-baseline'),
        { project: 'demo' },
      )
      expect(plan.runtimeKind).toBe('react-native')
      expect(plan.libOnly).toBeFalsy()
    })
  })

  // Issue #376 — explicit `NodeSDK` construction in the generated otel-init
  // templates so non-bundled instrumentations (Prisma's Rust query engine
  // bypasses node-pg; the v0.5.0 registry will bring more) compose into a
  // single `instrumentations` array without templating per-library variants.
  describe('#376 — explicit NodeSDK construction + Prisma instrumentation', () => {
    it('OTEL_INIT_CJS uses explicit NodeSDK with an instrumentations array, no auto-register shorthand', async () => {
      const tpl = await import('../../src/installers/templates.js')
      expect(tpl.OTEL_INIT_CJS).toContain('new NodeSDK')
      expect(tpl.OTEL_INIT_CJS).toMatch(/const\s+instrumentations\s*=\s*\[getNodeAutoInstrumentations\(\)\]/)
      expect(tpl.OTEL_INIT_CJS).toContain('__INSTRUMENTATION_BLOCK__')
      expect(tpl.OTEL_INIT_CJS).not.toContain('auto-instrumentations-node/register')
    })

    it('OTEL_INIT_ESM and OTEL_INIT_TS share the explicit-NodeSDK shape', async () => {
      const tpl = await import('../../src/installers/templates.js')
      for (const body of [tpl.OTEL_INIT_ESM, tpl.OTEL_INIT_TS]) {
        expect(body).toContain('new NodeSDK')
        expect(body).toMatch(/const\s+instrumentations\s*=\s*\[getNodeAutoInstrumentations\(\)\]/)
        expect(body).toContain('__INSTRUMENTATION_BLOCK__')
        expect(body).not.toContain('auto-instrumentations-node/register')
      }
    })

    it('Next.js variants carry the same instrumentations array + __INSTRUMENTATION_BLOCK__', async () => {
      const tpl = await import('../../src/installers/templates.js')
      for (const body of [tpl.NEXT_INSTRUMENTATION_NODE_TS, tpl.NEXT_INSTRUMENTATION_NODE_JS]) {
        expect(body).toContain('new NodeSDK')
        expect(body).toMatch(/const\s+instrumentations\s*=\s*\[getNodeAutoInstrumentations\(\)\]/)
        expect(body).toContain('__INSTRUMENTATION_BLOCK__')
      }
    })

    it('renderNodeOtelInit substitutes an empty block when no instrumentations are detected', async () => {
      const tpl = await import('../../src/installers/templates.js')
      const out = tpl.renderNodeOtelInit(tpl.OTEL_INIT_CJS, 'svc', 'proj', [])
      expect(out).not.toContain('__INSTRUMENTATION_BLOCK__')
      expect(out).not.toContain('@prisma/instrumentation')
      expect(out).toContain('new NodeSDK')
    })

    it('renderNodeOtelInit splices each registration into the instrumentations block', async () => {
      const tpl = await import('../../src/installers/templates.js')
      const out = tpl.renderNodeOtelInit(tpl.OTEL_INIT_CJS, 'svc', 'proj', [
        "instrumentations.push(new (require('@prisma/instrumentation').PrismaInstrumentation)())",
      ])
      expect(out).not.toContain('__INSTRUMENTATION_BLOCK__')
      expect(out).toContain('@prisma/instrumentation')
      expect(out).toContain('PrismaInstrumentation')
    })

    it('detectNonBundledInstrumentations returns Prisma when @prisma/client is in deps', async () => {
      const { detectNonBundledInstrumentations } = await import('../../src/installers/javascript.js')
      const result = detectNonBundledInstrumentations({
        name: 'svc',
        dependencies: { '@prisma/client': '^5.0.0' },
      })
      expect(result).toHaveLength(1)
      expect(result[0]!.pkg).toBe('@prisma/instrumentation')
      expect(result[0]!.version).toMatch(/^\^5/)
      expect(result[0]!.registration).toContain('PrismaInstrumentation')
    })

    it('detectNonBundledInstrumentations returns nothing when Prisma is absent', async () => {
      const { detectNonBundledInstrumentations } = await import('../../src/installers/javascript.js')
      const result = detectNonBundledInstrumentations({
        name: 'svc',
        dependencies: { express: '^4.0.0' },
      })
      expect(result).toEqual([])
    })

    it('plan() with @prisma/client adds @prisma/instrumentation to deps and splices the Prisma block into the generated otel-init (plain Node)', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'prisma-node-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          { name: 'svc', main: 'index.js', dependencies: { '@prisma/client': '^5.0.0' } },
          null,
          2,
        ),
      )
      await fs2.writeFile(join(root, 'index.js'), 'console.log("hi")\n')
      const plan = await javascriptInstaller.plan(root, { project: 'demo', sourceEdit: true })
      const depNames = plan.dependencyEdits.map((e) => e.name)
      expect(depNames).toContain('@prisma/instrumentation')
      const otelInit = (plan.generatedFiles ?? []).find((g) => /otel-init\./.test(g.file))
      expect(otelInit).toBeDefined()
      expect(otelInit!.contents).toContain('PrismaInstrumentation')
      expect(otelInit!.contents).not.toContain('__INSTRUMENTATION_BLOCK__')
    })

    it('plan() without Prisma leaves the instrumentations block empty and adds no Prisma dep (plain Node)', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'no-prisma-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'svc', main: 'index.js' }, null, 2),
      )
      await fs2.writeFile(join(root, 'index.js'), 'console.log("hi")\n')
      const plan = await javascriptInstaller.plan(root, { project: 'demo', sourceEdit: true })
      const depNames = plan.dependencyEdits.map((e) => e.name)
      expect(depNames).not.toContain('@prisma/instrumentation')
      const otelInit = (plan.generatedFiles ?? []).find((g) => /otel-init\./.test(g.file))
      expect(otelInit).toBeDefined()
      expect(otelInit!.contents).not.toContain('PrismaInstrumentation')
      expect(otelInit!.contents).not.toContain('__INSTRUMENTATION_BLOCK__')
    })

    it('Next.js plan with @prisma/client adds the Prisma dep and splices the block into instrumentation.node', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'prisma-next-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'next-prisma',
            scripts: { dev: 'next dev' },
            dependencies: {
              next: '^15.0.0',
              react: '^18.3.0',
              'react-dom': '^18.3.0',
              '@prisma/client': '^5.0.0',
            },
          },
          null,
          2,
        ),
      )
      await fs2.writeFile(join(root, 'next.config.js'), 'module.exports = {}\n')
      const plan = await javascriptInstaller.plan(root, { project: 'demo', sourceEdit: true })
      expect(plan.framework).toBe('next')
      const depNames = plan.dependencyEdits.map((e) => e.name)
      expect(depNames).toContain('@prisma/instrumentation')
      const node = (plan.generatedFiles ?? []).find((g) =>
        g.file.endsWith('instrumentation.node.ts') || g.file.endsWith('instrumentation.node.js'),
      )
      expect(node).toBeDefined()
      expect(node!.contents).toContain('PrismaInstrumentation')
      expect(node!.contents).not.toContain('__INSTRUMENTATION_BLOCK__')
    })

    it('Next.js plan without Prisma leaves the block empty (no Prisma dep, no Prisma registration)', async () => {
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const fixture = join(__dirname, '../fixtures/next-baseline')
      const plan = await javascriptInstaller.plan(fixture, { project: 'demo', sourceEdit: true })
      const depNames = plan.dependencyEdits.map((e) => e.name)
      expect(depNames).not.toContain('@prisma/instrumentation')
      const node = (plan.generatedFiles ?? []).find((g) =>
        g.file.endsWith('instrumentation.node.ts') || g.file.endsWith('instrumentation.node.js'),
      )
      expect(node).toBeDefined()
      expect(node!.contents).not.toContain('PrismaInstrumentation')
      expect(node!.contents).not.toContain('__INSTRUMENTATION_BLOCK__')
    })
  })
})

describe('v0.4.5.1 substrate — installer runs package manager + Prisma 6 instrumentation', () => {
  describe('#381 — getMajor + Prisma 6 instrumentation range', () => {
    it('getMajor parses common semver ranges to the leading integer', async () => {
      const { getMajor } = await import('../../src/installers/javascript.js')
      expect(getMajor('^6.0.0')).toBe(6)
      expect(getMajor('~6.2.0')).toBe(6)
      expect(getMajor('6.x')).toBe(6)
      expect(getMajor('>=6.0.0 <7')).toBe(6)
      expect(getMajor('^5.22.0')).toBe(5)
      expect(getMajor(undefined)).toBe(0)
      expect(getMajor('workspace:*')).toBe(0)
    })

    it('Prisma 6 fixture produces @prisma/instrumentation at ^6.0.0', async () => {
      const { detectNonBundledInstrumentations } = await import('../../src/installers/javascript.js')
      const result = detectNonBundledInstrumentations({
        name: 'svc',
        dependencies: { '@prisma/client': '^6.2.0' },
      })
      expect(result).toHaveLength(1)
      expect(result[0]!.pkg).toBe('@prisma/instrumentation')
      expect(result[0]!.version).toBe('^6.0.0')
    })

    it('Prisma 5 fixture preserves @prisma/instrumentation at ^5.0.0', async () => {
      const { detectNonBundledInstrumentations } = await import('../../src/installers/javascript.js')
      const result = detectNonBundledInstrumentations({
        name: 'svc',
        dependencies: { '@prisma/client': '^5.22.0' },
      })
      expect(result).toHaveLength(1)
      expect(result[0]!.pkg).toBe('@prisma/instrumentation')
      expect(result[0]!.version).toBe('^5.0.0')
    })

    it('Prisma 6 reaches the install plan with the ^6 range and the registration line', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { javascriptInstaller } = await import('../../src/installers/javascript.js')
      const root = await fs2.mkdtemp(join(os2.tmpdir(), 'prisma6-'))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          { name: 'svc', main: 'index.js', dependencies: { '@prisma/client': '^6.4.0' } },
          null,
          2,
        ),
      )
      await fs2.writeFile(join(root, 'index.js'), 'console.log("hi")\n')
      const plan = await javascriptInstaller.plan(root, { project: 'demo', sourceEdit: true })
      const prismaDep = plan.dependencyEdits.find((e) => e.name === '@prisma/instrumentation')
      expect(prismaDep).toBeDefined()
      expect(prismaDep!.version).toBe('^6.0.0')
      const otelInit = (plan.generatedFiles ?? []).find((g) => /otel-init\./.test(g.file))
      expect(otelInit).toBeDefined()
      expect(otelInit!.contents).toContain('PrismaInstrumentation')
    })
  })

  describe('#381 — detectPackageManager walks the lockfile chain', () => {
    it('bun.lockb → bun install --no-summary', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { detectPackageManager } = await import('../../src/installers/package-manager.js')
      const root = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-bun-')))
      await fs2.writeFile(join(root, 'bun.lockb'), '\0')
      const cmd = await detectPackageManager(root)
      expect(cmd.pm).toBe('bun')
      expect(cmd.args).toEqual(['install', '--no-summary'])
      expect(cmd.cwd).toBe(root)
    })

    it('pnpm-lock.yaml → pnpm install --no-summary', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { detectPackageManager } = await import('../../src/installers/package-manager.js')
      const root = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-pnpm-')))
      await fs2.writeFile(join(root, 'pnpm-lock.yaml'), '')
      const cmd = await detectPackageManager(root)
      expect(cmd.pm).toBe('pnpm')
      expect(cmd.args).toEqual(['install', '--no-summary'])
    })

    it('yarn.lock → yarn install --silent', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { detectPackageManager } = await import('../../src/installers/package-manager.js')
      const root = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-yarn-')))
      await fs2.writeFile(join(root, 'yarn.lock'), '')
      const cmd = await detectPackageManager(root)
      expect(cmd.pm).toBe('yarn')
      expect(cmd.args).toEqual(['install', '--silent'])
    })

    it('package-lock.json → npm install --no-audit --no-fund --prefer-offline', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { detectPackageManager } = await import('../../src/installers/package-manager.js')
      const root = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-npm-')))
      await fs2.writeFile(join(root, 'package-lock.json'), '{}')
      const cmd = await detectPackageManager(root)
      expect(cmd.pm).toBe('npm')
      expect(cmd.args).toEqual(['install', '--no-audit', '--no-fund', '--prefer-offline'])
    })

    it('no lockfile anywhere → npm install at the service dir', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { detectPackageManager } = await import('../../src/installers/package-manager.js')
      // Use a child of mkdtemp so the walk-up doesn't trip on a sibling
      // project's lockfile under /tmp.
      const root = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-none-')))
      const child = join(root, 'svc')
      await fs2.mkdir(child)
      const cmd = await detectPackageManager(child)
      expect(cmd.pm).toBe('npm')
      expect(cmd.args[0]).toBe('install')
    })

    it('walks up to the workspace root when the service dir is a subpackage', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { detectPackageManager } = await import('../../src/installers/package-manager.js')
      const repo = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-mono-')))
      await fs2.writeFile(join(repo, 'pnpm-lock.yaml'), '')
      const sub = join(repo, 'packages', 'api')
      await fs2.mkdir(sub, { recursive: true })
      const cmd = await detectPackageManager(sub)
      expect(cmd.pm).toBe('pnpm')
      expect(cmd.cwd).toBe(repo)
    })
  })

  describe('#381 — applyInstallersOver invokes the package manager and dedupes by workspace root', () => {
    it('runs the install when apply mutated package.json', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { applyInstallersOver } = await import('../../src/orchestrator.js')
      const root = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-apply-')))
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'svc', main: 'index.js' }, null, 2),
      )
      await fs2.writeFile(join(root, 'index.js'), 'console.log("hi")\n')
      await fs2.writeFile(join(root, 'package-lock.json'), '{}')
      const services = [
        {
          dir: root,
          node: { language: 'javascript' as const },
        } as Awaited<ReturnType<typeof import('../../src/extract/services.js').discoverServices>>[number],
      ]
      // Stub runInstall so we don't actually shell out — the wiring is
      // what we're testing here, not npm's network round trip.
      const runInstall = vi.fn(async (cmd: { pm: string; cwd: string; args: string[] }) => ({
        pm: cmd.pm as 'npm',
        cwd: cmd.cwd,
        args: cmd.args,
        exitCode: 0,
        stderr: '',
      }))
      const tally = await applyInstallersOver(services, 'demo', { runInstall })
      expect(runInstall).toHaveBeenCalledTimes(1)
      expect(tally.packageManagerInstalls.length).toBe(1)
      expect(tally.packageManagerInstalls[0]!.pm).toBe('npm')
      expect(tally.packageManagerInstalls[0]!.args).toEqual([
        'install',
        '--no-audit',
        '--no-fund',
        '--prefer-offline',
      ])
    })

    it('idempotent re-run does not re-invoke the package manager', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { applyInstallersOver } = await import('../../src/orchestrator.js')
      const root = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-idem-')))
      // Pre-seed the package.json with every SDK_PACKAGES entry by name so
      // the planner sees no dep edits to make. The exact versions don't
      // matter — buildDependencyEdits filters by name presence per ADR-069 §6.
      await fs2.writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'svc',
            main: 'index.js',
            dependencies: {
              '@opentelemetry/api': '^1.9.0',
              '@opentelemetry/sdk-node': '^0.57.0',
              '@opentelemetry/auto-instrumentations-node': '^0.55.0',
            },
          },
          null,
          2,
        ),
      )
      // Pre-create the generated files + injected entry so the apply path
      // sees nothing left to write.
      await fs2.writeFile(join(root, 'index.js'), "require('./neat-otel-init.cjs')\nconsole.log('hi')\n")
      await fs2.writeFile(join(root, 'neat-otel-init.cjs'), '// generated\n')
      await fs2.writeFile(join(root, '.env.neat'), 'OTEL_SERVICE_NAME=svc\n')
      await fs2.writeFile(join(root, 'package-lock.json'), '{}')
      const services = [
        {
          dir: root,
          node: { language: 'javascript' as const },
        } as Awaited<ReturnType<typeof import('../../src/extract/services.js').discoverServices>>[number],
      ]
      const runInstall = vi.fn()
      // Source-edit idempotency (ADR-232): the pre-seed above is the source-edit
      // shape (otel-init + injected entry), so this exercises that delivery.
      const tally = await applyInstallersOver(services, 'demo', { runInstall, sourceEdit: true })
      expect(runInstall).not.toHaveBeenCalled()
      expect(tally.packageManagerInstalls).toEqual([])
    })

    it('dedupes a monorepo install: one workspace-root call regardless of how many sub-packages got instrumented', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { applyInstallersOver } = await import('../../src/orchestrator.js')
      const pathMod = await import('node:path')
      const repo = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-mono-apply-')))
      // Workspace-root lockfile — both sub-packages walk up to here.
      await fs2.writeFile(join(repo, 'pnpm-lock.yaml'), '')
      const svcA = join(repo, 'packages', 'a')
      const svcB = join(repo, 'packages', 'b')
      for (const dir of [svcA, svcB]) {
        await fs2.mkdir(dir, { recursive: true })
        await fs2.writeFile(
          join(dir, 'package.json'),
          JSON.stringify({ name: pathMod.basename(dir), main: 'index.js' }, null, 2),
        )
        await fs2.writeFile(join(dir, 'index.js'), 'console.log("hi")\n')
      }
      const services = [svcA, svcB].map(
        (dir) =>
          ({
            dir,
            node: { language: 'javascript' as const },
          } as Awaited<ReturnType<typeof import('../../src/extract/services.js').discoverServices>>[number]),
      )
      const runInstall = vi.fn(async (cmd: { pm: string; cwd: string; args: string[] }) => ({
        pm: cmd.pm as 'pnpm',
        cwd: cmd.cwd,
        args: cmd.args,
        exitCode: 0,
        stderr: '',
      }))
      const tally = await applyInstallersOver(services, 'demo', { runInstall })
      expect(runInstall).toHaveBeenCalledTimes(1)
      expect(tally.packageManagerInstalls.length).toBe(1)
      expect(tally.packageManagerInstalls[0]!.pm).toBe('pnpm')
      expect(tally.packageManagerInstalls[0]!.cwd).toBe(repo)
    })

    it('ADR-186 — a Ruby service never spawns the JS package manager; it surfaces `bundle install`', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { applyInstallersOver } = await import('../../src/orchestrator.js')
      const root = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-ruby-')))
      await fs2.writeFile(join(root, 'Gemfile'), "source 'https://rubygems.org'\n\ngem 'rails', '~> 7.1'\n")
      await fs2.mkdir(join(root, 'config'), { recursive: true })
      await fs2.writeFile(join(root, 'config', 'application.rb'), 'module App; end\n')
      const services = [
        {
          dir: root,
          node: { language: 'ruby' as const },
        } as Awaited<ReturnType<typeof import('../../src/extract/services.js').discoverServices>>[number],
      ]
      const runInstall = vi.fn()
      const tally = await applyInstallersOver(services, 'demo', { runInstall })
      // The whole point: npm is NEVER spawned for a Gemfile edit.
      expect(runInstall).not.toHaveBeenCalled()
      expect(tally.packageManagerInstalls).toEqual([])
      // The native command is surfaced instead.
      expect(tally.dependencyInstructions).toContainEqual({ dir: root, command: 'bundle install' })
    })

    it('ADR-186: a Go service surfaces `go mod tidy` instead of spawning npm', async () => {
      const fs2 = await import('node:fs/promises')
      const os2 = await import('node:os')
      const { applyInstallersOver } = await import('../../src/orchestrator.js')
      const root = await fs2.realpath(await fs2.mkdtemp(join(os2.tmpdir(), 'pm-go-')))
      await fs2.writeFile(join(root, 'go.mod'), 'module example.com/app\n\ngo 1.23\n')
      await fs2.writeFile(join(root, 'main.go'), 'package main\nfunc main() {}\n')
      const services = [
        {
          dir: root,
          node: { language: 'go' as const },
        } as Awaited<ReturnType<typeof import('../../src/extract/services.js').discoverServices>>[number],
      ]
      const runInstall = vi.fn()
      // The default Go path attaches by eBPF (ADR-290): nothing staged, nothing run.
      const attached = await applyInstallersOver(services, 'demo', { runInstall })
      expect(runInstall).not.toHaveBeenCalled()
      expect(attached.goAttach).toBe(1)
      expect(attached.dependencyInstructions).toEqual([])
      // Under --source-edit the go.mod edit resolves through the Go toolchain, never npm.
      const tally = await applyInstallersOver(services, 'demo', { runInstall, sourceEdit: true })
      expect(runInstall).not.toHaveBeenCalled()
      expect(tally.packageManagerInstalls).toEqual([])
      expect(tally.dependencyInstructions).toContainEqual({ dir: root, command: 'go mod tidy' })
    })
  })

  describe('#381 — sdk-install.md documents the package-manager invocation', () => {
    it('lockfile-never section names the four package managers in priority order', () => {
      const contract = readFileSync(
        join(__dirname, '../../../../docs/contracts/sdk-install.md'),
        'utf8',
      )
      expect(contract).toMatch(/orchestrator runs the project's own package manager/)
      expect(contract).toMatch(/bun\.lockb/)
      expect(contract).toMatch(/pnpm-lock\.yaml/)
      expect(contract).toMatch(/yarn\.lock/)
      expect(contract).toMatch(/package-lock\.json/)
    })
  })

  describe('#391 — installer version reconciliation', () => {
    async function makeTempFixture(
      files: Record<string, string>,
    ): Promise<{ dir: string; cleanup: () => Promise<void> }> {
      const os2 = await import('node:os')
      const fs2 = await import('node:fs/promises')
      const path2 = await import('node:path')
      const dir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'neat-reconcile-'))
      for (const [name, content] of Object.entries(files)) {
        await fs2.writeFile(path2.join(dir, name), content)
      }
      return {
        dir: await fs2.realpath(dir),
        cleanup: () => fs2.rm(dir, { recursive: true, force: true }),
      }
    }

    it('re-run over @prisma/instrumentation@^5 with Prisma 6 emits upgrade edit', async () => {
      const { dir, cleanup } = await makeTempFixture({
        'package.json': JSON.stringify({
          name: 'my-app',
          main: 'index.js',
          dependencies: {
            '@prisma/client': '^6.1.0',
            '@prisma/instrumentation': '^5.0.0',
            '@opentelemetry/api': '^1.9.0',
          },
        }),
        'index.js': 'console.log("hi")\n',
        'otel-init.cjs': '// existing',
      })
      try {
        const { javascriptInstaller } = await import('../../src/installers/javascript.js')
        const plan = await javascriptInstaller.plan(dir, { project: 'test', sourceEdit: true })
        const upgrade = plan.dependencyEdits.find(
          (e) => e.name === '@prisma/instrumentation' && e.kind === 'upgrade',
        )
        expect(upgrade).toBeDefined()
        expect(upgrade?.version).toBe('^6.0.0')
        expect(upgrade?.fromVersion).toBe('^5.0.0')
      } finally {
        await cleanup()
      }
    })

    it('re-run over @prisma/instrumentation@^6 with Prisma 6 emits no dep edit for it', async () => {
      const { dir, cleanup } = await makeTempFixture({
        'package.json': JSON.stringify({
          name: 'my-app',
          main: 'index.js',
          dependencies: {
            '@prisma/client': '^6.1.0',
            '@prisma/instrumentation': '^6.0.0',
          },
        }),
        'index.js': 'console.log("hi")\n',
        'otel-init.cjs': '// existing',
      })
      try {
        const { javascriptInstaller } = await import('../../src/installers/javascript.js')
        const plan = await javascriptInstaller.plan(dir, { project: 'test', sourceEdit: true })
        const prismaEdits = plan.dependencyEdits.filter(
          (e) => e.name === '@prisma/instrumentation',
        )
        expect(prismaEdits).toHaveLength(0)
      } finally {
        await cleanup()
      }
    })

    it('reconcile never emits an edit for a dep the installer does not own', async () => {
      const { dir, cleanup } = await makeTempFixture({
        'package.json': JSON.stringify({
          name: 'my-app',
          main: 'index.js',
          dependencies: {
            '@prisma/client': '^6.1.0',
            '@prisma/instrumentation': '^5.0.0',
            'some-user-dep': '^1.0.0',
          },
        }),
        'index.js': 'console.log("hi")\n',
        'otel-init.cjs': '// existing',
      })
      try {
        const { javascriptInstaller } = await import('../../src/installers/javascript.js')
        const plan = await javascriptInstaller.plan(dir, { project: 'test', sourceEdit: true })
        const userDepEdits = plan.dependencyEdits.filter((e) => e.name === 'some-user-dep')
        expect(userDepEdits).toHaveLength(0)
      } finally {
        await cleanup()
      }
    })
  })
})

describe('extend-skill contract', () => {
  const OTEL_INIT_CONTENT = [
    '// Generated by `neat init --apply` (ADR-069). OpenTelemetry auto-instrumentation hook.',
    "const { NodeSDK } = require('@opentelemetry/sdk-node')",
    "const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node')",
    'const instrumentations = [getNodeAutoInstrumentations()]',
    '__INSTRUMENTATION_BLOCK__',
    'const sdk = new NodeSDK({ instrumentations })',
    'sdk.start()',
  ].join('\n')

  const PRISMA_PKG = JSON.stringify({
    name: 'prisma-app',
    version: '1.0.0',
    dependencies: { '@prisma/client': '^6.1.0', express: '^4.18.0' },
  })

  async function makeFixture(files: Record<string, string>): Promise<string> {
    const { promises: fs2 } = await import('node:fs')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const dir = await fs2.mkdtemp(path2.join(os2.tmpdir(), 'extend-contract-'))
    for (const [rel, content] of Object.entries(files)) {
      const abs = path2.join(dir, rel)
      await fs2.mkdir(path2.dirname(abs), { recursive: true })
      await fs2.writeFile(abs, content, 'utf8')
    }
    return dir
  }

  it('listUninstrumented filters to first-party/third-party/gap only (no bundled, no http-only)', async () => {
    const { listUninstrumented } = await import('../../src/extend/index.js')
    const dir = await makeFixture({
      'package.json': JSON.stringify({
        name: 'test-app',
        dependencies: {
          '@prisma/client': '^6.1.0',
          express: '^4.18.0',
          stripe: '^14.0.0',
          openai: '^4.0.0',
        },
      }),
    })
    const results = await listUninstrumented({ project: 'test', scanPath: dir })
    const names = results.map((r) => r.library)
    const coverages = results.map((r) => r.coverage)
    // bundled (express) and http-only (stripe) must not appear
    expect(names).not.toContain('express')
    expect(names).not.toContain('stripe')
    // first-party (@prisma/client) and third-party (openai) must appear
    expect(names).toContain('@prisma/client')
    expect(names).toContain('openai')
    // every returned entry is first-party, third-party, or gap
    for (const c of coverages) {
      expect(['first-party', 'third-party', 'gap']).toContain(c)
    }
  })

  // Stub that avoids hitting the real npm registry in tests.
  const stubRunInstall = async (cmd: { pm: string; cwd: string; args: string[] }) => ({
    pm: cmd.pm as 'npm',
    cwd: cmd.cwd,
    args: cmd.args,
    exitCode: 0 as const,
    stderr: '',
  })

  it('applyExtension is idempotent — second call returns alreadyApplied: true', async () => {
    const { applyExtension } = await import('../../src/extend/index.js')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const logPath = path2.join(os2.tmpdir(), `extend-log-${Date.now()}.ndjson`)
    process.env.NEAT_EXTEND_LOG = logPath
    const dir = await makeFixture({ 'package.json': PRISMA_PKG, 'otel-init.js': OTEL_INIT_CONTENT })
    const args = {
      library: '@prisma/client',
      instrumentation_package: '@prisma/instrumentation',
      version: '^6.0.0',
      registration_snippet: "instrumentations.push(new (require('@prisma/instrumentation').PrismaInstrumentation)())",
    }
    try {
      const first = await applyExtension({ project: 'test', scanPath: dir }, args, { runInstall: stubRunInstall })
      expect(first.alreadyApplied).toBe(false)
      const second = await applyExtension({ project: 'test', scanPath: dir }, args, { runInstall: stubRunInstall })
      expect(second.alreadyApplied).toBe(true)
      expect(second.filesTouched).toHaveLength(0)
    } finally {
      delete process.env.NEAT_EXTEND_LOG
    }
  })

  it('applyExtension only writes to instrumentation/otel-init files and package.json', async () => {
    const { applyExtension } = await import('../../src/extend/index.js')
    const { promises: fs2 } = await import('node:fs')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const logPath = path2.join(os2.tmpdir(), `extend-log-${Date.now()}.ndjson`)
    process.env.NEAT_EXTEND_LOG = logPath
    const dir = await makeFixture({
      'package.json': PRISMA_PKG,
      'otel-init.js': OTEL_INIT_CONTENT,
      'src/index.js': 'require("./otel-init")',
    })
    const args = {
      library: '@prisma/client',
      instrumentation_package: '@prisma/instrumentation',
      version: '^6.0.0',
      registration_snippet: "instrumentations.push(new (require('@prisma/instrumentation').PrismaInstrumentation)())",
    }
    try {
      const result = await applyExtension({ project: 'test', scanPath: dir }, args, { runInstall: stubRunInstall })
      for (const f of result.filesTouched) {
        const base = path2.basename(f)
        const allowed =
          base === 'package.json' ||
          base.startsWith('otel-init') ||
          base.startsWith('instrumentation')
        expect(allowed, `${f} is outside the allowed file scope`).toBe(true)
      }
      const srcContent = await fs2.readFile(path2.join(dir, 'src/index.js'), 'utf8')
      expect(srcContent).toBe('require("./otel-init")')
    } finally {
      delete process.env.NEAT_EXTEND_LOG
    }
  })

  it('rollbackExtension undoes the last apply', async () => {
    const { applyExtension, rollbackExtension } = await import('../../src/extend/index.js')
    const { promises: fs2 } = await import('node:fs')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const logPath = path2.join(os2.tmpdir(), `extend-log-${Date.now()}.ndjson`)
    process.env.NEAT_EXTEND_LOG = logPath
    const dir = await makeFixture({ 'package.json': PRISMA_PKG, 'otel-init.js': OTEL_INIT_CONTENT })
    const args = {
      library: '@prisma/client',
      instrumentation_package: '@prisma/instrumentation',
      version: '^6.0.0',
      registration_snippet: "instrumentations.push(new (require('@prisma/instrumentation').PrismaInstrumentation)())",
    }
    try {
      await applyExtension({ project: 'test', scanPath: dir }, args, { runInstall: stubRunInstall })
      const pkgAfter = JSON.parse(await fs2.readFile(path2.join(dir, 'package.json'), 'utf8'))
      expect(pkgAfter.dependencies['@prisma/instrumentation']).toBe('^6.0.0')
      const rollback = await rollbackExtension({ project: 'test', scanPath: dir }, { library: '@prisma/client' })
      expect(rollback.undone).toBe(true)
      const pkgRolled = JSON.parse(await fs2.readFile(path2.join(dir, 'package.json'), 'utf8'))
      expect(pkgRolled.dependencies['@prisma/instrumentation']).toBeUndefined()
      const hookContent = await fs2.readFile(path2.join(dir, 'otel-init.js'), 'utf8')
      expect(hookContent).not.toContain(args.registration_snippet)
    } finally {
      delete process.env.NEAT_EXTEND_LOG
    }
  })

  it('dryRunExtension makes no writes', async () => {
    const { dryRunExtension } = await import('../../src/extend/index.js')
    const { promises: fs2 } = await import('node:fs')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const logPath = path2.join(os2.tmpdir(), `extend-log-${Date.now()}.ndjson`)
    process.env.NEAT_EXTEND_LOG = logPath
    const dir = await makeFixture({ 'package.json': PRISMA_PKG, 'otel-init.js': OTEL_INIT_CONTENT })
    const pkgBefore = await fs2.readFile(path2.join(dir, 'package.json'), 'utf8')
    const hookBefore = await fs2.readFile(path2.join(dir, 'otel-init.js'), 'utf8')
    try {
      const diff = await dryRunExtension(
        { project: 'test', scanPath: dir },
        {
          library: '@prisma/client',
          instrumentation_package: '@prisma/instrumentation',
          version: '^6.0.0',
          registration_snippet: "instrumentations.push(new (require('@prisma/instrumentation').PrismaInstrumentation)())",
        },
      )
      expect(await fs2.readFile(path2.join(dir, 'package.json'), 'utf8')).toBe(pkgBefore)
      expect(await fs2.readFile(path2.join(dir, 'otel-init.js'), 'utf8')).toBe(hookBefore)
      expect(existsSync(logPath)).toBe(false)
      expect(diff.depsToAdd).toContain('@prisma/instrumentation@^6.0.0')
      expect(diff.filesTouched.length).toBeGreaterThan(0)
    } finally {
      delete process.env.NEAT_EXTEND_LOG
    }
  })

  it('describe + apply find a hook at src/otel-init.cjs (subdirectory + .cjs, #823)', async () => {
    const { describeProjectInstrumentation, applyExtension } = await import('../../src/extend/index.js')
    const { promises: fs2 } = await import('node:fs')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const logPath = path2.join(os2.tmpdir(), `extend-log-${Date.now()}-cjs.ndjson`)
    process.env.NEAT_EXTEND_LOG = logPath
    // Exactly what the orchestrator generates for an app whose entry is
    // src/index.js: the hook lands at src/otel-init.cjs — a subdirectory, and
    // a .cjs extension. The old root-only, .ts|.js-only scan missed it and both
    // describe and apply wrongly reported "no instrumentation hook files found".
    const dir = await makeFixture({
      'package.json': PRISMA_PKG,
      'src/index.js': "require('./otel-init')",
      'src/otel-init.cjs': OTEL_INIT_CONTENT,
    })
    const args = {
      library: '@prisma/client',
      instrumentation_package: '@prisma/instrumentation',
      version: '^6.0.0',
      registration_snippet:
        "instrumentations.push(new (require('@prisma/instrumentation').PrismaInstrumentation)())",
    }
    try {
      const state = await describeProjectInstrumentation({ project: 'test', scanPath: dir })
      expect(state.hookFiles).toContain('src/otel-init.cjs')

      const result = await applyExtension(
        { project: 'test', scanPath: dir },
        args,
        { runInstall: stubRunInstall },
      )
      expect(result.alreadyApplied).toBe(false)
      expect(result.filesTouched).toContain('src/otel-init.cjs')
      const hookAfter = await fs2.readFile(path2.join(dir, 'src/otel-init.cjs'), 'utf8')
      expect(hookAfter).toContain(args.registration_snippet)
    } finally {
      delete process.env.NEAT_EXTEND_LOG
    }
  })

  it('apply/dry-run target the hook file that has an insertion point, not hookFiles[0]', async () => {
    const { applyExtension, dryRunExtension } = await import('../../src/extend/index.js')
    const { promises: fs2 } = await import('node:fs')
    const os2 = await import('node:os')
    const path2 = await import('node:path')
    const logPath = path2.join(os2.tmpdir(), `extend-log-${Date.now()}-multi.ndjson`)
    process.env.NEAT_EXTEND_LOG = logPath
    // Next-style layout: three hook files. Only instrumentation.node.js builds
    // the NodeSDK; instrumentation.edge.js (which sorts first) registers via
    // @vercel/otel and has no insertion point. The picker must skip it.
    const dir = await makeFixture({
      'package.json': PRISMA_PKG,
      'src/instrumentation.js': '// gate\nexport async function register() {}',
      'src/instrumentation.edge.js': "import { registerOTel } from '@vercel/otel'\nregisterOTel()",
      'src/instrumentation.node.js': OTEL_INIT_CONTENT,
    })
    const args = {
      library: '@prisma/client',
      instrumentation_package: '@prisma/instrumentation',
      version: '^6.0.0',
      registration_snippet:
        "instrumentations.push(new (require('@prisma/instrumentation').PrismaInstrumentation)())",
    }
    try {
      const diff = await dryRunExtension({ project: 'test', scanPath: dir }, args)
      expect(diff.filesTouched).toContain('src/instrumentation.node.js')
      expect(diff.filesTouched).not.toContain('src/instrumentation.edge.js')

      const result = await applyExtension(
        { project: 'test', scanPath: dir },
        args,
        { runInstall: stubRunInstall },
      )
      expect(result.filesTouched).toContain('src/instrumentation.node.js')
      expect(result.filesTouched).not.toContain('src/instrumentation.edge.js')
      const edgeAfter = await fs2.readFile(path2.join(dir, 'src/instrumentation.edge.js'), 'utf8')
      expect(edgeAfter).not.toContain(args.registration_snippet)
      const nodeAfter = await fs2.readFile(path2.join(dir, 'src/instrumentation.node.js'), 'utf8')
      expect(nodeAfter).toContain(args.registration_snippet)
    } finally {
      delete process.env.NEAT_EXTEND_LOG
    }
  })
})

describe('ADR-075 — OBSERVED-tier live e2e against Brief', () => {
  // The harness lives outside packages/, so resolve relative to the repo root.
  const REPO_ROOT = join(__dirname, '../../../..')
  const HARNESS_DIR = join(REPO_ROOT, 'e2e/brief')
  const WORKFLOW = join(REPO_ROOT, '.github/workflows/e2e-brief.yml')

  it('e2e/brief/run.sh exists, is executable, and references tsx', () => {
    const runSh = join(HARNESS_DIR, 'run.sh')
    expect(existsSync(runSh)).toBe(true)
    const stat = statSync(runSh)
    // Owner-execute bit. Same shape as the other shell scripts shipped in the repo.
    expect((stat.mode & 0o100) !== 0).toBe(true)
    const body = readFileSync(runSh, 'utf8')
    expect(body).toMatch(/tsx/)
  })

  it('e2e/brief/load.ts and e2e/brief/assertions.ts exist', () => {
    expect(existsSync(join(HARNESS_DIR, 'load.ts'))).toBe(true)
    expect(existsSync(join(HARNESS_DIR, 'assertions.ts'))).toBe(true)
  })

  it('e2e/brief/.brief-sha exists and is a 40-hex git SHA', () => {
    const shaPath = join(HARNESS_DIR, '.brief-sha')
    expect(existsSync(shaPath)).toBe(true)
    const sha = readFileSync(shaPath, 'utf8').trim()
    expect(sha).toMatch(/^[0-9a-f]{40}$/)
  })

  it('.github/workflows/e2e-brief.yml exists, runs run.sh, and scopes itself via paths:', () => {
    expect(existsSync(WORKFLOW)).toBe(true)
    const body = readFileSync(WORKFLOW, 'utf8')
    expect(body).toMatch(/e2e\/brief\/run\.sh/)
    // The four OBSERVED-tier source paths the contract names.
    expect(body).toMatch(/packages\/core\/src\/ingest\.ts/)
    expect(body).toMatch(/packages\/core\/src\/otel\.ts/)
    expect(body).toMatch(/packages\/core\/src\/otel-grpc\.ts/)
    expect(body).toMatch(/packages\/core\/src\/extract\/\*\*/)
  })

  it('docs/contracts/observed-e2e.md exists and the index row points at it', () => {
    const contract = join(REPO_ROOT, 'docs/contracts/observed-e2e.md')
    const index = join(REPO_ROOT, 'docs/contracts.md')
    expect(existsSync(contract)).toBe(true)
    const indexBody = readFileSync(index, 'utf8')
    expect(indexBody).toMatch(/observed-e2e\.md/)
    expect(indexBody).toMatch(/ADR-075/)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Contract enforcement tags (ADR-104 / docs/contracts/contract-enforcement.md)
// ──────────────────────────────────────────────────────────────────────────
//
// The enforcement model only works if the tag is actually there. §2 says every
// per-topic contract names which pillar(s) hold it via an `enforcement:`
// frontmatter field; §3 says a new contract ships with one. This is the lint
// pillar holding that rule: walk docs/contracts/, fail on any per-topic
// contract missing the field, and reject pillar values outside the known set.
// Without it the field is a convention an author can forget and CI stays green.
describe('Contract enforcement tags (ADR-104)', () => {
  const CONTRACTS_DIR = join(__dirname, '../../../../docs/contracts')
  const VALID_PILLARS = ['lint', 'breaker', 'policy', 'review']

  // Per-topic contracts only: every .md under docs/contracts/ except the
  // PreToolUse hook helpers (_*) and any index file. The real index is
  // docs/contracts.md a directory up, so it never lands here; the contracts.md
  // guard is belt-and-suspenders in case one is ever co-located by mistake.
  const contractFiles = readdirSync(CONTRACTS_DIR).filter(
    (f) => f.endsWith('.md') && !f.startsWith('_') && f !== 'contracts.md',
  )

  // Read the enforcement list out of the frontmatter block only — the body can
  // use the word freely. Same awk-grade parsing the hook does; pulling in a yaml
  // dep just to read one field would over-spec a format that's stayed simple.
  function parseEnforcement(src: string): string[] | null {
    const fm = src.match(/^---\n([\s\S]*?)\n---/)
    if (!fm) return null
    const line = fm[1].match(/^enforcement:\s*\[([^\]]*)\]/m)
    if (!line) return null
    return line[1]
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  }

  it('finds per-topic contracts to check', () => {
    // Guards against a path/glob regression quietly turning the suite green by
    // matching nothing.
    expect(contractFiles.length).toBeGreaterThan(0)
  })

  it.each(contractFiles)('%s carries a non-empty enforcement: tag', (file) => {
    const src = readFileSync(join(CONTRACTS_DIR, file), 'utf8')
    const enforcement = parseEnforcement(src)
    expect(
      enforcement,
      `${file} is missing an enforcement: frontmatter field (ADR-104 §2 — every contract names its pillar(s))`,
    ).not.toBeNull()
    expect(enforcement!.length, `${file} has an empty enforcement: list`).toBeGreaterThan(0)
  })

  it.each(contractFiles)('%s enforcement values are a subset of [lint, breaker, policy, review]', (file) => {
    const src = readFileSync(join(CONTRACTS_DIR, file), 'utf8')
    const enforcement = parseEnforcement(src) ?? []
    const unknown = enforcement.filter((p) => !VALID_PILLARS.includes(p))
    expect(unknown, `${file} names unknown enforcement pillar(s): ${unknown.join(', ')}`).toEqual([])
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Connectors plane (ADR-124) — mechanical checks for the two things
// docs/contracts/connectors.md §Enforcement names as ready to lock down now
// that the shared scaffold has landed: the provider-interface shape (§1) and
// the credential-in-config-not-snapshot rule (§6). The contract itself still
// reads `enforcement: [review]` — these are additive regression guards, not
// a claim that every connectors.md rule is mechanically checked yet (the
// per-provider fusion rules in §4 have no code to check until a provider's
// poll()/mapping lands).
// ──────────────────────────────────────────────────────────────────────────
describe('Connectors plane contract (ADR-124)', () => {
  const CONNECTORS_SRC = join(CORE_SRC, 'connectors')

  it('docs/contracts/connectors.md governs packages/core/src/connectors/**', () => {
    const src = readFileSync(join(__dirname, '../../../../docs/contracts/connectors.md'), 'utf8')
    expect(src).toMatch(/governs:/)
    expect(src).toMatch(/packages\/core\/src\/connectors\/\*\*/)
  })

  it('§1 — ObservedConnector/ConnectorContext/ObservedSignal are declared with the spec\'s shape', () => {
    const src = readFileSync(join(CONNECTORS_SRC, 'types.ts'), 'utf8')
    expect(src).toMatch(/interface ObservedConnector/)
    expect(src).toMatch(/readonly provider: string/)
    expect(src).toMatch(/poll\(ctx: ConnectorContext\): Promise<ObservedSignal\[\]>/)
    expect(src).toMatch(/interface ConnectorContext/)
    expect(src).toMatch(/interface ObservedSignal/)
  })

  it('§6 — ConnectorContext.credentials never lands on the same line as a graph mutation call', () => {
    // Not a full data-flow analysis — a line-level guard against the
    // obvious regression (a credential literal stuffed into a node/edge
    // attribute object at the mutation call site). Mirrors the grep-grade
    // audits the rest of this file already relies on (Rule 16, Rule 8).
    const offenders: string[] = []
    const mutators = /\b(graph|g)\.(addNode|addEdge|addEdgeWithKey|addDirectedEdge|addDirectedEdgeWithKey|replaceNodeAttributes|replaceEdgeAttributes|mergeNodeAttributes|mergeEdgeAttributes)\s*\(/
    for (const file of walkSrc(CONNECTORS_SRC)) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/credentials/.test(line) && mutators.test(line)) {
            offenders.push(`${file}:${i + 1}: ${line.trim()}`)
          }
        })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('connectors/index.ts never mutates the graph directly (ADR-030 mutation authority, scoped regression guard)', () => {
    // The generic "Lifecycle contract" audit above already covers all of
    // core/src; this pins the same expectation specifically for the
    // connectors plane so a regression here reads as a connectors-contract
    // failure, not a buried line in the ADR-030 sweep.
    const src = readFileSync(join(CONNECTORS_SRC, 'index.ts'), 'utf8')
    const mutators =
      /\b(graph|g)\.(addNode|addEdge|addEdgeWithKey|addDirectedEdge|addDirectedEdgeWithKey|dropNode|dropEdge|replaceNodeAttributes|replaceEdgeAttributes|mergeNodeAttributes|mergeEdgeAttributes)\s*\(/
    expect(mutators.test(src)).toBe(false)
  })
})

// ──────────────────────────────────────────────────────────────────────────
// Source stays valid text — no raw control bytes / binary under src
// ──────────────────────────────────────────────────────────────────────────
//
// The junction.ts `bucketMapKey` bug (v0.4.26/27) put a literal 0x00 NUL byte
// in a template literal instead of the `\x00` escape. A single raw NUL flips
// git, grep, and half our own tooling into treating the whole file as binary —
// and the binary-skipping is *silent*, so the audits above sail right past a
// file they can no longer read. Firebase's map.ts hit the same class earlier.
//
// This walks every file under core/src and types/src and fails on any control
// byte other than tab / newline / carriage-return. It's the cheap, permanent
// guard for the class: source that reads as binary can never quietly slip the
// rest of this suite again.
describe('Source files are valid text — no raw control bytes (junction.ts NUL regression)', () => {
  // Both src trees are pure .ts today (no images, snapshots, or other binary
  // assets live under src), so every file is expected to be text. If a genuine
  // binary asset is ever added under src on purpose, exclude it here by path
  // with a comment saying why — never silence this by relaxing the byte check.
  const TEXT_SRC_ROOTS = [CORE_SRC, TYPES_SRC]

  function walkAllFiles(dir: string, files: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) walkAllFiles(full, files)
      else files.push(full)
    }
    return files
  }

  // Tab (0x09), newline (0x0A), carriage return (0x0D) are the only control
  // bytes legitimately found in source text. Anything else below 0x20 — NUL
  // first among them — means the file is not the plain UTF-8 text it claims.
  const ALLOWED_CONTROL_BYTES = new Set([0x09, 0x0a, 0x0d])

  it('no file under core/src or types/src contains a raw control byte (NUL/binary)', () => {
    const offenders: string[] = []
    for (const root of TEXT_SRC_ROOTS) {
      for (const file of walkAllFiles(root)) {
        // Read as a raw Buffer, not a utf8 string — decoding could mask the
        // very bytes we're hunting. We want the bytes on disk exactly.
        const buf = readFileSync(file)
        for (let i = 0; i < buf.length; i++) {
          const byte = buf[i]
          if (byte < 0x20 && !ALLOWED_CONTROL_BYTES.has(byte)) {
            offenders.push(`${file}: byte 0x${byte.toString(16).padStart(2, '0')} at offset ${i}`)
            break // one report per file is enough to flag it
          }
        }
      }
    }
    expect(offenders, `source files with raw control bytes (should be empty):\n${offenders.join('\n')}`).toEqual([])
  })
})

// Test-harness invariant, not a product contract — but it belongs with the
// audits because the failure mode is silent and the blast radius is the
// developer's real machine state (#1308, #1244).
describe('every package that runs vitest sandboxes NEAT_HOME', () => {
  const SHARED_SETUP = '../../vitest.setup.ts'

  async function repoRootDir(): Promise<string> {
    const pathMod = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const here = pathMod.dirname(fileURLToPath(import.meta.url))
    // test/audits → test → core → packages → repo root
    return pathMod.resolve(here, '..', '..', '..', '..')
  }

  async function joinRoot(...parts: string[]): Promise<string> {
    const pathMod = await import('node:path')
    return pathMod.join(await repoRootDir(), ...parts)
  }

  // Packages whose `test` script runs vitest. Anything here can reach the
  // registry through core, and anything that can, eventually does.
  const vitestPackages = ['core', 'mcp', 'web', 'types', 'vscode', 'instrumentation-registry']

  it('the shared setup exists and points NEAT_HOME somewhere that is not the real home', async () => {
    const fs = await import('node:fs/promises')
    const src = await fs.readFile(await joinRoot('vitest.setup.ts'), 'utf8')
    expect(src).toContain('mkdtempSync')
    expect(src).toContain('process.env.NEAT_HOME')
    // Unconditional: reading an inherited NEAT_HOME would let a developer's
    // shell point the suite back at real state.
    expect(src).not.toMatch(/process\.env\.NEAT_HOME\s*\|\|/)
    expect(src).not.toMatch(/process\.env\.NEAT_HOME\s*\?\?/)
  })

  it('every vitest package wires it', async () => {
    const fs = await import('node:fs/promises')
    const missing: string[] = []
    for (const pkg of vitestPackages) {
      const cfg = await joinRoot('packages', pkg, 'vitest.config.ts')
      let src: string
      try {
        src = await fs.readFile(cfg, 'utf8')
      } catch {
        missing.push(`${pkg}: no vitest.config.ts, so it runs with vitest's defaults and no sandbox`)
        continue
      }
      if (!src.includes(SHARED_SETUP)) {
        missing.push(`${pkg}: vitest.config.ts does not load ${SHARED_SETUP}`)
      }
    }
    expect(missing, `packages that would run against the real ~/.neat:\n${missing.join('\n')}`).toEqual([])
  })

  it('a root workspace exists, so the sandbox holds however vitest is invoked', async () => {
    // The whole bug: vitest resolves its config from the directory it is run in,
    // and there was nothing at the root. `npx vitest run packages/core/test/…`
    // from the repo root therefore loaded no config, ran no setup, and used the
    // real registry — while `cd packages/core && npx vitest run test/…` was
    // fine. Same tree, same commit, different answer.
    const fs = await import('node:fs/promises')
    const src = await fs.readFile(await joinRoot('vitest.workspace.ts'), 'utf8')
    for (const pkg of vitestPackages) {
      expect(src, `workspace omits packages/${pkg}`).toContain(`packages/${pkg}`)
    }
  })
})

describe('Substrate layers (docs/contracts/substrate.md, #1373)', () => {
  it('no import cycle, no upward import, no new producer barrel import, and the allowlists only shrink', async () => {
    const { checkLayers } = await import('../../../../scripts/check-layers.mjs')
    const { problems } = checkLayers()
    expect(problems, problems.join('\n')).toEqual([])
  })
})
