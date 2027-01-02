import { z } from 'zod'
import { NodeType } from './constants.js'
import { DeclaredBySchema, ObservedViaSchema, ProvenanceSchema } from './edges.js'

// A faulted k8s workload's deploy/process/config context (ADR-237/239, fused onto
// the workload node by ADR-243): the fault, the container's waiting/terminated
// state, and its redacted, bounded env/args and process-log tail. One definition;
// the incident card's `deployContext` is this same schema, read off the node.
export const DeployContextSchema = z.object({
  // The deploy fault classification: crash-loop / image-pull / scaled-to-zero /
  // no-ready-replicas / create-failed / unschedulable / init-blocked.
  fault: z.string().optional(),
  // The container's waiting reason (CrashLoopBackOff / ImagePullBackOff / …).
  waitingReason: z.string().optional(),
  image: z.string().optional(),
  restartCount: z.number().int().nonnegative().optional(),
  terminatedReason: z.string().optional(),
  exitCode: z.number().int().optional(),
  // Redacted, bounded descriptors (ADR-237): a secret-keyed value is masked whole,
  // a valueFrom is a reference descriptor, never a raw secret.
  containerEnv: z.array(z.string()).optional(),
  containerArgs: z.array(z.string()).optional(),
  // The last-terminated (or current, ADR-239) stdout tail — the boot traceback.
  processLog: z.string().optional(),
})
export type DeployContext = z.infer<typeof DeployContextSchema>


// The deploy context as fused onto the workload node (ADR-243): the incident it was
// observed with and when, so a card shows it only for that incident.
export const ObservedDeployContextSchema = DeployContextSchema.extend({
  incidentId: z.string(),
  observedAt: z.string(),
})
export type ObservedDeployContext = z.infer<typeof ObservedDeployContextSchema>

export const CompatibleDriverSchema = z.object({
  name: z.string(),
  minVersion: z.string(),
})
export type CompatibleDriver = z.infer<typeof CompatibleDriverSchema>

// How NEAT first learned of a node. Static-extraction fills in the rich
// fields (language, version, dependencies); OTel ingest can also create a
// minimal node when it sees a span for an unknown peer. When both layers
// recorded the same node, the value is 'merged'. ADR-031 schema growth.
export const DiscoveredViaSchema = z.enum(['static', 'otel', 'merged'])
export type DiscoveredVia = z.infer<typeof DiscoveredViaSchema>

// One package version a repo doesn't pin (dependency-inventory.md §3).
export const UnknownVersionSchema = z.object({
  package: z.string(),
  reason: z.enum(['unpinned-tag', 'env-interpolated', 'digest-only', 'no-image-found']),
  side: z.literal('repo'),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  image: z.string().optional(),
})
export type UnknownVersion = z.infer<typeof UnknownVersionSchema>

