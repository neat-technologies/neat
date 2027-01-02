// Identity helpers — the single source of truth for node and edge id wire
// format. See ADR-028 (nodes), ADR-029 (edges), and docs/contracts/identity.md
// + docs/contracts/provenance.md.
//
// Producers construct ids via these helpers; consumers parse via the inverses.
// Hand-rolled template literals like `service:${name}` or
// `${type}:OBSERVED:${source}->${target}` are contract violations
// (caught by packages/core/test/audits/contracts.test.ts).

const SERVICE_PREFIX = 'service:'
const DATABASE_PREFIX = 'database:'
const CONFIG_PREFIX = 'config:'
const INFRA_PREFIX = 'infra:'
const FRONTIER_PREFIX = 'frontier:'
const FILE_PREFIX = 'file:'
const ROUTE_PREFIX = 'route:'
const GRAPHQL_OP_PREFIX = 'graphql:'
const GRPC_METHOD_PREFIX = 'grpc:'
const WEBSOCKET_CHANNEL_PREFIX = 'ws:'
const SYMBOL_PREFIX = 'symbol:'
const SERVER_ACTION_PREFIX = 'action:'
const DEPENDENCY_PREFIX = 'dep:'
const AGENT_SESSION_PREFIX = 'session:'
const WORKFLOW_PREFIX = 'workflow:'

// ServiceNode id: `service:<name>` for env-unknown nodes (the default,
// produced by static extraction or by ingest when the span carries no env
// signal) and `service:<name>:<env>` for env-tagged nodes (produced by
// ingest when the span carries `deployment.environment(.name)`).
//
// <name> is the manifest name verbatim (package.json#name for JS/TS,
// pyproject [project].name for Python). Names with slashes (e.g. scoped
// npm packages `@org/foo`) are kept as-is — no transformation. See
// ADR-028 §5 for workspace-collision deferral.
//
// The env discriminator is ADR-074 §2. `env === 'unknown'` is the honest
// "no signal" sentinel; emitting it as the env-less wire format keeps
// pre-v0.3.9 snapshots byte-stable on disk.
export const ENV_UNKNOWN = 'unknown'

// The environment value as NEAT keeps it (ADR-280 decision 9): trimmed and
// lower-cased, nothing else rewritten, so `Prod` and `prod` are one environment
// and `prod` and `production` are two. A value that is empty after trimming, or
// that holds a character an id cannot carry, is `unknown`. The environment rides
// in service ids and runtime edge ids, so it is held to a plain token: a letter or
// digit first, then letters, digits, `.`, `_` or `-`, at most 64 characters.
const ENV_TOKEN = /^[a-z0-9][a-z0-9._-]{0,63}$/

export function normalizeEnv(raw: string | undefined | null): string {
  if (typeof raw !== 'string') return ENV_UNKNOWN
  const v = raw.trim().toLowerCase()
  return ENV_TOKEN.test(v) ? v : ENV_UNKNOWN
}

export function serviceId(name: string, env?: string): string {
  if (env === undefined || env === ENV_UNKNOWN) return `${SERVICE_PREFIX}${name}`
  return `${SERVICE_PREFIX}${name}:${env}`
}

// Parse a service id into its (name, env) tuple. Returns null when the
// input is not a service id. env is `'unknown'` when the id carries no
// env segment (the env-less wire format).
export function parseServiceId(id: string): { name: string; env: string } | null {
  if (!id.startsWith(SERVICE_PREFIX)) return null
  const rest = id.slice(SERVICE_PREFIX.length)
  if (rest.length === 0) return null
  const colon = rest.indexOf(':')
  if (colon === -1) return { name: rest, env: ENV_UNKNOWN }
  return { name: rest.slice(0, colon), env: rest.slice(colon + 1) }
}

// DatabaseNode id: `database:<engine>:<host>` (ADR-276). The engine is in the id
// so two datastores on one host (Postgres and Redis on 127.0.0.1, the common
// localhost / sidecar shape) stay two nodes. The engine goes first so an IPv6
// host's colons sit at the tail and the id parses on its first colon. Port is
// still excluded: static config often names only a host while a span carries
// `server.port`, and an id the two sides can't both compute never fuses. Two
// same-engine databases on one host at different ports therefore still share a
// node (ADR-028 §6). Callers pass the canonical engine (`canonicalEngine` in
// core's compat.ts), so static and observed agree on its spelling.
export function databaseId(engine: string, host: string): string {
  return `${DATABASE_PREFIX}${engine}:${host}`
}

