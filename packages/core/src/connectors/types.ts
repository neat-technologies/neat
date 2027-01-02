// Connectors plane — provider-agnostic types (docs/contracts/connectors.md,
// docs/connectors/README.md, ADR-124).
//
// OTLP ingest has had exactly one path onto the OBSERVED layer: an app
// pushing spans it was instrumented to emit. A connector is the second path
// — a provider that already runs its own server-side telemetry (a hosted
// Postgres platform's query stats, a hosting platform's request logs) gets
// pulled from instead, so OBSERVED edges exist with zero app instrumentation.
//
// This file declares the one shape every provider implements. The
// provider-specific fetch + target-resolution logic lives under
// packages/core/src/connectors/<provider>/ — none shipped yet; this PR is
// the shared pull/map/fuse scaffold those provider modules plug into
// (Supabase first, per ADR-124; Railway/Firebase/Cloudflare designs are
// merged as prose-only docs and land their own connector modules next).

import type { SpanAttributes, DeployContext } from '@neat.is/types'

/**
 * A connector implements exactly one method. Everything downstream of
 * `poll()` — resolving a static call site, minting the OBSERVED edge — is
 * shared, generic code in connectors/index.ts.
 */
export interface ObservedConnector {
  readonly provider: string
  poll(ctx: ConnectorContext): Promise<ObservedSignal[]>
  /**
   * What the last successful poll couldn't read, when it read the rest (connectors.md §8): recorded on the status as
   * `lastWarning`. Optional; a connector that reads all or nothing never sets it.
   */
  pollWarning?(): string | undefined
  /**
   * Why the last successful poll counted nothing when nothing is wrong ("no statement ran since the last read"), for
   * a manual poll's answer (#2637). Never a warning: it doesn't change the connector's state.
   */
  pollNote?(): string | undefined
}

/**
 * Everything a connector's `poll()` needs, resolved once at connector setup
 * — never re-derived at poll time.
 *
 * `credentials` is opaque here on purpose: its shape is entirely provider-
 * and profile-defined (local vs hosted — docs/contracts/connectors.md §3).
 * It flows through to `poll()` only. Never log it, never write it into a
 * node or edge, never let it reach the graph snapshot (contract §6, and the
 * `.env`-contents rule docs/contracts.md Rule 4 already states for local
 * config).
 */
export interface ConnectorContext {
  // Absolute path to the project root being polled — the same anchor
  // `reconcileObservedRelPath` (ingest.ts) uses to fuse a signal's callSite
  // onto the EXTRACTED service-relative path.
  projectDir: string
  credentials: Record<string, unknown>
  // ISO8601 — the last successful poll's high-water mark. A connector must
  // treat an absent `since` as "no prior poll", bounded by whatever lookback
  // window the provider's own API caps (README.md §Poll cadence and
  // backfill) — never an unbounded full-history query.
  since?: string
  // ISO8601, the tick's own start, which becomes the next tick's `since`. A
  // connector that windows by the provider's event time reads `(since, until]`, so
  // an event that lands while the tick is reading falls in the next window, never
  // in both (ADR-299 decision 2). Absent for a one-shot caller, which reads to now.
  until?: string
  // The project's incident ledger (`errors.ndjson`), for the incident-emitting
  // shape (connectors.md §10, ADR-185). Threaded from the daemon slot's paths
  // so `runConnectorPoll` knows where to append an incident-bearing signal's
  // ErrorEvent. Absent for a traffic-only setup or a programmatic caller that
  // opts out — an incident signal then drops honestly, the same no-op an
  // unresolved target is. `poll()` never reads it; the shared pipeline does.
  errorsPath?: string
  // The project the poll belongs to, threaded so an incident-emitting connector's
  // ErrorEvent fires the `incident` push event (ADR-221) on the same bus
  // OTLP-derived incidents use. Absent for a programmatic caller that opts out —
  // the incident is still written to the ledger, it just isn't pushed.
  project?: string
  // The runtime environment this connection's evidence belongs to: its project environment's runtime label
  // (connectors.md §3c). The shared pipeline stamps it on every OBSERVED edge and incident, so one environment's
  // evidence never fuses into another's. Absent: written as before. `poll()` never reads it.
  env?: string
  // Whether another connection, one without an environment, reads the same account now. Links that name no
  // environment may then be that one's.
  accountReadUnlabelled?: () => boolean
}

