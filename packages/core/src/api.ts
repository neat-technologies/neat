import { graphSize } from './graph-size.js'
import { EnvironmentRequiredError, envField, environmentFor, resolveEnvironment } from './runtime-env.js'
import { countOtherEnvEdges, envView } from './env-view.js'
import { CODE_ONLY, codeOnly, elsewhere, environmentAsked, environmentUnseen, failuresFor, namedEnvironments, partsBetween, unlabelledCopy, type ElsewhereInput, type FailuresFor } from './env-answer.js'
import { notCounted, onlyUnlabelled, unlabelledSentence } from './not-counted.js'
import { evidenceLine } from './evidence-line.js'
import { serviceCoverage } from './service-coverage.js'
import { readProductionEnv } from './project-environments.js'
import path from 'node:path'
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify'
import { createHash, timingSafeEqual } from 'node:crypto'
import zlib from 'node:zlib'
import type { Readable, Transform } from 'node:stream'
import type {
  ChangesSinceHealthy,
  ErrorEvent,
  GraphEdge,
  GraphNode,
  Policy,
  PolicyViolation,
  ProjectListEntry,
} from '@neat.is/types'
import {
  CullProposalsRequestSchema,
  DivergenceTypeSchema,
  ENV_UNKNOWN,
  normalizeEnv,
  NodeType,
  RefuseProposalRequestSchema,
  StageProposalRequestSchema,
  PoliciesCheckBodySchema,
  PolicySeveritySchema,
  Provenance,
  RefBuildBodySchema,
} from '@neat.is/types'
import { ReconAgentPassSchema, ReconExploreActionSchema, ReconExploreStartBodySchema, ReconRunStartBodySchema, ReconVerdictQuerySchema, type RefBlock, type RefErrorCode, type RefListEntry, type ReconSuitePreset } from '@neat.is/types'
import { readReconSuite, resolveReconSuite } from './sandbox/recon-suite.js'
import { gitRootOf } from './formal/gate-providers.js'
import { readQaConfig } from './sandbox/qa-config.js'
import { LocalReconRunner, ReconRunnerUnavailableError } from './recon-local.js'
import { ReconExploreFindingsFileError, ReconExploreSessions, ReconExploreSuiteError } from './recon-explore.js'
import { NotAGitCheckoutError, readSubject } from './recon-subject.js'
import { mineFlows, proposeFlows, readSessionSteps } from './recon-flows.js'
import { refusedSessions } from './ingest/session-sequence.js'
import type { AskResult, DivergenceType, GateRunRecord } from '@neat.is/types'
import { ExternalQaTooLargeError, parseExternalQaRun, placeExternalChecks, readExternalQaRuns, storeExternalQaRun, viewExternalQaRuns } from './recon-external.js'
import { ConditionsCheckRequestSchema, EXTERNAL_QA_RUN_MAX_BYTES, EdgeType, type ExternalQaPostAnswer, type ExternalQaRunRow, type ExternalQaRunsAnswer, GateRunRecordSchema, SubmittedSessionSchema, isAgentSessionNodeId } from '@neat.is/types'
import { checkConditions, dirInProject } from './formal/conditions-check.js'
import {
  applyExtension,
  describeProjectInstrumentation,
  dryRunExtension,
  ExtensionAlreadyCoveredError,
  ExtensionInstallError,
  ExtensionInstallTimeoutError,
  ExtensionNotInRegistryError,
  ExtensionPreconditionError,
  logFailedExtension,
  listUninstrumented,
  registryExtension,
  lookupInstrumentation,
  NoPackageManifestError,
  rollbackExtension,
  type ExtendContext,
} from './extend/index.js'
import { instrumentationVerdict } from './extend/verdict.js'
import { computeDivergences } from './divergences.js'
import { sessionsTouchingFile, filesTouchedBySession } from './sessions/query.js'
import { ingestSubmittedSession } from './sessions/submit.js'
import { servicesForRecorder } from './sessions/recorder-loop.js'
import { sessionRecordingEnabled } from './sessions/config.js'
import {
  LOGS_QUERY_DEFAULT_LIMIT,
  LOGS_QUERY_MAX_LIMIT,
  queryLogEntries,
} from './logs-store.js'
import {
  loadPolicyFile,
  loadPolicySources,
  PolicyViolationsLog,
  selectApplicablePolicies,
} from './policy.js'
import { specCoverage, type SpecCoverage } from './spec-divergences.js'
import type { NeatGraph } from './graph.js'
import { DEFAULT_PROJECT } from './graph.js'
import { extractFromDirectory } from './extract.js'
import { readSourceBaselines, type SourceBaseline } from './extract/source-baseline.js'
import { requestStaticLayer, resolveView, type BuildLayerDeps, type RefView } from './extract/ref-view.js'
import { RefRegistry } from './ref-registry.js'
import { readExtractionHealth, extractionHealthPathFor } from './extract/errors.js'
import { readErrorEventById, readErrorEvents, readStaleEvents } from './ingest.js'
import { buildFeed, parseFeedQuery } from './feed.js'
import { GATE_RUN_MAX_BYTES, GateRunTooLargeError, appendGateRun, readLatestGateRun } from './gate-runs.js'
import { currentPolicyViolations, mergedPolicySources, policyStatus, readAuthoredPolicies, readPolicySources, type PolicySources } from './policy-status.js'
import { evaluatePolicySet, policySetSpecCoverage, policyVariants, type MergedPolicySet } from './policy-union.js'
import {
  expandNode,
  getBlastRadius,
  getObservedDependencies,
  getRootCause,
  getTransitiveDependencies,
  incidentConcernsNode,
  relate,
  TRANSITIVE_DEPENDENCIES_DEFAULT_DEPTH,
  TRANSITIVE_DEPENDENCIES_MAX_DEPTH,
} from './traverse.js'
import { buildIncidentCard, composeNodeCard } from './goodybag.js'
import { askGraph } from './ask.js'
import { mountDebugRecorder } from './debug-recorder.js'
import { changesSinceHealthy, failureOnset } from './healthy-baseline.js'
import { incidentLead, isRecoveredK8sIncident } from './incident-lead.js'
import { computeGraphDiff, loadSnapshotForDiff } from './diff.js'
import { cullProposals, refuseCandidate, replaceStaticLayer, SnapshotValidationError, stageProposal } from './ingest.js'
import { linkN8nCrmSteps } from './extract/n8n/crm.js'
import { GRAPH_COMMIT_RETRY_AFTER_SECONDS, graphCommitterFromEnv, type GraphCommitter } from './durable-graph.js'
import { SCHEMA_VERSION, migrateSnapshot, type PersistedGraph } from './persist.js'
import type { SearchIndex } from './search.js'
import type { Projects, ProjectContext } from './projects.js'
import { Projects as ProjectsClass, pathsForProject } from './projects.js'
import {
  findDaemonByProject,
  getProject as getRegistryProject,
  listProjects as listRegistryProjects,
} from './registry.js'
import { handleFindingTriggers, handleSse, loadIncidentReplay } from './streaming.js'
import { loadFindingReplay } from './findings-ledger.js'
import { BEARER_DELEGATED, localTokenStrictFromEnv, mountBearerAuth, mountLocalWriteToken, readAuthEnv, type BearerCheck } from './auth.js'
import { mountLocalGuard } from './local-guard.js'
import { CPU_HOLD_ID_HEADER, CPU_HOLD_KEY_HEADER, cpuHold } from './cpu-hold.js'
import type { RepoSyncRequestResult } from './connectors/hosted-repos.js'
import {
  createPrVerdictRunner,
  parsePrVerdictRequest,
  PrVerdictError,
  type PrVerdictRunner,
} from './pr-verdict.js'
import type { SpanMeter } from './span-meter.js'
import { incidentEpisodes } from './incident-episodes.js'
import { readProjectConnectors, redactCredentialRef } from './connectors-config.js'
import { isReachable, scanProjectCves } from './security-scan.js'
import { scanDiffLocal } from './security-diff.js'
import { classify } from './security/fix-plan.js'
import { getConnectorStatus, recordConnectorPoll, sanitizePollError } from './connectors/status.js'
import { listHostedConnectorStatus } from './connectors/hosted.js'
import { pollRunningConnector, runConnectorPoll } from './connectors/index.js'
import { incidentRetry } from './incident-retry.js'
import { newestFirst } from './incidents-render.js'
import { otlpLimits } from './otlp-limits.js'
import { buildRegistration } from './connectors/registry.js'

// Incident-list bounding (#1083). The incident store is unbounded, so both
// `/incidents` and `/incidents/:nodeId` must slice before serializing or a busy
// service's history blows past V8's string ceiling and 500s. Default keeps the
// response small; the cap is the most a caller can ask for in one page.
const INCIDENT_LIST_DEFAULT_LIMIT = 50
const INCIDENT_LIST_MAX_LIMIT = 200

// Body cap for a submitted agent session (agent-sessions.md §8). A session is
// bounded (SubmittedSessionSchema caps the touch count and each string), so a
// well-formed submission fits comfortably; this stops a malformed or hostile body
// from being buffered whole.
const SESSION_SUBMIT_MAX_BYTES = 8 * 1024 * 1024

// Body caps for `POST /snapshot` (sync.md §3, #1963). Without its own limit the
// route sat on Fastify's 1 MiB default, so a real repo's push (a 12,830-node,
// 25,172-edge graph runs to roughly 20 MB of JSON) answered 413.
//
// Two numbers, because a push may arrive gzipped (`Content-Encoding: gzip`, what
// `neat sync` sends now) or plain (what CLIs from before #1963 send):
//
// - SNAPSHOT_WIRE_LIMIT caps the bytes on the wire, compressed or not. It sits
//   under Cloud Run's 32 MiB HTTP/1 request cap so a hosted tenant answers an
//   oversized push with its own JSON 413 rather than the platform's page.
// - SNAPSHOT_BODY_LIMIT caps the JSON the route parses, after decompression.
//   Inflation is streamed and counted against it, so a zip bomb stops at 64 MiB
//   rather than exhausting the daemon's memory. 64 MiB of JSON parses well
//   inside a 2 GiB tenant and is about three times the largest push seen so far.
export const SNAPSHOT_WIRE_LIMIT = 30 * 1024 * 1024
export const SNAPSHOT_BODY_LIMIT = 64 * 1024 * 1024

function snapshotBodyError(statusCode: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { statusCode, code })
}

// Route-level preParsing for `/snapshot`: enforce the wire cap and inflate a
// gzip body before the JSON parser runs. A plain body passes through untouched,
// so older CLIs push exactly as they always did. The bearer check (auth.ts) has
// already run by then, as on every route.
function snapshotPreParsing(
  req: { headers: FastifyRequest['headers'] },
  payload: Readable,
  done: (err?: Error | null, stream?: Readable) => void,
): void {
  const tooLarge = () =>
    snapshotBodyError(
      413,
      'NEAT_SNAPSHOT_TOO_LARGE',
      `snapshot push exceeds ${SNAPSHOT_WIRE_LIMIT} bytes on the wire`,
    )
  const length = Number(req.headers['content-length'])
  if (Number.isFinite(length) && length > SNAPSHOT_WIRE_LIMIT) {
    done(tooLarge())
    return
  }
  const encoding = (req.headers['content-encoding'] ?? '').toString().trim().toLowerCase()
  if (encoding === '' || encoding === 'identity') {
    done(null, payload)
    return
  }
  if (encoding !== 'gzip' && encoding !== 'x-gzip') {
    done(
      snapshotBodyError(
        415,
        'NEAT_SNAPSHOT_UNSUPPORTED_ENCODING',
        `snapshot push uses Content-Encoding "${encoding}"; send gzip or no encoding`,
      ),
    )
    return
  }
  const gunzip = zlib.createGunzip() as Transform & { receivedEncodedLength?: number }
  // Fastify compares what it reads against Content-Length; after inflation that
  // count is the plaintext length, so report the wire bytes consumed instead
  // (the same move otel.ts makes for OTLP). Counting them here also bounds a
  // chunked body that carries no Content-Length.
  gunzip.receivedEncodedLength = 0
  payload.on('data', (chunk: Buffer) => {
    gunzip.receivedEncodedLength = (gunzip.receivedEncodedLength ?? 0) + chunk.length
    if (gunzip.receivedEncodedLength > SNAPSHOT_WIRE_LIMIT) gunzip.destroy(tooLarge())
  })
  payload.on('error', (err: Error) => gunzip.destroy(err))
  payload.pipe(gunzip)
  done(null, gunzip)
}

export interface BuildApiOptions {
  // Multi-project shape. Optional — when absent we synthesise a single-
  // project registry from the legacy fields below so existing callers
  // (mainly tests) keep working unchanged.
  projects?: Projects
  startedAt?: number

  // Legacy single-project shape. Mapped to project=`default` if `projects`
  // isn't provided.
  graph?: NeatGraph
  scanPath?: string
  errorsPath?: string
  staleEventsPath?: string
  // The findings ledger the finding trigger stream replays (ADR-279). Absent
  // leaves that stream unavailable for the legacy single project.
  findingsPath?: string
  // The extractions ledger the project feed reads (persistence.md). Absent leaves
  // extraction passes out of the legacy single project's feed.
  extractionsPath?: string
  // The gate-runs ledger behind POST /gate/runs and GET /gate/verdict (ADR-282).
  // Absent leaves both unavailable for the legacy single project.
  gateRunsPath?: string
  // The ledger of QA runs made outside NEAT (recon-external-runs.md). Absent leaves
  // both of its routes unavailable for the legacy single project.
  externalQaRunsPath?: string
  searchIndex?: SearchIndex

  // ADR-073 §3 — bearer token required on `/api/*` and `/events`. Undefined
  // leaves the middleware off (loopback-only callers; the bind-authority
  // gate in startDaemon refuses to bind publicly without one).
  authToken?: string
  // The local token (local-token.ts), required on changes when there is no authToken.
  localToken?: string | { unavailable: string }
  // Refuse token-less changes outright. Defaults to NEAT_LOCAL_TOKEN_STRICT.
  localTokenStrict?: boolean
  // A separate read credential for the source-free hosted incident stream.
  // Never give its bridge the general daemon bearer, which can read graphs.
  incidentStreamToken?: string
  /** Set only after the hosted substrate restores the complete errors ledger before boot. */
  incidentReplayDurable?: boolean
  // ADR-073 §3 — when the operator runs behind a reverse proxy that already
  // authenticates the request, the daemon-side check is bypassed.
  trustProxy?: boolean
  // ADR-073 §3 amendment — public-read mode. When `true`, GET / HEAD / OPTIONS
  // bypass the bearer check; writes still require it. OTLP ingest is gated
  // independently and is unaffected by this flag.
  publicRead?: boolean
  // The OTLP receiver, when its routes should also answer on this listener.
  // A host that routes one port per service (Cloud Run) can only reach REST,
  // so `/v1/traces` has to be here for a tenant app's spans to arrive at all.
  // A getter because the receiver is built after this app is listening; until
  // it exists the routes answer 503, which an OTLP exporter retries.
  otlpReceiver?: () => OtlpDoor | undefined
  // Issue #340 — per-project bootstrap status. When provided, project-scoped
  // routes for projects still extracting return 503 with `{ready: false}`
  // instead of 404.
  bootstrap?: {
    status: (name: string) => 'bootstrapping' | 'active' | 'broken' | undefined
    list: () => Array<{ name: string; status: 'bootstrapping' | 'active' | 'broken'; elapsedMs: number }>
  }
  // ADR-096 §4/§5 — the per-project daemon's identity. When set, this daemon
  // serves exactly this one project: `GET /projects` reports only it (the
  // dashboard pins to "the project this daemon serves," not a machine-wide
  // list), and the daemon-wide `/health` carries it at the top level for the
  // spawn-reuse identity check. Absent → the legacy multi-project daemon, whose
  // `/projects` is the machine-wide registry passthrough.
  singleProject?: { name: string; path: string }

  // #1293 — the hosted repo-sync trigger for a project, when one is running.
  // Returns undefined for a project with no repo-sync (every local daemon), and
  // the `repo-sync` route answers 404. Called per request, so a slot that comes
  // up after the listener binds is still found.
  repoSync?: (project: string) => (() => RepoSyncRequestResult) | undefined
  // #2230: a hosted project's policy set, the merged policies of its bound repos,
  // when the project has one. Undefined for a local project, whose policies are
  // its policy.json. Called per request, like repoSync.
  hostedPolicies?: (project: string) => (() => MergedPolicySet) | undefined
  // ADR-235 — test seam for the PR-verdict runner (`POST /pr-verdict`). Absent,
  // the route uses the real one: isomorphic-git clones and the real extractor.
  prVerdict?: PrVerdictRunner
  // The span meter (ADR-316) behind GET /usage/spans. The daemon passes its one meter;
  // absent, the route answers 503.
  spanMeter?: SpanMeter
  // The local Recon runner behind POST /recon/runs (rest-api.md, the Recon run routes). One per
  // daemon, shared by both mounts, so its one-run-per-project limit holds across them.
  reconRunner?: LocalReconRunner
  // The explore sessions behind /recon/explore (recon-explore.md, neat-infra#502). One per daemon,
  // shared by both mounts, so its one-session-per-project limit holds across them.
  reconExplore?: ReconExploreSessions
  // ADR-302: commits a graph write before it is acknowledged, on a durable hosted
  // tenant. Absent, it comes from the environment (NEAT_GRAPH_DURABLE=1); `null`
  // turns it off. A local daemon has none and acknowledges as before.
  graphCommit?: GraphCommitter | null
  // #871 — test seam for the manual poll trigger (POST /connectors/:id/poll).
  // Defaults to runConnectorPoll; tests inject a stub so the trigger's wiring
  // is verifiable without a live provider round-trip.
  runPoll?: typeof runConnectorPoll
  // How long POST /connectors/:id/poll waits for a running loop's tick in progress (#2637). Tests shorten it.
  manualPollWaitMs?: number
  // §6 (project-identity.md) — the `neat-binding` line this daemon stamps on
  // every response ("project=<name> (<id>) · binding=<local|hosted@org> ·
  // daemon=<endpoint|pid:port>"). The daemon computes it (daemon-binding.ts,
  // from its hosted env or its project's committed .neat/ identity) and passes
  // it here; tests inject it directly. Unset → no header (a legacy multi-project
  // daemon has no single identity).
  bindingHeader?: string
  // The retained static layers `?ref=` reads are answered from (ADR-278). One
  // registry per daemon. Absent, the API makes its own with the default
  // retention; tests pass one to set the count, the TTL and the clock.
  refs?: RefRegistry
  // Test seam for how a layer is built (`POST /refs`): the checkout and the
  // extractor. Absent, a layer is read from git and extracted for real.
  refBuild?: BuildLayerDeps
}