// The host-only DatabaseNode id every snapshot before v9 carries. Used only by
// the v8 → v9 snapshot migration to recognise a node to re-key; nothing mints it.
export function legacyDatabaseId(host: string): string {
  return `${DATABASE_PREFIX}${host}`
}

// Parse a networked DatabaseNode id into (engine, host). Returns null for any
// other id, including a service-local one (`database:<service>/<name>`, which
// carries no colon) and a pre-ADR-276 `database:<host>`.
export function parseDatabaseId(id: string): { engine: string; host: string } | null {
  if (!id.startsWith(DATABASE_PREFIX)) return null
  const rest = id.slice(DATABASE_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon <= 0 || colon === rest.length - 1) return null
  const engine = rest.slice(0, colon)
  if (!/^[a-z0-9_-]+$/i.test(engine)) return null
  return { engine, host: rest.slice(colon + 1) }
}

// In-process / embedded DatabaseNode id: `database:<service>/<name>`. An
// embedded database (SQLite, better-sqlite3, an in-memory store) crosses no
// network boundary, so a span for it carries no peer host to key `databaseId`
// on. Two services each reading their own `app.db` would then collapse onto one
// node; scoping the id by the observing service keeps them distinct. `name` is
// the logical database (`db.name`) when the span carries one, the engine string
// otherwise. Env-unscoped like `databaseId` (env-dimension.md). See ADR-118.
export function localDatabaseId(service: string, name: string): string {
  return `${DATABASE_PREFIX}${service}/${name}`
}

// ConfigNode id: `config:<relPath>` where <relPath> is the path relative to
// the scan root, with forward slashes regardless of platform. ConfigNodes
// record file existence only (ADR-016).
export function configId(relPath: string): string {
  return `${CONFIG_PREFIX}${relPath}`
}

export function parseConfigId(id: string): string | null {
  return id.startsWith(CONFIG_PREFIX) ? id.slice(CONFIG_PREFIX.length) : null
}

// InfraNode id: `infra:<kind>:<name>`. <kind> is a free string sub-type
// (kafka-topic, redis, grpc-service, lambda, queue, etc.) per ADR-022.
export function infraId(kind: string, name: string): string {
  return `${INFRA_PREFIX}${kind}:${name}`
}

export function parseInfraId(id: string): { kind: string; name: string } | null {
  if (!id.startsWith(INFRA_PREFIX)) return null
  const rest = id.slice(INFRA_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon === -1) return null
  return { kind: rest.slice(0, colon), name: rest.slice(colon + 1) }
}

// FrontierNode id: `frontier:<host>` where <host> is host:port from the OTel
// peer attribute. Promoted to a typed node id (typically serviceId(...)) once
// an alias resolves; the FrontierNode is removed and edges are rewritten.
export function frontierId(host: string): string {
  return `${FRONTIER_PREFIX}${host}`
}

export function parseFrontierId(id: string): string | null {
  return id.startsWith(FRONTIER_PREFIX) ? id.slice(FRONTIER_PREFIX.length) : null
}

// FileNode id: `file:<service>:<relPath>` (ADR-089 / file-awareness.md §1).
// The `service` segment is the owning service's manifest name — the same token
// `serviceId(name)` carries — so a shared relative path across monorepo
// packages stays distinct. `relPath` is the service-relative path with forward
// slashes. Files belong to a package, not an environment, so the id is
// env-unscoped (unlike ServiceNode): EXTRACTED (env-less) and OBSERVED
// (env-tagged source service) edges land on the same FileNode, which is what
// makes the file-grained divergence comparison possible (file-awareness.md §7).
export function fileId(service: string, relPath: string): string {
  return `${FILE_PREFIX}${service}:${relPath}`
}

// Parse a file id into its (service, relPath) tuple. Returns null when the
// input isn't a file id. Splits on the first colon after the prefix: service
// names never contain a colon (scoped npm names use `/`), and relPath is
// normalised to forward slashes with any drive letter stripped before the id
// is built, so the first colon is unambiguously the service/path boundary.
export function parseFileId(id: string): { service: string; relPath: string } | null {
  if (!id.startsWith(FILE_PREFIX)) return null
  const rest = id.slice(FILE_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon === -1) return null
  const service = rest.slice(0, colon)
  const relPath = rest.slice(colon + 1)
  if (service.length === 0 || relPath.length === 0) return null
  return { service, relPath }
}