export const ServiceNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.ServiceNode),
  name: z.string(),
  language: z.string(),
  // Deployment environment from the OTel `deployment.environment.name` attr
  // (with `deployment.environment` and resource-attr fallbacks). The literal
  // `'unknown'` is the honest sentinel when no env signal is present; static
  // extraction never sees env at extract time, so its ServiceNodes carry
  // `undefined` here and the id stays in the env-less wire format
  // `service:<name>`. See ADR-074 §2 and docs/contracts/env-dimension.md.
  env: z.string().optional(),
  // Framework recorded by the static extractor when the install plan
  // dispatches a framework-specific path (Next.js, Remix, SvelteKit, Nuxt,
  // Astro). Optional enrichment — `undefined` for lib-only packages and
  // ambiguous repos. See ADR-074 §3 / docs/contracts/framework-installers.md.
  framework: z.string().optional(),
  // The hosting platform a static extractor recognized this service as
  // deployed to (`'cloudflare'` today) — a free string, same discipline as
  // `framework`, so a future platform needs no schema change. This is the
  // frontend's icon key at the service-rollup level (ADR-133,
  // docs/contracts/static-extraction.md).
  platform: z.string().optional(),
  // The platform's own name for this service where its config declares one:
  // the Vercel project name from `.vercel/project.json`, the Supabase
  // `project_id` (ADR-138). Optional growth (ADR-031); absent elsewhere.
  platformName: z.string().optional(),
  // An Expo app's store identifiers, read from app.json / app.config.* (`expo.ios.bundleIdentifier`,
  // `expo.android.package`) and nothing else from those files. Public (they are on the store listing); the key
  // App Store Connect and Google Play connections land on (static-extraction.md, neat#2243). Optional growth.
  iosBundleId: z.string().optional(),
  androidPackage: z.string().optional(),
  discoveredVia: DiscoveredViaSchema.optional(),
  // The planes that minted this runtime node, or reached it while it was still
  // runtime-only (#2084, otel-ingest.md): `otel` and/or `connector:<provider>`, the
  // same vocabulary and merge rule as an OBSERVED edge's `observedVia`. Absent on a
  // static node and on one minted before the field landed (unknown). Optional growth.
  observedVia: z.array(ObservedViaSchema).max(16).optional(),
  version: z.string().optional(),
  dbConnectionTarget: z.string().optional(),
  // Declared k8s deploy state, read from a workload manifest (the k8s substrate
  // extractor, `extract/infra/k8s.ts`): the desired container image and replica
  // count. Fused on this same `service:<name>` node against the observed cluster's
  // running image / ready replicas (stamped by the k8s observed reader) to name a
  // declared-vs-running deploy divergence — the stuck rollout that mints no incident
  // because the service is still up on the old image. Optional growth (ADR-031),
  // absent on a non-k8s service. See docs/contracts/schema.md.
  declaredImage: z.string().optional(),
  declaredReplicas: z.number().optional(),
  // Observed k8s deploy state, stamped by the k8s observed reader
  // (`connectors/kubernetes/`) from live cluster state: the container image the
  // running pods actually report and the count of ready replicas. Compared on
  // this same `service:<name>` node against `declaredImage`/`declaredReplicas`
  // (above) to surface a `deploy-mismatch` divergence — the stuck rollout where
  // the manifest declares a new image but the old pods still serve it, so no
  // incident fires (the service is up) yet declared ≠ running. Optional growth
  // (ADR-031, ADR-225), absent on a non-k8s service.
  observedImage: z.string().optional(),
  observedReadyReplicas: z.number().optional(),
  // The network addresses the workload is reachable at, as the k8s substrate read
  // them (its Services' ClusterIPs, ADR-248). OBSERVED. Lets a client span that
  // names its callee only by that address join this node instead of a frontier.
  observedAddresses: z.array(z.string()).optional(),
  // The faulted workload's observed deploy/process/config context, fused here at
  // ingest by the k8s observed reader (ADR-243, amending ADR-237/240). The one copy:
  // the incident card, `neat incidents` and MCP read it from this node. Optional
  // growth (ADR-031), absent on a non-k8s or healthy service.
  observedDeployContext: ObservedDeployContextSchema.optional(),
  repoPath: z.string().optional(),
  // Where the repo root sits in the paths this service's spans report (`/app` when its own files arrive as
  // `/app/<repoPath>/...`), learned at ingest from a span of its own file. Lets ingest tell a file of another
  // workspace package the service ran from a same-named folder elsewhere on the machine (#2647).
  deployedRepoRoot: z.string().max(1024).optional(),
  owner: z.string().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  // How completely the service's resolved dependencies are known (ADR-274,
  // dependency-inventory.md §3). `complete` when a lockfile resolved the whole
  // tree; `partial` when only exact pins were available (no lockfile), so a
  // surface never presents an incomplete inventory as complete. Absent before the
  // inventory ran, or for an ecosystem it doesn't read yet.
  dependencyResolution: z.enum(['complete', 'partial']).optional(),
  // A package the service runs whose version the repo doesn't pin, with why
  // (dependency-inventory.md §3, "n8n versions"), so a surface never reads a
  // missing version as "no advisories". Absent when every version is known.
  unknownVersions: z.array(UnknownVersionSchema).optional(),
  // Hostnames OTel spans might mention for this service: compose service
  // names, k8s metadata.name (and the cluster-DNS variants), Dockerfile
  // labels, etc. resolveServiceId in ingest.ts checks these before falling
  // back to a FRONTIER placeholder.
  aliases: z.array(z.string()).optional(),
  // Optional. If set, services declare their `engines.node` here so γ #74's
  // node-engine compat check has something to test against.
  nodeEngine: z.string().optional(),
  incompatibilities: z
    .array(
      // Discriminated by `kind`. `driver-engine` is the original shape and
      // stays default for backward compatibility — older snapshots without a
      // `kind` field still parse via the union's `.optional()` discriminator
      // fallback. New kinds came in with γ #74.
      z.union([
        z.object({
          kind: z.literal('driver-engine').optional(),
          driver: z.string(),
          driverVersion: z.string(),
          engine: z.string(),
          engineVersion: z.string(),
          reason: z.string(),
        }),
        z.object({
          kind: z.literal('node-engine'),
          package: z.string(),
          packageVersion: z.string().optional(),
          requiredNodeVersion: z.string(),
          declaredNodeEngine: z.string().optional(),
          reason: z.string(),
        }),
        z.object({
          kind: z.literal('package-conflict'),
          package: z.string(),
          packageVersion: z.string().optional(),
          requires: z.object({
            name: z.string(),
            minVersion: z.string(),
          }),
          foundVersion: z.string().optional(),
          reason: z.string(),
        }),
        z.object({
          kind: z.literal('deprecated-api'),
          package: z.string(),
          packageVersion: z.string().optional(),
          reason: z.string(),
        }),
      ]),
    )
    .optional(),
})
export type ServiceNode = z.infer<typeof ServiceNodeSchema>

export const DatabaseNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.DatabaseNode),
  name: z.string(),
  engine: z.string(),
  engineVersion: z.string(),
  compatibleDrivers: z.array(CompatibleDriverSchema),
  host: z.string().optional(),
  port: z.number().optional(),
  discoveredVia: DiscoveredViaSchema.optional(),
  observedVia: z.array(ObservedViaSchema).max(16).optional(), // #2084, as on ServiceNode
})
export type DatabaseNode = z.infer<typeof DatabaseNodeSchema>

export const ConfigNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.ConfigNode),
  name: z.string(),
  path: z.string(),
  fileType: z.string(),
})
export type ConfigNode = z.infer<typeof ConfigNodeSchema>