interface SerializedGraph {
  nodes: GraphNode[]
  edges: GraphEdge[]
  sourceBaselines: SourceBaseline[]
}

// Whether the agent-session layer is served at all (agent-sessions.md §4, §6):
// only with recording on, and never by a public-read daemon. Read per request so
// it follows the same env the recorder and the submit route read.
function sessionLayerServed(ctx: { publicRead: boolean }): boolean {
  return !ctx.publicRead && sessionRecordingEnabled()
}

function isSessionLayerEdge(e: GraphEdge): boolean {
  return e.type === EdgeType.TOUCHED || isAgentSessionNodeId(e.source) || isAgentSessionNodeId(e.target)
}

// A serialized graph with the agent-session layer taken out, for a read that
// must not serve it.
function withoutSessionLayer(serialized: SerializedGraph): SerializedGraph {
  return {
    ...serialized,
    nodes: serialized.nodes.filter((n) => !isAgentSessionNodeId(n.id)),
    edges: serialized.edges.filter((e) => !isSessionLayerEdge(e)),
  }
}

function serializeGraph(
  graph: NeatGraph,
  sourceBaselines: SourceBaseline[] = readSourceBaselines(graph),
): SerializedGraph {
  const nodes: GraphNode[] = []
  graph.forEachNode((_id, attrs) => {
    nodes.push(attrs)
  })
  const edges: GraphEdge[] = []
  graph.forEachEdge((_id, attrs) => {
    edges.push(attrs)
  })
  return { nodes, edges, sourceBaselines }
}

function projectFromReq(
  req: FastifyRequest,
  singleProject?: string,
  registry?: Projects,
): string {
  // `:project` is optional in the URL — the request hits either
  // /projects/:project/X or the unprefixed /X.
  const params = req.params as { project?: string }
  const named = params.project
  // ADR-096 §4 — "the daemon is the project." On a per-project daemon a bare
  // /X needs no project name to disambiguate: it means this daemon's one
  // project. The legacy `default` alias maps to it too, so an agent wired with
  // only NEAT_CORE_URL (no project arg, no NEAT_DEFAULT_PROJECT) reaches the
  // real project without naming it. An explicit real name still routes as
  // given.
  if (singleProject) {
    return named === undefined || named === DEFAULT_PROJECT ? singleProject : named
  }
  if (named !== undefined) return named
  // Unprefixed against a registry daemon (ADR-229 §4). The same reading holds
  // whenever there is only one project to mean: a daemon hosting exactly one
  // resolves a bare /X to it, rather than to the `default` literal — which
  // answers "project not found" to a caller that named no project (#1157).
  // Several hosted, and the `default` coercion stands, so an explicitly
  // registered `default` still wins where one exists.
  const hosted = registry?.list() ?? []
  return hosted.length === 1 ? hosted[0]! : DEFAULT_PROJECT
}

function resolveProject(
  registry: Projects,
  req: FastifyRequest,
  reply: FastifyReply,
  bootstrap?: BuildApiOptions['bootstrap'],
  singleProject?: string,
): ProjectContext | null {
  const name = projectFromReq(req, singleProject, registry)
  const ctx = registry.get(name)
  if (!ctx) {
    // Issue #340 — registered but still bootstrapping: surface 503 so the
    // probe consumer knows the project is real and incoming, not missing.
    const phase = bootstrap?.status(name)
    if (phase === 'bootstrapping') {
      void reply.code(503).send({ ready: false, project: name, status: 'bootstrapping' })
      return null
    }
    if (phase === 'broken') {
      void reply.code(503).send({ ready: false, project: name, status: 'broken' })
      return null
    }
    // The project isn't in this daemon's hosted set. The shared machine-wide
    // registry may still know it because another daemon serves it — so a bare
    // "project not found" reads as "no such project" when the truth is "not
    // here." GET /projects marks which projects this core hosts (`hostedHere`);
    // point the caller there rather than let it trust the wrong daemon (#884).
    // An unprefixed request that landed on the `default` coercion never named a
    // project, so "does not host that project" describes a name the caller
    // didn't choose. Where several are hosted and none is `default`, name them
    // (ADR-229 §4) rather than send the caller to GET /projects to find out.
    const unnamed = (req.params as { project?: string }).project === undefined
    const hosted = registry.list()
    const hint =
      unnamed && name === DEFAULT_PROJECT && hosted.length > 1
        ? `This daemon hosts ${hosted.length} projects and none is named \`default\`: ${hosted.join(', ')}. Name one as /projects/<name>/… , or reach that project's own daemon.`
        : 'This daemon does not host that project. GET /projects lists what it serves (see hostedHere).'
    void reply.code(404).send({
      error: 'project not found',
      project: name,
      hint,
    })
    return null
  }
  return ctx
}

function buildLegacyRegistry(opts: BuildApiOptions): Projects {
  if (opts.projects) return opts.projects
  if (!opts.graph) {
    throw new Error('buildApi: either `projects` or `graph` must be provided')
  }
  const registry = new ProjectsClass()
  // pathsForProject only matters here for the snapshot/embeddings paths
  // routes never read; the ingest paths come from explicit options below.
  const paths = pathsForProject(DEFAULT_PROJECT, '')
  registry.set(DEFAULT_PROJECT, {
    graph: opts.graph,
    scanPath: opts.scanPath,
    paths: {
      snapshotPath: paths.snapshotPath,
      errorsPath: opts.errorsPath ?? paths.errorsPath,
      staleEventsPath: opts.staleEventsPath ?? paths.staleEventsPath,
      embeddingsCachePath: paths.embeddingsCachePath,
      policyViolationsPath: paths.policyViolationsPath,
      ...(opts.findingsPath !== undefined ? { findingsPath: opts.findingsPath } : {}),
      ...(opts.extractionsPath !== undefined ? { extractionsPath: opts.extractionsPath } : {}),
      ...(opts.gateRunsPath !== undefined ? { gateRunsPath: opts.gateRunsPath } : {}),
      ...(opts.externalQaRunsPath !== undefined ? { externalQaRunsPath: opts.externalQaRunsPath } : {}),
    },
    searchIndex: opts.searchIndex,
  })
  return registry
}

// What a read route reads (ADR-278, ref-views.md §5.2, §6). With no `ref` it is
// the live graph, as it always was. With one it is the view resolved here, once,
// at the start of the request: every later step of the request reads this same
// object, so a mutation landing while the handler awaits never reaches its answer.
//
// `?env=` narrows it to one environment, in the same place (env-dimension.md §7).
// A derived read always answers for one: the named environment, else the default.
// A raw read (`/graph`, `/graph/node/:id`, `/source-baselines`, and the reads that
// hand back stored records rather than answer a question) stays every environment's
// unless one is named.
interface ReadTarget {
  graph: NeatGraph
  view?: RefView
  /** The graph before the environment narrowed it: the live graph or the ref's view. */
  whole: NeatGraph
  /** The environment the answer is for, when it was narrowed to one. */
  env?: string
  /** Runtime edges of other environments the narrowing left out. */
  otherEnvEdges?: number
  /** Whether any of those name no environment. */
  unlabelled?: boolean
}

// `resolve` picks the environment the way `derived` does but keeps the graph whole,
// for a read that counts on the whole graph itself (the evidence line).
type ReadMode = 'derived' | 'resolve' | 'raw'

const REF_ERRORS: Record<RefErrorCode, { status: 404 | 409; error: string }> = {
  ref_not_found: { status: 404, error: 'ref not found' },
  ref_evicted: { status: 404, error: 'ref was evicted' },
  ref_building: { status: 409, error: 'ref is still building' },
  ref_failed: { status: 409, error: 'ref failed to build' },
  ref_ambiguous: { status: 409, error: 'ref names more than one repository' },
}

// A read that names a ref is answered from that ref or refused with a fixed
// code. It is never answered from the live graph instead.
async function resolveRead(
  refs: RefRegistry,
  proj: ProjectContext,
  req: FastifyRequest,
  reply: FastifyReply,
  mode: ReadMode,
  // #2759: `hint` is used when no `env` is named (an incident's own environment, or one `ask` read from the
  // question); `codeAlone` answers from the code alone where the default would be the refusal.
  opts: { hint?: string; codeAlone?: boolean } = {},
): Promise<ReadTarget | null> {
  const ref = resolveRef(refs, proj, req, reply)
  if (!ref) return null
  const asked = (req.query as { env?: unknown } | undefined)?.env
  if (asked !== undefined && typeof asked !== 'string') {
    void reply.code(400).send({ error: 'env must be a single environment name' })
    return null
  }
  const named = asked ?? opts.hint
  if (named === undefined && mode === 'raw') return ref
  const resolved = resolveEnvironment(ref.graph, {
    ...(named !== undefined ? { env: named } : { productionEnv: await readProductionEnv(proj.scanPath) }),
  })
  if ('refused' in resolved && opts.codeAlone) {
    return { ...ref, graph: codeOnly(ref.graph), env: CODE_ONLY, otherEnvEdges: countOtherEnvEdges(ref.graph, CODE_ONLY) }
  }
  if ('refused' in resolved) {
    void refuseEnvironment(reply, new EnvironmentRequiredError(resolved.environments))
    return null
  }
  if (mode === 'resolve') return { ...ref, env: resolved.env }
  const narrowed = envView(ref.graph, resolved.env)
  return { ...ref, graph: narrowed.graph, env: resolved.env, otherEnvEdges: narrowed.otherEnvEdges, unlabelled: narrowed.unlabelled }
}

// The ref half of a read: the live graph, or the view a named ref resolves to.
function resolveRef(
  refs: RefRegistry,
  proj: ProjectContext,
  req: FastifyRequest,
  reply: FastifyReply,
): ReadTarget | null {
  const raw = (req.query as { ref?: unknown } | undefined)?.ref
  if (raw === undefined) return { graph: proj.graph, whole: proj.graph }
  const refuse = (code: RefErrorCode, detail?: string): null => {
    const { status, error } = REF_ERRORS[code]
    void reply.code(status).send({
      error,
      code,
      ref: typeof raw === 'string' ? raw : null,
      project: proj.name,
      ...(detail ? { detail } : {}),
      hint: 'POST /refs { repository, sha } builds a ref. GET /refs lists the ones retained.',
    })
    return null
  }
  if (typeof raw !== 'string') return refuse('ref_not_found')
  const found = refs.find(proj.name, raw)
  if ('missing' in found) return refuse(found.missing)
  const entry = found.entry
  if (entry.status === 'building') return refuse('ref_building')
  if (entry.status === 'failed' || !entry.layer) return refuse('ref_failed', entry.error)
  const view = resolveView(refs, entry, proj.graph)
  return { graph: view.graph, view, whole: view.graph }
}

// A read that names no environment on a project with several, none of them its
// production one (ADR-280 decision 4): refused with the environments it could name.
function refuseEnvironment(reply: FastifyReply, err: EnvironmentRequiredError) {
  return reply.code(409).send({ error: err.message, code: err.code, environments: err.environments })
}

// Every answer from a view carries its `ref` block (ref-views.md §5.3), and every
// answer narrowed to one environment says which, with the runtime edges of others
// it left out, so narrowing is never silent (env-dimension.md §7).
function withRef<T extends object>(
  read: ReadTarget,
  body: T,
  leftOut?: string,
): T & { ref?: RefBlock; env?: string; otherEnvEdges?: number; notCounted?: string } {
  return {
    ...body,
    ...(read.view ? { ref: read.view.ref } : {}),
    ...(read.env === CODE_ONLY ? { codeOnly: true, otherEnvEdges: read.otherEnvEdges ?? 0 } : read.env !== undefined ? { ...envField(read.env), otherEnvEdges: read.otherEnvEdges ?? 0 } : {}),
    ...(leftOut ? { notCounted: leftOut } : {}),
  }
}

/**
 * `withRef` for the reads that took no environment before #2759 (ask, expand, relate): a project that labels nothing,
 * with nothing left out, gets the answer exactly as before, with no environment fields.
 */
function answered<T extends object>(read: ReadTarget, body: T, leftOut?: string): T {
  if (read.env === ENV_UNKNOWN && !read.otherEnvEdges && !leftOut && !read.view) return body
  return withRef(read, body, leftOut)
}

/** What the answer to `ask` left out because nothing names its environment, or because only another one has it. */
function leftOutOf(
  read: ReadTarget,
  ask: (graph: NeatGraph) => Iterable<string>,
  more: Omit<ElsewhereInput, 'whole' | 'narrowed' | 'env' | 'ask'> = {},
): string | undefined {
  if (read.env === undefined) return undefined
  const unlabelled = read.unlabelled ? notCounted(read.whole, read.graph, ask) : undefined
  const other = elsewhere({ whole: read.whole, narrowed: read.graph, env: read.env, ask, ...more })
  return [unlabelled, other].filter(Boolean).join(' ') || undefined
}

/**
 * `read` for an incident's own environment (#2759): the same resolved graph narrowed again, never resolved anew, so
 * a request keeps the graph it resolved at its start. Unchanged when `env` was named or the incident names none.
 */
function forIncident(read: ReadTarget, req: FastifyRequest, incident: ErrorEvent | undefined): ReadTarget {
  if (!incident?.env || (req.query as { env?: unknown } | undefined)?.env !== undefined || read.env === undefined) return read
  const env = normalizeEnv(incident.env)
  if (env === read.env) return read
  const narrowed = envView(read.whole, env)
  return { ...read, graph: narrowed.graph, env, otherEnvEdges: narrowed.otherEnvEdges, unlabelled: narrowed.unlabelled }
}

/** The recorded failures `read`'s answer uses (env-dimension.md §7, #2759). */
function failuresOf(read: ReadTarget, incidents: ErrorEvent[]): FailuresFor {
  if (read.env === undefined) return { kept: incidents, unplaced: 0, elsewhere: new Map() }
  return failuresFor(incidents, read.env, namedEnvironments(read.whole))
}

/** Every node id an `ask` answer names, in its matches or in its facts' text: what the answer reaches. */
function nodesNamed(graph: NeatGraph, answer: AskResult): Set<string> {
  const out = new Set(answer.matched.map((m) => m.nodeId).filter((id) => graph.hasNode(id)))
  const text = answer.sections.flatMap((s) => s.facts.map((f) => f.text)).join('\n')
  // An id counts where it stands whole: `service:shop` isn't named by `service:shop-api`.
  const whole = (at: number, id: string) => !/[\w./:@-]/.test(text[at + id.length] ?? ' ') && !/[\w./:@-]/.test(text[at - 1] ?? ' ')
  graph.forEachNode((id) => {
    if (out.has(id)) return
    for (let at = text.indexOf(id); at !== -1; at = text.indexOf(id, at + 1)) if (whole(at, id)) { out.add(id); return }
  })
  return out
}

const reachedFrom = (graph: NeatGraph, nodeId: string, depth?: number): string[] => getBlastRadius(graph, nodeId, depth).affectedNodes.map((n) => n.nodeId)

// The policies a node is matched against, or why they can't be read (#2291).
type ApplicablePolicySource = { ok: true; policies: Policy[] } | { ok: false; error: string; details: string }

interface RouteContext {
  registry: Projects
  // The retained static layers, and how a new one is built (ADR-278).
  refs: RefRegistry
  refBuild?: BuildLayerDeps
  startedAt: number
  incidentStreamToken?: string
  incidentReplayDurable: boolean
  generalAuthToken?: string
  // Whether GETs pass anonymously (NEAT_PUBLIC_READ or the buildApi option). The
  // agent-session layer is never served when it is on (agent-sessions.md §6).
  publicRead: boolean
  // Where the routes are getting mounted. `'root'` is the legacy unprefixed
  // mount that historically resolved every request to the `default` project;
  // `'project'` is the `/projects/:project` plugin scope where the project
  // segment is always present. The /health handler branches on this so the
  // root mount can answer daemon-wide while the scoped mount stays
  // per-project (issue #343).
  scope: 'root' | 'project'
  // Legacy callers passed `errorsPath`/`staleEventsPath` explicitly and
  // expected absent values to disable the read. Track that intent so the
  // /incidents handlers don't accidentally read a phantom file.
  errorsPathFor: (ctx: ProjectContext) => string | undefined
  staleEventsPathFor: (ctx: ProjectContext) => string | undefined
  // policy.json lives at the project root (per ADR-042 §File location), not
  // under neat-out/. Routes that read it map a project context to the path.
  policyFilePathFor: (ctx: ProjectContext) => string | undefined
  hostedPolicies?: BuildApiOptions['hostedPolicies']
  // The project's policy sources, as the policy routes read them: a hosted
  // project's merged set (#2230), else its policy.json.
  policySourcesFor: (ctx: ProjectContext) => Promise<PolicySources>
  // The policies the applicable-policy reads (GET /policies/applicable, the incident
  // card) match a node against: every variant of a hosted project's merged set, else its
  // policy.json. No spec is read (#2291).
  applicablePoliciesFor: (ctx: ProjectContext) => Promise<ApplicablePolicySource>
  // The OpenAPI coverage GET /graph/divergences takes: a hosted project's merged set, each
  // repo's rules against its own specs, else its policy.json. Degrades to none (#2291).
  specCoverageFor: (ctx: ProjectContext) => Promise<SpecCoverage[]>
  // Issue #340 — flips per-project routes from 404 to 503 while a slot is
  // still extracting.
  bootstrap?: BuildApiOptions['bootstrap']
  // ADR-096 §4 — the per-project daemon's one project. When set, unprefixed
  // (and `default`-named) requests resolve to it instead of the `default`
  // project. Absent for the legacy multi-project daemon.
  singleProject?: string
  // #1293 — the on-demand repo-sync trigger for a project, when it has one.
  repoSync?: BuildApiOptions['repoSync']
  // ADR-235 — computes a PR verdict. One runner for the whole daemon, shared by
  // both mounts, so its one-at-a-time limit holds across them.
  prVerdict: PrVerdictRunner
  spanMeter?: SpanMeter
  reconRunner: LocalReconRunner
  reconExplore: ReconExploreSessions
  // ADR-302: set on a durable hosted tenant only.
  graphCommit?: GraphCommitter
  // #871 — the poll executor the manual trigger runs; defaults to
  // runConnectorPoll, overridable for tests.
  runPoll: typeof runConnectorPoll
  manualPollWaitMs?: number
}