// RouteNode id: `route:<service>:<METHOD> <pathTemplate>` (ADR-119). The
// `service` segment is the owning (server) service's manifest name, matching
// the FileNode / ServiceNode convention so a shared path across monorepo
// packages stays distinct. `method` is upper-cased (`GET`, `POST`, or `ALL`
// for a method-agnostic route); `pathTemplate` is the route's declared template
// verbatim (`/users/:id`), lightly canonicalised (leading slash, no trailing
// slash). The space between method and template is unambiguous — a method token
// never contains a space and a service name never contains a colon. Routes are
// a server-side artifact of a package, not an environment, so the id is
// env-unscoped like FileNode: an EXTRACTED route and a future OBSERVED server
// span land on the same node, which is what makes a two-sided divergence
// possible at route grain.
export function routeId(service: string, method: string, pathTemplate: string): string {
  return `${ROUTE_PREFIX}${service}:${method.toUpperCase()} ${pathTemplate}`
}

// Parse a route id into its (service, method, pathTemplate) tuple. Returns null
// when the input isn't a route id. Splits service on the first colon after the
// prefix (service names carry no colon), then method on the first space.
export function parseRouteId(
  id: string,
): { service: string; method: string; pathTemplate: string } | null {
  if (!id.startsWith(ROUTE_PREFIX)) return null
  const rest = id.slice(ROUTE_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon === -1) return null
  const service = rest.slice(0, colon)
  const tail = rest.slice(colon + 1)
  const space = tail.indexOf(' ')
  if (space === -1) return null
  const method = tail.slice(0, space)
  const pathTemplate = tail.slice(space + 1)
  if (service.length === 0 || method.length === 0 || pathTemplate.length === 0) return null
  return { service, method, pathTemplate }
}

// GraphQLOperationNode id: `graphql:<service>:<type> <operationName>` (ADR-122).
// The `service` segment is the serving service's manifest name, matching the
// FileNode / RouteNode convention so a shared operation name across monorepo
// packages stays distinct. `type` is lower-cased (`query` / `mutation` /
// `subscription`); `operationName` is the client-supplied operation name
// verbatim. The space between type and name is unambiguous — a GraphQL operation
// type never contains a space and a service name never contains a colon. A
// GraphQL operation is a server-side artifact of a package, not an environment,
// so the id is env-unscoped like FileNode / RouteNode: an OBSERVED execution
// span and a future EXTRACTED schema/resolver land on the same node, which is
// what makes an operation-grained two-sided divergence possible.
export function graphqlOperationId(
  service: string,
  operationType: string,
  operationName: string,
): string {
  return `${GRAPHQL_OP_PREFIX}${service}:${operationType.toLowerCase()} ${operationName}`
}

// Parse a GraphQL operation id into its (service, operationType, operationName)
// tuple. Returns null when the input isn't a GraphQL operation id. Splits
// service on the first colon after the prefix (service names carry no colon),
// then type on the first space.
export function parseGraphqlOperationId(
  id: string,
): { service: string; operationType: string; operationName: string } | null {
  if (!id.startsWith(GRAPHQL_OP_PREFIX)) return null
  const rest = id.slice(GRAPHQL_OP_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon === -1) return null
  const service = rest.slice(0, colon)
  const tail = rest.slice(colon + 1)
  const space = tail.indexOf(' ')
  if (space === -1) return null
  const operationType = tail.slice(0, space)
  const operationName = tail.slice(space + 1)
  if (service.length === 0 || operationType.length === 0 || operationName.length === 0) {
    return null
  }
  return { service, operationType, operationName }
}

// GrpcMethodNode id: `grpc:<rpcService>/<rpcMethod>` (ADR-123). Unlike the
// RouteNode / GraphQLOperationNode ids, this one is NOT scoped to the NEAT
// manifest service name — it keys on the fully-qualified gRPC `rpc.service`
// (`orders.OrderService`, the proto's `<package>.<Service>`) instead. That FQN is
// the wire contract: an OTel span and a `.proto` definition both carry it
// verbatim, and it is globally unique across a gRPC mesh (the package qualifier
// disambiguates), so keying on it — rather than on whoever happens to serve or
// call the method — is exactly what fuses the OBSERVED span and the EXTRACTED
// `.proto` onto one node. The implementing service's ownership is a separate
// `CONTAINS` edge, not part of identity. `/` separates service from method
// unambiguously: an `rpc.service` FQN carries dots but never a slash, and a
// method name is a bare identifier.
export function grpcMethodId(rpcService: string, rpcMethod: string): string {
  return `${GRPC_METHOD_PREFIX}${rpcService}/${rpcMethod}`
}

