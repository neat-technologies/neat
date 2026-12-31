// Static-extraction pipeline. Phase order is load-bearing:
//   services → aliases → databases (+ compat) → configs → routes → grpc → calls → infra → frontier promotion.
//   OpenAPI spec discovery (ADR-297) rides along after grpc and writes nothing to the graph.
//   Routes precede calls so the cross-service matcher (ADR-119) sees the full
//   RouteNode table when it resolves client call sites to server routes. gRPC
//   `.proto` extraction (ADR-123) mints the method nodes an OBSERVED span fuses onto.
//
// Contract anchors (see /docs/contracts.md):
//   * Rule 1 — Every emitted edge carries Provenance.EXTRACTED from @neat.is/types.
//   * Rule 2 — EXTRACTED edges use the plain `${type}:src->tgt` id pattern.
//     Never write under the OBSERVED id pattern; that's ingest.ts's territory.
//   * Rule 5 — Nodes/edges constructed against schemas in @neat.is/types; no
//     local interface redefinitions in this tree.
//   * Rule 8 — No demo-name hardcoding. Driver names come from package.json
//     dependencies; engine names from compat.json via compatPairs().
//   * Rule 14 — ConfigNodes record file existence only; never the contents.
import type { NeatGraph } from '../graph.js'
import { DEFAULT_PROJECT } from '../graph.js'
import { graduateProposalsToExtracted, promoteFrontierNodes } from '../ingest.js'
import { ensureCompatLoaded } from '../compat.js'
import { countGraphDrops, type DropCounter } from './drop-count.js'
import { emitNeatEvent } from '../events.js'
import { addServiceNodes, discoverServices } from './services.js'
import { addServiceAliases } from './aliases.js'
import { withSharedManifests } from './k8s-manifests.js'
import { addFiles } from './files.js'
import { addSymbols } from './symbols.js'
import { addSymbolEdges } from './symbol-edges.js'
import { addGoSymbolEdges } from './go-symbol-edges.js'
import { addJavaSymbolEdges } from './java-symbol-edges.js'
import { addCsharpSymbolEdges } from './csharp-symbol-edges.js'
import { addImports } from './imports.js'
import { addServerActions } from './actions.js'
import { addScreens } from './screens.js'
import { addDatabasesAndCompat } from './databases/index.js'
import { addConfigNodes } from './configs.js'
import { addFlagStores } from './flags.js'
import { addRoutes } from './routes.js'
import { addJavaRoutes } from './java-routes.js'
import { addTornadoRoutes } from './tornado-routes.js'
import { addCsharpRoutes } from './csharp-routes.js'
import { addGatewayRoutes } from './java-gateway.js'
import { addGrpcMethods } from './proto.js'
import { discoverOpenApiSpecs } from './openapi.js'
import { addN8nWorkflowSteps, addN8nWorkflows } from './n8n/index.js'
import { addCallEdges } from './calls/index.js'
import { addJavaCallEdges } from './java-calls.js'
import { addCsharpCallEdges } from './csharp-calls.js'
import { addTableEdges } from './table-edges.js'
import { addInfra } from './infra/index.js'
import { addDockerfileRuntimes } from './infra/dockerfile.js'
import { addZodShapes } from './zod-shapes.js'
import { addFirestoreRules } from './firestore-rules.js'
import { addDependencies } from './dependencies/index.js'
import { addDependencyImports } from './dependencies/imports-to-deps.js'
import {
  drainExtractionErrors,
  refusedFilesOf,
  writeExtractionErrors,
  writeExtractionHealth,
  extractionHealthPathFor,
  drainDroppedExtracted,
  drainSkippedFiles,
  drainUnresolvedRoutePrefixes,
  type SkippedSourceFile,
  type UnresolvedRoutePrefixNote,
  isRejectedLogEnabled,
  writeRejectedExtracted,
  type ExtractionError,
  type DroppedExtractedEdge,
} from './errors.js'
import path from 'node:path'
import type { PackageCoverage } from './dependencies/coverage.js'
import { retireExtractedEdgesByMissingFile } from './retire.js'
import { setExtractionSource } from './calls/shared.js'
import { declaringGraph } from './declare.js'
import {
  beginSourceExtraction,
  finishSourceExtraction,
  invalidateSourceBaseline,
  type SourceCommit,
} from './source-baseline.js'
import { noteRefusedFiles } from './scan-guard.js'
import { clearIgnoreCache } from './gitignore.js'