// ADR-302: on a durable hosted tenant a graph write is acknowledged only once the
// graph it produced is saved and the snapshot sidecar has committed it. A refused
// commit (the fence: a newer instance owns the archive) answers 503 with
// Retry-After, so the client retries and lands on the instance that owns it. The
// write stays applied in memory; a retry restates it. No committer, no change.
async function committed(ctx: RouteContext, proj: ProjectContext, reply: FastifyReply): Promise<boolean> {
  if (!ctx.graphCommit) return true
  const outcome = await ctx.graphCommit({ project: proj.name, graph: proj.graph, snapshotPath: proj.paths.snapshotPath })
  if (outcome.ok) return true
  console.warn(`neat: graph write for project "${proj.name}" not acknowledged: ${outcome.reason}`)
  void reply
    .code(503)
    .header('retry-after', String(GRAPH_COMMIT_RETRY_AFTER_SECONDS))
    .send({ error: 'graph write not committed; retry', project: proj.name, reason: outcome.reason })
  return false
}

// Registers every project-scoped route on `scope`. Called twice from
// buildApi: once on the root app (so /graph etc. land at default), once
// inside a `register(_, { prefix: '/projects/:project' })` plugin so the
// same handlers run when the URL names a project explicitly.
// One scan diff at a time per daemon (two scratch extractions each).
let scanDiffBusy = false

// The flow proposal reads only a resolved suite's flows and testData; budgets, personas and
// platforms come from the preset and play no part, so the read passes this neutral one.
const PROPOSAL_PRESET: ReconSuitePreset = { budgets: { minutes: 0, fixAttempts: 0 }, personas: [], platforms: [] }