// Parse a gRPC method id into its (rpcService, rpcMethod) tuple. Returns null
// when the input isn't a gRPC method id. Splits on the first slash after the
// prefix — the service FQN carries no slash, the method is a bare identifier.
export function parseGrpcMethodId(
  id: string,
): { rpcService: string; rpcMethod: string } | null {
  if (!id.startsWith(GRPC_METHOD_PREFIX)) return null
  const rest = id.slice(GRPC_METHOD_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash === -1) return null
  const rpcService = rest.slice(0, slash)
  const rpcMethod = rest.slice(slash + 1)
  if (rpcService.length === 0 || rpcMethod.length === 0) return null
  return { rpcService, rpcMethod }
}

// WebSocketChannelNode id: `ws:<service>:<channel>` (ADR-125). The `service`
// segment is the serving service's manifest name, matching the FileNode /
// RouteNode / GraphQLOperationNode convention. Unlike the gRPC id — which keys on
// the globally-unique fully-qualified `rpc.service` — a WebSocket channel path
// (`/chat`, `/socket.io`) carries no package qualifier and is not unique across a
// mesh, so it is scoped to the serving service exactly as a route path is. The
// channel is a server-side artifact of a package, not an environment, so the id
// is env-unscoped like FileNode / RouteNode. The `channel` follows the first
// colon after the prefix; a service name carries no colon, so a channel path that
// itself contains a colon stays intact on the channel side.
export function websocketChannelId(service: string, channel: string): string {
  return `${WEBSOCKET_CHANNEL_PREFIX}${service}:${channel}`
}

// Parse a WebSocket channel id into its (service, channel) tuple. Returns null
// when the input isn't a WebSocket channel id. Splits on the first colon after
// the prefix — the service name carries no colon, the channel is the remainder.
export function parseWebsocketChannelId(
  id: string,
): { service: string; channel: string } | null {
  if (!id.startsWith(WEBSOCKET_CHANNEL_PREFIX)) return null
  const rest = id.slice(WEBSOCKET_CHANNEL_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon === -1) return null
  const service = rest.slice(0, colon)
  const channel = rest.slice(colon + 1)
  if (service.length === 0 || channel.length === 0) return null
  return { service, channel }
}

// SymbolNode id: `symbol:<service>:<relPath>#<qualname>` (ADR-158). The
// `service` segment is the owning service's manifest name and `relPath` is the
// service-relative, forward-slashed path — the same two tokens `fileId` carries,
// so a symbol is scoped to its file exactly as a file is scoped to its service
// (a shared relPath across monorepo packages stays distinct). `qualname` is the
// source-declared qualified name (`OrderService.constructor`, `merge`) and
// carries no provider/platform/framework/language token — the id is
// language-neutral. `#` separates relPath from qualname unambiguously: a qualname
// is a dotted identifier chain that never contains `#`. An optional ordinal
// `disambiguator` separates same-named siblings (overloads, anonymous closures)
// without inventing a name — appended as `~<n>` and omitted entirely for the
// common unique case, so a file with one `merge` keys the clean
// `symbol:<svc>:<rel>#merge`. Symbols are a package artifact, not an environment,
// so the id is env-unscoped like FileNode: a statically-extracted symbol and its
// OBSERVED twin land on the same node, which is what makes a symbol-grained
// two-sided divergence possible.
export function symbolId(
  service: string,
  relPath: string,
  qualname: string,
  disambiguator?: number,
): string {
  const base = `${SYMBOL_PREFIX}${service}:${relPath}#${qualname}`
  return disambiguator === undefined ? base : `${base}~${disambiguator}`
}

