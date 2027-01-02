import { readFileSync } from 'node:fs'
import path from 'node:path'
import type {
  CompatibleDriver,
  ConfigNode,
  DatabaseNode,
  GraphEdge,
  GraphNode,
  ServiceNode,
} from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
  configId,
  confidenceForExtracted,
  fileId,
} from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { databaseIdentity } from '../../identity/database.js'
import {
  checkCompatibility,
  checkDeprecatedApi,
  checkNodeEngineConstraint,
  checkPackageConflict,
  canonicalEngine,
  compatPairs,
  deprecatedApis,
  nodeEngineConstraints,
  packageConflicts,
} from '../../compat.js'
import {
  cleanVersion,
  isConfigFile,
  makeEdgeId,
  type DiscoveredService,
} from '../shared.js'
import { ensureFileNode, toPosix } from '../calls/shared.js'
import { dbConfigYamlParser } from './db-config-yaml.js'
import { dotenvParser } from './dotenv.js'
import { prismaParser } from './prisma.js'
import { drizzleParser } from './drizzle.js'
import { knexParser } from './knex.js'
import { ormconfigParser } from './ormconfig.js'
import { typeormParser } from './typeorm.js'
import { sequelizeParser } from './sequelize.js'
import { csharpParser } from './csharp.js'
import { springDatasourceParser } from './spring.js'
import { dockerComposeParser } from './docker-compose.js'
import type { DbConfig } from './shared.js'
import { authorityHost, plainHost } from '../../identity/host.js'
import { declared, liveGraphOf } from '../declare.js'

export type { DbConfig } from './shared.js'

export interface DbParser {
  name: string
  parse(serviceDir: string): Promise<DbConfig[]>
}

// Registry — order is for tie-breaking only (first wins on identical host).
// db-config.yaml stays first so the canonical demo behaviour matches today's
// extraction byte-for-byte.
export const DB_PARSERS: DbParser[] = [
  dbConfigYamlParser,
  dotenvParser,
  prismaParser,
  drizzleParser,
  knexParser,
  ormconfigParser,
  typeormParser,
  sequelizeParser,
  csharpParser,
  springDatasourceParser,
  dockerComposeParser,
]

function compatibleDriversFor(engine: string): CompatibleDriver[] {
  return compatPairs()
    .filter((p) => p.engine === engine)
    .map((p) => ({ name: p.driver, minVersion: p.minDriverVersion }))
}

