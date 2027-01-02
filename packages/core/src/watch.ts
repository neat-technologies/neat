import fs from 'node:fs'
import { daemonLocalToken } from './local-token.js'
import { projectIdentityAtRoot } from './project-resolve.js'
import path from 'node:path'
import chokidar, { type FSWatcher } from 'chokidar'
import type { FastifyInstance } from 'fastify'
import type { NeatGraph } from './graph.js'
import { buildApi } from './api.js'
import { assertBindAuthority, readAuthEnv } from './auth.js'
import { ensureCompatLoaded } from './compat.js'
import { discoverServices, addServiceNodes } from './extract/services.js'
import { isComposeFileName, isContainerFile } from './extract/shared.js'
import { addServiceAliases } from './extract/aliases.js'
import { withSharedManifests } from './extract/k8s-manifests.js'
import { addFiles } from './extract/files.js'
import { addSymbols } from './extract/symbols.js'
import { addImports } from './extract/imports.js'
import { extractFromDirectory } from './extract/index.js'
import { addDependencies, hasN8nVersionEdges } from './extract/dependencies/index.js'
import { addDependencyImports } from './extract/dependencies/imports-to-deps.js'
import { addDatabasesAndCompat } from './extract/databases/index.js'
import { addConfigNodes } from './extract/configs.js'
import { addFlagStores } from './extract/flags.js'
import { SERVICE_FILE_EXTENSIONS } from './extract/shared.js'
import { addRoutes } from './extract/routes.js'
import { addCallEdges } from './extract/calls/index.js'
import { addInfra } from './extract/infra/index.js'
import { retireEdgesByFile } from './extract/retire.js'
import { addN8nWorkflows } from './extract/n8n/index.js'
import { discoverOpenApiSpecs } from './extract/openapi.js'
import { isSpecFileName, mayBeSpecFile } from './openapi.js'
import { discoveredSpecsUnder } from './spec-sources.js'
import { countGraphDrops } from './extract/drop-count.js'
import {
  makeErrorSpanWriter,
  makeSpanHandler,
  promoteFrontierNodes,
  startStalenessLoop,
  dateUnnamedColumns,
} from './ingest.js'
import { reconcileFrontierSurfaces } from './hang-sensor.js'
import { columnNames } from './table-use.js'
import { sessionSaltPath, trimSessionLedger } from './ingest/session-sequence.js'
import { startPolicyTriggers, type PolicyTriggersHandle } from './policy-triggers.js'
import { buildOtelReceiver, listenSteppingOtlp } from './otel.js'
import { startConnectorPolling } from './connectors/registry.js'
import { startK8sSubstratePolling } from './connectors/kubernetes/index.js'
import { startFlagStorePolling } from './flag-stores/index.js'
import { startDependencyCodeLoop } from './dependency-code-loop.js'
import {
  clearDaemonRecord,
  portFromListenAddress,
  resolveNeatVersion,
  writeDaemonRecord,
  type DaemonRecord,
} from './daemon.js'
import { startOtelGrpcReceiver } from './otel-grpc.js'
import { loadGraphFromDisk, startPersistLoop } from './persist.js'
import { buildSearchIndex, searchProviderFromEnv, type SearchIndex } from './search.js'
import { DEFAULT_PROJECT } from './graph.js'
import { Projects, pathsForProject } from './projects.js'
import { attachGraphToEventBus, emitNeatEvent } from './events.js'
import { incidentRetry } from './incident-retry.js'

export type ExtractPhase =
  | 'services'
  | 'aliases'
  | 'files'
  | 'symbols'
  | 'imports'
  | 'databases'
  | 'configs'
  | 'flags'
  | 'routes'
  | 'n8n'
  | 'calls'
  | 'infra'
  | 'dependencies'
  // OpenAPI spec discovery (ADR-297): re-walks for specs into the policy-source
  // state, then the policy loop reloads. Writes nothing to the graph.
  | 'openapi'
  // policy.json changed: no extractor runs, the policy loop reloads.
  | 'policies'

// Phase order mirrors extractFromDirectory (extract/index.ts). Load-bearing
// ordering: symbols runs after files (the FileNodes it hangs SymbolNodes off
// must exist) and before calls; routes runs after configs and before calls, so
// the RouteNode table is populated when addCallEdges' cross-service matcher
// (route-match.ts, ADR-119) resolves client call sites to server routes.
const ALL_PHASES: ExtractPhase[] = [
  'services',
  'aliases',
  'files',
  'symbols',
  'imports',
  'databases',
  'configs',
  'flags',
  'routes',
  'n8n',
  'calls',
  'infra',
  'dependencies',
  'openapi',
  'policies',
]