export interface ExtractResult {
  nodesAdded: number
  edgesAdded: number
  frontiersPromoted: number
  // ADR-065 — per-file extraction failures collected during the pass.
  // `extractionErrors` is the count; `errorEntries` is the drained list,
  // available for callers that want to surface per-file context. Both are
  // present on every pass (zero is observable as a positive signal).
  extractionErrors: number
  errorEntries: ExtractionError[]
  // The files among them that were past a limit in safe-parse.ts, relative to the scan. What they
  // declare is missing from the graph, so a check over it can't pass (no-regression-gate.md §3).
  refusedFiles: string[]
  // What each service's manifest declares and whether its lockfile resolves it (dependency-inventory.md §3),
  // for a check that has to know which packages a change uses.
  packageCoverage: PackageCoverage[]
  // #140 — count of EXTRACTED edges retired this pass because their
  // evidence.file no longer exists on disk. Zero on a clean pass; non-zero
  // means the snapshot was carrying ghosts from deleted source.
  ghostsRetired: number
  // #1258 — files read but deliberately not parsed (minified machine output).
  // Their FileNodes stand; nothing was extracted from them. Counted so the skip
  // is visible rather than silent.
  skippedFiles: number
  skippedEntries: SkippedSourceFile[]
  // ADR-066 — count of EXTRACTED candidates dropped at emit time because
  // their graded confidence fell below NEAT_EXTRACTED_PRECISION_FLOOR.
  // Always reported (zero is observable). Detail entries surface in
  // `droppedEntries` and route to rejected.ndjson when
  // NEAT_EXTRACTED_REJECTED_LOG=1.
  extractedDropped: number
  droppedEntries: DroppedExtractedEdge[]
  // #2270: FastAPI / Flask mount prefixes left unresolved this pass, each with
  // its reason. The routes under them keep the per-file prefix.
  unresolvedRoutePrefixes: UnresolvedRoutePrefixNote[]
}

export interface ExtractOptions {
  // Actual resolved Git HEAD of the hosted clone this pass reads. Evidence
  // only when its repository is this pass's `source`. Never inferred from a
  // branch name or restored from a snapshot.
  sourceCommit?: SourceCommit
  // Post-extract policy trigger (ADR-043). Awaited after frontier promotion
  // so policies see the final post-pass graph state. Daemons wire this to
  // evaluateAllPolicies + PolicyViolationsLog.append.
  onPolicyTrigger?: (graph: NeatGraph) => Promise<void> | void
  // Project tag for the extraction-complete event (ADR-051). Defaults to
  // DEFAULT_PROJECT when omitted.
  project?: string
  // ADR-065 — when set, drained extraction errors are appended to this
  // path as ndjson with `source: 'extract'`. Daemons / `neat init` /
  // `neat watch` wire this to `<projectDir>/neat-out/errors.ndjson`. When
  // omitted, errors are still drained and returned in the result, just
  // not persisted.
  errorsPath?: string
  // The pass reads the repository's default branch, the branch production deploys
  // from: the hosted bound-repo sync (connectors/hosted-repos.ts), which clones
  // `defaultBranch`. Only such a pass graduates a Sniper or Recon proposal to
  // EXTRACTED (ADR-310): a PR branch, a ref view or a local working tree never does.
  defaultBranch?: boolean
  // What this pass is extracting FROM (ADR-233) — a token that outlives the
  // directory being read: `owner/name` for a bound repo on a hosted daemon, the
  // project name locally. The retire sweep uses it to stay inside its own
  // source, so a project with two bound repos stops having each pass retire the
  // other's files (#1294) and a boot pass over a source-less root stops
  // retiring the restored layer (#1291).
  //
  // Omitted means no source is named, and every sweep behaves exactly as it did
  // before — which is what keeps a single-source local daemon unchanged.
  source?: string
  // Emit the `extraction-complete` event (ADR-051). Default true. A pass into a
  // scratch graph that belongs to no project (pr-verdict.ts) turns it off, so
  // subscribers don't see a completed extraction for a project that didn't have one.
  announce?: boolean
  // What the pass extracts. 'full' (the default) runs every phase. 'security'
  // runs only what the security engine reads (security-card.md): services, files,
  // symbols, imports, symbol edges, dependencies, dependency imports and n8n workflow
  // steps. It skips routes, call edges, data axes, configs, infra and the rest, which a security
  // scan never consults and which are most of a large repo's parsing (#1822).
  scope?: 'full' | 'security'
}