function registerRoutes(scope: FastifyInstance, ctx: RouteContext): void {
  const { registry, startedAt, errorsPathFor, staleEventsPathFor } = ctx

  // SSE event stream (ADR-051 #1). Dual-mounted: hits /events for default
  // project and /projects/:project/events when scoped. The handler keeps
  // the connection open and writes one frame per bus envelope whose
  // `project` matches.
  scope.get<{ Params: { project?: string } }>('/events', (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    handleSse(req, reply, { project: proj.name })
  })

  // Hosted Sniper consumes only the lean incident trigger. This route has its
  // own bearer check, including when ordinary graph GETs are public-read or
  // authenticated by a proxy. The general /events stream can carry graph
  // attributes and must never be used by an external trigger bridge.
  scope.get<{ Params: { project?: string } }>(
    '/incident-triggers',
    { config: BEARER_DELEGATED },
    (req, reply) => {
      const token = ctx.incidentStreamToken
      if (!token || Buffer.byteLength(token, 'utf8') < 32 || token === ctx.generalAuthToken || !ctx.incidentReplayDurable) {
        return reply.code(503).send({ error: 'incident trigger stream unavailable' })
      }
      const header = req.headers.authorization
      const supplied = typeof header === 'string' && header.startsWith('Bearer ')
        ? Buffer.from(header.slice('Bearer '.length), 'utf8')
        : undefined
      const expected = Buffer.from(token, 'utf8')
      if (!supplied || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return reply.code(401).send({ error: 'unauthorized' })
      }
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const errorsPath = errorsPathFor(proj)
      if (!errorsPath) return reply.code(503).send({ error: 'incident replay unavailable' })
      let replay: ReturnType<typeof loadIncidentReplay>
      try {
        const cursor = req.headers['last-event-id']
        if (Array.isArray(cursor)) throw new Error('invalid cursor')
        replay = loadIncidentReplay(errorsPath, cursor)
      } catch { return reply.code(409).send({ error: 'incident replay unavailable' }) }
      handleSse(req, reply, { project: proj.name, incidentOnly: true, incidentReplay: replay })
    },
  )

  // The project feed (rest-api.md): one newest-first page across the incident,
  // finding and extraction ledgers, for the hosted News page through the control
  // plane's GET-only proxy. Identifiers and counts only. An unreadable ledger is
  // listed in `unavailable` rather than failing the page.
  scope.get<{ Params: { project?: string }; Querystring: { limit?: string; before?: string } }>('/feed', (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    let query: ReturnType<typeof parseFeedQuery>
    try {
      query = parseFeedQuery(req.query ?? {})
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message })
    }
    return reply.send(
      buildFeed(
        {
          errorsPath: errorsPathFor(proj),
          ...(proj.paths.findingsPath ? { findingsPath: proj.paths.findingsPath } : {}),
          ...(proj.paths.extractionsPath ? { extractionsPath: proj.paths.extractionsPath } : {}),
          ...(proj.paths.gateRunsPath ? { gateRunsPath: proj.paths.gateRunsPath } : {}),
        },
        query,
      ),
    )
  })

  // The finding trigger stream (ADR-279, finding-triggers.md §6), beside the
  // incident one and under the same rules: the dedicated stream bearer, checked
  // here whatever the general auth mode is, and the same operator assertion
  // that the ledgers are durable. It replays findings.ndjson and then carries
  // each `finding` event for this project. Nothing else travels on it.
  scope.get<{ Params: { project?: string } }>(
    '/finding-triggers',
    { config: BEARER_DELEGATED },
    (req, reply) => {
      const token = ctx.incidentStreamToken
      if (!token || Buffer.byteLength(token, 'utf8') < 32 || token === ctx.generalAuthToken || !ctx.incidentReplayDurable) {
        return reply.code(503).send({ error: 'finding trigger stream unavailable' })
      }
      const header = req.headers.authorization
      const supplied = typeof header === 'string' && header.startsWith('Bearer ')
        ? Buffer.from(header.slice('Bearer '.length), 'utf8')
        : undefined
      const expected = Buffer.from(token, 'utf8')
      if (!supplied || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return reply.code(401).send({ error: 'unauthorized' })
      }
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const findingsPath = proj.paths.findingsPath
      if (!findingsPath) return reply.code(503).send({ error: 'finding replay unavailable' })
      let replay: ReturnType<typeof loadFindingReplay>
      try {
        const cursor = req.headers['last-event-id']
        if (Array.isArray(cursor)) throw new Error('invalid cursor')
        replay = loadFindingReplay(findingsPath, cursor)
      } catch { return reply.code(409).send({ error: 'finding replay unavailable' }) }
      handleFindingTriggers(req, reply, { project: proj.name, replay })
    },
  )

  // Per-project /health stays scoped. The unscoped `/health` at the root
  // mount is handled by the daemon-wide handler below (issue #343) —
  // daemon-wide readiness mustn't pivot on whether the `default` project
  // exists. The scoped variant carries the bootstrap-aware shape from
  // issue #340.
  if (ctx.scope === 'project') {
    scope.get<{ Params: { project?: string } }>('/health', async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const uptimeMs = Date.now() - startedAt
      // #883 — surface the most recent extraction pass's coverage so a caller
      // can tell the graph is partial. Best-effort: absent sidecar → no field,
      // never an error.
      const coverage = await readExtractionHealth(
        extractionHealthPathFor(proj.paths.errorsPath),
      )
      return {
        ok: true,
        project: proj.name,
        uptimeMs,
        // Legacy fields kept additively. The web shell's StatusBar reads
        // nodeCount / edgeCount; ADR-061's HealthResponseSchema validates
        // the canonical triple and lets the extras pass through.
        uptime: Math.floor(uptimeMs / 1000),
        nodeCount: proj.graph.order,
        edgeCount: proj.graph.size,
        // The shared breakdown (#2327): the same parts every surface reports.
        size: graphSize(proj.graph, { project: proj.name }),
        lastUpdated: new Date().toISOString(),
        ...(coverage ? { coverage } : {}),
        // #1678: incidents the sink refused, held for retry, and those lost.
        incidentSink: incidentRetry.health(proj.name),
      }
    })
  }

  scope.get<{ Params: { project?: string } }>('/graph', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const read = await resolveRead(ctx.refs, proj, req, reply, 'raw')
    if (!read) return
    const serialized = serializeGraph(read.graph, read.view?.sourceBaselines)
    return withRef(read, sessionLayerServed(ctx) ? serialized : withoutSessionLayer(serialized))
  })

  // The source evidence alone (source-baseline.md): which commit each bound
  // repository's graph was built from, without the nodes and edges that
  // `GET /graph` sends beside it. A reader that needs only the commit asks here.
  scope.get<{ Params: { project?: string } }>('/source-baselines', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const read = await resolveRead(ctx.refs, proj, req, reply, 'raw')
    if (!read) return
    return withRef(read, { sourceBaselines: read.view?.sourceBaselines ?? readSourceBaselines(read.graph) })
  })

  // The evidence line (evidence-line.md, neat-infra#529): the production edges in
  // scope, the runtime edges of other environments left out, the runtime edges a ref
  // view hides and an incomplete layer's counts, for the project or a ref's view, in
  // one environment. The dashboard prints these and never recounts.
  scope.get<{ Params: { project?: string } }>('/graph/evidence', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    // Resolved, never narrowed: the line counts on the whole graph, so a copy would go unread.
    const read = await resolveRead(ctx.refs, proj, req, reply, 'resolve')
    if (!read) return
    const ref = read.view?.ref
    // Whether the counted environment is the project's production one is decided here, so a
    // reader (the Action) never needs the project's `productionEnv` (action-hosted-seam.md).
    const productionEnv = await readProductionEnv(proj.scanPath)
    const line = evidenceLine({
      graph: read.whole,
      env: read.env as string,
      productionEnv,
      ...(ref
        ? {
            view: {
              hiddenRuntimeEdges: ref.hiddenRuntimeEdges,
              building:
                ref.extractionErrors !== undefined || ref.skippedFiles !== undefined
                  ? { extractionErrors: ref.extractionErrors ?? 0, skippedFiles: ref.skippedFiles ?? 0 }
                  : null,
            },
          }
        : {}),
    })
    return ref ? { ...line, ref } : line
  })

  // Per-service coverage (service-coverage.md, neat#2085): the facts behind the
  // hosted omniscience score, so the control plane relays them and never re-derives
  // the graph's rules. One environment, resolved like every derived read; the live
  // graph only, since a ref's static layer has no extraction-health record.
  scope.get<{ Params: { project?: string } }>('/graph/coverage', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    if ((req.query as { ref?: unknown } | undefined)?.ref !== undefined) {
      return reply.code(400).send({ error: 'coverage answers for the live graph only; it takes no ref' })
    }
    const read = await resolveRead(ctx.refs, proj, req, reply, 'resolve')
    if (!read) return
    const health = await readExtractionHealth(extractionHealthPathFor(proj.paths.errorsPath))
    return serviceCoverage(read.whole, read.env as string, health)
  })

  scope.get<{ Params: { project?: string; id: string } }>(
    '/graph/node/:id',
    async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const read = await resolveRead(ctx.refs, proj, req, reply, 'raw')
      if (!read) return
      const { id } = req.params
      if (!read.graph.hasNode(id) || (isAgentSessionNodeId(id) && !sessionLayerServed(ctx))) {
        return reply.code(404).send(withRef(read, { error: 'node not found', id }))
      }
      return withRef(read, { node: read.graph.getNodeAttributes(id) as GraphNode })
    },
  )

  scope.get<{ Params: { project?: string; id: string } }>(
    '/graph/edges/:id',
    async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const { id } = req.params
      const served = sessionLayerServed(ctx)
      if (!proj.graph.hasNode(id) || (isAgentSessionNodeId(id) && !served)) {
        return reply.code(404).send({ error: 'node not found', id })
      }
      const keep = (e: GraphEdge): boolean => served || !isSessionLayerEdge(e)
      const inbound = proj.graph
        .inboundEdges(id)
        .map((e) => proj.graph.getEdgeAttributes(e) as GraphEdge)
        .filter(keep)
      const outbound = proj.graph
        .outboundEdges(id)
        .map((e) => proj.graph.getEdgeAttributes(e) as GraphEdge)
        .filter(keep)
      return { inbound, outbound }
    },
  )

  // Agent-session reads (ADR-287, agent-sessions.md §8). Which recorded sessions
  // touched a file and what they did to it, and the inverse. Skip-layer reads over
  // the graph, so they move no first-party answer; the get_file_sessions MCP tool
  // calls the first. An empty list (not a 404) when the file is in the graph but no
  // session touched it; a 404 only when the node itself is absent.
  scope.get<{ Params: { project?: string; nodeId: string } }>(
    '/graph/file-sessions/:nodeId',
    async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const read = await resolveRead(ctx.refs, proj, req, reply, 'raw')
      if (!read) return
      // Recording off, or a public-read daemon: the layer is not served, and the
      // answer is the empty list whatever the node (agent-sessions.md §4, §6).
      if (!sessionLayerServed(ctx)) return withRef(read, { count: 0, sessions: [] })
      const { nodeId } = req.params
      if (!read.graph.hasNode(nodeId)) {
        return reply.code(404).send(withRef(read, { error: 'node not found', id: nodeId }))
      }
      const sessions = sessionsTouchingFile(read.graph, nodeId)
      return withRef(read, { count: sessions.length, sessions })
    },
  )

  scope.get<{ Params: { project?: string; nodeId: string } }>(
    '/graph/session-files/:nodeId',
    async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const read = await resolveRead(ctx.refs, proj, req, reply, 'raw')
      if (!read) return
      if (!sessionLayerServed(ctx)) return withRef(read, { count: 0, files: [] })
      const { nodeId } = req.params
      if (!read.graph.hasNode(nodeId)) {
        return reply.code(404).send(withRef(read, { error: 'node not found', id: nodeId }))
      }
      const files = filesTouchedBySession(read.graph, nodeId)
      return withRef(read, { count: files.length, files })
    },
  )

  // Transitive dependencies (issue #144). BFS outbound to depth N, returning
  // a flat list with distance + edgeType + provenance per dependency.
  // Default depth 3, max 10. The MCP get_dependencies tool calls this.
  scope.get<{
    Params: { project?: string; nodeId: string }
    Querystring: { depth?: string }
  }>('/graph/dependencies/:nodeId', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const read = await resolveRead(ctx.refs, proj, req, reply, 'derived')
    if (!read) return
    const { nodeId } = req.params
    if (!read.graph.hasNode(nodeId)) {
      return reply.code(404).send(withRef(read, { error: 'node not found', id: nodeId }))
    }
    const depth = req.query.depth ? Number(req.query.depth) : TRANSITIVE_DEPENDENCIES_DEFAULT_DEPTH
    if (!Number.isFinite(depth) || depth < 1 || depth > TRANSITIVE_DEPENDENCIES_MAX_DEPTH) {
      return reply.code(400).send({
        error: `depth must be an integer in [1, ${TRANSITIVE_DEPENDENCIES_MAX_DEPTH}]`,
      })
    }
    return withRef(
      read,
      getTransitiveDependencies(read.graph, nodeId, depth),
      leftOutOf(read, (g) => getTransitiveDependencies(g, nodeId, depth).dependencies.map((d) => d.nodeId)),
    )
  })

  // Observed-only dependencies (issue #578). The runtime CALLS a node makes,
  // file-grained — and, for a ServiceNode, the OBSERVED edges of the files it
  // owns, since the call-site processor lands them on files, not the service
  // root. REST parity for the MCP get_observed_dependencies tool (issue #593);
  // the CLI observed-dependencies verb reads it too.
  scope.get<{ Params: { project?: string; nodeId: string } }>(
    '/graph/observed-dependencies/:nodeId',
    async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const { nodeId } = req.params
      if (!proj.graph.hasNode(nodeId)) {
        return reply.code(404).send({ error: 'node not found', id: nodeId })
      }
      // The answer is for one environment (ADR-280): the project's production
      // environment, else the only one present. Several, none of them production,
      // is refused with the list rather than answered for all of them at once.
      try {
        return getObservedDependencies(proj.graph, nodeId, { productionEnv: await readProductionEnv(proj.scanPath) })
      } catch (err) {
        if (err instanceof EnvironmentRequiredError) return refuseEnvironment(reply, err)
        throw err
      }
    },
  )

  // Divergence query — the thesis surface (ADR-060). Read-only, derived,
  // dual-mounted via registerRoutes. Query params filter the result set;
  // body shape is DivergenceResult.
  scope.get<{
    Params: { project?: string }
    Querystring: { type?: string; minConfidence?: string; node?: string }
  }>('/graph/divergences', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const read = await resolveRead(ctx.refs, proj, req, reply, 'derived')
    if (!read) return
    let typeFilter: Set<DivergenceType> | undefined
    if (req.query.type) {
      const candidates = req.query.type
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
      const parsed: DivergenceType[] = []
      for (const c of candidates) {
        const r = DivergenceTypeSchema.safeParse(c)
        if (!r.success) {
          return reply.code(400).send({
            error: `unknown divergence type "${c}"`,
            allowed: DivergenceTypeSchema.options,
          })
        }
        parsed.push(r.data)
      }
      typeFilter = new Set(parsed)
    }
    let minConfidence: number | undefined
    if (req.query.minConfidence !== undefined) {
      const n = Number(req.query.minConfidence)
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        return reply.code(400).send({
          error: 'minConfidence must be a number in [0, 1]',
        })
      }
      minConfidence = n
    }
    // Symbol/field-grain divergence (ADR-215) fuses the recorded incidents with
    // the graph, so read the sidecar and hand the array in. The read stays here
    // at the call site; computeDivergences stays pure. Absent/empty leaves the
    // edge-grain result identical.
    const epath = errorsPathFor(proj)
    const incidents = epath ? await readErrorEvents(epath) : []
    // The OpenAPI specs `openapi` rules name (ADR-297, §5k), read here like the
    // incidents; a hosted project's are its bound repos' (#2291). A policy.json or
    // spec that fails to load leaves its specs out; the policy routes report the error.
    const specs = await ctx.specCoverageFor(proj)
    return withRef(read, computeDivergences(read.graph, {
      ...(typeFilter ? { type: typeFilter } : {}),
      ...(minConfidence !== undefined ? { minConfidence } : {}),
      ...(req.query.node ? { node: req.query.node } : {}),
      // Its environment's recorded failures (#2759).
      incidents: failuresOf(read, incidents).kept,
      ...(specs.length > 0 ? { specs } : {}),
    }), read.unlabelled ? onlyUnlabelled(read.whole, read.graph, req.query.node) : undefined)
  })

  // ADR-061 envelope rule: list endpoints return { count, total, events }.
  // `total` is the size of the underlying collection; `count` is the size of
  // the slice we're handing back. The web shell counts on both.
  scope.get<{
    Params: { project?: string }
    Querystring: { limit?: string; since?: string }
  }>('/incidents', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const epath = errorsPathFor(proj)
    if (!epath) return { count: 0, total: 0, events: [] }
    // `since` (ISO8601) keeps the incidents stamped at or after it, before the
    // limit applies, so a caller asking "anything live?" sees the newest ones
    // however long the ledger is (ADR-261). An unparseable value is a 400.
    let events = await readErrorEvents(epath)
    if (req.query.since !== undefined) {
      const sinceMs = Date.parse(req.query.since)
      if (!Number.isFinite(sinceMs)) {
        return reply.code(400).send({ error: 'since must be an ISO8601 timestamp' })
      }
      events = events.filter((e) => {
        const t = Date.parse(e.timestamp)
        return Number.isFinite(t) && t >= sinceMs
      })
    }
    const total = events.length
    const limit = req.query.limit ? Number(req.query.limit) : INCIDENT_LIST_DEFAULT_LIMIT
    const safeLimit =
      Number.isFinite(limit) && limit > 0
        ? Math.min(limit, INCIDENT_LIST_MAX_LIMIT)
        : INCIDENT_LIST_DEFAULT_LIMIT
    // Newest first before the cut, so what `omitted` counts is always older. The ledger
    // is in write order, so it is reversed first: of two with one timestamp, the later
    // write leads.
    const sliced = newestFirst([...events].reverse()).slice(0, safeLimit)
    const omitted = total - sliced.length
    return { count: sliced.length, total, events: sliced, ...(omitted > 0 ? { omitted } : {}) }
  })

  // The span meter (ADR-316, otel-ingest.md §Span meter): OBSERVED spans this
  // daemon ingested for the project per UTC day, per boot. Counts only.
  scope.get<{ Params: { project?: string } }>('/usage/spans', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    if (!ctx.spanMeter) return reply.code(503).send({ error: 'span meter unavailable' })
    return ctx.spanMeter.read(proj.name)
  })

  // Incident episodes and their mitigation state (ADR-317, incident-mitigation.md):
  // mitigated from evidence on the failing edges, never from a merge. Pure.
  scope.get<{ Params: { project?: string }; Querystring: { limit?: string } }>('/incidents/episodes', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const epath = errorsPathFor(proj)
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      return reply.code(400).send({ error: 'limit must be a positive whole number' })
    }
    return incidentEpisodes(proj.graph, epath ? await readErrorEvents(epath) : [], limit !== undefined ? { limit } : {})
  })

  // The incident lead (ADR-264): where to start when something is failing. One
  // ranking for every surface that names a culprit (ask, the MCP session lead,
  // the search hook, investigate's fallback): onset before volume, traffic
  // sources apart.
  scope.get<{ Params: { project?: string } }>('/incidents/lead', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const epath = errorsPathFor(proj)
    return incidentLead(proj.graph, epath ? await readErrorEvents(epath) : [])
  })

  scope.get<{
    Params: { project?: string }
    Querystring: { limit?: string; edgeType?: string }
  }>('/stale-events', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const spath = staleEventsPathFor(proj)
    if (!spath) return { count: 0, total: 0, events: [] }
    const events = await readStaleEvents(spath)
    const filtered = req.query.edgeType
      ? events.filter((e) => e.edgeType === req.query.edgeType)
      : events
    const ordered = [...filtered].reverse()
    const total = ordered.length
    const limit = req.query.limit ? Number(req.query.limit) : 50
    const sliced = ordered.slice(0, Number.isFinite(limit) && limit > 0 ? limit : 50)
    return { count: sliced.length, total, events: sliced }
  })

  // Logs surface (docs/contracts/logs.md, ADR-132). Reads the bounded
  // per-(project, source) ring buffer in logs-store.ts — the only REST
  // surface allowed to; MCP's get_logs and the CLI's `neat logs` are meant
  // to call this endpoint rather than the store directly. `source` is
  // repeatable (?source=supabase&source=railway); `service`/`since` filter
  // before the `limit` cap, so `total` reflects the filtered-but-unlimited
  // size per the ADR-061 envelope rule.
  scope.get<{
    Params: { project?: string }
    Querystring: { source?: string | string[]; service?: string; limit?: string; since?: string }
  }>('/logs', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const rawSource = req.query.source
    const sources =
      rawSource === undefined ? undefined : Array.isArray(rawSource) ? rawSource : [rawSource]
    const filtered = queryLogEntries({
      projectName: proj.name,
      ...(sources && sources.length > 0 ? { source: sources } : {}),
      ...(req.query.service ? { service: req.query.service } : {}),
      ...(req.query.since ? { since: req.query.since } : {}),
    })
    const total = filtered.length
    const limit = req.query.limit ? Number(req.query.limit) : LOGS_QUERY_DEFAULT_LIMIT
    const safeLimit =
      Number.isFinite(limit) && limit > 0
        ? Math.min(limit, LOGS_QUERY_MAX_LIMIT)
        : LOGS_QUERY_DEFAULT_LIMIT
    const sliced = filtered.slice(0, safeLimit)
    return { count: sliced.length, total, logs: sliced }
  })

  // Connector status (docs/contracts/rest-api.md, connectors.md §8, ADR-136).
  // Read-only view backing the web GUI's connector view: the connectors
  // configured for this project in ~/.neat/connectors.json, each with its
  // credential redacted to the env-ref pointer (never a resolved secret) and
  // the live poll health the in-process status tracker recorded. Reads the live
  // config file, never the graph; dual-mounted per ADR-026 like every route.
  scope.get<{ Params: { project?: string } }>('/connectors', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    // Connectors are scoped to the project's own `.neat/connectors.json`
    // (ADR-273): the file IS the scope, so there is no project filter to apply.
    // A project with no scan dir has no local connectors file → empty list.
    let entries
    try {
      entries = proj.scanPath ? (await readProjectConnectors(proj.scanPath)).connectors : []
    } catch (err) {
      return reply.code(500).send({
        error: 'connectors.json failed to read',
        details: (err as Error).message,
      })
    }
    const connectors = entries.map((entry) => ({
      id: entry.id,
      provider: entry.provider,
      credentialRef: redactCredentialRef(entry.credential),
      status: getConnectorStatus(entry.id),
    }))
    // A hosted daemon's brokered connections (connectors.md §8.2): empty on a local daemon.
    return { connectors, hosted: listHostedConnectorStatus(proj.name) }
  })

  // #871 — trigger one poll of a connector on demand. An operator verifying a
  // freshly-added connector shouldn't have to wait a full interval (and, before
  // the poll loop wired up under `neat watch`, waited forever with no way to
  // force or diagnose a tick). Reuses the exact buildRegistration + runConnectorPoll
  // the background loop uses, against this project's live graph; the outcome lands
  // in the same status tracker GET /connectors reads, so the two surfaces agree.
  scope.post<{ Params: { project?: string; id: string } }>(
    '/connectors/:id/poll',
    async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const { id } = req.params
      let entries
      try {
        entries = proj.scanPath ? (await readProjectConnectors(proj.scanPath)).connectors : []
      } catch (err) {
        return reply
          .code(500)
          .send({ error: 'connectors.json failed to read', details: (err as Error).message })
      }
      const entry = entries.find((e) => e.id === id)
      if (!entry) {
        return reply.code(404).send({ error: 'connector not found', id, project: proj.name })
      }
      // The running loop's connector, with its baselines and its window (#2637). A fresh connector would start
      // from nothing, so one that keeps counts between polls could only ever report a baseline.
      const running = pollRunningConnector(proj.name, id, ctx.manualPollWaitMs)
      if (running) {
        const tick = await running
        if (tick.outcome === 'busy') {
          return reply.code(504).send({
            id,
            outcome: 'busy',
            error: 'a poll of this connector is still reading and did not finish in time, so this one was not run; try again shortly',
            status: getConnectorStatus(id),
          })
        }
        if (tick.outcome === 'error') return reply.code(502).send({ id, outcome: 'error', error: tick.error, status: getConnectorStatus(id) })
        return { id, outcome: 'ok', signalsLastPoll: tick.signalCount, ...(tick.note ? { note: tick.note } : {}), status: getConnectorStatus(id) }
      }
      const built = buildRegistration(entry, proj.graph, process.env)
      if (!built.ok) {
        // A push provider (Vercel) has nothing to poll — its data arrives via
        // the OTLP receiver — so that's a 409, distinct from a genuinely broken
        // entry (unknown provider / missing field / unresolved credential) → 400.
        return reply
          .code(built.push ? 409 : 400)
          .send({ error: built.reason, id, push: built.push ?? false })
      }
      const reg = built.registration
      const at = new Date().toISOString()
      // Same incident ledger the background poll loop writes to (ADR-185), so a
      // manual poll of an incident-emitting connector lands its build-failure
      // incident too rather than dropping it.
      const incidentsPath = errorsPathFor(proj)
      try {
        const result = await ctx.runPoll(
          reg.connector,
          {
            projectDir: proj.scanPath ?? '',
            project: proj.name,
            credentials: reg.credentials,
            ...(incidentsPath ? { errorsPath: incidentsPath } : {}),
          },
          proj.graph,
          reg.resolveTarget,
        )
        // A partial read's warning (connectors.md §8), as the background loop records it.
        const warning = reg.connector.pollWarning?.()
        recordConnectorPoll(id, { outcome: 'ok', at, signalsLastPoll: result.signalCount, ...(warning ? { warning } : {}) })
        return { id, outcome: 'ok', signalsLastPoll: result.signalCount, status: getConnectorStatus(id) }
      } catch (err) {
        const error = sanitizePollError(err)
        recordConnectorPoll(id, { outcome: 'error', at, error })
        return reply.code(502).send({ id, outcome: 'error', error, status: getConnectorStatus(id) })
      }
    },
  )

  // One handler, two paths: `/incidents/:nodeId` is the original REST name and
  // `/graph/incident-history/:nodeId` mirrors the MCP get_incident_history tool
  // so the two surfaces answer under matching names (issue #593).
  const incidentHistoryHandler = async (
    req: FastifyRequest<{
      Params: { project?: string; nodeId: string }
      Querystring: { limit?: string }
    }>,
    reply: FastifyReply,
  ): Promise<
    { count: number; total: number; events: ErrorEvent[]; omitted?: number } | undefined
  > => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const { nodeId } = req.params
    if (!proj.graph.hasNode(nodeId)) {
      reply.code(404).send({ error: 'node not found', id: nodeId })
      return
    }
    const epath = errorsPathFor(proj)
    if (!epath) return { count: 0, total: 0, events: [] }
    // Bounded read + bounded slice (#1083). A busy service accumulates far more
    // incidents than any caller needs; serializing the whole filtered set is what
    // 500'd get_incident_history on a long-running daemon. Return the most-recent
    // page and mark how many older ones we held back.
    const events = await readErrorEvents(epath)
    const filtered = events.filter((e) => incidentConcernsNode(e, nodeId))
    const total = filtered.length
    const limit = req.query.limit ? Number(req.query.limit) : INCIDENT_LIST_DEFAULT_LIMIT
    const safeLimit =
      Number.isFinite(limit) && limit > 0
        ? Math.min(limit, INCIDENT_LIST_MAX_LIMIT)
        : INCIDENT_LIST_DEFAULT_LIMIT
    // Newest first — "recent ErrorEvents filtered to a node" per the REST contract.
    const recent = newestFirst([...filtered].reverse()).slice(0, safeLimit)
    const omitted = total - recent.length
    return {
      count: recent.length,
      total,
      events: recent,
      ...(omitted > 0 ? { omitted } : {}),
    }
  }
  scope.get<{
    Params: { project?: string; nodeId: string }
    Querystring: { limit?: string }
  }>('/incidents/:nodeId', incidentHistoryHandler)
  scope.get<{
    Params: { project?: string; nodeId: string }
    Querystring: { limit?: string }
  }>('/graph/incident-history/:nodeId', incidentHistoryHandler)

  scope.get<{
    Params: { project?: string; nodeId: string }
    Querystring: { errorId?: string }
  }>('/graph/root-cause/:nodeId', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const resolved = await resolveRead(ctx.refs, proj, req, reply, 'derived')
    if (!resolved) return
    let read = resolved
    const { nodeId } = req.params
    if (!read.graph.hasNode(nodeId)) {
      return reply.code(404).send(withRef(read, { error: 'node not found', id: nodeId }))
    }
    // Load the incident store so root-cause can localize an in-process failure
    // that never crossed a graph edge (#584). When errorId is supplied the
    // named incident colours the reason; the full set is the fallback the graph
    // walk consults when no edge carried an incompatibility.
    const epath = errorsPathFor(proj)
    const all = epath ? await readErrorEvents(epath) : []
    let errorEvent: ErrorEvent | undefined
    if (req.query.errorId) {
      errorEvent = all.find((e) => e.id === req.query.errorId)
      if (!errorEvent) {
        return reply
          .code(404)
          .send(withRef(read, { error: 'error event not found', id: req.query.errorId }))
      }
    }
    // A named incident's root cause is for that incident's environment, unless `env` is named (#2759).
    read = forIncident(read, req, errorEvent)
    const failures = failuresOf(read, all)
    const incidents = failures.kept
    const result = getRootCause(read.graph, nodeId, errorEvent, incidents)
    const leftOut = leftOutOf(read, (g) => getRootCause(g, nodeId, errorEvent, incidents)?.traversalPath ?? [nodeId], {
      failures, about: [nodeId], aboutFailures: true,
    })
    if (!result) return reply.code(404).send(withRef(read, { error: 'no root cause found', id: nodeId }, leftOut))
    return withRef(read, result, leftOut)
  })

  // Known vulnerabilities in this project's dependencies, as security cards
  // (security-card.md §5, §6). Ranked findings at `imported` or above, with
  // `present` cards as context. Reads the advisory snapshot through the advisory
  // cache (advisory-cache.md §2), the one outbound step; NEAT_ADVISORIES=off
  // answers `advisories: 'disabled'` with no cards. Backs get_reachable_cves.
  // With `?ref=<key>` the cards are composed on that ref's view (ref-views.md §6,
  // ruled 2026-11-21), so a run on a pull request reads its own head's cards.
  scope.get<{
    Params: { project?: string }
    Querystring: { service?: string; ref?: string }
  }>('/graph/security/reachable-cves', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const read = await resolveRead(ctx.refs, proj, req, reply, 'raw')
    if (!read) return
    return withRef(read, await scanProjectCves(read.graph, { service: req.query.service }))
  })

  // The known vulnerabilities a change introduced, removed and left in place
  // (security-card.md §6): `base` against `head`, or the working tree when head is
  // omitted, both judged against one advisory snapshot. Each side is extracted
  // into a scratch graph, never the project's. One at a time per daemon: each
  // holds two extractions. Backs scan_diff.
  scope.get<{
    Params: { project?: string }
    Querystring: { base?: string; head?: string; service?: string }
  }>('/graph/security/scan-diff', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const base = req.query.base?.trim()
    if (!base) return reply.code(400).send({ error: 'base is required' })
    if (!proj.scanPath) return reply.code(400).send({ error: 'scan path not configured for this project', project: proj.name })
    if (scanDiffBusy) return reply.code(429).send({ error: 'a scan diff is already running on this daemon' })
    scanDiffBusy = true
    try {
      return await scanDiffLocal(proj.scanPath, { base, head: req.query.head?.trim() || undefined }, { service: req.query.service })
    } catch (err) {
      return reply.code(422).send({ error: `could not read ${base}${req.query.head ? ` or ${req.query.head}` : ''}: ${(err as Error).message}` })
    } finally {
      scanDiffBusy = false
    }
  })

  // One package's security cards and the highest reachability level they reach.
  // Backs is_reachable.
  scope.get<{
    Params: { project?: string }
    Querystring: { package?: string; version?: string; ecosystem?: string; service?: string; symbol?: string; ref?: string }
  }>('/graph/security/is-reachable', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const pkg = req.query.package?.trim()
    if (!pkg) return reply.code(400).send({ error: 'package is required' })
    const read = await resolveRead(ctx.refs, proj, req, reply, 'raw')
    if (!read) return
    return withRef(read, await isReachable(
      read.graph,
      { package: pkg, version: req.query.version, ecosystem: req.query.ecosystem, symbol: req.query.symbol?.trim() || undefined },
      { service: req.query.service },
    ))
  })

  // The security fix plan (ADR-274 fix loop, security-card.md): per dependency, the
  // one upgrade that clears its findings (`fixable`) or why it cannot be auto-fixed
  // (`skipped`), read off the reconciled card.fix.action. Read-only, it never
  // applies anything; `advisories: 'disabled'` with empty lists when
  // NEAT_ADVISORIES=off. Backs the security_fix_plan MCP tool.
  scope.get<{
    Params: { project?: string }
    Querystring: { service?: string; ref?: string }
  }>('/graph/security/fix-plan', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const read = await resolveRead(ctx.refs, proj, req, reply, 'raw')
    if (!read) return
    const result = await scanProjectCves(read.graph, { service: req.query.service })
    if (result.advisories === 'disabled') return withRef(read, { advisories: 'disabled' as const, fixable: [], skipped: [] })
    return withRef(read, { advisories: result.advisories, ...classify(result.findings) })
  })

  // The incident card (ADR-221, incident-card.md) — one composed work order for
  // an incident on this node. Backs both the get_incident_card MCP tool (pull)
  // and the monitor's incident fact kind (push, which passes ?errorId= for the
  // exact incident its bus event carried). Default (no errorId) is the node's
  // most-recent incident, and a node with none gets the same card composed from
  // the graph (ADR-244) rather than a 404. The incident read is tail-bounded in readErrorEvents
  // (#1083); the response is a single card, never the incident store.
  scope.get<{
    Params: { project?: string; nodeId: string }
    Querystring: { errorId?: string }
  }>('/graph/incident-card/:nodeId', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const resolved = await resolveRead(ctx.refs, proj, req, reply, 'derived')
    if (!resolved) return
    const { nodeId } = req.params
    if (!resolved.graph.hasNode(nodeId)) {
      return reply.code(404).send(withRef(resolved, { error: 'node not found', id: nodeId }))
    }
    const epath = errorsPathFor(proj)
    const all = epath ? await readErrorEvents(epath) : []
    const named = req.query.errorId
      ? all.find((e) => e.id === req.query.errorId) ?? (epath ? await readErrorEventById(epath, req.query.errorId) : undefined)
      : undefined
    // The card for one incident is for that incident's environment, unless `env` is named (#2759).
    const read = forIncident(resolved, req, named)
    const failures = failuresOf(read, all)
    const incidents = failures.kept
    let errorEvent: ErrorEvent | undefined
    if (req.query.errorId) {
      errorEvent = named
      if (!errorEvent) {
        return reply.code(404).send(withRef(read, { error: 'error event not found', id: req.query.errorId }))
      }
    } else {
      // The node's most-recent incident (newest timestamp), matched the same way
      // the incident-history handler matches (incidentConcernsNode, ADR-306).
      // A card composed for "now" skips a connector incident whose workload is
      // observed Ready again (#1488) — it is over, so it should not lead the card;
      // get_incident_history still carries it. An explicit errorId (the monitor's
      // push) above is exact and never filtered.
      errorEvent = [...incidents]
        .filter((e) => incidentConcernsNode(e, nodeId))
        .filter((e) => !isRecoveredK8sIncident(read.graph, e))
        .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))[0]
      // No recorded incident: the same card, composed from the graph (ADR-244).
    }
    // Applicable policies ride into the card as context (soft guardrail, ADR-108); a
    // hosted project's are its bound repos' (#2291). Policies that can't be read degrade
    // to none rather than failing the card (policy-evaluation.md).
    const applicableRead = await ctx.applicablePoliciesFor(proj)
    const policies = applicableRead.ok ? applicableRead.policies : []
    // What changed since healthy (ADR-270): against the latest baseline written
    // before this node's failure began, ranked by distance to it. Absent with no
    // ledger, no onset, or no baseline before the onset.
    let changes: ChangesSinceHealthy | undefined
    const onset = failureOnset(incidents, nodeId)
    if (epath && onset) {
      changes = await changesSinceHealthy(read.graph, path.dirname(epath), { at: onset, from: nodeId })
    }
    // Failing checks posted by a QA runner outside NEAT (recon-external-runs.md §5). A
    // public-read daemon leaves them off, and a ledger that can't be read doesn't fail the card.
    let externalRuns: ExternalQaRunRow[] = []
    if (!ctx.publicRead && proj.paths.externalQaRunsPath) {
      try {
        externalRuns = (await readExternalQaRuns(proj.paths.externalQaRunsPath)).rows
      } catch (err) {
        console.warn(`neat: external QA runs for project "${proj.name}" could not be read for the incident card: ${(err as Error).message}`)
      }
    }
    return withRef(
      read,
      errorEvent
        ? buildIncidentCard(read.graph, errorEvent, incidents, policies, changes, externalRuns)
        : composeNodeCard(read.graph, nodeId, incidents, policies, changes, externalRuns),
      leftOutOf(read, (g) => reachedFrom(g, nodeId), { failures, about: [nodeId], aboutFailures: true }),
    )
  })

  // What changed since the system was last healthy (ADR-270): object specs,
  // served flags and newly erroring edges against the latest healthy baseline
  // written before `at`. `at` defaults to the onset of the incident lead's top
  // node, so a baseline written after the failure began is never the base;
  // `from` ranks the changes by graph distance to a node. Looked up in this
  // project's own neat-out, never a caller-supplied path (#693).
  scope.get<{
    Params: { project?: string }
    Querystring: { at?: string; from?: string }
  }>('/graph/changes', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const epath = errorsPathFor(proj)
    if (req.query.at !== undefined && !Number.isFinite(Date.parse(req.query.at))) {
      return reply.code(400).send({ error: 'at must be an ISO8601 timestamp' })
    }
    if (req.query.from !== undefined && !proj.graph.hasNode(req.query.from)) {
      return reply.code(404).send({ error: 'node not found', id: req.query.from })
    }
    if (!epath) return { at: req.query.at ?? new Date().toISOString(), base: null, changes: [], provenance: Provenance.OBSERVED }
    let at = req.query.at
    if (!at) {
      const incidents = await readErrorEvents(epath)
      const top = incidentLead(proj.graph, incidents).ranked[0]
      at = (top && failureOnset(incidents, top.node)) ?? new Date().toISOString()
    }
    return changesSinceHealthy(proj.graph, path.dirname(epath), { at, ...(req.query.from ? { from: req.query.from } : {}) })
  })

  scope.get<{
    Params: { project?: string; nodeId: string }
    Querystring: { depth?: string }
  }>('/graph/blast-radius/:nodeId', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const read = await resolveRead(ctx.refs, proj, req, reply, 'derived')
    if (!read) return
    const { nodeId } = req.params
    if (!read.graph.hasNode(nodeId)) {
      return reply.code(404).send(withRef(read, { error: 'node not found', id: nodeId }))
    }
    const depth = req.query.depth ? Number(req.query.depth) : undefined
    if (depth !== undefined && (!Number.isFinite(depth) || depth < 0)) {
      return reply.code(400).send({ error: 'depth must be a non-negative number' })
    }
    return withRef(read, getBlastRadius(read.graph, nodeId, depth), leftOutOf(read, (g) => reachedFrom(g, nodeId, depth)))
  })

  // Expand — one bidirectional navigation step (ADR-189). up = inbound
  // (callers/dependents), down = outbound (callees/dependencies). Incidents
  // sharpen the per-node classification, same store the root-cause route loads.
  scope.get<{
    Params: { project?: string; nodeId: string }
    Querystring: { direction?: string }
  }>('/graph/expand/:nodeId', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    // For one environment, the default with no new argument; the code alone where the default would refuse (#2759).
    const read = await resolveRead(ctx.refs, proj, req, reply, 'derived', { codeAlone: true })
    if (!read) return
    const { nodeId } = req.params
    if (!read.graph.hasNode(nodeId)) {
      return reply.code(404).send({ error: 'node not found', id: nodeId })
    }
    const direction = req.query.direction
    if (direction !== 'up' && direction !== 'down') {
      return reply.code(400).send({ error: 'direction must be "up" or "down"' })
    }
    const epath = errorsPathFor(proj)
    const failures = failuresOf(read, epath ? await readErrorEvents(epath) : [])
    const step = (g: NeatGraph) => expandNode(g, nodeId, direction, failures.kept).neighbours.map((n) => n.node)
    return answered(read, expandNode(read.graph, nodeId, direction, failures.kept), leftOutOf(read, step, { failures, about: [nodeId] }))
  })

  // Relate — pairwise directed link-confirmation (ADR-189). Does a path run
  // between a and b, which way, and does it carry the failure end to end.
  scope.get<{
    Params: { project?: string }
    Querystring: { a?: string; b?: string; maxDepth?: string }
  }>('/graph/relate', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const { a, b } = req.query
    if (!a || !b) {
      return reply.code(400).send({ error: 'both a and b query params are required' })
    }
    const maxDepth = req.query.maxDepth ? Number(req.query.maxDepth) : undefined
    if (maxDepth !== undefined && (!Number.isFinite(maxDepth) || maxDepth < 1)) {
      return reply.code(400).send({ error: 'maxDepth must be a positive integer' })
    }
    // For one environment, as expand (#2759).
    const read = await resolveRead(ctx.refs, proj, req, reply, 'derived', { codeAlone: true })
    if (!read) return
    const onPath = (g: NeatGraph) => {
      const r = relate(g, a, b, maxDepth)
      return r.related ? [...new Set((r.paths ?? []).flatMap((p) => p.nodes ?? []))] : []
    }
    return answered(read, relate(read.graph, a, b, maxDepth), leftOutOf(read, onPath))
  })

  scope.get<{
    Params: { project?: string }
    Querystring: { q?: string; limit?: string }
  }>('/search', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const raw = (req.query.q ?? '').trim()
    if (!raw) return reply.code(400).send({ error: 'query parameter `q` is required' })
    const limit = req.query.limit ? Number(req.query.limit) : undefined
    const safeLimit =
      limit !== undefined && Number.isFinite(limit) && limit > 0 ? limit : undefined
    if (proj.searchIndex) {
      const result = await proj.searchIndex.search(raw, safeLimit)
      return {
        query: result.query,
        provider: result.provider,
        matches: result.matches.map((m) => ({ ...m.node, score: m.score })),
      }
    }
    const q = raw.toLowerCase()
    const matches: (GraphNode & { score: number })[] = []
    proj.graph.forEachNode((id, attrs) => {
      const name = (attrs as { name?: string }).name ?? ''
      if (id.toLowerCase().includes(q) || name.toLowerCase().includes(q)) {
        matches.push({ ...(attrs as GraphNode), score: 1 })
      }
    })
    return {
      query: q,
      provider: 'substring' as const,
      matches: matches.slice(0, safeLimit),
    }
  })

  // ask — the plain-language door (ADR-198). Resolves the question to nodes and
  // routes it to the existing traversals, answering with one compact,
  // provenance-tagged payload. It reads the same search index the /search route
  // holds (so entity resolution gets the embedder) and the same incident store
  // root-cause reads. Deterministic — no LLM (llm-policy.md); the agent that
  // calls it is the only model.
  scope.get<{
    Params: { project?: string }
    Querystring: { q?: string; env?: string }
  }>('/graph/ask', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const question = (req.query.q ?? '').trim()
    if (!question) return reply.code(400).send({ error: 'query parameter `q` is required' })
    // For one environment (#2759): the one the question names exactly, else the default, else the code alone.
    const hint = environmentAsked(question, namedEnvironments(proj.graph))
    const read = await resolveRead(ctx.refs, proj, req, reply, 'derived', { codeAlone: true, ...(hint ? { hint } : {}) })
    if (!read) return
    const epath = errorsPathFor(proj)
    const all = epath ? await readErrorEvents(epath) : []
    const failures = failuresOf(read, all)
    const asking = (graph: NeatGraph, incidents: ErrorEvent[]) => askGraph(graph, question, {
      ...(proj.searchIndex ? { searchIndex: proj.searchIndex } : {}),
      incidents,
      project: proj.name,
    })
    const result = await asking(read.graph, failures.kept)
    // A word for an environment the graph has no evidence in: the answer says it has seen nothing there.
    const unseenWord = hint ? undefined : environmentUnseen(question, namedEnvironments(proj.graph))
    // An environment the question's words picked is always said: its name may be an ordinary word.
    const picked = hint && req.query.env === undefined && read.env === normalizeEnv(hint) ? `This answer is for ${read.env}, named in the question.` : undefined
    const unseen = picked ?? (unseenWord && read.env !== undefined
      ? `NEAT has seen no traffic labelled "${unseenWord}", so this answer is ${read.env === CODE_ONLY ? 'from the code alone' : read.env === ENV_UNKNOWN ? 'for traffic that names no environment' : `for ${read.env}`}.`
      : undefined)
    if (read.env === undefined || (read.otherEnvEdges ?? 0) === 0 && failures.elsewhere.size === 0 && failures.unplaced === 0) return answered(read, result, unseen)
    // What it would have said with the unlabelled links in, and from every environment, taken apart.
    const here = nodesNamed(read.whole, result)
    const withUnl = read.unlabelled && read.env !== CODE_ONLY ? nodesNamed(read.whole, await asking(unlabelledCopy(read.whole, read.graph), failures.kept)) : here
    const unl = read.unlabelled ? unlabelledSentence(read.whole, new Set([...withUnl].filter((id) => !here.has(id)))) : undefined
    const everywhere = (read.otherEnvEdges ?? 0) > 0 ? nodesNamed(read.whole, await asking(read.whole, all)) : here
    const other = elsewhere({
      whole: read.whole,
      narrowed: read.graph,
      env: read.env,
      parts: partsBetween(read.whole, read.env, everywhere, withUnl),
      failures,
      about: result.matched.map((m) => m.nodeId),
      aboutFailures: result.intent === 'root-cause' || result.intent === 'incidents',
      askAs: (env) => `"${question.replace(/[?.!\s]+$/, '')} in ${env}?"`,
    })
    return answered(read, result, [unseen, unl, other].filter(Boolean).join(' ') || undefined)
  })

  scope.get<{ Params: { project?: string }; Querystring: { against?: string } }>(
    '/graph/diff',
    async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const against = req.query.against
      if (!against) {
        return reply.code(400).send({ error: 'query parameter `against` is required' })
      }
      // Security (#693): `against` used to be handed straight to
      // `loadSnapshotForDiff`, which `fetch()`es any `http(s)` URL and
      // otherwise reads whatever filesystem path it's given — a live
      // SSRF/LFI vector once this route is reachable without auth (public-read
      // mode). `against` now only ever resolves to a snapshot the server
      // already manages: `self` (this project's own on-disk snapshot, written
      // by the persist loop / `neat sync`) or the name of another project
      // this same daemon is tracking. Either way the string is looked up in
      // the registry map, never concatenated into a path or handed to
      // `fetch()` — anything that doesn't match a known project is a 400.
      const targetProjectName = against === 'self' ? proj.name : against
      const targetProject = registry.get(targetProjectName)
      if (!targetProject) {
        return reply.code(400).send({
          error:
            'unknown snapshot id — `against` must be `self` or the name of a project this server has a snapshot for',
          against,
        })
      }
      try {
        const snapshot = await loadSnapshotForDiff(targetProject.paths.snapshotPath)
        return computeGraphDiff(proj.graph, snapshot)
      } catch (err) {
        return reply
          .code(400)
          .send({ error: 'failed to load snapshot', against, detail: (err as Error).message })
      }
    },
  )

  // Snapshot push (ADR-074 §1). `neat sync` POSTs a snapshot here, and it replaces
  // the project's static layer (ADR-300, `replaceStaticLayer`): what the snapshot
  // holds is written as it says, what it no longer holds is retired, and OBSERVED,
  // INFERRED, STALE and FRONTIER edges are kept per the Rule 2 coexistence contract,
  // as is anything another source declares. Body
  // shape is the same JSON `persist.ts` writes to disk. Dual-mounted at
  // `/snapshot` and `/projects/:project/snapshot` via registerRoutes. The body may
  // be gzipped and is capped by SNAPSHOT_WIRE_LIMIT / SNAPSHOT_BODY_LIMIT (#1963).
  scope.post<{
    Params: { project?: string }
    Body: { snapshot?: PersistedGraph }
  }>('/snapshot', {
      bodyLimit: SNAPSHOT_BODY_LIMIT,
      preParsing: (req, _reply, payload, done) => snapshotPreParsing(req, payload, done),
    }, async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const body = req.body
    if (!body || typeof body !== 'object' || !body.snapshot) {
      return reply
        .code(400)
        .send({ error: 'request body must be { snapshot: <persisted-graph> }' })
    }
    const snap = body.snapshot
    if (typeof snap.schemaVersion !== 'number') {
      return reply.code(400).send({
        error: `unsupported snapshot schemaVersion ${snap.schemaVersion} (expected ${SCHEMA_VERSION})`,
      })
    }
    // Bring an older push forward the same way a snapshot read off disk is
    // brought forward (#1307). This used to demand exact equality, so a single
    // schema bump made `neat sync --to` answer 400 for every CLI already
    // published — the hosted push route included, which is the one a user is
    // handed right after `neat login`. The migrations were sitting in
    // `persist.ts` the whole time; the endpoint just had no way to reach them.
    //
    // A snapshot NEWER than this daemon still fails: there is nothing to migrate
    // down to, and merging a shape this build doesn't know would be a guess.
    let migrated: PersistedGraph
    try {
      migrated = migrateSnapshot(snap)
    } catch {
      return reply.code(400).send({
        error: `unsupported snapshot schemaVersion ${snap.schemaVersion} (expected ${SCHEMA_VERSION})`,
      })
    }
    try {
      const result = replaceStaticLayer(proj.graph, migrated, proj.name)
      // The CLI extracts without the daemon's HubSpot nodes, so its snapshot never
      // holds the n8n step to HubSpot object edges: rejoin them here (ADR-304).
      linkN8nCrmSteps(proj.graph)
      if (!(await committed(ctx, proj, reply))) return reply
      return {
        project: proj.name,
        nodesAdded: result.nodesAdded,
        edgesAdded: result.edgesAdded,
        nodesUpdated: result.nodesUpdated,
        edgesUpdated: result.edgesUpdated,
        nodesRemoved: result.nodesRemoved,
        edgesRemoved: result.edgesRemoved,
        nodeCount: proj.graph.order,
        edgeCount: proj.graph.size,
      }
    } catch (err) {
      // A malformed node/edge (wrong `type` literal, missing required field,
      // ...) fails GraphNodeSchema/GraphEdgeSchema validation inside
      // replaceStaticLayer and rejects the whole snapshot rather than merging the
      // valid entries and silently dropping the rest. `issues` carries one
      // entry per invalid node/edge so the caller can see exactly what was
      // wrong instead of guessing from a single summary string.
      if (err instanceof SnapshotValidationError) {
        return reply.code(400).send({
          error: 'snapshot merge failed',
          details: err.message,
          issues: err.issues,
        })
      }
      return reply.code(400).send({
        error: 'snapshot merge failed',
        details: (err as Error).message,
      })
    }
  })

  // Agent-session submit (ADR-287, agent-sessions.md §8). An agent POSTs its own
  // session; the daemon scrubs it (scrub.ts) and ingests it as the `mcp` agent, so
  // the MCP server itself calls no graph mutation (mcp-tools.md). Gated on the same
  // opt-in as the reader: with NEAT_RECORD_SESSIONS unset, no session is stored by
  // any path. The body is validated and bounded; touches to files the graph does
  // not hold are counted, never minted. Dual-mounted at `/graph/sessions` and
  // `/projects/:project/graph/sessions`.
  scope.post<{ Params: { project?: string }; Body: unknown }>(
    '/graph/sessions',
    { bodyLimit: SESSION_SUBMIT_MAX_BYTES },
    async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      if (!sessionLayerServed(ctx)) {
        return reply.code(403).send({
          error: 'session recording is disabled',
          hint: 'set NEAT_RECORD_SESSIONS on the daemon to accept session submissions (agent-sessions.md §4)',
        })
      }
      const parsed = SubmittedSessionSchema.safeParse(req.body)
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid session', issues: parsed.error.issues })
      }
      const services = proj.scanPath ? await servicesForRecorder(proj.scanPath) : []
      const result = ingestSubmittedSession(proj.graph, parsed.data, services)
      return reply.code(201).send({ project: proj.name, ...result })
    },
  )

  // Ref views (ADR-278, ref-views.md §6). `POST /refs` asks for the static layer
  // of one commit of one repository and answers at once: an extraction can run
  // for minutes, so the build runs behind the entry and a second request for the
  // same key shares it. With a `cloneUrl` the commit is cloned (hosted); without
  // one it is read from git at the project's scan path (local). Layers are
  // memory only. The read routes above take `?ref=<key>` once one is built.
  // The stored gate run (ADR-282 decision 8, persistence.md gate-runs.ndjson).
  // `neat gate` posts each run here, best-effort; the daemon appends it to the
  // project's gate-runs ledger and never writes the graph. GET /gate/verdict serves
  // the latest run to an agent (the gate_verdict MCP tool) or the hosted dashboard.
  scope.post<{ Params: { project?: string } }>(
    '/gate/runs',
    { bodyLimit: GATE_RUN_MAX_BYTES + 1024 },
    async (req, reply) => {
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return
      const ledger = proj.paths.gateRunsPath
      if (!ledger) return reply.code(503).send({ error: 'gate runs unavailable', project: proj.name })
      const parsed = GateRunRecordSchema.safeParse(req.body)
      if (!parsed.success) return reply.code(400).send({ error: 'invalid gate run', project: proj.name })
      try {
        await appendGateRun(ledger, parsed.data)
      } catch (err) {
        if (err instanceof GateRunTooLargeError) return reply.code(413).send({ error: 'gate run too large', project: proj.name })
        return reply.code(500).send({ error: 'gate run not stored', project: proj.name })
      }
      return reply.code(201).send({ stored: true, project: proj.name })
    },
  )

  // The daemon half of `check_conditions` (ADR-281 target 4, mcp-tools.md): parse the
  // conditions an agent states, resolve node names to ids, and preview each one over the
  // live graph without Lean. It writes nothing; the MCP server writes the file. With
  // `dir`, it says whether that directory lies inside this project. Every problem comes
  // back with its index and field, and `resolved` only when there are none.
  scope.post<{ Params: { project?: string }; Body: unknown }>('/gate/conditions/check', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const parsed = ConditionsCheckRequestSchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid conditions', project: proj.name, issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) })
    }
    const result = checkConditions(proj.graph, parsed.data.conditions)
    return reply.send({
      project: proj.name,
      ...result,
      ...(parsed.data.dir !== undefined ? { dirInProject: dirInProject(parsed.data.dir, proj.scanPath) } : {}),
    })
  })

  scope.get<{ Params: { project?: string } }>('/gate/verdict', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const ledger = proj.paths.gateRunsPath
    let latest: GateRunRecord | null = null
    try {
      latest = ledger ? readLatestGateRun(ledger) : null
    } catch {
      return reply.code(503).send({ error: 'gate runs unavailable', project: proj.name })
    }
    if (!latest) return reply.code(404).send({ error: 'no gate has run', project: proj.name })
    return reply.send(latest)
  })

  scope.post<{ Params: { project?: string } }>('/refs', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const parsed = RefBuildBodySchema.safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid refs body', project: proj.name, details: parsed.error.issues })
    }
    const { repository, sha, cloneUrl } = parsed.data
    if (!cloneUrl && !proj.scanPath) {
      return reply
        .code(409)
        .send({ error: 'scan path not configured for this project', project: proj.name })
    }
    const entry = requestStaticLayer(ctx.refs, {
      project: proj.name,
      repository,
      sha,
      ...(cloneUrl ? { cloneUrl } : { scanPath: proj.scanPath }),
      ...(ctx.refBuild ? { deps: ctx.refBuild } : {}),
    })
    return reply
      .code(entry.status === 'building' ? 202 : 200)
      .send({ project: proj.name, ref: entry.key, status: entry.status })
  })

  // The retained layers: key, status and age. No graph content.
  scope.get<{ Params: { project?: string } }>('/refs', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const refs: RefListEntry[] = ctx.refs.list(proj.name).map((entry) => ({
      key: entry.key,
      repository: entry.repository,
      status: entry.status,
      ...ctx.refs.ages(entry),
      pinned: entry.pins > 0,
      ...(entry.status === 'incomplete' && entry.layer
        ? { extractionErrors: entry.layer.extractionErrors, skippedFiles: entry.layer.skippedFiles }
        : {}),
    }))
    return { project: proj.name, count: refs.length, refs }
  })

  // Run a hosted repo-sync pass now (#1293). The daemon syncs its bound repos at
  // boot and on a timer; this is what the control plane calls after a bind, a
  // Resync or a push so none of them waits for the timer. It answers at once —
  // a clone and an extraction can run for minutes — with whether a pass started
  // or was queued behind the one running, and how the last finished pass went.
  // The request itself is also what wakes a tenant that has scaled to zero.
  scope.post<{ Params: { project?: string } }>('/repo-sync', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const syncNow = ctx.repoSync?.(proj.name)
    if (!syncNow) {
      return reply.code(404).send({
        error: 'repo-sync is not running for this project',
        project: proj.name,
        hint: 'Only a hosted daemon syncs bound repos. On a local daemon, POST /graph/scan re-extracts the project path.',
      })
    }
    return reply.code(202).send({ project: proj.name, ...syncNow() })
  })

  // The PR verdict (ADR-235). Given a pull request's base and head commits for
  // a repo, clone both, extract each into a scratch graph, diff them, read the
  // OBSERVED half from this project's live graph, and return the comment the
  // Action would post — rendered by the Action's own code. This is how the
  // hosted GitHub App gets a verdict without an engine in the control plane.
  // It answers when the work is done; the live graph is only read.
  scope.post<{ Params: { project?: string } }>('/pr-verdict', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    try {
      const request = parsePrVerdictRequest(req.body)
      const epath = errorsPathFor(proj)
      const incidents = epath ? await readErrorEvents(epath) : []
      // The project's own blast-radius ceilings, when the control plane sends them (ADR-325).
      const gate = request.gate ? { blastRadius: request.gate.blastRadius } : undefined
      const verdict = await ctx.prVerdict(request, { liveGraph: proj.graph, incidents, productionEnv: await readProductionEnv(proj.scanPath), ...(gate ? { gate } : {}) })
      return { project: proj.name, ...verdict }
    } catch (err) {
      if (!(err instanceof PrVerdictError)) throw err
      if (err.status === 429) void reply.header('retry-after', '30')
      return reply.code(err.status).send({
        error: err.message,
        project: proj.name,
        ...(err.stage ? { stage: err.stage } : {}),
        ...(err.details !== undefined ? { details: err.details } : {}),
        // Why a clone failed, beside the unchanged text, so a caller can retry without matching words (neat#2486).
        ...(err.cloneFailure ? { cloneFailure: err.cloneFailure } : {}),
      })
    }
  })

  scope.post<{ Params: { project?: string } }>('/graph/scan', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    if (!proj.scanPath) {
      return reply
        .code(409)
        .send({ error: 'scan path not configured for this project', project: proj.name })
    }
    // Same ledger the per-project /health reads coverage beside (#883, #1973).
    // Absent on a legacy mount with no ledger configured, which writes nothing.
    const scanErrorsPath = errorsPathFor(proj)
    const result = await extractFromDirectory(proj.graph, proj.scanPath, {
      ...(scanErrorsPath ? { errorsPath: scanErrorsPath } : {}),
    })
    if (!(await committed(ctx, proj, reply))) return reply
    return {
      project: proj.name,
      scanned: proj.scanPath,
      nodesAdded: result.nodesAdded,
      edgesAdded: result.edgesAdded,
      nodeCount: proj.graph.order,
      edgeCount: proj.graph.size,
      // Files nested past the reading limit (safe-parse.ts), so missing from the graph. Absent when none.
      ...(result.refusedFiles.length > 0 ? { refusedFiles: result.refusedFiles } : {}),
    }
  })

  // The proposal routes (rest-api.md, ADR-310, neat#1988): the control plane stages, refuses
  // and culls Sniper and Recon proposals as FRONTIER edges. They write only through
  // ingest/frontier.ts and only proposal-bearing FRONTIER edges. Idempotent, so a retry after
  // a 503 is safe. A public-read daemon refuses them.
  const proposalWrite = async <T>(
    req: FastifyRequest<{ Params: { project?: string }; Body: unknown }>,
    reply: FastifyReply,
    schema: { safeParse: (b: unknown) => { success: true; data: T } | { success: false; error: { issues: unknown[] } } },
    write: (proj: ProjectContext, body: T) => object,
    code: number,
  ): Promise<unknown> => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not take proposals' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid proposal request', issues: parsed.error.issues })
    const out = write(proj, parsed.data)
    if (!(await committed(ctx, proj, reply))) return reply
    return reply.code(code).send(out)
  }
  scope.post<{ Params: { project?: string }; Body: unknown }>('/graph/proposals', (req, reply) =>
    proposalWrite(req, reply, StageProposalRequestSchema, (proj, { edges, ...origin }) => {
      // The same edge twice in one body is staged, and listed, once.
      const unique = [...new Map(edges.map((e) => [`${e.type}\u0000${e.source}\u0000${e.target}`, e])).values()]
      return stageProposal(proj.graph, unique, origin)
    }, 201),
  )
  scope.post<{ Params: { project?: string }; Body: unknown }>('/graph/proposals/refuse', (req, reply) =>
    proposalWrite(req, reply, RefuseProposalRequestSchema, (proj, { candidateId }) => ({ dropped: refuseCandidate(proj.graph, candidateId) }), 200),
  )
  scope.post<{ Params: { project?: string }; Body: unknown }>('/graph/proposals/cull', (req, reply) =>
    proposalWrite(req, reply, CullProposalsRequestSchema, (proj, { pr }) => ({ dropped: cullProposals(proj.graph, { pr }) }), 200),
  )

  // The Recon run, verdict, subject and suite routes (rest-api.md, neat#1991): the daemon's half of
  // the Recon MCP tools and the ship-gate hook's Recon mode. Recon is the project owner's, so a
  // public-read daemon serves none of them.
  const reconRefusal = (proj: { scanPath?: string; name: string }, reply: FastifyReply): FastifyReply | null => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    if (!proj.scanPath) return reply.code(409).send({ error: 'scan path not configured for this project', project: proj.name })
    return null
  }

  scope.post<{ Params: { project?: string }; Body: unknown }>('/recon/runs', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const refused = reconRefusal(proj, reply)
    if (refused) return refused
    const body = ReconRunStartBodySchema.safeParse(req.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'the body is { scope?: "blast-radius" | "full" } and nothing else' })
    try {
      const { started, view } = await ctx.reconRunner.start(proj.name, proj.scanPath!, proj.paths.gateRunsPath)
      return started ? reply.code(202).send(view) : reply.code(409).send({ error: 'a Recon run is already in flight for this project', run: view })
    } catch (err) {
      if (err instanceof NotAGitCheckoutError) return reply.code(409).send({ error: 'the scan path is not inside a git checkout with a commit', project: proj.name })
      if (err instanceof ReconRunnerUnavailableError) return reply.code(503).send({ error: err.message })
      throw err
    }
  })

  scope.get<{ Params: { project?: string } }>('/recon/runs/current', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const refused = reconRefusal(proj, reply)
    if (refused) return refused
    const run = await ctx.reconRunner.current(proj.name, proj.paths.gateRunsPath)
    if (!run) return reply.code(404).send({ error: 'no Recon run yet', project: proj.name })
    return reply.send(run)
  })

  scope.get<{ Params: { project?: string }; Querystring: Record<string, string | undefined> }>('/recon/verdict', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const refused = reconRefusal(proj, reply)
    if (refused) return refused
    const q = req.query
    const query = ReconVerdictQuerySchema.safeParse({ owner: q.owner, name: q.name, commit: q.commit, subjectDigest: q.digest, scope: q.scope })
    if (!query.success) {
      return reply.code(400).send({ error: 'the query is owner, name, a full lowercase commit, a 64-hex digest and scope blast-radius or full' })
    }
    return reply.send(await ctx.reconRunner.verdict(proj.name, proj.paths.gateRunsPath, query.data))
  })

  scope.get<{ Params: { project?: string } }>('/recon/subject', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const refused = reconRefusal(proj, reply)
    if (refused) return refused
    try {
      return reply.send(await readSubject(proj.scanPath!))
    } catch (err) {
      if (err instanceof NotAGitCheckoutError) return reply.code(409).send({ error: 'the scan path is not inside a git checkout with a commit', project: proj.name })
      throw err
    }
  })

  // QA runs made outside NEAT and posted to it (recon-external-runs.md, neat#2336). The post
  // checks and scrubs the run and appends it to its ledger; it never writes the graph and never
  // opens a link. On a durable hosted tenant it answers only once the sidecar has committed the
  // ledger, the same run posted again included, so a retry after a 503 is safe.
  scope.post<{ Params: { project?: string }; Body: unknown }>(
    '/recon/external-runs',
    { bodyLimit: EXTERNAL_QA_RUN_MAX_BYTES },
    async (req, reply) => {
      if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
      const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
      if (!proj) return reply
      const ledger = proj.paths.externalQaRunsPath
      if (!ledger) return reply.code(503).send({ error: 'external QA runs unavailable', project: proj.name })
      const parsed = parseExternalQaRun(req.body)
      if ('refused' in parsed) return reply.code(400).send({ error: parsed.refused, project: proj.name })
      let outcome: Awaited<ReturnType<typeof storeExternalQaRun>>
      try {
        outcome = await storeExternalQaRun(ledger, parsed.run)
      } catch (err) {
        if (err instanceof ExternalQaTooLargeError) return reply.code(413).send({ error: 'the QA run is too large', project: proj.name })
        console.warn(`neat: external QA run for project "${proj.name}" not stored: ${(err as Error).message}`)
        return reply.code(503).send({ error: 'the QA run could not be stored; send it again', project: proj.name })
      }
      if (outcome === 'conflict') {
        return reply.code(409).send({ error: 'this run id is already stored with different content; a stored run never changes, so post it under a new run id', project: proj.name })
      }
      if (!(await committed(ctx, proj, reply))) return reply
      const placed = placeExternalChecks(proj.graph, parsed.run.checks).filter((p) => p.node !== null).length
      const answer: ExternalQaPostAnswer = {
        stored: outcome === 'stored',
        project: proj.name,
        runId: parsed.run.runId,
        placed,
        unplaced: parsed.run.checks.length - placed,
      }
      return reply.code(outcome === 'stored' ? 201 : 200).send(answer)
    },
  )

  scope.get<{ Params: { project?: string }; Querystring: { limit?: string } }>('/recon/external-runs', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const limit = req.query.limit === undefined ? 20 : Number(req.query.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return reply.code(400).send({ error: 'limit must be a whole number from 1 to 50' })
    const ledger = proj.paths.externalQaRunsPath
    if (!ledger) return reply.code(503).send({ error: 'external QA runs unavailable', project: proj.name })
    try {
      const { rows, unreadable } = await readExternalQaRuns(ledger)
      const runs = viewExternalQaRuns(proj.graph, rows, limit)
      const answer: ExternalQaRunsAnswer = { project: proj.name, count: runs.length, total: rows.length, runs, ...(unreadable > 0 ? { unreadable } : {}) }
      return reply.send(answer)
    } catch {
      return reply.code(503).send({ error: 'external QA runs unavailable', project: proj.name })
    }
  })

  // The explore session routes (recon-explore.md section 5, neat-infra#502): a bounded sandboxed
  // session on the checkout's app for the user's coding agent, one typed action at a time. What an
  // action returns goes straight back in the reply and is kept nowhere.
  const SESSION_ID = /^[0-9a-f]{16}$/
  scope.post<{ Params: { project?: string }; Body: unknown }>('/recon/explore', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const refused = reconRefusal(proj, reply)
    if (refused) return refused
    const body = ReconExploreStartBodySchema.safeParse(req.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'the body is { minutes?: 1 to 30 } and nothing else' })
    try {
      const { started, session } = await ctx.reconExplore.start(proj.name, proj.scanPath!, proj.graph, body.data.minutes)
      return reply.code(started ? 202 : 200).send({ started, session })
    } catch (err) {
      if (err instanceof ReconExploreSuiteError) return reply.code(409).send({ error: err.message })
      throw err
    }
  })

  scope.get<{ Params: { project?: string; sessionId: string } }>('/recon/explore/:sessionId', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const refused = reconRefusal(proj, reply)
    if (refused) return refused
    const session = SESSION_ID.test(req.params.sessionId) ? ctx.reconExplore.get(proj.name, req.params.sessionId) : null
    if (!session) return reply.code(404).send({ error: 'no such explore session' })
    return reply.send(session)
  })

  const ACT_STATUS = { 'unknown-session': 404, booting: 409, ended: 409, 'not-built': 501, limit: 429, 'destructive-get': 422, 'action-failed': 502 } as const
  const ACT_ERROR = {
    'unknown-session': 'no such explore session',
    booting: 'the session is still booting the app',
    ended: 'the session has ended',
    'not-built': 'browser actions are not built yet; only http is carried out',
    limit: 'the session has used all its actions; end it with your findings',
    'destructive-get': 'refused: a destructive GET under the deny list, so it was not sent',
    'action-failed': 'the action container could not carry the request out',
  } as const
  scope.post<{ Params: { project?: string; sessionId: string }; Body: unknown }>('/recon/explore/:sessionId/actions', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const refused = reconRefusal(proj, reply)
    if (refused) return refused
    if (!SESSION_ID.test(req.params.sessionId)) return reply.code(404).send({ error: ACT_ERROR['unknown-session'], code: 'unknown-session' })
    const action = ReconExploreActionSchema.safeParse(req.body)
    // The issue's path names the field and the rule, never the value sent.
    if (!action.success) {
      const issue = action.error.issues[0]
      return reply.code(400).send({ error: `the action does not match its shape${issue ? ` at ${issue.path.join('.') || 'the body'}: ${issue.message}` : ''}` })
    }
    const done = await ctx.reconExplore.act(proj.name, req.params.sessionId, action.data)
    if (!done.ok) {
      return reply.code(ACT_STATUS[done.error]).send({ error: ACT_ERROR[done.error], code: done.error, ...(done.session ? { session: done.session } : {}) })
    }
    return reply.send({ result: done.result, session: done.session })
  })

  scope.post<{ Params: { project?: string; sessionId: string }; Body: unknown }>('/recon/explore/:sessionId/end', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const refused = reconRefusal(proj, reply)
    if (refused) return refused
    if (!SESSION_ID.test(req.params.sessionId)) return reply.code(404).send({ error: 'no such explore session' })
    const pass = ReconAgentPassSchema.safeParse(req.body ?? { findings: [] })
    if (!pass.success) {
      const issue = pass.error.issues[0]
      return reply.code(400).send({ error: `the body is { findings } in recon-findings.md's shape${issue ? `; at ${issue.path.join('.') || 'the body'}: ${issue.message}` : ''}` })
    }
    try {
      const answer = await ctx.reconExplore.end(proj.name, req.params.sessionId, pass.data, proj.paths.gateRunsPath)
      if (!answer) return reply.code(404).send({ error: 'no such explore session' })
      return reply.send(answer)
    } catch (err) {
      if (err instanceof ReconExploreFindingsFileError) return reply.code(409).send({ error: `${err.message}, so it was left as it is and nothing was kept` })
      throw err
    }
  })

  scope.get<{ Params: { project?: string }; Querystring: { dir?: string } }>('/recon/suite', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve Recon' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    const refused = reconRefusal(proj, reply)
    if (refused) return refused
    const read = await readReconSuite(proj.scanPath!)
    const reconFileHash = createHash('sha256').update(read.text ?? '').digest('hex')
    // With ?dir=, whether that path is inside this daemon's project: recon_suite_propose writes
    // there only when it is, as check_conditions does (formal/conditions-check.ts dirInProject).
    // The dir must also be in the same git working tree as the scan path: recon.yml and qa.json are
    // read at that tree's root, so a nested repository's root is never where they live.
    const dir = req.query.dir
    const inProject =
      typeof dir === 'string'
        ? { dirInProject: dirInProject(dir, proj.scanPath) === true && (await gitRootOf(dir)) === (await gitRootOf(proj.scanPath!)) }
        : {}
    if (!read.ok) return reply.send({ present: true, malformed: read.reason, reconFileHash, ...inProject })
    return reply.send({ present: read.present, ...(read.present ? { suite: read.suite } : {}), reconFileHash, ...inProject })
  })

  // The flow proposal read (rest-api.md, recon-flows.md section 5, neat#1984): the daemon's half
  // of J1's recon_suite_propose. It proposes and never writes recon.yml or qa.json. Mined
  // journeys come from user sessions, so a public-read daemon withholds them.
  scope.get<{ Params: { project?: string } }>('/recon/flows/proposal', async (req, reply) => {
    if (ctx.publicRead) return reply.code(403).send({ error: 'a public-read daemon does not serve mined flows' })
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return reply
    if (!proj.scanPath) return reply.code(409).send({ error: 'scan path not configured for this project', project: proj.name })
    let env: string
    try {
      env = environmentFor(proj.graph, { productionEnv: await readProductionEnv(proj.scanPath) })
    } catch (err) {
      if (err instanceof EnvironmentRequiredError) return refuseEnvironment(reply, err)
      throw err
    }
    const suiteRead = await readReconSuite(proj.scanPath)
    if (!suiteRead.ok) return reply.code(409).send({ error: suiteRead.reason })
    const qa = await readQaConfig(proj.scanPath)
    if (!qa.ok) return reply.code(409).send({ error: qa.reason })
    const ledger = proj.paths.sessionsPath
    const rows = ledger ? await readSessionSteps(ledger, env) : []
    // One checkout, so its recon.yml is both sides of the resolver; only flows and testData are read.
    const { suite } = resolveReconSuite({ preset: PROPOSAL_PRESET, base: suiteRead, head: suiteRead })
    return proposeFlows({
      env,
      flows: mineFlows(rows),
      suite,
      refused: ledger ? await refusedSessions(ledger, env) : { rate: 0, cap: 0 },
      qaStepCount: qa.config.steps?.length ?? 0,
      sessions: new Set(rows.map((r) => r.session)).size,
      reconFileHash: createHash('sha256').update(suiteRead.text ?? '').digest('hex'),
    })
  })

  // Policy surface (ADR-045 / contract #18). /policies returns the parsed
  // policy.json and the policy sources beside it (ADR-297 decision 8);
  // /policies/violations is what the live graph violates now, with the
  // persistent log at ?history=1 (ADR-297); /policies/status is one row per policy;
  // /policies/check is dry-run evaluation. All dual-mounted via registerRoutes.
  scope.get<{ Params: { project?: string } }>('/policies', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    // A hosted project's set is its bound repos' policies, merged, with each repo's own, and
    // each repo's named and discovered specs in one list (#2230, #2290). Locally, no policy
    // file is no policies, so consumers don't special-case "no policies yet", and the specs
    // extraction discovered are listed either way. A spec that fails to load is listed in
    // sources.errors; a policy.json that fails to parse, or a bound repo's, is a 400, never
    // an empty set (policy-tools.md).
    const read = await readAuthoredPolicies(ctx.policyFilePathFor(proj), proj.graph, ctx.hostedPolicies?.(proj.name))
    if (!read.ok) return reply.code(400).send({ error: read.error, details: read.details })
    return read.body
  })

  scope.get<{
    Params: { project?: string }
    Querystring: { severity?: string; policyId?: string; history?: string }
  }>('/policies/violations', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    let violations: PolicyViolation[]
    let evaluatedAt: string | undefined
    if (req.query.history === '1' || req.query.history === 'true') {
      // The ledger is the history of what was ever raised, never the current state.
      violations = await new PolicyViolationsLog(proj.paths.policyViolationsPath).readAll()
    } else {
      const sources = await ctx.policySourcesFor(proj)
      if (!sources.ok) return reply.code(400).send({ error: sources.error, details: sources.details })
      const current = currentPolicyViolations(proj.graph, sources)
      violations = current.violations
      evaluatedAt = current.evaluatedAt
    }
    if (req.query.severity) {
      const sev = PolicySeveritySchema.safeParse(req.query.severity)
      if (!sev.success) {
        return reply.code(400).send({
          error: 'invalid severity',
          details: sev.error.format(),
        })
      }
      violations = violations.filter((v) => v.severity === sev.data)
    }
    if (req.query.policyId) {
      violations = violations.filter((v) => v.policyId === req.query.policyId)
    }
    return evaluatedAt === undefined ? { violations } : { violations, evaluatedAt }
  })

  // One row per policy: pass or fail on the live graph now, and what the latest stored
  // gate run proved (policy-tools.md, ADR-297 decision 8).
  scope.get<{ Params: { project?: string } }>('/policies/status', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const sources = await ctx.policySourcesFor(proj)
    if (!sources.ok) return reply.code(400).send({ error: sources.error, details: sources.details })
    let latest: GateRunRecord | null = null
    try {
      latest = proj.paths.gateRunsPath ? readLatestGateRun(proj.paths.gateRunsPath) : null
    } catch {
      // A ledger that can't be read leaves the proof column out; the evaluation still stands.
      latest = null
    }
    return policyStatus(currentPolicyViolations(proj.graph, sources), sources.policies, latest, sources.origins, sources.notice)
  })

  // Soft guardrail read path (ADR-108 / policies-soft-guardrail.md). Returns
  // the policies APPLICABLE to a node — the rules an agent should be aware of
  // while working there. This INFORMS; it never blocks and carries no verdict.
  // Matching is a direct subject/region match (see selectApplicablePolicies),
  // not the full overlay traversal (ADR-105 §5), which is still unbuilt.
  scope.get<{
    Params: { project?: string }
    Querystring: { node?: string }
  }>('/policies/applicable', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const nodeId = req.query.node
    if (!nodeId) {
      return reply.code(400).send({ error: 'missing required query param "node"' })
    }
    // A hosted project's policies are its bound repos' (#2291); a set in error is a 400
    // naming the repo, as on the other policy routes.
    const read = await ctx.applicablePoliciesFor(proj)
    if (!read.ok) return reply.code(400).send({ error: read.error, details: read.details })
    const applicable = selectApplicablePolicies(proj.graph, read.policies, nodeId)
    return { node: nodeId, applicable }
  })

  scope.post<{
    Params: { project?: string }
    Querystring: { ref?: string }
    Body: { hypotheticalAction?: unknown }
  }>('/policies/check', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const parsed = PoliciesCheckBodySchema.safeParse(req.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid /policies/check body',
        details: parsed.error.format(),
      })
    }
    // With `?ref=` the policies are evaluated on that ref's view, resolved once
    // here (ref-views.md §6). The policy file is the project's own either way.
    const read = await resolveRead(ctx.refs, proj, req, reply, 'derived')
    if (!read) return

    // A named spec that can't be read is an error on this read, never an empty
    // set of violations (policy-schema.md, Validation). A hosted project reads its
    // bound repos' merged set (#2230).
    const sources = await ctx.policySourcesFor(proj)
    if (!sources.ok) return reply.code(400).send({ error: sources.error, details: sources.details })

    // No hypothetical → return current violations against the graph the
    // request reads: the live graph, or the ref's view.
    // With a hypothetical → simulate the action against a deep-copy graph
    // (avoids mutation authority concerns), evaluate, return the delta.
    const evalCtx = { now: () => Date.now() }
    // One set of policies, checked for one environment (ADR-280 decision 7): the
    // project's production environment, else the only one present.
    // Resolved once with the read: `?env=`, else the default (env-dimension.md §7).
    const scope = { env: read.env as string }
    if (!parsed.data.hypotheticalAction) {
      const violations = evaluatePolicySet(read.graph, sources, evalCtx, scope)
      const blocking = violations.filter((v) => v.onViolation === 'block')
      return withRef(read, { allowed: blocking.length === 0, violations })
    }

    // For now the dry-run simulation re-uses evaluateAllPolicies on the
    // current graph. Full hypothetical simulation (e.g. "what if I added
    // this OBSERVED edge?") is the v0.2.4-δ scope; #117 ships the surface,
    // #118 fills in the action shapes' simulation logic.
    const violations = evaluatePolicySet(read.graph, sources, evalCtx, scope)
    const blocking = violations.filter((v) => v.onViolation === 'block')
    return withRef(read, {
      allowed: blocking.length === 0,
      hypotheticalAction: parsed.data.hypotheticalAction,
      violations,
    } as { allowed: boolean; hypotheticalAction: unknown; violations: PolicyViolation[] })
  })

  // ── /extend — surgical instrumentation tools (ADR-081, ADR-086) ─────────
  // Six routes. Three read-only (list-uninstrumented, lookup, describe),
  // three operative (apply, dry-run, rollback). File-scope restricted per
  // the extend-skill contract: only instrumentation/otel-init files and
  // package.json. Dual-mounted via registerRoutes.

  // The extend context for a project: its scan path plus the services the graph
  // already knows, each at its own directory (ServiceNode.repoPath), so a monorepo
  // with no root package.json is read service by service (#1972).
  const extendContext = (proj: { name: string; scanPath: string; graph: NeatGraph }): ExtendContext => {
    const services: Array<{ name: string; dir: string }> = []
    proj.graph.forEachNode((_id, attrs) => {
      const n = attrs as GraphNode
      if (n.type === NodeType.ServiceNode && typeof n.repoPath === 'string') services.push({ name: n.name, dir: n.repoPath })
    })
    return { project: proj.name, scanPath: proj.scanPath, services }
  }

  scope.get<{ Params: { project?: string } }>('/extend/list-uninstrumented', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    if (!proj.scanPath) {
      return reply.code(409).send({ error: 'scan path not configured for this project', project: proj.name })
    }
    try {
      const results = await listUninstrumented(extendContext({ ...proj, scanPath: proj.scanPath }))
      return { libraries: results }
    } catch (err) {
      if (err instanceof NoPackageManifestError) return reply.code(404).send({ error: err.message })
      return reply.code(500).send({ error: (err as Error).message })
    }
  })

  scope.get<{
    Params: { project?: string }
    Querystring: { library?: string; version?: string }
  }>('/extend/lookup', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    const { library, version } = req.query
    if (!library) {
      return reply.code(400).send({ error: 'query parameter `library` is required' })
    }
    const result = lookupInstrumentation(library, version)
    if (!result) {
      return reply.code(404).send({ error: 'library not found in registry', library })
    }
    return result
  })

  scope.get<{ Params: { project?: string } }>('/extend/describe', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    if (!proj.scanPath) {
      return reply.code(409).send({ error: 'scan path not configured for this project', project: proj.name })
    }
    try {
      const state = await describeProjectInstrumentation(extendContext({ ...proj, scanPath: proj.scanPath }))
      return state
    } catch (err) {
      if (err instanceof NoPackageManifestError) return reply.code(404).send({ error: err.message })
      return reply.code(500).send({ error: (err as Error).message })
    }
  })

  // GET /instrumentation: whether tracking is in, service by service, and the
  // one fix when it isn't (rest-api.md, #823, #2663). Never a fabricated cause:
  // what the files can't show is `null`. Dual-mounted via registerRoutes like
  // every route (ADR-026), so the web proxy's root-path hit resolves.
  scope.get<{ Params: { project?: string } }>('/instrumentation', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    if (!proj.scanPath) return { engaged: null }
    return instrumentationVerdict(extendContext({ ...proj, scanPath: proj.scanPath }))
  })

  scope.post<{
    Params: { project?: string }
    Body: { library?: string; instrumentation_package?: string; version?: string; registration_snippet?: string }
  }>('/extend/apply', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    if (!proj.scanPath) {
      return reply.code(409).send({ error: 'scan path not configured for this project', project: proj.name })
    }
    const { library, instrumentation_package, version, registration_snippet } = req.body ?? {}
    if (!library) {
      return reply.code(400).send({ error: 'body must include library' })
    }
    // Only what NEAT's own registry lists: package, version and registration all
    // come from it, and a request naming anything else is refused.
    let args: Awaited<ReturnType<typeof registryExtension>>
    try {
      args = await registryExtension(extendContext({ ...proj, scanPath: proj.scanPath }), library)
    } catch (err) {
      if (err instanceof ExtensionAlreadyCoveredError) return reply.send({ library, filesTouched: [], depsAdded: [], depsToAdd: [], packageJsonPatch: {}, templatePatch: err.message, installOutput: err.message, alreadyApplied: true })
      if (err instanceof ExtensionNotInRegistryError) {
        await logFailedExtension({ project: proj.name, scanPath: proj.scanPath }, { library }, 'refused', err.message)
        return reply.code(422).send({ error: err.message })
      }
      return reply.code(500).send({ error: (err as Error).message })
    }
    if (
      (instrumentation_package !== undefined && instrumentation_package !== args.instrumentation_package) ||
      (version !== undefined && version !== args.version && version !== args.range) ||
      (registration_snippet !== undefined && registration_snippet !== args.registration_snippet)
    ) {
      const refused = `only the instrumentation NEAT's registry lists for ${library} can be applied here: ${args.instrumentation_package}@${args.version} with its own registration`
      await logFailedExtension({ project: proj.name, scanPath: proj.scanPath }, { library, instrumentation_package, version }, 'refused', refused)
      return reply.code(422).send({ error: refused })
    }
    try {
      const result = await applyExtension(
        { project: proj.name, scanPath: proj.scanPath },
        args,
      )
      return result
    } catch (err) {
      if (err instanceof ExtensionPreconditionError) return reply.code(409).send({ error: err.message })
      if (err instanceof ExtensionInstallTimeoutError) return reply.code(504).send({ error: err.message })
      if (err instanceof ExtensionInstallError) return reply.code(502).send({ error: err.message })
      return reply.code(500).send({ error: (err as Error).message })
    }
  })

  scope.post<{
    Params: { project?: string }
    Body: { library?: string; instrumentation_package?: string; version?: string; registration_snippet?: string }
  }>('/extend/dry-run', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    if (!proj.scanPath) {
      return reply.code(409).send({ error: 'scan path not configured for this project', project: proj.name })
    }
    const { library, instrumentation_package, version, registration_snippet } = req.body ?? {}
    if (!library) {
      return reply.code(400).send({ error: 'body must include library' })
    }
    // Only what NEAT's own registry lists: package, version and registration all
    // come from it, and a request naming anything else is refused.
    let args: Awaited<ReturnType<typeof registryExtension>>
    try {
      args = await registryExtension(extendContext({ ...proj, scanPath: proj.scanPath }), library)
    } catch (err) {
      if (err instanceof ExtensionAlreadyCoveredError) return reply.send({ library, filesTouched: [], depsAdded: [], depsToAdd: [], packageJsonPatch: {}, templatePatch: err.message, installOutput: err.message, alreadyApplied: true })
      if (err instanceof ExtensionNotInRegistryError) return reply.code(422).send({ error: err.message })
      return reply.code(500).send({ error: (err as Error).message })
    }
    if (
      (instrumentation_package !== undefined && instrumentation_package !== args.instrumentation_package) ||
      (version !== undefined && version !== args.version && version !== args.range) ||
      (registration_snippet !== undefined && registration_snippet !== args.registration_snippet)
    ) {
      return reply.code(422).send({ error: `only the instrumentation NEAT's registry lists for ${library} can be applied here: ${args.instrumentation_package}@${args.version} with its own registration` })
    }
    try {
      const result = await dryRunExtension(
        { project: proj.name, scanPath: proj.scanPath },
        args,
      )
      return result
    } catch (err) {
      return reply.code(500).send({ error: (err as Error).message })
    }
  })

  scope.post<{
    Params: { project?: string }
    Body: { library?: string }
  }>('/extend/rollback', async (req, reply) => {
    const proj = resolveProject(registry, req, reply, ctx.bootstrap, ctx.singleProject)
    if (!proj) return
    if (!proj.scanPath) {
      return reply.code(409).send({ error: 'scan path not configured for this project', project: proj.name })
    }
    const { library } = req.body ?? {}
    if (!library) {
      return reply.code(400).send({ error: 'body must include library' })
    }
    try {
      const result = await rollbackExtension(
        { project: proj.name, scanPath: proj.scanPath },
        { library },
      )
      return result
    } catch (err) {
      return reply.code(500).send({ error: (err as Error).message })
    }
  })
}