/**
 * `file:line` the provider's own signal carries, when it does (rare — see
 * docs/connectors/README.md §Provider interface, which notes this is
 * "usually resolved by the mapping layer below, not here"). Reconciled onto
 * the EXTRACTED service-relative path by the shared fuse step the same way
 * an OTel span's call site is (file-awareness.md §4).
 */
export interface ConnectorCallSite {
  file: string
  line: number
}

/**
 * A failure the provider already recorded, carried on a signal so the shared
 * pipeline can mint it as an OBSERVED incident on the repo node the failure
 * implicates — the incident-emitting connector shape (connectors.md §10,
 * ADR-185). EAS is the first user: an `ERRORED` build becomes one of these.
 *
 * It is a *pre-built* incident minus its `affectedNode`: the connector's
 * mapping layer fills every field here, and the shared pipeline sets the
 * `affectedNode` from `resolveTarget` and derives the `traceId`/`spanId` the
 * `ErrorEvent` shape requires from the stable `id`. So the terminal write is
 * an `ErrorEvent` on the incident ledger (the same store OTLP-derived
 * incidents use), not an `upsertObservedEdge`.
 */
export interface ConnectorIncident {
  // Stable dedupe key for this one failure, e.g. `eas:build:<buildId>`. The
  // incident ledger is append-only, so a re-poll of the same failure must
  // carry the same id to collapse to one incident (ingest.ts `dedupeIncidents`).
  id: string
  // This id names one occurrence (a build, a review submission, a reported exception), so one already in the
  // project's ledger is not written again, across a restart too (connectors.md §10). Leave it unset for an id that
  // stands for a state that can clear and come back (a rejected version, a halted release, a Kubernetes fault).
  once?: boolean
  // The failure's own event time (ISO8601) — never poll-arrival time.
  timestamp: string
  // The NEAT service the failure belongs to; the edge/incident's originating
  // service, resolved onto the fused ServiceNode by the shared pipeline.
  service: string
  // A short, stable classifier for the incident surface (e.g.
  // 'eas-build-failure'), the connector analog of ingest.ts's 'http-failure'.
  errorType: string
  // The human-readable failure line the incident surface shows.
  errorMessage: string
  // What the failing system itself said, when `errorMessage` is the provider's generic
  // line. Never folded into `errorMessage`, which failures are counted by.
  errorDetail?: string
  // Provider context passed through verbatim so an agent can read it off the
  // incident — the failure phase, the commit, the (capped) logs, a docs URL.
  // Same JSON-safe shape ErrorEvent.attributes carries.
  attributes?: SpanAttributes
  // A faulted workload's deploy/process/config context (ADR-243). Not an incident
  // attribute: the shared pipeline fuses it onto the resolved workload node as
  // OBSERVED (`observedDeployContext`), and every surface reads it from there.
  deployContext?: DeployContext
}

/**
 * One provider-agnostic observation. `targetKind`/`targetName` are the
 * provider's own vocabulary (`'supabase-table'`/`'orders'`,
 * `'route'`/`'GET /users/:id'`, ...) — resolving that pair to a NEAT node id
 * is the one genuinely provider-specific step (README.md's pipeline
 * diagram), supplied to `runConnectorPoll` (connectors/index.ts) as a
 * `resolveTarget` callback. Everything downstream of that resolution — file
 * grain fusion, OBSERVED mint — is shared.
 */