// A column NEAT knows about on a table-grain InfraNode (ADR-157 §1). Columns are
// provenanced *attributes* on the existing table node — never their own nodes: a
// table holds an order of magnitude more columns than there are tables, and
// nothing traverses *to* a column (it is described, not called), so a column node
// would be pure hairball.
//
// `provenances` is a deduped set of the same four-value enum an edge carries, read
// here at attribute grain: OBSERVED once a production `db.statement` touches the
// column, EXTRACTED once a schema/ORM declares it (Phase 2). A column records BOTH
// independently — a column that is declared *and* observed carries `[EXTRACTED,
// OBSERVED]`, the attribute-grain twin of a fused EXTRACTED/OBSERVED edge. A single
// scalar could not say "both", and the column-drift query (ADR-157 §4) needs the
// declared set and the observed set kept distinct on one node: a declared-only
// column is drift (`missing-observed`), an observed-only column is drift
// (`missing-extracted`), a column on both sides is fused and not drift. `confidence`
// is graded in [0,1] the same tiers ADR-066 locks — the strongest evidence's grade
// when a column carries more than one provenance (PROV_RANK: OBSERVED > EXTRACTED).
export const ColumnAttrSchema = z.object({
  name: z.string(),
  provenances: z.array(ProvenanceSchema),
  confidence: z.number().min(0).max(1),
  // Which SDK wrote this field, for a `firestore-collection` node (ADR-167): a
  // deduped set, the write-side analog of `provenances`. `client` =
  // firebase/firestore (governed by security rules), `admin` =
  // firebase-admin/firestore (bypasses rules entirely). This is the seam the
  // field-guard policy (ADR-169) joins on — client-written fields must be guarded
  // — and is absent on a non-Firestore column. Optional growth, no version step
  // (`kind` is an open string); folded by `foldSdkWrites`, never `foldColumns`.
  sdkWrites: z.array(z.enum(['client', 'admin'])).optional(),
})
export type ColumnAttr = z.infer<typeof ColumnAttrSchema>

// A feature flag's definition in canonical form (ADR-242): the four fields that
// decide what a flag evaluates to. Provider bookkeeping (`source`, `metadata`,
// `flagSetId`, `description`) is not part of it, so a declared and an observed
// definition compare equal exactly when they would evaluate the same.
export const FlagDefinitionSchema = z.object({
  state: z.string(),
  defaultVariant: z.string().nullable(),
  variants: z.record(z.unknown()),
  targeting: z.unknown().optional(),
})
export type FlagDefinition = z.infer<typeof FlagDefinitionSchema>

// One flag on a `flag-store` InfraNode (ADR-242): the flag grain, the way a column
// is a table's grain (ADR-157). A flag is an attribute on its store, not its own
// node: nothing traverses to a flag that doesn't traverse to the store, and the
// store is the dependency a service actually calls.
//
// `declared` is the committed definition from the flag file (EXTRACTED) and
// `observed` the one the store is serving now (OBSERVED, from its sync reader).
// `observedVariant` is the variant a service's own evaluation last reported (an
// OTel `feature_flag.evaluation` span event), the second OBSERVED source.
// `readers` are the code locations holding the key as a string literal, which is
// how a flag reaches the services whose behavior it changes.
export const FlagAttrSchema = z.object({
  key: z.string(),
  provenances: z.array(ProvenanceSchema),
  declared: FlagDefinitionSchema.optional(),
  // The flag file the declaration came from, relative to the scan root.
  declaredIn: z.string().optional(),
  observed: FlagDefinitionSchema.optional(),
  observedAt: z.string().optional(),
  observedVariant: z.string().optional(),
  // The OpenFeature resolution reason that came with it (STATIC, DEFAULT,
  // TARGETING_MATCH, SPLIT, ERROR...). A targeted variant is the flag working as
  // committed, so only a STATIC/DEFAULT resolution is compared to the default.
  observedVariantReason: z.string().optional(),
  observedVariantAt: z.string().optional(),
  readers: z
    .array(z.object({ file: z.string(), service: z.string(), line: z.number().int().optional() }))
    .optional(),
})
export type FlagAttr = z.infer<typeof FlagAttrSchema>