// Map a changed path to the phases that need re-running. Anything not matched
// here falls back to a full re-extract — better an extra ~50ms of work than a
// missed update because the path didn't fit a regex.
//
// Mapping:
//   package.json / requirements.txt / pyproject.toml → services + aliases + databases
//     (deps drive compat; aliases pull from manifest fields)
//   a manifest or lockfile the dependency inventory reads (package.json and the
//     JS lockfiles, requirements.txt / pyproject.toml / uv.lock / poetry.lock,
//     go.mod / go.sum) → dependencies
//   .env / *.env.* / prisma / knex / ormconfig → databases + configs
//   docker-compose / Dockerfile / *.tf / k8s yaml → infra + aliases
//     (compose labels and Dockerfile labels feed alias discovery)
//   docker-compose / Dockerfile → dependencies too (an n8n image tag is a version)
//   *.js / *.ts / *.tsx / *.py / *.jsx / *.mjs / *.cjs → files + symbols +
//     imports + routes + calls
//     (a source edit can shift its IMPORTS, CALLS, SymbolNodes and RouteNodes;
//     symbols/routes re-run for the same reason and are idempotent no-ops when
//     the edited file defines neither. Routes must precede calls so the
//     cross-service matcher sees the fresh route table; the shared
//     evidence.file retirement mechanism — static-extraction.md §Ghost-edge
//     cleanup — drops the stale ones from either producer before re-running.
//     The `files` phase re-enumerates FileNodes first: retiring an edited
//     file's edges also drops its CONTAINS edge — whose evidence.file is the
//     file itself — and can orphan the FileNode, so Phase 1 has to rebuild it
//     before imports/calls originate edges from it, or addImports emits from a
//     node that no longer exists.)
//   *.yaml / *.yml that isn't compose → databases + configs (ORM yaml fallbacks)
//   *.json / any source file → flags (ADR-242: a flag file's definitions, and a
//     source edit can add or drop a literal that reads a flag key)
//   *.json but manifests and tool configs → n8n (ADR-293: any of them can be a
//     workflow export. Retiring the edit's edges by file orphans the workflow
//     and its steps, so the phase re-mints them from the file as it is now)
//   policy.json at the scan root → policies alone (policy-schema.md: no
//     extractor runs; the policy loop reloads)
//   openapi.yaml / .yml / .json, or a file the discovered spec set holds →
//     openapi alone (discovery re-runs, the policy loop reloads)
//   any other *.yaml / *.yml / *.json but manifests and lockfiles → its phases
//     plus openapi (an edit can make it a spec)
// The manifests and lockfiles the dependency inventory resolves from
// (extract/dependencies/index.ts). A change to one re-runs that phase.
const DEPENDENCY_INVENTORY_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'requirements.txt',
  'pyproject.toml',
  'uv.lock',
  'poetry.lock',
  'go.mod',
  'go.sum',
])

export function classifyChange(relPath: string, specFiles?: ReadonlySet<string>): Set<ExtractPhase> {
  const phases = new Set<ExtractPhase>()
  const base = path.basename(relPath).toLowerCase()
  const segments = relPath.split(path.sep).map((s) => s.toLowerCase())
  const posix = relPath.split(path.sep).join('/')

  // Policy sources (ADR-297 decision 6). The project's policy.json is no
  // extractor's input, so it re-runs no graph phase. A spec is read into the
  // policy-source state, not the graph, but the phases that already read the file
  // (configs records a YAML file's existence) still run, below, with openapi added.
  if (posix === 'policy.json') return new Set(['policies'])
  // neat.json holds the policies when it's there (ADR-333), and the Recon settings, which no extractor reads.
  if (posix === 'neat.json') return new Set(['policies'])

  if (
    base === 'package.json' ||
    base === 'requirements.txt' ||
    base === 'pyproject.toml' ||
    base === 'setup.py'
  ) {
    phases.add('services')
    phases.add('aliases')
    phases.add('databases')
  }

  if (DEPENDENCY_INVENTORY_FILES.has(base)) phases.add('dependencies')

  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    base.endsWith('.prisma') ||
    /^prisma\.config\.(?:ts|mts|cts|js|mjs|cjs)$/.test(base) ||
    /^knexfile\.(?:js|ts|cjs|mjs)$/.test(base) ||
    /^ormconfig\.(?:js|ts|json|ya?ml)$/.test(base)
  ) {
    phases.add('databases')
    phases.add('configs')
  }

  if (
    base === 'dockerfile' ||
    isComposeFileName(base) ||
    base.endsWith('.tf') ||
    segments.includes('k8s') ||
    segments.includes('kustomize') ||
    segments.includes('manifests')
  ) {
    phases.add('infra')
    phases.add('aliases')
    // An n8n image tag or a package installed in one is a resolved version (dependency-inventory.md §3).
    if (isContainerFile(posix)) phases.add('dependencies')
  }

  if (/\.(?:js|jsx|mjs|cjs|ts|tsx|py)$/.test(base)) {
    phases.add('files')
    phases.add('symbols')
    phases.add('imports')
    phases.add('routes')
    phases.add('calls')
  }

  // Flag grain (ADR-242): a flag file is `.json`, and a reader is a literal in
  // any walked source language.
  const isFlagFileCandidate =
    base.endsWith('.json') &&
    base !== 'package.json' &&
    !/^(?:package-lock|composer|tsconfig.*|ormconfig|jsconfig.*)\.json$/.test(base)
  if (isFlagFileCandidate || SERVICE_FILE_EXTENSIONS.has(path.extname(base))) {
    phases.add('flags')
  }

  // Any of the same `.json` files can be an n8n workflow export (ADR-293);
  // manifests and tool configs never are.
  if (isFlagFileCandidate) phases.add('n8n')

  // An .mdx file can be a Next.js page (static-extraction.md, "Next.js pages"). It is no source
  // file to any other phase.
  if (base.endsWith('.mdx')) phases.add('routes')

  if (/\.ya?ml$/.test(base) && !isComposeFileName(base)) {
    // Generic yaml — could be an ORM file, k8s manifest, or random config.
    // Cheap to run databases + configs; if it was infra, the dir-name check
    // above already added that phase.
    phases.add('databases')
    phases.add('configs')
  }

  if ((isSpecFileName(base) || specFiles?.has(posix) || mayBeSpecFile(base)) && !isComposeFileName(base)) phases.add('openapi')

  return phases
}