// Extraction passes run one at a time, process-wide. A pass's working state is
// module-level, not per call: the error, dropped-edge and skipped-file sinks it
// drains, and the source it stamps on every FileNode it mints (ADR-233). Two
// passes interleaving would drain each other's errors into the wrong project's
// log and stamp one pass's FileNodes with the other's source — or with none,
// which puts them outside every sourced retire sweep for good. A hosted daemon
// runs passes from more than one place (boot, repo-sync, the PR verdict), so
// overlap is real, not theoretical. The cost is that passes queue.
let passQueue: Promise<unknown> = Promise.resolve()

export function extractFromDirectory(
  graph: NeatGraph,
  scanPath: string,
  opts: ExtractOptions = {},
): Promise<ExtractResult> {
  // Old evidence stops counting the moment another pass is asked for. The pass
  // itself begins only when its turn comes: one waiting in the queue overlaps
  // nothing, so it must not leave the running pass's successor conflicted (#1331).
  invalidateSourceBaseline(graph, opts.source, 'syncing')
  const pass = passQueue.then(async () => {
    const sourceGeneration = beginSourceExtraction(graph, opts.source, opts.sourceCommit)
    let result: ExtractResult | undefined
    clearIgnoreCache()
    try {
      result = await runExtractionPass(graph, scanPath, opts)
      return result
    } finally {
      clearIgnoreCache()
      finishSourceExtraction(graph, sourceGeneration, opts.source, opts.sourceCommit,
        result ?? { extractionErrors: 1, skippedFiles: 0 })
    }
  })
  passQueue = pass.catch(() => {})
  return pass
}

// What a skipped phase contributes to the pass's counts.
const SKIPPED = { nodesAdded: 0, edgesAdded: 0 } as const

async function runExtractionPass(
  liveGraph: NeatGraph,
  scanPath: string,
  opts: ExtractOptions,
): Promise<ExtractResult> {
  // What this pass removes, for extraction-complete. Counted on the live graph,
  // where every write lands, and always detached, even when the pass throws.
  const drops = countGraphDrops(liveGraph)
  try {
    return await withSharedManifests(() => runCountedExtractionPass(liveGraph, scanPath, opts, drops))
  } finally {
    drops.stop()
  }
}