// Keyed on (engine, host) (ADR-276), the engine canonicalized through the compat
// matrix so the id equals the one OTel ingest computes for the same store.
// The host the parser before identity/host.ts read out of a connection string (extract/databases/shared.ts at
// 236e2386, copied as it was). Used only to recognise a node that reading made, never to read a host.
const PRE_FIX_CONNECTION = /^(?<scheme>[a-z][a-z+]*):\/\/(?:[^@/]+(?::[^@]*)?@)?(?<host>[^:/?]+)(?::(?<port>\d+))?(?:\/(?<db>[^?#]*))?/i

/**
 * The connection strings in `text` whose pre-fix reading gave exactly `host`, while the reading now gives another host
 * or none: the strings an older NEAT misread into a database named `host`. Each comes back with the host it now names,
 * if any.
 */
export function misreadAs(text: string, host: string): Array<{ now?: string }> {
  const out: Array<{ now?: string }> = []
  for (const m of text.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi)) {
    const word = m[0]
    const before = PRE_FIX_CONNECTION.exec(word)?.groups?.host
    if (before !== host) continue
    const now = authorityHost(word.slice(word.indexOf('://') + 3))?.host
    if (now === host) continue
    out.push(now ? { now } : {})
  }
  return out
}

/**
 * A database this service's config file declared on an earlier pass, whose host is exactly what the parser before
 * identity/host.ts read out of a connection string in that same file, where the reading now gives another host or
 * none. Its id holds a piece of the password. This pass doesn't declare it, and the missing-file sweep keeps it
 * because the file is still there, so it is retired here: its runtime edges move onto the database that same string
 * names now, when that is declared this pass, with counts merged where an edge is already there, and the node is
 * dropped. Otherwise its edges go with it: history never moves to any other database.
 */
function retireCredentialFragments(graph: NeatGraph, serviceName: string, declaredNow: DatabaseNode[], scanPath: string): void {
  const now = new Set(declaredNow.map((d) => d.id))
  const prefix = fileId(serviceName, '')
  const stale = new Map<string, string>()
  graph.forEachEdge((_id, attrs, source, target) => {
    const e = attrs as GraphEdge
    if (e.type !== EdgeType.CONNECTS_TO || e.provenance !== Provenance.EXTRACTED || !source.startsWith(prefix) || now.has(target)) return
    if (!graph.hasNode(target) || stale.has(target)) return
    const node = graph.getNodeAttributes(target) as DatabaseNode
    if (node.type !== NodeType.DatabaseNode || !node.host || !e.evidence?.file) return
    let text: string
    try {
      text = readFileSync(path.join(scanPath, e.evidence.file), 'utf8')
    } catch {
      return
    }
    const misread = misreadAs(text, node.host)
    if (misread.length === 0) return
    // Its history goes only to the database that same string names now, when that is declared this pass.
    const named = [...new Set(misread.flatMap((r) => (r.now ? [databaseIdentity(node.engine, r.now).id] : [])))]
    stale.set(target, named.length === 1 && now.has(named[0]!) ? named[0]! : '')
  })
  for (const [id, onto] of stale) {
    const into = onto && graph.hasNode(onto) ? onto : undefined
    if (into) {
      for (const edgeId of [...graph.edges(id)]) {
        const e = graph.getEdgeAttributes(edgeId) as GraphEdge
        if (e.provenance === Provenance.EXTRACTED) continue
        const source = graph.source(edgeId) === id ? into : graph.source(edgeId)
        const target = graph.target(edgeId) === id ? into : graph.target(edgeId)
        const key = edgeId.split(id).join(into)
        if (graph.hasEdge(key)) {
          const there = graph.getEdgeAttributes(key) as GraphEdge & { callCount?: number; signal?: { spanCount?: number; errorCount?: number } }
          const here = e as GraphEdge & { callCount?: number; signal?: { spanCount?: number; errorCount?: number } }
          const merged = { ...there } as typeof there
          if (there.callCount !== undefined || here.callCount !== undefined) merged.callCount = (there.callCount ?? 0) + (here.callCount ?? 0)
          if (there.signal && here.signal) merged.signal = { ...there.signal, spanCount: (there.signal.spanCount ?? 0) + (here.signal.spanCount ?? 0), errorCount: (there.signal.errorCount ?? 0) + (here.signal.errorCount ?? 0) }
          if (here.lastObserved && (!there.lastObserved || here.lastObserved > there.lastObserved)) merged.lastObserved = here.lastObserved
          graph.replaceEdgeAttributes(key, merged)
        } else {
          graph.addEdgeWithKey(key, source, target, { ...e, id: key, source, target })
        }
      }
    }
    graph.dropNode(id)
  }
}

export function toDatabaseNode(config: DbConfig): DatabaseNode {
  const { id, engine } = databaseIdentity(config.engine, config.host)
  return {
    id,
    type: NodeType.DatabaseNode,
    name: config.database || config.host,
    engine,
    engineVersion: config.engineVersion,
    compatibleDrivers: compatibleDriversFor(config.engine),
    host: config.host,
    port: config.port,
  }
}

export function attachIncompatibilities(
  service: DiscoveredService,
  configs: DbConfig[],
): void {
  const deps = { ...(service.pkg.dependencies ?? {}), ...(service.pkg.devDependencies ?? {}) }
  const incompatibilities: NonNullable<ServiceNode['incompatibilities']> = []
  const seen = new Set<string>()

  // 1. driver-engine — original behaviour. Per (db config, configured driver
  // pair) check that the declared driver version meets the engine threshold.
  for (const config of configs) {
    for (const pair of compatPairs()) {
      if (pair.engine !== config.engine) continue
      const declaredVersion = cleanVersion(deps[pair.driver])
      if (!declaredVersion) continue
      const result = checkCompatibility(
        pair.driver,
        declaredVersion,
        config.engine,
        config.engineVersion,
      )
      if (!result.compatible && result.reason) {
        const key = `driver-engine|${pair.driver}@${declaredVersion}|${config.engine}@${config.engineVersion}`
        if (seen.has(key)) continue
        seen.add(key)
        incompatibilities.push({
          kind: 'driver-engine',
          driver: pair.driver,
          driverVersion: declaredVersion,
          engine: config.engine,
          engineVersion: config.engineVersion,
          reason: result.reason,
        })
      }
    }
  }

  // 2. node-engine — service's `engines.node` vs each declared dep that has a
  // matrix-recorded minimum.
  const serviceNodeEngine = service.node.nodeEngine ?? service.pkg.engines?.node
  for (const constraint of nodeEngineConstraints()) {
    const declared = cleanVersion(deps[constraint.package])
    if (!declared) continue
    const result = checkNodeEngineConstraint(constraint, declared, serviceNodeEngine)
    if (!result.compatible && result.reason) {
      const key = `node-engine|${constraint.package}@${declared}|${serviceNodeEngine ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      incompatibilities.push({
        kind: 'node-engine',
        package: constraint.package,
        packageVersion: declared,
        requiredNodeVersion: result.requiredNodeVersion ?? constraint.minNodeVersion,
        ...(serviceNodeEngine ? { declaredNodeEngine: serviceNodeEngine } : {}),
        reason: result.reason,
      })
    }
  }

  // 3. package-conflict — pair like react-query 5+ requiring react 18+.
  for (const conflict of packageConflicts()) {
    const declared = cleanVersion(deps[conflict.package])
    if (!declared) continue
    const requiredVersion = cleanVersion(deps[conflict.requires.name])
    const result = checkPackageConflict(conflict, declared, requiredVersion)
    if (!result.compatible && result.reason) {
      const key = `package-conflict|${conflict.package}@${declared}|${conflict.requires.name}@${requiredVersion ?? 'missing'}`
      if (seen.has(key)) continue
      seen.add(key)
      incompatibilities.push({
        kind: 'package-conflict',
        package: conflict.package,
        packageVersion: declared,
        requires: conflict.requires,
        ...(requiredVersion ? { foundVersion: requiredVersion } : {}),
        reason: result.reason,
      })
    }
  }

  // 4. deprecated-api — flag presence of a known-deprecated package.
  for (const rule of deprecatedApis()) {
    const declared = cleanVersion(deps[rule.package])
    if (declared === undefined) continue
    const result = checkDeprecatedApi(rule, declared)
    if (!result.compatible && result.reason) {
      const key = `deprecated-api|${rule.package}@${declared}`
      if (seen.has(key)) continue
      seen.add(key)
      incompatibilities.push({
        kind: 'deprecated-api',
        package: rule.package,
        packageVersion: declared,
        reason: result.reason,
      })
    }
  }

  if (incompatibilities.length > 0) service.node.incompatibilities = incompatibilities
}

// Phase 2 — for each service, run every parser and merge their DbConfigs by
// (engine, host), the DatabaseNode key (ADR-276). Each unique pair produces one
// DatabaseNode + CONNECTS_TO edge from the service. The parser registry decides priority on tie; the demo's
// db-config.yaml stays first so its `engineVersion: 15` continues to win.
export async function addDatabasesAndCompat(
  graph: NeatGraph,
  services: DiscoveredService[],
  scanPath: string,
): Promise<{ nodesAdded: number; edgesAdded: number }> {
  let nodesAdded = 0
  let edgesAdded = 0

  for (const service of services) {
    const merged = new Map<string, DbConfig>()
    // Every file that declared each (engine, host), first one first. The first
    // config's attributes win the node; each declaring file gets its own
    // CONNECTS_TO, so a Prisma schema that names the same database as `.env`
    // still owns an edge to it (ingest finds the Prisma datasource that way, #2271).
    const declaring = new Map<string, DbConfig[]>()
    for (const parser of DB_PARSERS) {
      let configs: DbConfig[]
      try {
        configs = await parser.parse(service.dir)
      } catch (err) {
        console.warn(
          `[neat] ${parser.name} parser failed on ${service.node.name}: ${(err as Error).message}`,
        )
        continue
      }
      for (const config of configs) {
        // Only a plain host name or address names a database (identity/host.ts).
        const host = plainHost(config.host)
        if (!host) continue
        config.host = host
        const key = `${canonicalEngine(config.engine)}\0${config.host}`
        if (!merged.has(key)) merged.set(key, config)
        const sources = declaring.get(key) ?? []
        if (!sources.some((c) => c.sourceFile === config.sourceFile)) sources.push(config)
        declaring.set(key, sources)
      }
    }

    const allConfigs = [...merged.values()]
    for (const [key, config] of merged) {
      const dbNode = toDatabaseNode(config)
      declared(graph, 'node', dbNode.id)
      if (!graph.hasNode(dbNode.id)) {
        graph.addNode(dbNode.id, { ...dbNode, discoveredVia: 'static' })
        nodesAdded++
      } else {
        // OTel ingest may have auto-created a minimal node at this id. Merge
        // per ADR-033: static fields override OTel-derived fields, discoveredVia
        // flips to 'merged' when both layers contributed.
        const existing = graph.getNodeAttributes(dbNode.id) as DatabaseNode
        const mergedDiscoveredVia: 'static' | 'otel' | 'merged' =
          existing.discoveredVia === 'otel' ? 'merged' : 'static'
        graph.replaceNodeAttributes(dbNode.id, {
          ...existing,
          ...dbNode,
          discoveredVia: mergedDiscoveredVia,
        })
      }
      for (const source of declaring.get(key) ?? [config]) {
        // file-awareness §1: the connection is declared in a config file; that
        // file is the relationship origin. ensureFileNode creates the FileNode +
        // CONTAINS edge so the CONNECTS_TO lands file-grained, not service-level.
        const relConfigFile = toPosix(path.relative(service.dir, source.sourceFile))
        const { fileNodeId, nodesAdded: fn, edgesAdded: fe } = ensureFileNode(
          graph,
          service.pkg.name,
          service.node.id,
          relConfigFile,
        )
        nodesAdded += fn
        edgesAdded += fe
        const evidenceFile = toPosix(path.relative(scanPath, source.sourceFile))
        const edge: GraphEdge = {
          id: makeEdgeId(fileNodeId, dbNode.id, EdgeType.CONNECTS_TO),
          source: fileNodeId,
          target: dbNode.id,
          type: EdgeType.CONNECTS_TO,
          provenance: Provenance.EXTRACTED,
          confidence: confidenceForExtracted('structural'),
          // Carry how the host was recovered (ADR-213) so the divergence ranker
          // can tell a real declared store from a hardcoded fault-injection /
          // flag-gated probe. Only set when the parser distinguished the two.
          evidence: source.hostSource
            ? { file: evidenceFile, hostSource: source.hostSource }
            : { file: evidenceFile },
        }
        declared(graph, 'edge', edge.id)
        if (!graph.hasEdge(edge.id)) {
          graph.addEdgeWithKey(edge.id, edge.source, edge.target, edge)
          edgesAdded++
        }
      }
    }

    // A database an older NEAT named after a piece of a password with no `@` left in it
    // (`postgres://user:p@ss/x@db/app` read as host `ss`), which this pass no longer declares.
    retireCredentialFragments(liveGraphOf(graph), service.pkg.name, [...merged.values()].map((c) => toDatabaseNode(c)), scanPath)

    // Service-level declared DB target. When a service declares exactly one DB
    // connection in config — a `postgres://…` string in .env, a db-config.yaml,
    // a prisma/drizzle/knex datasource — record where it's pointed on the
    // ServiceNode as `dbConnectionTarget` (host[:port]) and link the service to
    // the config that declared it with an EXTRACTED CONFIGURED_BY edge. This is
    // the service-grained declared intent the host-mismatch divergence compares
    // against the service-grained OBSERVED CONNECTS_TO (file-awareness §7 —
    // compare at the shared grain; a DB OTel span carries no call site, so the
    // comparison is service-level). Without this, `declaredHostFor` reads an
    // unpopulated field and host-mismatch never fires.
    //
    // We hold to a *single* declared target: with two or more distinct hosts
    // the single-target model is ambiguous and would flag every observed host
    // but one as a false mismatch, so we decline rather than guess.
    if (allConfigs.length === 1) {
      const primary = allConfigs[0]!
      service.node.dbConnectionTarget = primary.port
        ? `${primary.host}:${primary.port}`
        : primary.host

      // Link to the config file that declared the connection. Mirror configs.ts's
      // ConfigNode id (Phase 3 runs after this and is idempotent on the node);
      // the CONFIGURED_BY edge is service-grained here, matching the grain of
      // the declared target it backs.
      const relPath = toPosix(path.relative(scanPath, primary.sourceFile))
      const cfgId = configId(relPath)
      declared(graph, 'node', cfgId)
      if (!graph.hasNode(cfgId)) {
        const cfgNode: ConfigNode = {
          id: cfgId,
          type: NodeType.ConfigNode,
          name: path.basename(primary.sourceFile),
          path: relPath,
          fileType: isConfigFile(path.basename(primary.sourceFile)).fileType || 'config',
        }
        graph.addNode(cfgId, cfgNode)
        nodesAdded++
      }
      const cfgEdge: GraphEdge = {
        id: makeEdgeId(service.node.id, cfgId, EdgeType.CONFIGURED_BY),
        source: service.node.id,
        target: cfgId,
        type: EdgeType.CONFIGURED_BY,
        provenance: Provenance.EXTRACTED,
        confidence: confidenceForExtracted('structural'),
        evidence: { file: toPosix(relPath) },
      }
      declared(graph, 'edge', cfgEdge.id)
      if (!graph.hasEdge(cfgEdge.id)) {
        graph.addEdgeWithKey(cfgEdge.id, cfgEdge.source, cfgEdge.target, cfgEdge)
        edgesAdded++
      }
    }

    // Run all kinds of incompat checks even for services with no db connection
    // — node-engine / package-conflict / deprecated-api don't depend on db.
    attachIncompatibilities(service, allConfigs)
    if (graph.hasNode(service.node.id)) {
      // Merge with whatever's on the node already (aliases from γ #75 land
      // before this phase), so the writeback doesn't drop fields populated by
      // earlier passes.
      const current = graph.getNodeAttributes(service.node.id) as ServiceNode
      const updated: ServiceNode = {
        ...current,
        ...(service.node as ServiceNode),
        ...(current.aliases ? { aliases: current.aliases } : {}),
      }
      // attachIncompatibilities only sets the field when there's something to
      // flag. On a re-extract (`neat watch`, `POST /graph/scan`), a stale
      // entry on `current` would otherwise survive the spread and leave the
      // graph reporting a problem the new manifest no longer has.
      if (!service.node.incompatibilities || service.node.incompatibilities.length === 0) {
        delete (updated as { incompatibilities?: unknown }).incompatibilities
      }
      // Same stale-survivor guard for the declared DB target: if this pass found
      // no single declared connection, a value left on `current` from a prior
      // extract would otherwise survive the spread.
      if (!service.node.dbConnectionTarget) {
        delete (updated as { dbConnectionTarget?: unknown }).dbConnectionTarget
      }
      graph.replaceNodeAttributes(service.node.id, updated as unknown as GraphNode)
    }
  }

  return { nodesAdded, edgesAdded }
}