// The same ceiling the OTLP receiver applies to a batch (otel.ts).
const OTLP_BODY_LIMIT = 16 * 1024 * 1024

// Serve the OTLP receiver's routes on the REST listener (otel-ingest.md
// §One receiver, two doors).
//
// The routes carry no ingest logic. Each hands the request — raw bytes and
// headers, untouched — to the receiver itself and relays its answer, so the
// bearer check against the ingest token, gzip, protobuf, the project-scoped
// 404, and partialSuccess are the receiver's own on both doors and cannot
// disagree. That is also why the body is taken as a buffer for every content
// type here: parsing belongs to the receiver.
//
// Encapsulated, so the buffer parser applies to these routes and nothing else.
/** The receiver as this listener uses it: the routes behind it, and its token check. */
type OtlpDoor = FastifyInstance & { checkBearer: BearerCheck | undefined }

function otlpOnRest(getReceiver: () => OtlpDoor | undefined) {
  return async function plugin(scope: FastifyInstance): Promise<void> {
    scope.removeAllContentTypeParsers()
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: OTLP_BODY_LIMIT },
      (_req, body, done) => done(null, body),
    )

    // Still starting. 503 is retryable for an OTLP exporter; a 404 is not.
    const starting = (reply: FastifyReply) =>
      reply.code(503).header('retry-after', '1').send({ error: 'OTLP receiver is starting' })

    // The receiver's own check, made here before this listener takes the batch in.
    // The receiver makes it again on the relayed request.
    const checkFirst: BearerCheck = (req, reply, done) => {
      const receiver = getReceiver()
      if (!receiver) void starting(reply)
      else if (receiver.checkBearer) receiver.checkBearer(req, reply, done)
      else done()
    }

    const relay = async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
      const receiver = getReceiver()
      if (!receiver) return starting(reply)
      // The body arrives here already de-chunked and whole, so the framing
      // headers describe a request that no longer exists; the receiver gets a
      // content-length computed from the bytes it is actually handed.
      const headers = { ...req.headers }
      delete headers['content-length']
      delete headers['transfer-encoding']
      delete headers.connection
      const res = await receiver.inject({
        method: 'POST',
        url: req.url,
        headers,
        payload: req.body as Buffer | undefined,
      })
      const contentType = res.headers['content-type']
      if (contentType !== undefined) void reply.header('content-type', contentType)
      return reply.code(res.statusCode).send(res.rawPayload)
    }

    const route = { config: BEARER_DELEGATED, bodyLimit: OTLP_BODY_LIMIT, onRequest: checkFirst }
    scope.post('/v1/traces', route, relay)
    scope.post('/projects/:project/v1/traces', route, relay)
  }
}