interface RunPhasesResult {
  phases: ExtractPhase[]
  nodesAdded: number
  edgesAdded: number
  frontiersPromoted: number
  durationMs: number
}

/** Re-run the given extraction phases, as one pass. */
export function runExtractPhases(...args: Parameters<typeof runPhases>): Promise<RunPhasesResult> {
  return withSharedManifests(() => runPhases(...args))
}

async function runPhases(
  graph: NeatGraph,
  scanPath: string,
  phases: Set<ExtractPhase>,
  // Project tag passed through for the runtime event bus (ADR-051) — not
  // required for extraction logic itself but threaded for parity with
  // extractFromDirectory's project option.
  project: string = DEFAULT_PROJECT,
): Promise<RunPhasesResult> {
  void project
  const started = Date.now()
  await ensureCompatLoaded()
  // Discovery is cheap and every phase needs the same DiscoveredService list,
  // so we always re-walk. If the user moved a service directory, this is also
  // the path that picks it up.
  const services = await discoverServices(scanPath)

  let nodesAdded = 0
  let edgesAdded = 0

  if (phases.has('services')) {
    nodesAdded += addServiceNodes(graph, services)
  }
  if (phases.has('aliases')) {
    await addServiceAliases(graph, scanPath, services)
  }
  // Phase 1 — file enumeration runs before imports/calls (file-awareness.md §1).
  // Both of those producers originate edges from FileNodes; a re-extract driven
  // by a source edit has already retired that file's CONTAINS edge (its
  // evidence.file is the file itself) and may have swept the now-orphaned
  // FileNode, so rebuilding it here is what keeps addImports from emitting an
  // edge off a missing node. Idempotent — an unchanged tree is a no-op.
  if (phases.has('files')) {
    const r = await addFiles(graph, services)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
  }
  // Symbol grain (ADR-158). Runs after files so the FileNodes each SymbolNode
  // hangs off already exist, mirroring extractFromDirectory. Idempotent — a
  // re-extract that already retired a changed file's edges re-mints them here.
  if (phases.has('symbols')) {
    const r = await addSymbols(graph, services)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
  }
  if (phases.has('imports')) {
    const r = await addImports(graph, services, scanPath)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
    // The edited file's package imports were retired with its other edges.
    edgesAdded += (await addDependencyImports(graph, services, scanPath)).edgesAdded
  }
  if (phases.has('databases')) {
    const r = await addDatabasesAndCompat(graph, services, scanPath)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
  }
  if (phases.has('configs')) {
    const r = await addConfigNodes(graph, services, scanPath)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
  }
  // Flag grain (ADR-242): the committed flag definitions and the code that reads
  // each key, after configs as in extractFromDirectory.
  if (phases.has('flags')) {
    const r = await addFlagStores(graph, services, scanPath)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
  }
  // Route extraction (ADR-119) runs before calls so the RouteNodes exist when
  // addCallEdges' cross-service matcher (route-match.ts) looks them up —
  // including the ADR-160 cross-file mount-prefix composition. Mirrors
  // extractFromDirectory's ordering.
  if (phases.has('routes')) {
    const r = await addRoutes(graph, services)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
  }
  // n8n workflow exports (ADR-293), after routes and before calls as in
  // extractFromDirectory.
  let n8nVersions = false
  if (phases.has('n8n')) {
    const r = await addN8nWorkflows(graph, services, scanPath)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
    // An export decides which service runs n8n and which community packages it needs.
    n8nVersions = r.workflows > 0 || graph.someNode((id) => hasN8nVersionEdges(graph, id))
    // The edited export's package imports were retired with its other edges. The
    // dependencies phase below re-matches them itself.
    if (r.workflows > 0 && !phases.has('dependencies')) {
      edgesAdded += (await addDependencyImports(graph, services, scanPath)).edgesAdded
    }
  }
  if (phases.has('calls')) {
    const r = await addCallEdges(graph, services, scanPath)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
  }
  if (phases.has('infra')) {
    const r = await addInfra(graph, scanPath, services)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
  }
  // Dependency inventory (ADR-274), after infra as in extractFromDirectory. The
  // package imports are re-matched against the DependencyNodes it just wrote: a
  // version bump mints a new node, and the imports of that package move to it.
  if (phases.has('dependencies') || n8nVersions) {
    const r = await addDependencies(graph, services, scanPath)
    nodesAdded += r.nodesAdded
    edgesAdded += r.edgesAdded
    edgesAdded += (await addDependencyImports(graph, services, scanPath)).edgesAdded
  }
  // OpenAPI spec discovery (ADR-297): replaces the discovered spec set; adds nothing.
  if (phases.has('openapi')) await discoverOpenApiSpecs(graph, services, scanPath)
  const frontiersPromoted = promoteFrontierNodes(graph)

  return {
    phases: ALL_PHASES.filter((p) => phases.has(p)),
    nodesAdded,
    edgesAdded,
    frontiersPromoted,
    durationMs: Date.now() - started,
  }
}