export interface ObservedSignal {
  targetKind: string
  targetName: string
  callCount: number
  errorCount: number
  // The provider's own event time — never poll-arrival time (README.md
  // §Poll cadence and backfill).
  lastObservedIso: string
  callSite?: ConnectorCallSite
  // The columns this observation touched, for a table-grain target (ADR-157 §2).
  // Set by a connector whose signal came from SQL query text it can parse
  // (Neon / Supabase `pg_stat_statements`, via the shared
  // `columnsFromSqlStatement`); absent for a signal with no statement to read
  // (a REST-path or route target). The shared pipeline merges these onto the
  // resolved table node as OBSERVED column attributes.
  columns?: string[]
  // A failure the provider recorded (connectors.md §10, ADR-185). When set, the
  // shared pipeline writes an OBSERVED incident (an ErrorEvent) onto the
  // resolved node instead of minting an edge — the terminal write is the only
  // thing that differs from a traffic signal. Additive and optional: a
  // traffic-only connector never sets it and is unaffected.
  incident?: ConnectorIncident
  // Observed deploy state to stamp onto the resolved service node as OBSERVED
  // attributes (`observedImage`/`observedReadyReplicas`, and `observedAddresses`
  // per ADR-248), for the k8s deployment substrate (ADR-225). When set, the shared pipeline calls `mergeObservedDeployState`
  // on the resolved node — the same additive-node-attribute path `columns` takes
  // via `mergeObservedColumns`, a different terminal write from an edge or an
  // incident. A deploy-state-only signal carries `callCount: 0` and no `incident`,
  // so it mints no edge; it exists purely to record the running image/replicas
  // for *every* workload (healthy included), so the declared-vs-observed compare
  // catches a stuck rollout that fires no incident. Additive and optional: a
  // connector that never sets it is unaffected.
  deployState?: { image?: string; readyReplicas?: number; addresses?: string[] }
  // A live infrastructure object's spec to stamp onto its InfraNode as OBSERVED
  // `observedSpec` (#1481): a k8s Service's selector, ports and traffic policies,
  // a Deployment's container ports. The pipeline ensures the InfraNode the
  // resolver names (`ensureInfraNode`) and replaces its spec whole; no edge and no
  // incident. Additive and optional: a connector that never sets it is unaffected.
  infraSpec?: { namespace?: string; spec: Record<string, unknown> }
  // The full set of objects of one kind a read returned (#1484): every InfraNode
  // of that kind and provider (in that namespace, when set; with no namespace,
  // when not) that carries an `observedSpec` but isn't in `present` has the spec
  // cleared, since the object is gone. Handled before target resolution; no edge,
  // no incident.
  infraInventory?: { kind: string; provider: string; namespace?: string; present: string[] }
  // An account's full workflow list from one read of its platform's API (ADR-301):
  // workflows with no export file, such as HubSpot's. The resolved target is the
  // account node that owns them; the pipeline ensures it and hands the list to the
  // ingest primitive `syncPlatformWorkflows`, which mints, renews and retires the
  // account's platform-sourced WorkflowNodes. No other edge, no incident. A read
  // that couldn't run sends no list, so nothing is retired.
  workflows?: { platform: string; present: PlatformWorkflowSignal[] }
}

/** One workflow on a `workflows` signal (ADR-301). Every string is already scrubbed. */
export interface PlatformWorkflowSignal {
  // The platform's own address for it (HubSpot: `<portalId>/<flowId>`).
  key: string
  name: string
  active?: boolean
  observedSpec?: Record<string, unknown>
  // Node ids the workflow acts on (HubSpot: the object type it enrolls).
  dependsOn?: string[]
}

/**
 * A per-tick credential source (docs/contracts/connector-config.md §9, ADR-230) — the shape the poll loop's
 * `refreshCredentials` seam (index.ts) already consumes for the hosted profile. A credential that mints a
 * short-lived token (a GCP service-account key → a ~1h Google access token) resolves to one of these instead
 * of a fixed value: the loop calls it each tick to get that tick's credentials, and the source caches and
 * re-mints behind its own expiry logic. `poll()` is unchanged — the connector still receives an opaque,
 * already-minted `credentials` record and performs no auth handshake of its own (connectors.md §3).
 */
export type CredentialSource = () => Promise<Record<string, unknown>>