// Parse a symbol id into its (service, relPath, qualname, disambiguator?) tuple.
// Returns null when the input isn't a symbol id. Splits service on the first
// colon after the prefix (service names carry no colon), then relPath from
// qualname on the LAST `#` (a qualname never contains `#`, so the last `#` is the
// separator even if a relPath ever carried one). A trailing `~<digits>` on the
// qualname is read back as the ordinal disambiguator — safe because a qualname is
// an identifier chain that does not end in `~<number>`.
export function parseSymbolId(
  id: string,
): { service: string; relPath: string; qualname: string; disambiguator?: number } | null {
  if (!id.startsWith(SYMBOL_PREFIX)) return null
  const rest = id.slice(SYMBOL_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon === -1) return null
  const service = rest.slice(0, colon)
  const tail = rest.slice(colon + 1)
  const hash = tail.lastIndexOf('#')
  if (hash === -1) return null
  const relPath = tail.slice(0, hash)
  let qualname = tail.slice(hash + 1)
  if (service.length === 0 || relPath.length === 0 || qualname.length === 0) return null
  let disambiguator: number | undefined
  const tilde = qualname.lastIndexOf('~')
  if (tilde !== -1) {
    const suffix = qualname.slice(tilde + 1)
    if (suffix.length > 0 && /^\d+$/.test(suffix)) {
      disambiguator = Number(suffix)
      qualname = qualname.slice(0, tilde)
    }
  }
  if (qualname.length === 0) return null
  return { service, relPath, qualname, ...(disambiguator !== undefined ? { disambiguator } : {}) }
}

// ServerActionNode id: `action:<service>:<module>#<exportName>` (ADR-168). The
// `service` segment is the owning service's manifest name and `module` is the
// service-relative, forward-slashed path of the file the action is declared in —
// the same two tokens `fileId` / `symbolId` carry, so an action is scoped to its
// file exactly as a symbol is (a shared module path across monorepo packages
// stays distinct). `exportName` is the exported binding's name (`createUser`) —
// the name a client imports and references — and carries no
// provider/platform/framework token; the node is Next-specific in producer, not
// in id shape. `#` separates module from exportName unambiguously: a module path
// never contains `#`, and an export name is a bare identifier. Server Actions are
// a package artifact, not an environment, so the id is env-unscoped like FileNode
// / SymbolNode: an EXTRACTED action and a future OBSERVED twin (deferred — Next
// serialises actions to opaque `Next-Action` hashes) land on the same node.
export function serverActionId(service: string, module: string, exportName: string): string {
  return `${SERVER_ACTION_PREFIX}${service}:${module}#${exportName}`
}

// Parse a server-action id into its (service, module, exportName) tuple. Returns
// null when the input isn't a server-action id. Splits service on the first colon
// after the prefix (service names carry no colon), then module from exportName on
// the LAST `#` (an export name never contains `#`, so the last `#` is the
// separator even if a module path ever carried one).
export function parseServerActionId(
  id: string,
): { service: string; module: string; exportName: string } | null {
  if (!id.startsWith(SERVER_ACTION_PREFIX)) return null
  const rest = id.slice(SERVER_ACTION_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon === -1) return null
  const service = rest.slice(0, colon)
  const tail = rest.slice(colon + 1)
  const hash = tail.lastIndexOf('#')
  if (hash === -1) return null
  const module = tail.slice(0, hash)
  const exportName = tail.slice(hash + 1)
  if (service.length === 0 || module.length === 0 || exportName.length === 0) return null
  return { service, module, exportName }
}

// An automation workflow (ADR-293): `workflow:<platform>:<key>`. `platform` is a
// bare token (`n8n`) and never carries a colon; `key` is the platform's own
// workflow id, or `<service>/<relPath>` of the export when no unique platform id
// exists, so it may carry any character, colons included.
export function workflowId(platform: string, key: string): string {
  return `${WORKFLOW_PREFIX}${platform}:${key}`
}

// Parse a workflow id into (platform, key). Splits on the first colon after the
// prefix, since a platform token carries none. Returns null for anything else.
export function parseWorkflowId(id: string): { platform: string; key: string } | null {
  if (!id.startsWith(WORKFLOW_PREFIX)) return null
  const rest = id.slice(WORKFLOW_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon <= 0 || colon === rest.length - 1) return null
  return { platform: rest.slice(0, colon), key: rest.slice(colon + 1) }
}