export interface WatchOptions {
  scanPath: string
  outPath: string
  errorsPath: string
  // The sequence ledger (recon-flows.md section 2). Absent: nothing recorded.
  sessionsPath?: string
  staleEventsPath: string
  embeddingsCachePath?: string
  // Project name this watch instance owns. Defaults to `default` for the
  // single-project workflow that's been the only one until #83.
  project?: string
  host?: string
  port?: number
  otelPort?: number
  otelGrpc?: boolean
  otelGrpcPort?: number
  debounceMs?: number
  // Resolved NEAT_HOME, so `neat watch` polls the connectors added to
  // `~/.neat/connectors.json` the same way the multi-project daemon does
  // (#871). Absent → no file connectors are loaded (the pre-#871 behaviour),
  // which keeps a bare startWatch (tests, embedders) from reading real config.
  neatHome?: string
}

export interface WatchHandle {
  api: FastifyInstance
  stop: () => Promise<void>
}

// Anymatch-compatible ignore set passed to chokidar (#233). The earlier
// implementation passed a function alone, which forced chokidar to descend
// into every subdirectory before testing the path. On macOS with kqueue
// (chokidar 4 dropped fsevents in favour of kqueue), each subdir under the
// scan root opens a watch handle; nested `node_modules` blew through the
// per-process kqueue cap with EMFILE before the function-based ignore ever
// fired. Globs let chokidar prune at descent time — the dirs are never
// opened in the first place.
const IGNORED_WATCH_GLOBS = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/build/**',
  '**/.turbo/**',
  '**/.next/**',
  '**/neat-out/**',
  // Python venv shapes (issue #344). chokidar opens one watch handle per
  // descended dir; a CPython venv carries 20k+ files and trivially blows
  // through the macOS kqueue cap before extraction even runs.
  '**/.venv/**',
  '**/venv/**',
  '**/__pypackages__/**',
  '**/.tox/**',
  '**/site-packages/**',
  '**/.DS_Store',
]

// Backstop regex set — covers anything chokidar surfaces post-descent that
// the globs missed (e.g. a path containing one of these segments at an
// unexpected depth). Same shape as before; the globs are the load-bearing
// pruning, this is defence in depth.
const IGNORED_WATCH_PATHS = [
  /(?:^|[\\/])node_modules[\\/]/,
  /(?:^|[\\/])\.git[\\/]/,
  /(?:^|[\\/])dist[\\/]/,
  /(?:^|[\\/])build[\\/]/,
  /(?:^|[\\/])\.turbo[\\/]/,
  /(?:^|[\\/])\.next[\\/]/,
  /(?:^|[\\/])neat-out[\\/]/,
  /(?:^|[\\/])\.venv[\\/]/,
  /(?:^|[\\/])venv[\\/]/,
  /(?:^|[\\/])__pypackages__[\\/]/,
  /(?:^|[\\/])\.tox[\\/]/,
  /(?:^|[\\/])site-packages[\\/]/,
  /[\\/]?\.DS_Store$/,
]

function shouldIgnore(absPath: string): boolean {
  return IGNORED_WATCH_PATHS.some((re) => re.test(absPath))
}

// Roughly the number of immediate, non-ignored subdirectories in the scan
// root above which `neat watch` should fall back to polling on darwin. kqueue
// opens one handle per watched dir; macOS's per-process file-descriptor cap
// is typically 256 (soft) / unlimited (hard) but raising the hard cap doesn't
// help with the kqueue-specific limits. Empirically anything north of ~500
// non-ignored dirs starts to flirt with EMFILE. Threshold sits comfortably
// under that.
const DARWIN_POLLING_DIR_THRESHOLD = 400