// The daemon's own request, held open while it has work between requests, and
// the one a helper beside it holds while it works (cpu-hold.ts, ADR-309,
// daemon.md §Work between requests).
//
// Like the OTLP door these belong to the process, not to a project, so they
// mount once and outside the project scope. Each is gated by its own secret,
// never the graph token: the first by a key only this process knows, the second
// by the token the daemon shares with its sidecar. A caller without the secret
// is told there is nothing here.
//
// The paths are written out, as every route in this file is, so the audit that
// holds rest-api.md's table to the routes can read them. They are the two
// cpu-hold.ts calls: CPU_HOLD_PATH and CPU_HOLD_HELPER_PATH.
async function cpuHoldRoutes(scope: FastifyInstance): Promise<void> {
  const ownKey: BearerCheck = (req, reply, done) => {
    if (cpuHold.owns(req.headers[CPU_HOLD_KEY_HEADER])) done()
    else void reply.code(404).send({ error: 'not found' })
  }
  scope.post('/cpu-hold', { config: BEARER_DELEGATED, onRequest: ownKey }, (req, reply) => {
    reply.hijack()
    cpuHold.attach(req.headers[CPU_HOLD_ID_HEADER], reply.raw)
    return reply
  })
  const helperToken: BearerCheck = (req, reply, done) => {
    const token = process.env.NEAT_INCIDENT_DURABLE_TOKEN
    const header = req.headers.authorization
    const supplied = typeof header === 'string' && header.startsWith('Bearer ')
      ? Buffer.from(header.slice('Bearer '.length), 'utf8')
      : undefined
    const expected = token !== undefined && Buffer.byteLength(token, 'utf8') >= 32 ? Buffer.from(token, 'utf8') : undefined
    if (!cpuHold.enabled || !expected || !supplied || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      void reply.code(404).send({ error: 'not found' })
      return
    }
    done()
  }
  scope.post('/cpu-hold/helper', { config: BEARER_DELEGATED, onRequest: helperToken }, (_req, reply) => {
    reply.hijack()
    cpuHold.attachHelper(reply.raw)
    return reply
  })
}