// ──────────────────────────────────────────────────────────────────────────
// Edge ids (ADR-029, ADR-068)
// ──────────────────────────────────────────────────────────────────────────
//
// Edge id wire format per provenance:
//   EXTRACTED: `${type}:${source}->${target}`
//   OBSERVED:  `${type}:OBSERVED:${source}->${target}`
//   INFERRED:  `${type}:INFERRED:${source}->${target}`
//   STALE never appears in an edge id; STALE is a transition of an existing
//   OBSERVED edge (ADR-024), not a creation pattern.
//
// Per ADR-068, edges to FrontierNodes carry whatever provenance describes
// how the edge was learned — span-derived edges use observedEdgeId with the
// FrontierNode id as the target string. Node-type is orthogonal to
// provenance; the wire format reflects provenance only.
//
// Multiple edges between the same node pair coexist under distinct provenance
// ids — that's what makes the EXTRACTED+OBSERVED coexistence rule
// (contracts.md Rule 2) mechanically possible.

const EDGE_ARROW = '->'

export function extractedEdgeId(source: string, target: string, type: string): string {
  return `${type}:${source}${EDGE_ARROW}${target}`
}

// An EXTRACTED CALLS edge that names its callee (GraphEdge.callee, ADR-290): the
// callee follows the plain id after `#`, one edge per (caller, callee).
export function calleeEdgeId(source: string, target: string, callee: string): string {
  return `${extractedEdgeId(source, target, 'CALLS')}#${callee}`
}

// Runtime evidence carries its environment, and its id includes it (ADR-280
// decision 2), so one call site holds a separate edge per environment and
// counters never merge across environments. `unknown` keeps the env-less wire
// format, the same convention `serviceId` uses: an edge id minted before ADR-280
// is the `unknown` edge's id unchanged, and a project with no environment label
// sees no id change at all.
function runtimeSegment(prov: 'OBSERVED' | 'INFERRED', env: string | undefined): string {
  const e = normalizeEnv(env)
  return e === ENV_UNKNOWN ? prov : `${prov}@${e}`
}

// `ranBy` is the service that ran the source file when another package owns it
// (#2647): one edge per running service, so their counts and errors never mix.
// Percent-encoded, so it adds no `:` to the segment.
export function observedEdgeId(source: string, target: string, type: string, env?: string, ranBy?: string): string {
  const ran = ranBy ? `~${encodeURIComponent(ranBy)}` : ''
  return `${type}:${runtimeSegment('OBSERVED', env)}${ran}:${source}${EDGE_ARROW}${target}`
}

export function inferredEdgeId(source: string, target: string, type: string, env?: string): string {
  return `${type}:${runtimeSegment('INFERRED', env)}:${source}${EDGE_ARROW}${target}`
}

// FRONTIER edge id (ADR-094 / ADR-226): a staged surface — a placeholder for an
// OBSERVED edge NEAT cannot yet see (a hop it reached toward but whose far end
// hung, a proposed relationship not yet enacted). Same provenance-prefixed wire
// format as OBSERVED/INFERRED, restored to the one identity module after ADR-068
// retired it. A FRONTIER edge is excluded from PROV_RANK and settled traversal
// (Rule 3, edge level); it graduates to OBSERVED (promotion) or is culled.
export function frontierEdgeId(source: string, target: string, type: string): string {
  return `${type}:FRONTIER:${source}${EDGE_ARROW}${target}`
}

function decoded(s: string): string | null {
  try {
    return decodeURIComponent(s)
  } catch {
    return null
  }
}