export const InfraNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.InfraNode),
  name: z.string(),
  provider: z.string(),
  region: z.string().optional(),
  kind: z.string().optional(),
  // Column-grain attributes on a table InfraNode (`sql-table`, `supabase-table`).
  // Absent on a non-table InfraNode (a project node, a queue, a route). Optional
  // schema growth (ADR-031); ADR-157 stamps the snapshot version because the field
  // records a new grain the graph can now carry. See docs/contracts/schema.md.
  columns: z.array(ColumnAttrSchema).optional(),
  // Guard set folded from a checked-in declared policy artifact (ADR-169): for a
  // `firestore-collection` node, the fields `firestore.rules` explicitly names on
  // the client write path, read by the standalone rules producer. The
  // `field-guard` policy asserts every client-written column appears here. Absent
  // ⇒ the collection's guard is indeterminate ⇒ the check stays silent. Optional
  // growth (ADR-031); no version step — it only appears on nodes a post-ADR-169
  // pass folds it onto.
  guardedFields: z.array(z.string()).optional(),
  // Declared deploy state on a k8s workload InfraNode (`k8s-deployment`,
  // `k8s-statefulset`, ...): the desired container image + replica count read from
  // the manifest, and the workload's namespace (carried as an attribute since the
  // node is keyed name-only — the only key the manifest and the live cluster can
  // both produce when a manifest omits `metadata.namespace`). Absent on a non-workload
  // InfraNode. Optional growth (ADR-031); no version step. The declared-vs-running
  // deploy compare lives on the ServiceNode (`declaredImage`/`declaredReplicas`); these
  // carry the same declared facts on the topology node for traversal/blast-radius.
  image: z.string().optional(),
  replicas: z.number().optional(),
  namespace: z.string().optional(),
  // The flag grain on a `flag-store` InfraNode (ADR-242), one entry per flag key.
  // Absent on every other InfraNode. Optional growth (ADR-031).
  flags: z.array(FlagAttrSchema).optional(),
  // The live object's spec as the k8s substrate read it (OBSERVED, #1481): on a
  // `k8s-service`, its type, traffic policies, selector, ports and the workloads
  // the selector covers; on a `k8s-deployment`, its container ports. Field names
  // per kind are listed in docs/contracts/connectors.md §10. Replaced whole by
  // each successful read. Optional growth (ADR-031); no version step.
  observedSpec: z.record(z.unknown()).optional(),
  // Set when a NEAT connector write changed this resource, such as a HubSpot object
  // type (ADR-295 decision 9). Optional growth. The same shape as NeatWriteMarkSchema,
  // spelled out because that schema is declared further down, beside the other node
  // types that carry it.
  neatWrite: z
    .object({ writeId: z.string(), at: z.string(), provider: z.string(), operation: z.string() })
    .optional(),
})
export type InfraNode = z.infer<typeof InfraNodeSchema>

// Placeholder for a span peer the ingest layer couldn't resolve to a known
// ServiceNode. Lives at id `frontier:<host>` and gets replaced by the real
// service once a later extraction round records that host as an alias.
export const FrontierNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.FrontierNode),
  name: z.string(),
  host: z.string(),
  firstObserved: z.string().datetime().optional(),
  lastObserved: z.string().datetime().optional(),
})
export type FrontierNode = z.infer<typeof FrontierNodeSchema>

// FileNode — the primary node of the file-first graph (ADR-089 /
// docs/contracts/file-awareness.md §1). A source file owned by a service,
// identified by `fileId(service, relPath)` → `file:<service>:<relPath>`. The
// `service` segment scopes the relative path so the same `src/index.ts` across
// two monorepo packages stays distinct. `path` is the service-relative path
// with forward slashes; `language` is the optional extension-derived tag
// (js/ts/py) and stays absent when the discoverer can't name it honestly.
export const FileNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.FileNode),
  service: z.string(),
  path: z.string(),
  language: z.string().optional(),
  discoveredVia: DiscoveredViaSchema.optional(),
  observedVia: z.array(ObservedViaSchema).max(16).optional(), // #2084, as on ServiceNode
  // The raw compiled `dist/...js` frame an OBSERVED call site was captured on,
  // preserved for diagnostic when ingest resolved it through a source map to
  // this original `src/...ts` (file-awareness.md §4 / `code.original_filepath`).
  // Absent when the call site was already source-grained.
  originalPath: z.string().optional(),
  // The services that ran this file when it belongs to another one: a workspace package's file run by an app that
  // imports it (#2647). Runtime evidence from the file is credited to these services, not to the package.
  runtimeServices: z.array(z.string()).max(64).optional(),
  // The ids this file's runtime history had before snapshot v14, when an app that ran it kept that history on a file
  // of its own. An incident recorded on one of them is read as this file's (persistence.md, v13 to v14).
  movedFrom: z.array(z.string()).max(256).optional(),
  // The hosting platform this file is the entry point for (`'cloudflare'`
  // today) — set on a Worker/Pages-Function's entry file only, mirroring
  // ServiceNode's own `platform` field. See `platformName` below.
  platform: z.string().optional(),
  // The platform's own name for this file's service, when the platform names
  // things differently than NEAT's manifest-derived serviceId (a Cloudflare
  // Worker's wrangler.toml/jsonc `name`, not `package.json#name`). This is the
  // only identifier the platform's own telemetry carries, so it's what a
  // connector's resolveTarget looks up against to fuse an OBSERVED signal onto
  // this exact FileNode (ADR-133, docs/contracts/static-extraction.md /
  // docs/contracts/connectors.md).
  platformName: z.string().optional(),
  // Where this file was extracted FROM, as a token that outlives the directory
  // it was read from (ADR-233). A hosted daemon clones each bound repo into a
  // fresh temp dir every pass and deletes it afterwards, so the path an edge
  // came from is gone by the time the next pass sweeps; the bound repo
  // (`owner/name`) is not. Locally it is the project name.
  //
  // The retire sweep reads it to stay inside its own source. The sweep's reach
  // is the whole graph while its evidence is one directory, which is sound for
  // a single-source daemon and wrong for a project with two bound repos — there
  // each pass was retiring the other repo's files (#1294), and a boot pass over
  // a source-less root retired all of them (#1291). Optional and additive: a
  // snapshot written before it existed carries none, and a pass that names no
  // source sweeps exactly as it always has.
  source: z.string().optional(),
})
export type FileNode = z.infer<typeof FileNodeSchema>