// Fast non-recursive count: walk top-level entries only, descending one
// level into non-ignored subdirs to capture the medusa-shaped case where
// `packages/*` itself looks small but each contains a heavy `node_modules`.
// Returns early once it crosses the threshold so we don't waste time on huge
// repos.
function countWatchableDirs(scanPath: string, limit: number): number {
  let count = 0
  const visit = (dir: string, depth: number): void => {
    if (count >= limit) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (count >= limit) return
      if (!e.isDirectory()) continue
      if (IGNORED_WATCH_PATHS.some((re) => re.test(path.join(dir, e.name) + path.sep))) continue
      count++
      // One level deeper — enough to surface nested `node_modules` shapes
      // without traversing the whole tree.
      if (depth < 2) visit(path.join(dir, e.name), depth + 1)
    }
  }
  visit(scanPath, 0)
  return count
}

// Darwin heuristic (#233). Forces chokidar onto polling when the scan root
// is large enough that kqueue would EMFILE. Override via NEAT_WATCH_POLLING:
//   - "1" / "true"  → force polling regardless of platform/threshold
//   - "0" / "false" → never poll (matches pre-#233 behaviour)
//   - unset         → auto-detect on darwin
function shouldUsePolling(scanPath: string): boolean {
  const env = process.env.NEAT_WATCH_POLLING
  if (env === '1' || env === 'true') return true
  if (env === '0' || env === 'false') return false
  if (process.platform !== 'darwin') return false
  return countWatchableDirs(scanPath, DARWIN_POLLING_DIR_THRESHOLD) >= DARWIN_POLLING_DIR_THRESHOLD
}