async function runCountedExtractionPass(
  liveGraph: NeatGraph,
  scanPath: string,
  opts: ExtractOptions,
  drops: DropCounter,
): Promise<ExtractResult> {
  // Every producer writes through the pass's declaring handle, so whatever it
  // declares is stamped with this pass's source before the sweep reads it
  // (#1698 slice zero, #1729). Concurrent ingest writes the live graph directly.
  const declaring = declaringGraph(liveGraph, opts.source)
  const graph = declaring.graph
  await ensureCompatLoaded()
  // Clear any stale entries from a prior pass (the producer-side sink is
  // process-local). Per ADR-065, every pass collects its own errors; we drain
  // again at the end to capture this pass's failures.
  drainExtractionErrors()
  drainSkippedFiles()
  drainUnresolvedRoutePrefixes()
  // Pass-scoped, like the error and skipped-file sinks above: every FileNode
  // this pass mints is stamped with it, and it is cleared before returning so a
  // later pass that names no source can't inherit this one's (ADR-233).
  setExtractionSource(opts.source)

  // A security-scoped pass skips the phases the security engine never reads (#1822).
  const securityOnly = opts.scope === 'security'
  const services = await discoverServices(scanPath)

  const phase1Nodes = addServiceNodes(graph, services)
  await addServiceAliases(graph, scanPath, services)
  const fileEnum = await addFiles(graph, services)
  // Symbol nodes under files (ADR-158). Runs after addFiles so the FileNodes it
  // hangs symbols off already exist; before calls so a future Phase-2 symbol→
  // symbol CALLS producer has the symbol inventory to resolve against.
  const symbolEnum = await addSymbols(graph, services)
  const importGraph = await addImports(graph, services, scanPath)
  // Static symbol edges (ADR-158 §3). Runs after addSymbols (the inventory it
  // resolves targets against) and after addImports (so the import graph is in
  // place). Confident heritage + call edges only, symbol→symbol, never guessed.
  const symbolEdges = await addSymbolEdges(graph, services)
  // Go symbol→symbol CALLS (ADR-158 §3, the Go rung symbol-edges.ts names as a
  // follow-on). A separate producer because Go's AST node types and its absent
  // ES-import resolver don't ride the JS/TS walker; same precision discipline,
  // same-file resolution only. Runs after addSymbols (the inventory it resolves against).
  const goSymbolEdges = await addGoSymbolEdges(graph, services)
  // Java symbol→symbol CALLS, the same rung for Java: same-file, unambiguous only.
  const javaSymbolEdges = await addJavaSymbolEdges(graph, services)
  // C# symbol→symbol CALLS, the same rung for C#: same-file plus typed-receiver and
  // interface→single-implementor resolution, unambiguous only.
  const csharpSymbolEdges = await addCsharpSymbolEdges(graph, services)
  // Next.js Server Actions (ADR-168). Runs after addImports so its client-stitch
  // can resolve an imported action binding through the same import graph. Mints a
  // ServerActionNode per exported `"use server"` function (owned by its file via
  // CONTAINS) and a `file ──CALLS──▶ action` edge on any client reference. Gated
  // on the `next` dependency; a no-op for every other service.
  const actionPhase = securityOnly ? SKIPPED : await addServerActions(graph, services)
  // A mobile app's screens, onto the FileNodes that hold them (neat#2337).
  if (!securityOnly) await addScreens(graph, services)
  const phase2 = securityOnly ? SKIPPED : await addDatabasesAndCompat(graph, services, scanPath)
  const phase3 = securityOnly ? SKIPPED : await addConfigNodes(graph, services, scanPath)
  // Flag grain (ADR-242): the committed flag definitions and the code that reads
  // each key, onto one flag-store node per provider.
  const flagPhase = securityOnly ? SKIPPED : await addFlagStores(graph, services, scanPath)
  // Route extraction (ADR-119) runs before calls so the RouteNodes exist when
  // addCallEdges' cross-service matcher (route-match.ts) looks them up.
  const routePhase = securityOnly ? SKIPPED : await addRoutes(graph, services)
  // Spring MVC routes (Java), the same RouteNode shape from annotations; before
  // calls for the same reason.
  const javaRoutePhase = securityOnly ? SKIPPED : await addJavaRoutes(graph, services)
  // Tornado's literal handler table (Python), same RouteNode shape.
  const tornadoRoutePhase = securityOnly ? SKIPPED : await addTornadoRoutes(graph, services)
  // ASP.NET Core routes (C#), same RouteNode shape from controller attributes and
  // minimal-API Map calls.
  const csharpRoutePhase = securityOnly ? SKIPPED : await addCsharpRoutes(graph, services)
  // Spring Cloud Gateway's routing table (config as a source): gateway routes and
  // the config file's CALLS to each routed service.
  const gatewayPhase = securityOnly ? SKIPPED : await addGatewayRoutes(graph, services)
  // gRPC `.proto` service/method extraction (ADR-123). Independent of the call
  // phase — it reads the proto contract surface, not JS/TS call sites — and mints
  // the same method nodes an OBSERVED gRPC span lands on, so declared and observed
  // methods fuse.
  // n8n workflow exports (ADR-293): workflows, their steps and the CALLS between
  // them. After routes and before calls, so later pieces' webhook routes exist
  // when the cross-service matcher runs. A security pass reads the workflows and their
  // steps only, since an n8n advisory's card names the steps that use its node
  // (security-card.md §2f).
  const n8nPhase = await (securityOnly ? addN8nWorkflowSteps : addN8nWorkflows)(graph, services, scanPath)
  const grpcPhase = securityOnly ? SKIPPED : await addGrpcMethods(graph, services, scanPath)
  // OpenAPI spec discovery (ADR-297): the repo's 3.0 and 3.1 specs, read as data
  // into the project's policy-source state, keyed on the live graph and this
  // pass's source. It writes nothing to the graph, so its order is not
  // load-bearing; a security pass leaves the state as it was.
  if (!securityOnly) await discoverOpenApiSpecs(liveGraph, services, scanPath, { source: opts.source })
  const phase4 = securityOnly ? SKIPPED : await addCallEdges(graph, services)
  // Java RestTemplate / WebClient calls, after routes so a call can land on the
  // RouteNode it names.
  const javaCallPhase = securityOnly ? SKIPPED : await addJavaCallEdges(graph, services)
  // C# HttpClient outbound calls, same file→service / file→route CALLS shape.
  const csharpCallPhase = securityOnly ? SKIPPED : await addCsharpCallEdges(graph, services)
  // Foreign-key table→table edges (ADR-161). Runs after addCallEdges so the
  // column/table read has already minted both endpoints' `infra:sql-table:<name>`
  // InfraNodes; it mints the `child ──REFERENCES──▶ parent` edges the data-axis
  // traversal walks. The data-axis sibling of symbol-edges (ADR-158 §3).
  const tableEdges = securityOnly ? SKIPPED : await addTableEdges(graph, services)
  // A security pass still reads each service's Dockerfile, one file per service: its
  // image is the service's target OS, which an OS-limited advisory is graded against
  // (security-card.md §2e).
  const phase5 = securityOnly ? await addDockerfileRuntimes(graph, services, scanPath) : await addInfra(graph, scanPath, services)
  // Zod declared shapes (ADR-170). A standalone, self-contained phase (it reads
  // its own files, gated per service on the `zod` dep) minting an
  // `infra:zod-schema:<name>` InfraNode + EXTRACTED columns per top-level
  // `z.object` / `z.enum` literal. Independent of the other phases — it neither
  // reads nor mutates their nodes — so order is not load-bearing; it runs here,
  // after infra, before the ghost-retire sweep so its file-relative edges are
  // dropped like any other producer's when their source disappears.
  const zodPhase = securityOnly ? SKIPPED : await addZodShapes(graph, services)
  // Dependency inventory (ADR-274): each service's lockfile becomes DependencyNodes
  // and service→dep DEPENDS_ON edges. Self-contained: it reads only lockfiles and
  // manifests, and every first-party query skips the layer it builds.
  const depPhase = await addDependencies(graph, services, scanPath)
  // First-party imports of those packages (dependency-inventory.md §4): file→dep
  // IMPORTS edges, matched against the DependencyNodes addDependencies just minted.
  const depImportPhase = await addDependencyImports(graph, services, scanPath)
  // firestore.rules guard sets (ADR-169). A standalone phase — not a calls
  // producer — that reads each service's checked-in `firestore.rules` and folds
  // `guardedFields` onto the `firestore-collection` InfraNodes the F1 recognizer
  // (ADR-167) mints in the calls phase, so it must run after addCallEdges. It
  // adds no nodes or edges (it only enriches existing nodes), and is inert until
  // firestore-collection nodes exist.
  const firestoreRulesPhase = securityOnly ? SKIPPED : await addFirestoreRules(graph, services)
  // #140 — drop EXTRACTED edges whose evidence.file no longer exists on disk.
  // Catches the deleted-file ghost case for the full-pass entry point
  // (init / daemon bootstrap). The edited-file case is handled per-mtime by
  // watch.ts's `retireEdgesByFile`. Service dirs are passed alongside scanPath
  // because CALLS-family producers store service-dir-relative paths while
  // configs / databases / infra store scanPath-relative.
  //
  // A pass that found no source retires nothing (#1291). The sweep reads a
  // file's absence under this scan root as the file being gone, which only
  // holds when the root is where the graph's source lives. A root with no
  // service in it — a hosted tenant's data directory before its repos are
  // synced, a checkout that isn't mounted yet — says nothing about the files a
  // loaded snapshot describes, and sweeping against it would empty the graph's
  // whole EXTRACTED layer.
  declaring.finish()
  // A scan root that owns n8n workflows (no manifest anywhere) has source too.
  const ghostsRetired =
    services.length === 0 && !n8nPhase.rootOwned
      ? 0
      : retireExtractedEdgesByMissingFile(
          liveGraph,
          scanPath,
          services.map((s) => s.dir),
          opts.source,
        )
  const frontiersPromoted = promoteFrontierNodes(liveGraph)
  // A Sniper or Recon proposal whose EXTRACTED twin this pass wrote has graduated:
  // the change it proposed is in the code now (ADR-310).
  if (opts.defaultBranch) graduateProposalsToExtracted(liveGraph)

  // Post-extract policy trigger (ADR-043). Fires after frontier promotion so
  // policies see the post-pass graph (including any FRONTIER → OBSERVED edge
  // upgrades that just landed).
  if (opts.onPolicyTrigger) await opts.onPolicyTrigger(liveGraph)

  // ADR-065 — drain the per-file extraction errors collected during the pass.
  // If a sidecar path was supplied, append the entries; otherwise return them
  // for the caller to surface.
  const errorEntries = drainExtractionErrors()
  const refusedFiles = refusedFilesOf(errorEntries, scanPath)
  noteRefusedFiles(refusedFiles)
  const routePrefixGaps = drainUnresolvedRoutePrefixes()
  if (opts.errorsPath && errorEntries.length > 0) {
    try {
      await writeExtractionErrors(errorEntries, opts.errorsPath)
    } catch (err) {
      console.warn(
        `[neat] failed to write extraction errors to ${opts.errorsPath}: ${(err as Error).message}`,
      )
    }
  }
  // #883 — overwrite the coverage sidecar every pass (even zero, to clear a
  // prior gap) so a daemon can put this pass's skipped-file count on /health.
  // errors.ndjson is append-only and can't answer "is the current graph
  // complete?"; this can. Best-effort — a failed write never fails extraction.
  if (opts.errorsPath) {
    try {
      await writeExtractionHealth(
        errorEntries,
        extractionHealthPathFor(opts.errorsPath),
        undefined,
        routePrefixGaps,
      )
    } catch (err) {
      console.warn(
        `[neat] failed to write extraction health sidecar: ${(err as Error).message}`,
      )
    }
  }

  // ADR-066 — drain the precision-floor drops. Always returned; only
  // persisted when NEAT_EXTRACTED_REJECTED_LOG=1 (opt-in to keep the
  // default sidecar surface quiet).
  const droppedEntries = drainDroppedExtracted()
  const skippedEntries = drainSkippedFiles()
  if (
    isRejectedLogEnabled() &&
    opts.errorsPath &&
    droppedEntries.length > 0
  ) {
    // rejected.ndjson lives alongside errors.ndjson under neat-out/. Derive
    // from errorsPath rather than re-plumbing a new option.
    const rejectedPath = path.join(path.dirname(opts.errorsPath), 'rejected.ndjson')
    try {
      await writeRejectedExtracted(droppedEntries, rejectedPath)
    } catch (err) {
      console.warn(
        `[neat] failed to write rejected extracted edges to ${rejectedPath}: ${(err as Error).message}`,
      )
    }
  }

  // Every producer and the sweep have run; nothing below mints a FileNode. A
  // pass always sets this on entry, so a leak could never reach the next one —
  // clearing it just keeps the module's state honest between passes (ADR-233).
  setExtractionSource(undefined)

  const result: ExtractResult = {
    nodesAdded:
      phase1Nodes +
      fileEnum.nodesAdded +
      symbolEnum.nodesAdded +
      importGraph.nodesAdded +
      symbolEdges.nodesAdded +
      goSymbolEdges.nodesAdded +
      javaSymbolEdges.nodesAdded +
      csharpSymbolEdges.nodesAdded +
      actionPhase.nodesAdded +
      phase2.nodesAdded +
      phase3.nodesAdded +
      flagPhase.nodesAdded +
      routePhase.nodesAdded +
      javaRoutePhase.nodesAdded +
      tornadoRoutePhase.nodesAdded +
      csharpRoutePhase.nodesAdded +
      gatewayPhase.nodesAdded +
      n8nPhase.nodesAdded +
      grpcPhase.nodesAdded +
      phase4.nodesAdded +
      javaCallPhase.nodesAdded +
      csharpCallPhase.nodesAdded +
      tableEdges.nodesAdded +
      phase5.nodesAdded +
      zodPhase.nodesAdded +
      depPhase.nodesAdded +
      firestoreRulesPhase.nodesAdded,
    edgesAdded:
      fileEnum.edgesAdded +
      symbolEnum.edgesAdded +
      importGraph.edgesAdded +
      symbolEdges.edgesAdded +
      goSymbolEdges.edgesAdded +
      javaSymbolEdges.edgesAdded +
      csharpSymbolEdges.edgesAdded +
      actionPhase.edgesAdded +
      phase2.edgesAdded +
      phase3.edgesAdded +
      flagPhase.edgesAdded +
      routePhase.edgesAdded +
      javaRoutePhase.edgesAdded +
      tornadoRoutePhase.edgesAdded +
      csharpRoutePhase.edgesAdded +
      gatewayPhase.edgesAdded +
      n8nPhase.edgesAdded +
      grpcPhase.edgesAdded +
      phase4.edgesAdded +
      javaCallPhase.edgesAdded +
      csharpCallPhase.edgesAdded +
      tableEdges.edgesAdded +
      phase5.edgesAdded +
      zodPhase.edgesAdded +
      depPhase.edgesAdded +
      depImportPhase.edgesAdded +
      firestoreRulesPhase.edgesAdded,
    frontiersPromoted,
    extractionErrors: errorEntries.length,
    errorEntries,
    refusedFiles,
    packageCoverage: depPhase.coverage,
    ghostsRetired,
    extractedDropped: droppedEntries.length,
    droppedEntries,
    skippedFiles: skippedEntries.length,
    skippedEntries,
    unresolvedRoutePrefixes: routePrefixGaps,
  }

  // extraction-complete (ADR-051). fileCount is the number of services
  // discovered — the closest proxy we have for "how much source did this
  // pass touch" without a per-phase file accountant.
  const removed = drops.stop()
  if (opts.announce !== false) emitNeatEvent({
    type: 'extraction-complete',
    project: opts.project ?? DEFAULT_PROJECT,
    payload: {
      project: opts.project ?? DEFAULT_PROJECT,
      fileCount: services.length,
      nodesAdded: result.nodesAdded,
      edgesAdded: result.edgesAdded,
      nodesRemoved: removed.nodesRemoved,
      edgesRemoved: removed.edgesRemoved,
    },
  })

  return result
}