// RouteNode — a server route at (method, path-template) granularity (ADR-119 /
// docs/contracts/static-extraction.md). Extracted from a mainstream router
// (Express / Fastify / Next.js), identified by
// `routeId(service, method, pathTemplate)` → `route:<service>:<METHOD> <tmpl>`.
// `service` is the owning server service; `method` is upper-cased (`ALL` for a
// method-agnostic route); `pathTemplate` is the declared template (`/users/:id`).
// `path` / `line` locate the route's definition in source (file-first
// provenance, file-awareness.md §6). `framework` names the router the route was
// recognised from. The node an EXTRACTED client↔route CALLS edge targets, and
// the node a future OBSERVED server span lands on — the shared target that makes
// a route-grained two-sided divergence possible.
export const RouteNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.RouteNode),
  name: z.string(),
  service: z.string(),
  method: z.string(),
  pathTemplate: z.string(),
  path: z.string().optional(),
  line: z.number().int().nonnegative().optional(),
  framework: z.string().optional(),
  discoveredVia: DiscoveredViaSchema.optional(),
  observedVia: z.array(ObservedViaSchema).max(16).optional(), // #2084, as on ServiceNode
  // Set when part of the declared path's mount prefix is a pydantic settings
  // field's default, which an environment variable can override at runtime
  // (static-extraction.md, Python mount prefixes). `prefixSettings` names the
  // `<SettingsClass>.<field>` values the prefix read. Absent for a literal or
  // module-constant prefix.
  prefixSource: z.literal('settings-default').optional(),
  prefixSettings: z.array(z.string()).optional(),
  // Set when the route sits under a mount whose prefix can't be read from the source, so
  // `pathTemplate` is only the part its own file gives (static-extraction.md, Django include()
  // prefixes, neat#2527). Absent when the full path is known.
  prefixUnresolved: z.literal(true).optional(),
  // A page a web framework declares (Next.js `page.*`, `pages/**`), answered to a person's
  // browser and never an API client (static-extraction.md, "Next.js pages", neat#2452).
  // Absent on every other route, an observed-first one included.
  page: z.literal(true).optional(),
})
export type RouteNode = z.infer<typeof RouteNodeSchema>

/** Whether a node is a declared page, which every reader of API routes leaves alone (static-extraction.md). */
export function isPageRoute(node: { type?: unknown; page?: unknown }): boolean {
  return node.type === NodeType.RouteNode && node.page === true
}

/**
 * The type a policy or a condition judges a node by: its own, except a declared page, which is no
 * `RouteNode` to a rule written about routes (policy-evaluation.md, neat#2452).
 */
export function policyNodeType(node: { type?: unknown; page?: unknown }): string {
  return isPageRoute(node) ? 'RouteNode:page' : String(node.type)
}

// GraphQLOperationNode — a named GraphQL operation at
// (service, operationType, operationName) granularity (ADR-122 /
// docs/contracts/otel-ingest.md). Every GraphQL request rides one HTTP endpoint
// (`POST /graphql`), so at HTTP grain the whole API collapses to a single edge;
// this node recovers the operation-level topology the client actually named.
// Identified by `graphqlOperationId(service, operationType, operationName)` →
// `graphql:<service>:<type> <name>`. `service` is the serving service; `type` is
// the operation kind (`query` / `mutation` / `subscription`); `name` mirrors
// `operationName` for the shared node-name convention. `path` / `line` locate
// the resolver in source when a future static GraphQL extractor fills them in —
// absent in the observed-first cut, never fabricated (file-awareness.md §6). The
// node is minted OBSERVED-first from the execution span's `graphql.operation.*`
// semconv; a later static extractor fuses onto the same id, which is what makes
// a two-sided divergence possible at operation grain.
export const GraphQLOperationNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.GraphQLOperationNode),
  name: z.string(),
  service: z.string(),
  operationType: z.string(),
  operationName: z.string(),
  path: z.string().optional(),
  line: z.number().int().nonnegative().optional(),
  discoveredVia: DiscoveredViaSchema.optional(),
  observedVia: z.array(ObservedViaSchema).max(16).optional(), // #2084, as on ServiceNode
})
export type GraphQLOperationNode = z.infer<typeof GraphQLOperationNodeSchema>

// GrpcMethodNode — a single gRPC method at (rpcService, rpcMethod) granularity
// (ADR-123 / docs/contracts/otel-ingest.md + static-extraction.md). gRPC used to
// engage only at service grain, collapsing every method onto one service→service
// edge; this node recovers the per-method topology. Identified by
// `grpcMethodId(rpcService, rpcMethod)` → `grpc:<rpcService>/<rpcMethod>`.
// `rpcService` is the fully-qualified proto service name — the OTel `rpc.service`
// (`orders.OrderService`), which is the `<package>.<Service>` a `.proto`
// declares — and `rpcMethod` is the bare method (`GetOrder`). That FQN is the
// wire contract both the OBSERVED span and the static `.proto` carry verbatim, so
// keying on it (globally, not scoped to the NEAT manifest name) lets an observed
// method and its declared definition fuse onto one node; the implementing service
// owns it through a separate `CONTAINS` edge. `path` / `line` locate the `rpc`
// line in the `.proto` when the static producer fills them in, or the resolver
// call site an OBSERVED span carried — absent when neither is known, never
// fabricated (file-awareness.md §6). Minted from either side; fusing the two
// provenances onto one node is what makes a method-grain two-sided divergence
// possible.
export const GrpcMethodNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.GrpcMethodNode),
  name: z.string(),
  rpcService: z.string(),
  rpcMethod: z.string(),
  path: z.string().optional(),
  line: z.number().int().nonnegative().optional(),
  discoveredVia: DiscoveredViaSchema.optional(),
  observedVia: z.array(ObservedViaSchema).max(16).optional(), // #2084, as on ServiceNode
  // True when the method streams (ADR-272): its `.proto` declares `stream` on the
  // request or the response, or one of its spans showed a stream (more than one
  // message each way, or a lifetime past the stream ceiling). A streaming call's
  // span lasts as long as the stream, so its duration is never a per-request
  // latency and every span of the method is withheld from the latency feed.
  streaming: z.boolean().optional(),
})
export type GrpcMethodNode = z.infer<typeof GrpcMethodNodeSchema>