export async function startWatch(
  graph: NeatGraph,
  opts: WatchOptions,
): Promise<WatchHandle> {
  const debounceMs = opts.debounceMs ?? 1000
  const projectName = opts.project ?? DEFAULT_PROJECT

  await loadGraphFromDisk(graph, opts.outPath)

  // Wire graph mutations into the event bus (ADR-051) before extract begins
  // so the initial pass also produces node/edge events. Detached on stop().
  const detachEventBus = attachGraphToEventBus(graph, { project: projectName })

  // The policy loop (policy-triggers.ts, policy-evaluation.md Triggers), the same
  // one each neatd slot runs. policy.json lives at the project root per ADR-042
  // §File location; an absent file is no policies. It starts after the initial
  // pass so its first evaluation is that pass's post-extract trigger, and it
  // reloads policy.json when the file changes. Failures warn and never stop
  // ingest: a malformed evaluator shouldn't take down the watch.
  const policyFilePath = path.join(opts.scanPath, 'policy.json')
  const policyViolationsPath = path.join(path.dirname(opts.outPath), 'policy-violations.ndjson')
  let policyLoop: PolicyTriggersHandle | null = null
  const onPolicyTrigger = async (): Promise<void> => {
    await policyLoop?.trigger()
  }
  const onPolicySpan = (): void => {
    policyLoop?.schedule()
  }

  // The initial pass is the full pipeline, the one `neat init` and the daemon
  // run, so a watch daemon's graph holds every layer they build, the dependency
  // inventory among them (#1725). It writes the coverage sidecar /health reads,
  // emits extraction-complete, and the policy loop's first evaluation follows it,
  // so violations land on startup before the receiver opens. Watch-driven re-extracts go through
  // runExtractPhases, which re-runs only the phases a changed path maps to.
  const initial = await extractFromDirectory(graph, opts.scanPath, {
    project: projectName,
    errorsPath: opts.errorsPath,
  })
  policyLoop = await startPolicyTriggers({
    project: projectName,
    graph,
    policyPath: policyFilePath,
    violationsPath: policyViolationsPath,
    onLoaded: (state) => {
      if (state.status === 'loaded' && state.policies.length > 0) {
        console.log(`policies: loaded ${state.policies.length} from ${policyFilePath}`)
      }
    },
    onError: (err) => console.warn(`policies: ${err.message}`),
  })
  console.log(
    `extract: ${initial.nodesAdded} new nodes, ${initial.edgesAdded} new edges (graph total ${graph.order}/${graph.size})`,
  )

  const stopPersist = startPersistLoop(graph, opts.outPath)
  const stopStaleness = startStalenessLoop(graph, {
    staleEventsPath: opts.staleEventsPath,
    project: projectName,
    onPolicyTrigger,
    // Graduate FRONTIER surfaces whose twin arrived + stage surfaces for current
    // hangs (ADR-226), each post-ingest tick.
    onReconcile: async (g) => {
      await reconcileFrontierSurfaces(g, opts.errorsPath)
      // The sequence ledger's trim runs here, off the ingest path (recon-flows.md section 2).
      if (opts.sessionsPath) await trimSessionLedger(opts.sessionsPath).catch((err: unknown) => console.warn(`neat watch: session ledger trim: ${(err as Error).message}`))
    },
  })

  // Connectors plane (docs/contracts/connectors.md, ADR-124; on-ramp ADR-130) —
  // poll every entry in the project's own `.neat/connectors.json` (ADR-273) on
  // its own loop, the same shared path the multi-project daemon uses. A project
  // with no connectors file polls nothing; a connector env-ref stays in memory
  // and never reaches the snapshot (connector-config.md §6). A bad entry is
  // skipped with a warning, never fatal.
  const stopConnectors = await startConnectorPolling({
    project: projectName,
    graph,
    projectDir: opts.scanPath,
    // Incident ledger for an incident-emitting connector (ADR-185), same path
    // `neat watch`'s own error-span writer already uses.
    errorsPath: opts.errorsPath,
    onSkip: (skipped, reason) =>
      console.warn(
        `neat watch: connector "${skipped.id}" (${skipped.provider}) skipped for project "${projectName}" — ${reason}`,
      ),
  })

  // The k8s deployment substrate (ADR-224/225) — the observed cluster-state reader,
  // enabled off `~/.neat/k8s.json` rather than the `neat connector` vendor surface.
  // Wired here alongside the connector poll loops so `neat watch` stamps observed
  // deploy state and the deploy-mismatch divergence fires, exactly as the
  // multi-project daemon's `bootstrapProject` does (the same #873 gap, for the
  // substrate this time).
  const stopK8sSubstrate = await startK8sSubstratePolling({
    project: projectName,
    graph,
    projectDir: opts.scanPath,
    errorsPath: opts.errorsPath,
    ...(opts.neatHome ? { home: opts.neatHome } : {}),
    onSkip: (skipped, reason) =>
      console.warn(`neat watch: k8s substrate "${skipped.id}" skipped for project "${projectName}" — ${reason}`),
  })

  // The flag-store reader (ADR-242), same enable path as the daemon slot.
  const stopFlagStores = await startFlagStorePolling({
    project: projectName,
    graph,
    ...(opts.neatHome ? { home: opts.neatHome } : {}),
    onSkip: (skipped, reason) =>
      console.warn(`neat watch: flag store "${skipped.id}" skipped for project "${projectName}" — ${reason}`),
  })

  // The dependency-code loop (ADR-274), same as the daemon slot.
  const stopDependencyCode = startDependencyCodeLoop({ project: projectName, graph, projectDir: opts.scanPath })

  // ADR-073 §3/§4 + issue #341 — `neat watch` follows the same bind discipline
  // as the daemon: an explicit host wins; otherwise loopback-only without a
  // token (laptop dev), public bind once `NEAT_AUTH_TOKEN` is set. buildApi
  // mounts the bearer gate from the same env, so a token-protected watch
  // returns 401 to unauthenticated callers exactly as `neatd` does.
  const auth = readAuthEnv()
  const host = opts.host ?? (auth.authToken ? '0.0.0.0' : '127.0.0.1')
  assertBindAuthority(host, auth.authToken)
  const port = opts.port ?? 8080
  const otelPort = opts.otelPort ?? 4318

  const cachePath =
    opts.embeddingsCachePath ?? path.join(path.dirname(opts.outPath), 'embeddings.json')
  const forceProvider = searchProviderFromEnv()
  let searchIndex: SearchIndex | undefined
  try {
    searchIndex = await buildSearchIndex(graph, { cachePath, forceProvider })
    console.log(`semantic_search: ${searchIndex.provider} provider`)
  } catch (err) {
    console.warn(
      `semantic_search: index build failed (${(err as Error).message}); falling back to inline substring`,
    )
  }

  const registry = new Projects()
  registry.set(projectName, {
    graph,
    scanPath: opts.scanPath,
    paths: {
      // Paths are derived from the explicit options the watch caller passes
      // — pathsForProject is only used to fill in the embeddings/snapshot
      // fields so the registry shape is complete.
      ...pathsForProject(projectName, path.dirname(opts.outPath)),
      snapshotPath: opts.outPath,
      errorsPath: opts.errorsPath,
      staleEventsPath: opts.staleEventsPath,
    },
    searchIndex,
  })

  const api = await buildApi({ projects: registry, localToken: daemonLocalToken(readAuthEnv()) })
  const restAddress = await api.listen({ port, host })
  console.log(`neat-core listening on http://${host}:${port}`)
  console.log(`  scan path:     ${opts.scanPath} (watching for changes)`)
  console.log(`  snapshot path: ${opts.outPath}`)
  console.log(`  errors log:    ${opts.errorsPath}`)

  // The receiver writes ErrorEvents synchronously before reply (durability).
  // makeSpanHandler runs on the async queue and skips the inline write
  // because the receiver already handled it. Ad-hoc callers that bypass the
  // receiver (CLI tests, fixtures) leave writeErrorEventInline at its default
  // and get the in-handleSpan write. ADR-033 §Error events.
  const onSpan = makeSpanHandler({
    graph,
    errorsPath: opts.errorsPath,
    ...(opts.sessionsPath ? { sessionsPath: opts.sessionsPath } : {}),
    ...(opts.sessionsPath && opts.neatHome ? { sessionSaltPath: sessionSaltPath(opts.neatHome, projectName) } : {}),
    scanPath: opts.scanPath,
    project: projectName,
    writeErrorEventInline: false,
    // Post-ingest: coalesced, so a burst of spans evaluates once.
    onPolicyTrigger: onPolicySpan,
  })
  const onErrorSpanSync = makeErrorSpanWriter(opts.errorsPath, graph, opts.scanPath, projectName)
  // The ingest token, on the daemon's terms (ADR-073 §4). With no token set there is no check, as before.
  const ingestAuth = {
    authToken: auth.otelToken,
    previousAuthToken: auth.otelTokenPrevious,
    trustProxy: auth.trustProxy,
  }
  const otelHttp = await buildOtelReceiver({ onSpan, onErrorSpanSync, ...ingestAuth })
  // A held OTLP port steps to the next free one rather than crashing the watch
  // process (daemon.md §Binding). The real bound port is what daemon.json
  // records below, so the instrumented app's otel-init resolves the right one.
  const otelAddress = await listenSteppingOtlp(otelHttp, otelPort, host)
  const boundOtelPort = portFromListenAddress(otelAddress, otelPort)
  console.log(`neat-core OTLP receiver on ${otelAddress}/v1/traces`)

  // Self-description (project-daemon §2). `neat watch` is a per-project daemon
  // in the dev loop: the generated otel-init resolves its OTLP endpoint from
  // `<project>/neat-out/daemon.json` `ports.otlp`, so an app instrumented
  // against a watch bound to a non-default (or stepped) OTLP port would fall
  // back to `:4318` and dark OBSERVED without this record.
  const boundRestPort = portFromListenAddress(restAddress, port)
  const projectIdentity = await projectIdentityAtRoot(opts.scanPath)
  const daemonRecord: DaemonRecord = {
    project: projectName,
    ...(projectIdentity ? { projectId: projectIdentity.projectId } : {}),
    projectPath: opts.scanPath,
    pid: process.pid,
    status: 'running',
    ports: {
      rest: boundRestPort,
      otlp: boundOtelPort,
    },
    startedAt: new Date().toISOString(),
    neatVersion: resolveNeatVersion(),
  }
  try {
    await writeDaemonRecord(daemonRecord)
    console.log(
      `neat watch: wrote daemon.json (REST ${boundRestPort} / OTLP ${boundOtelPort})`,
    )
  } catch (err) {
    // The record is load-bearing for the OBSERVED layer; without it the app
    // silently falls back to :4318. Fail loud rather than run half-dark.
    await api.close().catch(() => {})
    await otelHttp.close().catch(() => {})
    throw new Error(
      `neat watch: failed to write daemon.json — ${(err as Error).message}`,
    )
  }

  let grpcReceiver: { stop: () => Promise<void> } | null = null
  if (opts.otelGrpc) {
    const grpcPort = opts.otelGrpcPort ?? 4317
    // gRPC handler keeps the inline ErrorEvent write — the gRPC receiver
    // awaits onSpan synchronously (otel-grpc.ts), so the same durability
    // guarantee is met without a separate sync hook. Non-blocking gRPC
    // ingest is out of scope for the v0.2.2 batch.
    const onSpanGrpc = makeSpanHandler({
      graph,
      errorsPath: opts.errorsPath,
      scanPath: opts.scanPath,
      project: projectName,
      onPolicyTrigger: onPolicySpan,
    })
    const r = await startOtelGrpcReceiver({ onSpan: onSpanGrpc, host, port: grpcPort, ...ingestAuth })
    console.log(`neat-core OTLP/gRPC receiver on ${r.address}`)
    grpcReceiver = r
  }

  // Coalesce bursts of changes into a single re-extract. chokidar fires one
  // event per affected path; an editor save can produce 3+ events on the same
  // file in <50ms.
  const pending = new Set<ExtractPhase>()
  const pendingPaths = new Set<string>()
  let timer: NodeJS.Timeout | null = null
  let inflight: Promise<void> | null = null

  const flush = async (): Promise<void> => {
    if (pending.size === 0) return
    const phases = new Set(pending)
    const paths = new Set(pendingPaths)
    pending.clear()
    pendingPaths.clear()
    // A policy source changed (policy-schema.md, `neat watch`): the policy loop
    // re-reads policy.json and the named specs and re-evaluates if they moved.
    const reloadPolicies = phases.has('policies') || phases.has('openapi')
    // policy.json alone moved: nothing in the graph changes, so no extractor runs.
    if ([...phases].every((p) => p === 'policies')) {
      try {
        await policyLoop?.reload()
        console.log('[watch] policy.json changed: policies reloaded')
      } catch (err) {
        console.error('[watch] policy reload failed', err)
      }
      return
    }
    try {
      // Drop EXTRACTED edges keyed to changed paths first, so the producer's
      // idempotent re-extract recreates only the edges that still apply.
      // Without this, edges from deleted code would survive forever
      // (docs/contracts/static-extraction.md §Ghost-edge cleanup).
      const drops = countGraphDrops(graph)
      let retired = 0
      let result: Awaited<ReturnType<typeof runExtractPhases>>
      try {
        const named = columnNames(graph)
        for (const p of paths) retired += retireEdgesByFile(graph, p)
        result = await runExtractPhases(graph, opts.scanPath, phases, projectName)
        dateUnnamedColumns(graph, named, columnNames(graph), new Date().toISOString())
      } finally {
        drops.stop()
      }
      const removed = drops.stop()
      console.log(
        `[watch] re-extract phases=${result.phases.join(',')} retired=${retired} +${result.nodesAdded}n/+${result.edgesAdded}e in ${result.durationMs}ms`,
      )
      // extraction-complete after every re-extract pass (ADR-051). fileCount
      // is the number of paths that drove the pass — closest signal we have
      // for "how much source moved" without per-phase accounting.
      emitNeatEvent({
        type: 'extraction-complete',
        project: projectName,
        payload: {
          project: projectName,
          fileCount: paths.size,
          nodesAdded: result.nodesAdded,
          edgesAdded: result.edgesAdded,
          nodesRemoved: removed.nodesRemoved,
          edgesRemoved: removed.edgesRemoved,
        },
      })
      if (searchIndex) {
        try {
          await searchIndex.refresh(graph)
        } catch (err) {
          console.warn('[watch] semantic_search refresh failed', err)
        }
      }
      // Post-extract policy trigger (ADR-043). The runExtractPhases call
      // doesn't take the hook directly — it runs through promoteFrontierNodes
      // for FRONTIER → OBSERVED upgrades but doesn't load policies itself.
      // Firing the evaluator here keeps the trigger surface symmetric across
      // ingest / extract / stale paths. A pass a policy source drove reloads first.
      if (reloadPolicies) await policyLoop?.reload()
      await onPolicyTrigger()
    } catch (err) {
      console.error('[watch] re-extract failed', err)
    }
  }

  const schedule = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      // Serialise re-extracts so two flushes can't interleave on the graph.
      inflight = (inflight ?? Promise.resolve()).then(flush)
    }, debounceMs)
  }

  const onPath = (absPath: string): void => {
    if (shouldIgnore(absPath)) return
    const rel = path.relative(opts.scanPath, absPath)
    if (!rel || rel.startsWith('..')) return
    pendingPaths.add(rel.split(path.sep).join('/'))
    // The specs discovery holds: an edit to one re-reads the policy sources, not the graph.
    const phases = classifyChange(rel, new Set(discoveredSpecsUnder(graph, opts.scanPath).map((d) => d.file)))
    if (phases.size === 0) {
      // Unknown file kind — fall back to full re-extract rather than silently
      // miss it. Cheaper than the user wondering why their change didn't show.
      for (const p of ALL_PHASES) pending.add(p)
    } else {
      for (const p of phases) pending.add(p)
    }
    schedule()
  }

  const usePolling = shouldUsePolling(opts.scanPath)
  if (usePolling) {
    const reason =
      process.env.NEAT_WATCH_POLLING === '1' || process.env.NEAT_WATCH_POLLING === 'true'
        ? 'NEAT_WATCH_POLLING env override'
        : 'darwin heuristic — large scan root, kqueue cap risk'
    console.log(`[${projectName}] watch: usePolling=true (${reason})`)
  }
  const watcher: FSWatcher = chokidar.watch(opts.scanPath, {
    ignoreInitial: true,
    // Glob array prunes at descent time (#233) so chokidar never opens a
    // kqueue handle for `node_modules` and friends. The function backstop
    // catches any path that slipped through and matches the regex set.
    ignored: [...IGNORED_WATCH_GLOBS, (p: string) => shouldIgnore(p)],
    persistent: true,
    usePolling,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
  })
  watcher.on('add', onPath)
  watcher.on('change', onPath)
  watcher.on('unlink', onPath)
  watcher.on('addDir', onPath)
  watcher.on('unlinkDir', onPath)

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
    if (inflight) {
      try {
        await inflight
      } catch {
        // surfaced already in flush()
      }
    }
    await watcher.close()
    stopConnectors()
    stopK8sSubstrate()
    stopFlagStores()
    stopDependencyCode()
    stopStaleness()
    policyLoop?.stop()
    stopPersist()
    detachEventBus()
    await api.close()
    await otelHttp.close()
    if (grpcReceiver) await grpcReceiver.stop()
    // Incidents still held for retry can't outlive the process: try them once more, then log
    // what is left as lost (#1678, #2677).
    await incidentRetry.shutdown()
    // Reconcile the self-description on shutdown (project-daemon §2) so a
    // stopped watch never leaves a `running` record pointing an app at a
    // receiver nothing is listening on.
    await clearDaemonRecord(daemonRecord).catch(() => {})
  }

  return { api, stop }
}