export async function buildApi(opts: BuildApiOptions): Promise<FastifyInstance> {
  // Node ids are how the graph is addressed over REST, and under file-awareness
  // (ADR-087) an id is `code:<filepath>:<symbol>` — which the CLI and MCP
  // clients URL-encode (every `/` becomes `%2F`) before it lands in a `:id` /
  // `:nodeId` path param. Fastify's default maxParamLength of 100 then rejects
  // any realistic file-grained id at the router, before the handler runs, with
  // a generic "Route not found" 404. To an agent querying blast-radius /
  // dependencies / root-cause for a real node, that reads as a broken endpoint
  // rather than "that node isn't in the graph" — the handler's actionable
  // `{ error: 'node not found', id }` never gets a chance to answer. Raise the
  // cap so a long-but-real id reaches the handler; 1024 clears any realistic
  // path + symbol while still bounding a pathological multi-kilobyte URL.
  const app = Fastify({ logger: false, routerOptions: { maxParamLength: 1024 } })
  // No cross-origin caller is served: every first-party client is a program, not
  // a page, and the hosted dashboard reaches a daemon through the control plane.
  // With no operator token and no proxy in front, a request a web page made, or
  // one addressed to a name other than this machine, is refused on a loopback
  // connection before anything else runs (local-guard.ts). A daemon with a token
  // or behind a proxy is left as it was: a page can neither read its answers nor
  // attach its bearer.
  {
    const env0 = readAuthEnv()
    const tokenless = (opts.authToken ?? env0.authToken) === undefined && (opts.trustProxy ?? env0.trustProxy) !== true
    if (tokenless) mountLocalGuard(app)
  }

  // §6 (project-identity.md) — stamp the binding line on EVERY response, success
  // or error, as the `neat-binding` header, so a client never has to guess which
  // project and daemon answered. onSend runs for all replies, including the 404s
  // and 5xxs that never reach a route handler. The daemon computes the line in
  // daemon-binding.ts and hands it in as opts.bindingHeader; unset → no header,
  // so a legacy multi-project daemon is unchanged.
  const bindingHeader = opts.bindingHeader
  if (bindingHeader !== undefined && bindingHeader.length > 0) {
    app.addHook('onSend', async (_req, reply, payload) => {
      void reply.header('neat-binding', bindingHeader)
      return payload
    })
  }

  // Debug mode (#878, debug-recorder.ts): while `neat debug on` holds, each
  // query this daemon answers becomes one row in ~/.neat/debug/events.ndjson.
  // Off, it is one cached flag check per response and the payload passes through.
  mountDebugRecorder(app, { ...(opts.singleProject ? { singleProject: opts.singleProject.name } : {}) })

  // ADR-073 §3/§4 — `buildApi` owns auth enforcement so every listener that
  // serves the REST surface gets the same gate, whoever builds it. When a
  // caller doesn't pass auth options explicitly, they resolve from the
  // environment (`NEAT_AUTH_TOKEN` / `NEAT_AUTH_PROXY` / `NEAT_PUBLIC_READ`)
  // through the single `readAuthEnv` reader. A caller that does pass them
  // wins, so the daemon and `serve` keep their explicit wiring; a caller that
  // omits them — `neat watch` — inherits the same token rather than serving
  // open by omission. The bind-host loopback refusal stays with the binding
  // caller via `assertBindAuthority`, which reads the same env.
  const env = readAuthEnv()
  const authToken = opts.authToken ?? env.authToken
  const trustProxy = opts.trustProxy ?? env.trustProxy
  const publicRead = opts.publicRead ?? env.publicRead
  const incidentStreamToken = opts.incidentStreamToken ?? process.env.NEAT_INCIDENT_STREAM_TOKEN
  const graphCommit = opts.graphCommit === null ? undefined : (opts.graphCommit ?? graphCommitterFromEnv())
  const incidentReplayDurable = opts.incidentReplayDurable ??
    (process.env.NEAT_INCIDENT_REPLAY_DURABLE === '1' &&
      Buffer.byteLength(process.env.NEAT_INCIDENT_DURABLE_TOKEN ?? '', 'utf8') >= 32)

  // ADR-073 §3 — bearer middleware sits ahead of every route handler. No-op
  // when the resolved token is undefined; loopback-only callers (the laptop
  // dev path) hit that branch. `publicRead` opens GET / HEAD / OPTIONS to
  // anonymous callers while keeping writes gated.
  mountBearerAuth(app, {
    token: authToken,
    trustProxy,
    publicRead,
  })
  // With no operator token, changes need the local token (local-token.ts).
  if (authToken === undefined && trustProxy !== true) {
    mountLocalWriteToken(app, {
      token: opts.localToken,
      strict: opts.localTokenStrict ?? localTokenStrictFromEnv(),
      onTokenless: (client, method, path) => {
        console.warn(`neat: a change (${method} ${path}) from "${client}" arrived without the local token; it is accepted for now, and a later release will refuse it. Upgrade that client.`)
      },
    })
  }

  // ADR-073 §3a / ADR-139 — `/api/config` is always unauthenticated. The web
  // shell hits it before any bearer-carrying request to learn which mode the
  // daemon is in. Exposes exactly three booleans — `publicRead`, `authProxy`,
  // and `requiresAuth` — and nothing else; no project list, no version, no env.
  //
  // `requiresAuth` is true iff this daemon actually mounts a bearer hook, which
  // is exactly `mountBearerAuth`'s own condition: a token is set and we're not
  // trusting an upstream proxy. A tokenless daemon (the loopback dev path) and
  // a proxy-terminated one both serve every request anonymously — there is no
  // bearer to log in with — so the web gate must not bounce them to /login.
  // This is distinct from `publicRead`: a public-read reference deployment
  // still requires auth for writes and renders read-only, while a tokenless
  // local daemon requires no auth at all and stays fully writable.
  const requiresAuth = authToken !== undefined && authToken.length > 0 && trustProxy !== true
  app.get('/api/config', async () => ({
    publicRead: publicRead === true,
    authProxy: trustProxy === true,
    requiresAuth,
  }))

  await app.register(cpuHoldRoutes)

  if (opts.otlpReceiver) await app.register(otlpOnRest(opts.otlpReceiver))

  const startedAt = opts.startedAt ?? Date.now()
  const registry = buildLegacyRegistry(opts)

  const legacyErrorsExplicit = !opts.projects && opts.errorsPath !== undefined
  const legacyStaleExplicit = !opts.projects && opts.staleEventsPath !== undefined

  const errorsPathFor = (proj: ProjectContext): string | undefined => {
    if (proj.name === DEFAULT_PROJECT && !opts.projects) {
      return legacyErrorsExplicit ? opts.errorsPath : undefined
    }
    return proj.paths.errorsPath
  }
  const staleEventsPathFor = (proj: ProjectContext): string | undefined => {
    if (proj.name === DEFAULT_PROJECT && !opts.projects) {
      return legacyStaleExplicit ? opts.staleEventsPath : undefined
    }
    return proj.paths.staleEventsPath
  }

  // policy.json lives at the project's scanPath root per ADR-042. Without a
  // scanPath we have nowhere to read it from — those projects show as
  // "no policies configured" via the empty-file response.
  const policyFilePathFor = (proj: ProjectContext): string | undefined => {
    if (!proj.scanPath) return undefined
    return `${proj.scanPath}/policy.json`
  }
  const policySourcesFor = async (proj: ProjectContext): Promise<PolicySources> => {
    const hosted = opts.hostedPolicies?.(proj.name)
    return hosted ? mergedPolicySources(hosted()) : readPolicySources(policyFilePathFor(proj))
  }
  const applicablePoliciesFor = async (proj: ProjectContext): Promise<ApplicablePolicySource> => {
    const hosted = opts.hostedPolicies?.(proj.name)
    if (hosted) {
      const set = hosted()
      return set.ok ? { ok: true, policies: policyVariants(set) } : { ok: false, error: set.error, details: set.details }
    }
    const policyPath = policyFilePathFor(proj)
    if (!policyPath) return { ok: true, policies: [] }
    try {
      return { ok: true, policies: await loadPolicyFile(policyPath) }
    } catch (err) {
      return { ok: false, error: 'policy.json failed to parse', details: (err as Error).message }
    }
  }
  const specCoverageFor = async (proj: ProjectContext): Promise<SpecCoverage[]> => {
    const hosted = opts.hostedPolicies?.(proj.name)
    if (hosted) {
      const set = hosted()
      return set.ok ? policySetSpecCoverage(set) : []
    }
    const policyPath = policyFilePathFor(proj)
    if (!policyPath) return []
    try {
      const sources = await loadPolicySources(policyPath)
      return specCoverage(sources.policies, sources.specs)
    } catch {
      return []
    }
  }

  // The API's own layer registry goes when the listener does. One a caller
  // passed in is the caller's to clear.
  const refs = opts.refs ?? new RefRegistry()
  if (!opts.refs) app.addHook('onClose', async () => refs.clear())

  // Every explore session ends with the daemon, so nothing it booted outlives it (recon-explore.md section 2).
  const reconExplore = opts.reconExplore ?? new ReconExploreSessions()
  app.addHook('onClose', async () => reconExplore.closeAll())

  const routeCtx: RouteContext = {
    registry,
    refs,
    ...(opts.refBuild ? { refBuild: opts.refBuild } : {}),
    startedAt,
    incidentStreamToken,
    incidentReplayDurable,
    generalAuthToken: authToken,
    publicRead: publicRead === true,
    scope: 'root',
    errorsPathFor,
    staleEventsPathFor,
    policyFilePathFor,
    policySourcesFor,
    applicablePoliciesFor,
    specCoverageFor,
    hostedPolicies: opts.hostedPolicies,
    bootstrap: opts.bootstrap,
    singleProject: opts.singleProject?.name,
    repoSync: opts.repoSync,
    prVerdict: opts.prVerdict ?? createPrVerdictRunner(),
    ...(opts.spanMeter ? { spanMeter: opts.spanMeter } : {}),
    reconRunner: opts.reconRunner ?? new LocalReconRunner(),
    reconExplore,
    ...(graphCommit ? { graphCommit } : {}),
    runPoll: opts.runPoll ?? runConnectorPoll,
    ...(opts.manualPollWaitMs !== undefined ? { manualPollWaitMs: opts.manualPollWaitMs } : {}),
  }

  // Daemon-wide /health (issue #343). Per ADR-049 the daemon is the unit of
  // readiness; the response answers "is this process up and what's it
  // currently serving?" without depending on a `default` project. Probes —
  // orchestrator, kubelet readiness, systemd, supervisors — read this.
  //
  // The `projects` array surfaces every slot the daemon knows about. When
  // the bootstrap tracker is wired (issue #340), the per-entry `status`
  // and `elapsedMs` come from there so the orchestrator's wait loop can
  // tell `bootstrapping` apart from `active` without per-project probes.
  app.get('/health', async () => {
    const uptimeMs = Date.now() - startedAt
    const bootstrapList = opts.bootstrap?.list() ?? []
    const byName = new Map(bootstrapList.map((p) => [p.name, p]))
    const names = new Set<string>([
      ...registry.list(),
      ...bootstrapList.map((p) => p.name),
    ])
    const projects = [...names].sort().map((name) => {
      const proj = registry.get(name)
      const tracked = byName.get(name)
      return {
        name,
        nodeCount: proj?.graph.order ?? 0,
        edgeCount: proj?.graph.size ?? 0,
        ...(proj ? { size: graphSize(proj.graph, { project: name }) } : {}),
        ...(tracked ? { status: tracked.status, elapsedMs: tracked.elapsedMs } : {}),
      }
    })
    return {
      ok: true,
      uptimeMs,
      // ADR-096 §7 — a per-project daemon carries its project at the top level
      // so a spawn can confirm a daemon found on a reused port is serving THIS
      // project before reusing it. The legacy multi-project daemon omits it and
      // is matched against the `projects` array instead.
      ...(opts.singleProject ? { project: opts.singleProject.name } : {}),
      projects,
      // #1678: summed over every project this daemon hosts.
      incidentSink: incidentRetry.health(),
      // Text cut, events dropped and spans refused at the OTLP parse (otel-ingest.md).
      otlpLimits: otlpLimits.health(),
    }
  })

  // ADR-096 §4 — "the daemon is the project." A per-project daemon reports only
  // its own project here, so the dashboard pins to the project this daemon
  // serves rather than to whichever machine-registered project happens to be
  // active. The legacy multi-project daemon hands back the machine-level
  // registry (ADR-048) — the one documented bare-array GET. Either way the
  // response is `Array<ProjectListEntry>` — a RegistryEntry plus `hostedHere`
  // (#884) — which the dashboard and the CLI's bare-verb resolver treat as a
  // list primitive.
  app.get('/projects', async (_req, reply) => {
    if (opts.singleProject) {
      const phase = opts.bootstrap?.status(opts.singleProject.name)
      const entry: ProjectListEntry = {
        name: opts.singleProject.name,
        path: opts.singleProject.path,
        registeredAt: new Date(startedAt).toISOString(),
        languages: [],
        // The daemon is serving this project, so it's active unless its
        // bootstrap broke. ('bootstrapping' still reads as active — the project
        // is the one to land on; its graph route answers 503 until ready.)
        status: phase === 'broken' ? 'broken' : 'active',
        hostedHere: true,
      }
      return [entry]
    }
    try {
      // The registry is shared machine-wide, so it lists projects this daemon
      // doesn't serve (another daemon owns them). Mark which ones this core
      // actually hosts so a caller doesn't trust per-project answers from the
      // wrong daemon (#884). `registry` is this daemon's in-memory hosted set.
      const entries = await listRegistryProjects()
      return entries.map<ProjectListEntry>((entry) => ({
        ...entry,
        hostedHere: registry.has(entry.name),
      }))
    } catch (err) {
      return reply.code(500).send({
        error: 'failed to read project registry',
        details: (err as Error).message,
      })
    }
  })

  // Singular project lookup (ADR-061 #7). Distinct route from the
  // `/projects/:project/...` dual-mount prefix because Fastify matches on
  // the full path; the trailing-segment-less request lands here.
  app.get<{ Params: { project: string } }>('/projects/:project', async (req, reply) => {
    try {
      const entry = await getRegistryProject(req.params.project)
      if (!entry) {
        return reply
          .code(404)
          .send({ error: 'project not found', project: req.params.project })
      }
      // The registry knows the project, but this daemon may not host it. Say so,
      // and when another daemon owns it, name where it lives so the caller can
      // repoint rather than read a 200 as "this core serves it" (#884).
      const hostedHere = registry.has(entry.name)
      if (!hostedHere) {
        const owner = await findDaemonByProject(entry.name).catch(() => undefined)
        if (owner) {
          return {
            project: { ...entry, hostedHere },
            servedBy: {
              path: owner.record.projectPath,
              restPort: owner.record.ports.rest,
              live: owner.live,
            },
          }
        }
      }
      return { project: { ...entry, hostedHere } }
    } catch (err) {
      return reply.code(500).send({
        error: 'failed to read project registry',
        details: (err as Error).message,
      })
    }
  })

  // Default mount: /graph, /incidents, etc. resolve to project=default.
  // `/health` at this scope is the daemon-wide handler registered above,
  // not the per-project one (issue #343).
  registerRoutes(app, routeCtx)

  // Project-scoped mount: same handlers, URL params include `:project`,
  // and `/health` answers per project.
  await app.register(
    async (scope) => {
      registerRoutes(scope, { ...routeCtx, scope: 'project' })
    },
    { prefix: '/projects/:project' },
  )

  return app
}