// WebSocketChannelNode — a live WebSocket channel at (service, channel)
// granularity (ADR-125 / docs/contracts/otel-ingest.md). A WebSocket app used to
// produce no OBSERVED topology — only message-handler errors, as incidents —
// leaving the channels themselves invisible. This node recovers the channel-level
// topology from the HTTP upgrade span that opens the connection (a SERVER `GET`
// carrying `Upgrade: websocket` and the WebSocket path). Identified by
// `websocketChannelId(service, channel)` → `ws:<service>:<channel>`. `service` is
// the serving service; `channel` is the connection path/channel (`/chat`,
// `/socket.io`), mirrored into `name` for the shared node-name convention. It is
// minted OBSERVED-only: a WebSocket channel is known from observation, never from
// static extraction, so — unlike RouteNode / GraphQLOperationNode / GrpcMethodNode
// — there is no declared twin to fuse with and no static producer to fill in
// `path` / `line`. Those stay optional and absent in this cut, never fabricated
// (file-awareness.md §6). The edge onto it reuses the existing `CONNECTS_TO` — an
// observed-liveness edge that carries `lastObserved` and decays OBSERVED → STALE
// on CONNECTS_TO's own staleness threshold when the channel goes quiet.
export const WebSocketChannelNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.WebSocketChannelNode),
  name: z.string(),
  service: z.string(),
  channel: z.string(),
  path: z.string().optional(),
  line: z.number().int().nonnegative().optional(),
  discoveredVia: DiscoveredViaSchema.optional(),
  observedVia: z.array(ObservedViaSchema).max(16).optional(), // #2084, as on ServiceNode
})
export type WebSocketChannelNode = z.infer<typeof WebSocketChannelNodeSchema>

// SymbolNode — a symbol under a file at definition-span granularity (ADR-158 /
// docs/contracts/static-extraction.md + file-awareness.md §1). The static
// extractor mints one per function / method / constructor / class definition and
// the file owns it through a `file ──CONTAINS──▶ symbol` edge, one containment
// level below `service ──CONTAINS──▶ file` — static-first, so a symbol exists in
// the inventory whether or not runtime ever exercised it. Identified by
// `symbolId(service, relPath, qualname, disambiguator?)` →
// `symbol:<service>:<relPath>#<qualname>` (`~<n>` appended only to separate
// same-named siblings), carrying no provider/platform/framework/language token —
// the node is language-neutral; the per-language tree-sitter extractor is the
// adapter. `kind` names the definition shape; `qualname` is the source-declared
// qualified name (`OrderService.constructor`, `merge`); `service` / `relPath`
// scope it to its file exactly as a FileNode is scoped. `span` is the definition
// range `{ startLine, endLine }` — the fusion key ingest joins a span's
// `code.line` against to land an OBSERVED edge on the calling symbol (observed-
// first edges, one grain finer than file grain). `discoveredVia` is `'static'`
// for an extracted symbol and `'otel'` for one a runtime call landed on that
// static never produced (the symbol-grain missing-extracted signal, ADR-158
// point 5); static fields override on the next extract pass.
// `workflow-step` is one step of an automation workflow (ADR-293): the workflow
// file's primitive, the way a function is a source file's.
export const SymbolKindSchema = z.enum(['function', 'method', 'constructor', 'class', 'workflow-step'])
export type SymbolKind = z.infer<typeof SymbolKindSchema>

export const SymbolSpanSchema = z
  .object({
    startLine: z.number().int().nonnegative(),
    endLine: z.number().int().nonnegative(),
    // Optional for runtime-only symbols and graphs produced by older daemons.
    // Zero-based UTF-8 byte offsets in the exact source file, end exclusive.
    startByte: z.number().int().nonnegative().optional(),
    endByte: z.number().int().nonnegative().optional(),
  })
  .refine(
    ({ startByte, endByte }) =>
      (startByte === undefined && endByte === undefined) ||
      (startByte !== undefined && endByte !== undefined && endByte > startByte),
    { message: 'symbol byte offsets must be a nonempty pair' },
  )
export type SymbolSpan = z.infer<typeof SymbolSpanSchema>

// What starts a workflow at a trigger step (ADR-293 decision 12, static-extraction.md
// "n8n workflow extraction"). `kind` comes from the step's type through a closed
// table. A schedule also carries its rules, each the literal schedule n8n runs,
// or no rules and an `unknown` reason when the export doesn't say literally.
export const StepTriggerKindSchema = z.enum([
  'webhook',
  'schedule',
  'manual',
  'chat',
  'form',
  'app',
  'error',
  'sub-workflow',
])
export type StepTriggerKind = z.infer<typeof StepTriggerKindSchema>