// Parse an edge id into its parts. Returns null if the input is not a
// well-formed edge id — covers all three creation variants (STALE rides on
// the OBSERVED id format). Useful for consumers (traversal, MCP, persist)
// that need to walk back from an id.
//
// Note: EXTRACTED ids have no provenance segment, so we detect them by
// checking whether the second segment matches a known provenance marker.
export function parseEdgeId(id: string): {
  type: string
  provenance: 'EXTRACTED' | 'OBSERVED' | 'INFERRED' | 'FRONTIER'
  source: string
  target: string
  // The environment an OBSERVED or INFERRED id names (ADR-280); `unknown` for
  // the env-less form and for every other provenance.
  env: string
  // The service that ran the source file, when the id names one (#2647).
  ranBy?: string
} | null {
  const arrowIdx = id.lastIndexOf(EDGE_ARROW)
  if (arrowIdx === -1) return null
  const left = id.slice(0, arrowIdx)
  const target = id.slice(arrowIdx + EDGE_ARROW.length)
  if (!left || !target) return null

  // left is one of:
  //   `${type}:${source}`             → EXTRACTED
  //   `${type}:OBSERVED:${source}`    → OBSERVED
  //   `${type}:INFERRED:${source}`    → INFERRED
  //   `${type}:FRONTIER:${source}`    → FRONTIER (ADR-226, a staged surface)
  //   `${type}:OBSERVED@${env}:${source}` / `${type}:INFERRED@${env}:${source}`
  //                                   → runtime evidence in a named environment (ADR-280)
  //   `${type}:OBSERVED[@${env}]~${ranBy}:${source}`
  //                                   → a run of another package's file (#2647)
  const firstColon = left.indexOf(':')
  if (firstColon === -1) return null
  const type = left.slice(0, firstColon)
  const rest = left.slice(firstColon + 1)

  for (const prov of ['OBSERVED', 'INFERRED', 'FRONTIER'] as const) {
    if (rest.startsWith(`${prov}:`)) {
      return { type, provenance: prov, source: rest.slice(prov.length + 1), target, env: ENV_UNKNOWN }
    }
    if (prov === 'FRONTIER' || (!rest.startsWith(`${prov}@`) && !(prov === 'OBSERVED' && rest.startsWith(`${prov}~`)))) continue
    const colon = rest.indexOf(':')
    if (colon === -1) return null
    const segment = rest.slice(prov.length, colon)
    const tilde = prov === 'OBSERVED' ? segment.indexOf('~') : -1
    const envPart = tilde === -1 ? segment : segment.slice(0, tilde)
    const env = envPart ? envPart.slice(1) : ENV_UNKNOWN
    if (envPart && (normalizeEnv(env) !== env || env === ENV_UNKNOWN)) return null
    const parsed = { type, provenance: prov, source: rest.slice(colon + 1), target, env }
    if (tilde === -1) return parsed
    const ranBy = decoded(segment.slice(tilde + 1))
    return ranBy ? { ...parsed, ranBy } : null
  }
  return { type, provenance: 'EXTRACTED', source: rest, target, env: ENV_UNKNOWN }
}

// ──────────────────────────────────────────────────────────────────────────
// Provenance ranking (ADR-029, ADR-068)
// ──────────────────────────────────────────────────────────────────────────
//
// Canonical priority used by traversal and any consumer that needs to pick
// a single edge between two nodes when multiple provenance variants exist.
// Higher number = higher trust = preferred.
//
// Four entries match the four-value Provenance enum (ADR-068). Node-type
// gating (e.g. "stop at FrontierNodes" per contracts.md Rule 3) is enforced
// at the node level by traversal, independent of edge rank.
export const PROV_RANK: Readonly<Record<'OBSERVED' | 'INFERRED' | 'EXTRACTED' | 'STALE', number>> = Object.freeze({
  OBSERVED: 3,
  INFERRED: 2,
  EXTRACTED: 1,
  STALE: 0,
})

// DependencyNode id: `dep:<ecosystem>:<name>@<version>` (ADR-274). `ecosystem` is
// OSV's name verbatim and carries no colon; `name` may carry `@` and `/` (a scoped
// npm package, a Go module path), so the version splits off at the LAST `@`.
export function dependencyId(ecosystem: string, name: string, version: string): string {
  return `${DEPENDENCY_PREFIX}${ecosystem}:${name}@${version}`
}

export function parseDependencyId(
  id: string,
): { ecosystem: string; name: string; version: string } | null {
  if (!id.startsWith(DEPENDENCY_PREFIX)) return null
  const rest = id.slice(DEPENDENCY_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon <= 0) return null
  const ecosystem = rest.slice(0, colon)
  const nameAt = rest.slice(colon + 1)
  const at = nameAt.lastIndexOf('@')
  if (at <= 0 || at === nameAt.length - 1) return null
  return { ecosystem, name: nameAt.slice(0, at), version: nameAt.slice(at + 1) }
}

// Security card id (security-card.md §4): one card per (advisory, dependency
// version, service). `sec:<advisoryId>:<dependencyId>:<serviceId>`.
export function securityCardId(advisoryId: string, dependencyId: string, serviceId: string): string {
  return `sec:${advisoryId}:${dependencyId}:${serviceId}`
}

// Dependency SymbolNode id (identity.md, ADR-274):
// `symbol:dep:<ecosystem>:<name>@<version>:<relPath>#<qualname>`, with `~<n>`
// appended to separate same-named siblings exactly as `symbolId` does. Owned by the
// DependencyNode `dep:<ecosystem>:<name>@<version>`, never by a first-party service.
const DEPENDENCY_SYMBOL_PREFIX = `${SYMBOL_PREFIX}${DEPENDENCY_PREFIX}`