export const ScheduleRuleSchema = z.object({
  field: z.enum(['seconds', 'minutes', 'hours', 'days', 'weeks', 'months', 'cronExpression']),
  interval: z.number().optional(),
  expression: z.string().optional(),
  triggerAtDay: z.array(z.number()).optional(),
  triggerAtDayOfMonth: z.number().optional(),
  triggerAtHour: z.number().optional(),
  triggerAtMinute: z.number().optional(),
})
export type ScheduleRule = z.infer<typeof ScheduleRuleSchema>

export const StepTriggerSchema = z.object({
  kind: StepTriggerKindSchema,
  rules: z.array(ScheduleRuleSchema).optional(),
  unknown: z.enum(['expression', 'shape', 'version']).optional(),
})
export type StepTrigger = z.infer<typeof StepTriggerSchema>

// NEAT's own connector write, marked on each node it changed (ADR-295 decision 9,
// ADR-299 decision 9). `writeId` is the write record's id; a later write replaces
// it. No payload and no credential.
export const NeatWriteMarkSchema = z.object({
  writeId: z.string(),
  at: z.string(),
  provider: z.string(),
  operation: z.string(),
})
export type NeatWriteMark = z.infer<typeof NeatWriteMarkSchema>

// A workflow step's CRM reach (ADR-304). `access` and `operation` are what the step
// does; `objectTypes` the platform's object types it does it to.
export const CrmAccessSchema = z.object({
  platform: z.string(),
  access: z.enum(['read', 'write']).optional(),
  operation: z.string().optional(),
  objectTypes: z.array(z.string()),
  unknown: z.string().optional(),
})
export type CrmAccess = z.infer<typeof CrmAccessSchema>

export const SymbolNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.SymbolNode),
  kind: SymbolKindSchema,
  qualname: z.string(),
  span: SymbolSpanSchema,
  service: z.string(),
  relPath: z.string(),
  discoveredVia: DiscoveredViaSchema.optional(),
  observedVia: z.array(ObservedViaSchema).max(16).optional(), // #2084, as on ServiceNode
  // A `workflow-step` symbol's platform node type and its version
  // (`n8n-nodes-base.httpRequest`, 4.2), and whether the step is disabled in the
  // export (ADR-293). Absent on every other kind.
  stepType: z.string().optional(),
  typeVersion: z.number().optional(),
  disabled: z.boolean().optional(),
  // What starts the workflow at a trigger `workflow-step` (ADR-293 decision 12):
  // its kind, and a schedule's rules. Absent on every other step and symbol.
  trigger: StepTriggerSchema.optional(),
  // The credentials a `workflow-step` uses (ADR-293 decision 7): the credential type
  // and its id on the platform, `id: 'unknown'` when the export names none. Never the
  // display name. Sorted by type, then id; absent when the step uses none.
  credentials: z.array(z.object({ type: z.string(), id: z.string() })).optional(),
  // What a `workflow-step` reads or writes in a CRM (ADR-304): set on an n8n HubSpot
  // step from its export. `objectTypes` is empty, with an `unknown` reason, when the
  // export doesn't say literally. Absent on every other symbol.
  crmAccess: CrmAccessSchema.optional(),
  // A `workflow-step` that calls a sub-workflow the export doesn't name resolvably
  // (static-extraction.md, n8n, "Sub-workflow calls"): an expression, a source other
  // than the database, no id, an id two exports carry, or one no scanned export
  // carries. The reason only, never the value. Absent when the call resolves.
  subWorkflow: z
    .object({
      target: z.literal('unknown'),
      reason: z.enum(['expression', 'source', 'no-id', 'ambiguous', 'not-in-scan']),
    })
    .optional(),
  // A `workflow-step` that calls out but whose host the export doesn't say literally
  // (static-extraction.md, n8n): the URL is built by an expression or held by a
  // credential. The reason only, never the value. Absent when the host is literal.
  outbound: z
    .object({ target: z.literal('unknown'), reason: z.enum(['expression', 'no-url']) })
    .optional(),
  // Set when a NEAT connector write changed this step (ADR-299).
  neatWrite: NeatWriteMarkSchema.optional(),
  // On a symbol defined in a workflow step's code (ADR-293): the id of the step that
  // holds it. `span` then counts lines within that code, not within the file.
  step: z.string().optional(),
})
export type SymbolNode = z.infer<typeof SymbolNodeSchema>

// ServerActionNode — a Next.js Server Action at (service, module, exportName)
// granularity (ADR-168 / docs/contracts/static-extraction.md +
// file-awareness.md). A Server Action is a modern App Router app's mutation
// boundary: the client references the imported action and Next posts to it,
// serialising the call to an opaque `Next-Action` hash, so at HTTP grain the
// whole surface collapses onto one POST edge. This node recovers the per-action
// topology. Identified by `serverActionId(service, module, exportName)` →
// `action:<service>:<module>#<exportName>`. `service` is the owning service;
// `module` is the service-relative path of the file declaring the action;
// `exportName` is the exported binding a client imports, mirrored into `name`
// for the shared node-name convention. `path` / `line` locate the action's
// definition in source (file-first provenance, file-awareness.md §6). It is
// minted EXTRACTED-first from a `"use server"` directive; OBSERVED fusion is
// deferred (the `Next-Action` hash carries no action name), mirroring the
// GraphQLOperationNode precedent — a first-class node for a surface that
// collapses at HTTP grain, whose declared and observed sides fuse later.
export const ServerActionNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.ServerActionNode),
  name: z.string(),
  service: z.string(),
  module: z.string(),
  exportName: z.string(),
  path: z.string().optional(),
  line: z.number().int().nonnegative().optional(),
  discoveredVia: DiscoveredViaSchema.optional(),
})
export type ServerActionNode = z.infer<typeof ServerActionNodeSchema>

// DependencyNode: one resolved third-party package version (ADR-274,
// docs/contracts/dependency-inventory.md). `ecosystem` is OSV's ecosystem name
// verbatim (`npm`, `PyPI`, `Go`), so matching against the advisory cache needs no
// translation. `version` is resolved, never a declared range. `name` doubles as
// the shared node-name field. Direct/transitive, dev and the manifest locus are
// per-service facts and live on the service's DEPENDS_ON edge, not here.
export const DependencyNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.DependencyNode),
  name: z.string(),
  ecosystem: z.string(),
  version: z.string(),
  purl: z.string(),
  discoveredVia: DiscoveredViaSchema.optional(),
})
export type DependencyNode = z.infer<typeof DependencyNodeSchema>

// The agents whose sessions NEAT can record as a graph source (ADR-287): Claude
// Code, Codex, or any agent that submits a session over MCP.
export const AgentKindSchema = z.enum(['claude-code', 'codex', 'mcp'])
export type AgentKind = z.infer<typeof AgentKindSchema>

// AgentSessionNode: one recorded agent coding session (ADR-287,
// docs/contracts/agent-sessions.md). Identified by
// `agentSessionId(agent, sessionId)` → `session:<agent>:<sessionId>`. It links to
// the files it read and edited via `session ──TOUCHED──▶ file` edges, keyed to
// FileNodes already in the graph; a touch to a file extraction never saw creates
// no edge (file-awareness.md: evidence is never fabricated). The whole layer is
// opt-in, credential-scrubbed and local only; like DependencyNode it sits outside
// every first-party query (isAgentSessionNodeId), so adding it moves no existing
// answer.
export const AgentSessionNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.AgentSessionNode),
  agent: AgentKindSchema,
  // The agent's own id for the session (a UUID for Claude Code and Codex).
  sessionId: z.string(),
  gitBranch: z.string().optional(),
  // A short, credential-scrubbed label (Claude Code's ai-title, Codex's
  // thread_name) when the transcript carried one. Absent otherwise.
  title: z.string().optional(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  // How many tool calls / messages the session recorded, a cheap "how active".
  messageCount: z.number().int().nonnegative().optional(),
  // Touches whose file did not resolve to a FileNode in this graph (a file in
  // another repo, a path outside the scan root). Counted here, never an edge, so
  // the layer never fabricates a FileNode.
  touchesOutsideGraph: z.number().int().nonnegative().optional(),
})
export type AgentSessionNode = z.infer<typeof AgentSessionNodeSchema>

// WorkflowNode: an automation workflow (ADR-293, docs/contracts/identity.md,
// file-awareness.md, static-extraction.md). Kept minimal on purpose: the workflow
// is a grouping over its steps, which are SymbolNodes of kind `workflow-step`
// under the same file. `platform` names the automation platform (`n8n`). `key` is
// the platform's own workflow id when exactly one file in the scan carries it
// (`keyKind: 'platform-id'`), else `<service>/<relPath>` (`keyKind: 'path'`).
// `name` is the export's display name, or the file's basename when it has none.
// `file` is the service-relative path of the export.
//
// A workflow read from its platform's API with no export (a HubSpot workflow,
// ADR-301) is keyed by the platform's own address for it (`<portalId>/<flowId>`,
// `keyKind: 'platform-id'`) and carries no `service` or `file`: its account node
// owns it through an OBSERVED CONTAINS. `observedSpec` holds the platform's own
// fields for it, scrubbed. An exported workflow always carries `service` and `file`.
export const WorkflowNodeSchema = z.object({
  declaredBy: DeclaredBySchema,
  id: z.string(),
  type: z.literal(NodeType.WorkflowNode),
  platform: z.string(),
  name: z.string(),
  key: z.string(),
  keyKind: z.enum(['platform-id', 'path']),
  service: z.string().optional(),
  file: z.string().optional(),
  active: z.boolean().optional(),
  // The npm packages outside n8n's own that its steps come from (ADR-293 decision 10).
  communityPackages: z.array(z.string()).optional(),
  discoveredVia: DiscoveredViaSchema.optional(),
  observedSpec: z.record(z.unknown()).optional(),
  // Set when a NEAT connector write changed this workflow (ADR-295 decision 9, ADR-299).
  neatWrite: NeatWriteMarkSchema.optional(),
})
export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>

export const GraphNodeSchema = z.discriminatedUnion('type', [
  ServiceNodeSchema,
  DatabaseNodeSchema,
  ConfigNodeSchema,
  InfraNodeSchema,
  FrontierNodeSchema,
  FileNodeSchema,
  RouteNodeSchema,
  GraphQLOperationNodeSchema,
  GrpcMethodNodeSchema,
  WebSocketChannelNodeSchema,
  SymbolNodeSchema,
  ServerActionNodeSchema,
  DependencyNodeSchema,
  AgentSessionNodeSchema,
  WorkflowNodeSchema,
])
export type GraphNode = z.infer<typeof GraphNodeSchema>