export function dependencySymbolId(
  ecosystem: string,
  name: string,
  version: string,
  relPath: string,
  qualname: string,
  disambiguator?: number,
): string {
  const base = `${DEPENDENCY_SYMBOL_PREFIX}${ecosystem}:${name}@${version}:${relPath}#${qualname}`
  return disambiguator === undefined ? base : `${base}~${disambiguator}`
}

// The inverse of `dependencySymbolId`. The version is split off at the first `@`
// past the name's first character (an npm scope's leading `@` is part of the name;
// no other ecosystem's name carries one), and runs to the next `:`. The qualname
// is split off at the last `#`, as in `parseSymbolId`. Null for anything else,
// including a first-party symbol of a service that happens to be named `dep`: its
// relPath has no `<ecosystem>:<name>@<version>:` head.
export function parseDependencySymbolId(id: string): {
  ecosystem: string
  name: string
  version: string
  relPath: string
  qualname: string
  disambiguator?: number
} | null {
  if (!id.startsWith(DEPENDENCY_SYMBOL_PREFIX)) return null
  const rest = id.slice(DEPENDENCY_SYMBOL_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon <= 0) return null
  const ecosystem = rest.slice(0, colon)
  if (ecosystem.includes('/')) return null
  const tail = rest.slice(colon + 1)
  const at = tail.indexOf('@', 1)
  if (at <= 0) return null
  const name = tail.slice(0, at)
  const afterAt = tail.slice(at + 1)
  const vEnd = afterAt.indexOf(':')
  if (vEnd <= 0) return null
  const version = afterAt.slice(0, vEnd)
  const pathAndQual = afterAt.slice(vEnd + 1)
  const hash = pathAndQual.lastIndexOf('#')
  if (hash <= 0) return null
  const relPath = pathAndQual.slice(0, hash)
  let qualname = pathAndQual.slice(hash + 1)
  let disambiguator: number | undefined
  const tilde = qualname.lastIndexOf('~')
  if (tilde !== -1 && /^\d+$/.test(qualname.slice(tilde + 1))) {
    disambiguator = Number(qualname.slice(tilde + 1))
    qualname = qualname.slice(0, tilde)
  }
  if (!name || !relPath || !qualname) return null
  return { ecosystem, name, version, relPath, qualname, ...(disambiguator !== undefined ? { disambiguator } : {}) }
}

export function isDependencySymbolId(id: string): boolean {
  return parseDependencySymbolId(id) !== null
}

// AgentSessionNode id: `session:<agent>:<sessionId>` (ADR-287,
// docs/contracts/agent-sessions.md). `agent` is the producing agent (one of
// `claude-code`, `codex`, `mcp`) and carries no colon, so the id splits on the
// first colon after the prefix; `sessionId` is the agent's own id for the
// session (a UUID for Claude Code and Codex; agent-supplied over MCP) and may
// itself contain colons, which the first-colon split preserves.
export function agentSessionId(agent: string, sessionId: string): string {
  return `${AGENT_SESSION_PREFIX}${agent}:${sessionId}`
}

// Parse an agent-session id into its (agent, sessionId) tuple. Returns null when
// the input isn't an agent-session id.
export function parseAgentSessionId(id: string): { agent: string; sessionId: string } | null {
  if (!id.startsWith(AGENT_SESSION_PREFIX)) return null
  const rest = id.slice(AGENT_SESSION_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon <= 0 || colon === rest.length - 1) return null
  return { agent: rest.slice(0, colon), sessionId: rest.slice(colon + 1) }
}

// True for a node in the agent-session layer (ADR-287): an AgentSessionNode.
// First-party queries skip these nodes and every edge that touches one, exactly
// as they skip the dependency layer, so adding the layer leaves their answers
// unchanged.
export function isAgentSessionNodeId(id: string): boolean {
  return id.startsWith(AGENT_SESSION_PREFIX)
}

// True for a node in the dependency layer (ADR-274): a DependencyNode, or a
// SymbolNode inside dependency code. First-party queries skip these nodes and
// every edge that touches one, so adding the layer leaves their answers unchanged.
export function isDependencyNodeId(id: string): boolean {
  return id.startsWith(DEPENDENCY_PREFIX) || isDependencySymbolId(id)
}
