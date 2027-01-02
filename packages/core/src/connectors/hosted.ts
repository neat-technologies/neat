// Hosted-profile credential sourcing for the connectors plane (connectors.md §3, INFRA-ADR-011).
//
// The local profile reads a connector's credential from ~/.neat/connectors.json (an env-ref resolved at
// slot bootstrap). The hosted profile has no such file — the credential is brokered on the customer's
// behalf by the control plane, which holds the sealed OAuth grant and mints a short-lived access token on
// demand. This module is the daemon's side of that broker: it discovers which providers a project has
// connected from the CP, and for each runs the SAME lifecycle the local path runs — the poll loop for a
// pull provider, `validate → provision` for a push provider (a Vercel drain, ADR-146) — differing only in
// where the credential comes from: the CP delivery endpoint instead of connectors.json.
//
// This is exactly the local↔hosted swap point hosted-platform.md names ("the only swap point is the
// profile source + the bearer"): nothing about pull/map/fuse or provision changes, only the credential
// source. A pull credential lives in `ctx.credentials` for one tick; a push credential is used once to
// provision and then discarded. Neither reaches the snapshot (connectors.md §6). Delivery auth is the
// project auth token the daemon was already provisioned with — the same bearer it uses everywhere else —
// which the CP verifies against the project's sealed auth envelope.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { NeatGraph } from '../graph.js'
import type { FirebaseServiceMap } from './firebase/resolve.js'
import { startConnectorPollLoop } from './index.js'
import { decodePlanetscaleTargetRef } from './planetscale/target-ref.js'
import { PACKAGE_SHAPE } from './google-play/types.js'
import { decodePosthogProjectRef } from './posthog/types.js'
import { cpuHold } from '../cpu-hold.js'
import type { HostedConnectorStatusEntry } from '@neat.is/types'
import { forgetConnectorStatus, getConnectorStatus, recordConnectorPoll, recordConnectorSkip, sanitizePollError } from './status.js'
import { decodeRailwayTargetRef } from './railway/target-ref.js'
import { PROVIDER_DISPATCH, getPushProviderDispatch, type PushProviderDispatch } from './registry.js'

// The control-plane delivery shapes (INFRA-ADR-011). Mirror of the CP's DeliveredCredential /
// DaemonConnectionSummary — kept structural here so neat-core takes no dependency on the CP package.
interface DeliveredCredential {
  provider: string
  accessToken: string
  /** ISO expiry for a minted token; null for a long-lived (token-paste) credential. */
  expiresAt: string | null
  scopes?: string[]
  subject?: string
  projectRef?: string
}

interface DaemonConnectionSummary {
  provider: string
  /** Which connection this is (neat-infra connections rule 16); absent from a control plane that lists one per provider. */
  connectionId?: string
  /** The project environment it is bound to, and that environment's runtime label and branch (connectors.md §3c). */
  environment?: string
  runtimeEnv?: string
  branch?: string
  settings?: { pollIntervalSec?: number; writes?: boolean }
  subject?: string
  status?: string
  scopes?: string[]
  projectRef?: string
  /** True when the provider is project-scoped and no project is bound yet — not pullable until it is. */
  needsProjectSelection?: boolean
}

export interface HostedConnectorDeps {
  /** Control-plane base URL (NEAT_CP_URL). The daemon calls its `/internal` delivery routes here. */
  cpUrl: string
  /** The control-plane project id (`prj_…`, NEAT_CP_PROJECT_ID) these connections belong to. */
  projectId: string
  /** The project auth token the daemon was provisioned with (NEAT_AUTH_TOKEN) — proves "I am this
   *  project's daemon" to the CP delivery routes. Never logged, never written to the snapshot. */
  daemonToken: string
  /** This daemon's externally reachable base URL (NEAT_PUBLIC_URL, injected by the provisioner). A push
   *  provider's drain delivers to `<publicUrl>/v1/traces`; without it no drain can be provisioned. */
  publicUrl?: string
  /** The bearer this daemon's OTLP receiver expects (NEAT_OTEL_TOKEN). Falls back to `daemonToken`, which
   *  the receiver honours too (one-command-cli.md). */
  otelToken?: string
  fetchImpl?: typeof fetch
}

/** Renew a token this long before its stated expiry, so a poll never fires with a just-expired token. */
const CREDENTIAL_REFRESH_SKEW_MS = 60_000
/** Cap a CP delivery call so a slow control plane can't stall a connector's ticks. */
const CP_REQUEST_TIMEOUT_MS = 10_000
/** Re-list the project's connections on this cadence so a provider connected after boot is picked up without
 *  an instance restart (#1217). One authed GET to the CP; 60s is well within the connect→first-sync budget. */
const DEFAULT_RELIST_INTERVAL_MS = 60_000

async function cpGet<T>(path: string, deps: HostedConnectorDeps): Promise<T> {
  const f = deps.fetchImpl ?? fetch
  const res = await f(`${deps.cpUrl.replace(/\/+$/, '')}${path}`, {
    headers: { authorization: `Bearer ${deps.daemonToken}`, accept: 'application/json' },
    signal: AbortSignal.timeout(CP_REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`control plane ${path} → HTTP ${res.status}`)
  return (await res.json()) as T
}

/**
 * Map a delivered credential into the credential record the provider's connector reads at poll time — the
 * hosted counterpart of `resolveEntryCredentials` (registry.ts). Provider-specific because the credential
 * *key* is (Supabase's `managementToken`, etc.); the mapping never touches poll/map logic (connectors.md §3).
 */
function credentialRecord(provider: string, cred: DeliveredCredential): Record<string, unknown> {
  switch (provider) {
    case 'supabase':
      return { managementToken: cred.accessToken }
    case 'n8n':
      // The pasted API key, sent only as X-N8N-API-KEY (ADR-299).
      return { apiKey: cred.accessToken }
    case 'cloudflare':
      // The Cloudflare connector reads its bearer as `apiToken` (registry.ts). A hosted grant delivers a
      // short-lived OAuth access token, sent the same way an API token is.
      return { apiToken: cred.accessToken }
    case 'gcp':
      // One Google grant serves the GCP-scoped connectors, and they all read the same `{ projectId,
      // accessToken }` off the credential; the picked GCP project id rides in `projectRef`. Without it there
      // is nothing to poll, so fail the tick rather than send a half-credential.
      if (!cred.projectRef) throw new Error('gcp credential delivered without a project ref')
      return { projectId: cred.projectRef, accessToken: cred.accessToken }
    case 'planetscale':
      // A hosted PlanetScale connection is an OAuth grant, sent as Bearer, not the local profile's
      // `id:token` service token (planetscale/types.ts; ADR-314).
      return { accessToken: cred.accessToken }
    case 'hubspot':
      // The minted access token, plus the scopes the portal granted, so the connector skips
      // workflows when no optional workflow read scope (`workflows.all.read`, or the older
      // `automation`) is granted (ADR-295 decision 11).
      return { token: cred.accessToken, ...(cred.scopes ? { scopes: cred.scopes } : {}) }
    case 'stripe':
      // The pasted restricted key (rk_test_ or rk_live_), sent only as Bearer to api.stripe.com.
      return { apiKey: cred.accessToken }
    case 'posthog':
      // The pasted personal API key (`query:read`), sent only as Bearer to the bound PostHog host.
      return { apiKey: cred.accessToken }
    case 'app-store-connect':
      // A token the control plane minted from the sealed API key for this delivery (20 minutes at most); the .p8
      // itself never reaches the daemon.
      return { accessToken: cred.accessToken }
    case 'google-play':
      // An access token the control plane minted from the sealed service account key for this delivery; the key
      // itself never reaches the daemon.
      return { accessToken: cred.accessToken }
    case 'neon':
      // The CP doesn't deliver a Neon API token here: at the picker step it provisions a least-privilege
      // `neat_observer` role on the picked project and delivers that role's connection string (neat-infra
      // NeonConnectDriver), which is exactly what the Postgres-backed Neon connector reads (ADR-156).
      return { connectionString: cred.accessToken }
    default:
      // A provider whose hosted delivery lands as a plain bearer under `token` (Railway, etc.).
      return { token: cred.accessToken }
  }
}

/**
 * Derive the connector `options` for a hosted connection from what the CP knows (the picked project) plus
 * the daemon's own project identity. Returns null when the connection can't be turned into a runnable
 * connector yet (e.g. no project picked). Never a profile-branch on mapping logic — only option assembly.
 */
function hostedOptions(
  provider: string,
  summary: DaemonConnectionSummary,
  serviceName: string,
  firebaseServiceMap?: FirebaseServiceMap,
  serviceMaps: { cloudRun?: Record<string, string>; gcpLb?: Record<string, string> } = {},
): Record<string, unknown> | null {
  switch (provider) {
    case 'supabase': {
      const ref = summary.projectRef
      if (!ref) return null
      // `nodeRef` is the Supabase host the static `createClient()` extractor keys the project InfraNode on —
      // `<ref>.supabase.co` in the common case (SupabaseConnectorConfig.nodeRef). `serviceName` is this
      // project's own service, the origin of the observed edge. If the app connects to a custom host, the
      // edge simply doesn't resolve — an honest miss, exactly as the local profile's would be.
      return { apiProjectRef: ref, nodeRef: `${ref}.supabase.co`, serviceName }
    }
    case 'cloudflare': {
      // A Cloudflare connection is bound to one account: the picked account id rides in `projectRef`, and it
      // is the connector's one required option. Which Worker maps to which file comes from the graph's own
      // platform tag (ADR-133), so there is nothing else for a tenant to set up.
      const accountId = summary.projectRef
      if (!accountId) return null
      return { accountId }
    }
    case 'railway': {
      // Railway's pull target is an (environmentId, serviceId) pair, not a single ref — the picker packs both
      // into `projectRef` as a base64url composite (railway/target-ref.ts). Decode it into the two ids the
      // connector needs; `serviceNameById` maps the *Railway* serviceId to this daemon's own NEAT service name
      // (`serviceName`, the observed edge's origin), the same role the Supabase case's `serviceName` plays —
      // never the Railway service's own label, which names a different authority (railway/types.ts §Fusion).
      const target = summary.projectRef ? decodeRailwayTargetRef(summary.projectRef) : null
      if (!target) return null
      return {
        environmentId: target.environmentId,
        serviceId: target.serviceId,
        serviceNameById: { [target.serviceId]: serviceName },
      }
    }
    case 'planetscale': {
      // The picker packs (organization, database, branch) into projectRef as a base64url composite
      // (planetscale/target-ref.ts); those three plus this daemon's service are the connector's required options.
      const target = summary.projectRef ? decodePlanetscaleTargetRef(summary.projectRef) : null
      if (!target) return null
      return { ...target, serviceName }
    }
    case 'n8n':
      // The instance base URL, normalised by the control plane to https with no trailing slash and no
      // /api/v1 (Sinan, #1913). Workflows and steps fuse from the graph, so no service name is needed.
      return summary.projectRef ? { baseUrl: summary.projectRef } : null
    case 'neon': {
      // The picked Neon project id is only the connector's rate-limit and diagnostics key; the connection
      // string carries the actual target. `serviceName` is this daemon's own service, the observed edge's origin.
      const ref = summary.projectRef
      if (!ref) return null
      return { projectId: ref, serviceName }
    }
    case 'firebase': {
      // No per-tenant setup: the connector works out which service a resource belongs to from the graph
      // (`inferServices`: a name match, else the one service that declares the requested route), and an
      // ambiguous or unknown resource stays an honest miss. NEAT_FIREBASE_SERVICE_MAP is only an optional
      // override for a tenant whose resource names can't be inferred; its explicit entries win.
      // Cloud Run (also fanned out from a gcp grant) reads the `cloud_run_revision` request logs, so
      // Firebase leaves that resource type to it rather than counting each request twice.
      return { inferServices: true, excludeCloudRun: true, ...(firebaseServiceMap ?? {}) }
    }
    case 'eas':
      // `projectRef` is the picked Expo app's id (its EAS projectId), verbatim. The Expo app's service is read from
      // the graph (the one configured by eas.json, else app.json), so none is passed.
      return summary.projectRef ? { appId: summary.projectRef } : null
    case 'posthog': {
      // `projectRef` is `<region>:<projectId>`, the region being PostHog Cloud's EU or US host (posthog/types.ts).
      // Exceptions land on the file their stack names; this daemon's service is only the fallback.
      const target = summary.projectRef ? decodePosthogProjectRef(summary.projectRef) : null
      if (!target) return null
      return { ...target, serviceName }
    }
    case 'app-store-connect':
      // `projectRef` is the picked app's App Store Connect id. The app's service is the one whose extracted iOS
      // bundle id matches the app's; this daemon's service is only the fallback.
      return summary.projectRef && /^\d{1,20}$/.test(summary.projectRef) ? { appId: summary.projectRef, serviceName } : null
    case 'google-play':
      // `projectRef` is the picked app's package name. The app's service is the one whose extracted Android package
      // matches; this daemon's service is only the fallback.
      return summary.projectRef && PACKAGE_SHAPE.test(summary.projectRef) ? { packageName: summary.projectRef, serviceName } : null
    // Same no-setup rule as Firebase: infer the owning service from the graph; an unknown one stays coarse.
    // NEAT_CLOUD_RUN_SERVICE_MAP / NEAT_GCP_LB_BACKEND_SERVICE_MAP are optional overrides whose entries win.
    case 'stripe':
      // One key is one account, so there is nothing to pick. The calling service is read from the graph (the
      // one serving the webhook route); this daemon's service is the fallback.
      return { serviceName }
    case 'hubspot':
      // `projectRef` is the portal (hub id) the grant was bound to at the callback (neat-infra#356).
      return summary.projectRef ? { portalId: summary.projectRef } : null
    case 'cloud-run':
      return { inferServices: true, ...(serviceMaps.cloudRun ? { serviceMap: serviceMaps.cloudRun } : {}) }
    case 'gcp-lb':
      return { inferServices: true, ...(serviceMaps.gcpLb ? { backendServiceMap: serviceMaps.gcpLb } : {}) }
    default:
      return null
  }
}

/** Parse the optional NEAT_FIREBASE_SERVICE_MAP override (JSON: { functions?, cloudRun?, hosting? }, each name
 *  -> NEAT service). Returns undefined for absent or malformed input rather than throwing — a bad override is
 *  ignored and inference still runs; it never takes the daemon slot down. */
export function parseFirebaseServiceMap(raw: string | undefined): FirebaseServiceMap | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const out: FirebaseServiceMap = {}
    for (const key of ['functions', 'cloudRun', 'hosting'] as const) {
      const group = (parsed as Record<string, unknown>)[key]
      if (group === undefined) continue
      if (!group || typeof group !== 'object' || Array.isArray(group)) return undefined
      const entries = Object.entries(group as Record<string, unknown>)
      // An empty group is no mapping at all — treat it as absent so inference still runs.
      if (entries.length === 0) continue
      if (entries.some(([, v]) => typeof v !== 'string' || v.length === 0)) return undefined
      out[key] = Object.fromEntries(entries) as Record<string, string>
    }
    return Object.keys(out).length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

/** Parse an optional flat `{ "<resource name>": "<NEAT service>" }` override (NEAT_CLOUD_RUN_SERVICE_MAP,
 *  NEAT_GCP_LB_BACKEND_SERVICE_MAP). Same forgiving rule as parseFirebaseServiceMap: absent, empty or
 *  malformed input is undefined, so inference still runs and a bad override never takes the slot down. */
export function parseServiceNameMap(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const entries = Object.entries(parsed as Record<string, unknown>)
    if (entries.length === 0) return undefined
    if (entries.some(([, v]) => typeof v !== 'string' || v.length === 0)) return undefined
    return Object.fromEntries(entries) as Record<string, string>
  } catch {
    return undefined
  }
}

// ── Push providers (a drain, not a poll) ────────────────────────────────────────────────────────────────
//
// A push provider has no `poll()`. Its lifecycle is `validate → provision` once, after which the provider
// forwards telemetry to this daemon's OTLP receiver on its own (connectors.md, push section). The hosted
// path runs that lifecycle through the SAME dispatch `neat connector add` uses (PUSH_PROVIDER_DISPATCH),
// with the credential brokered by the CP. The one thing it must remember across restarts is the handle
// `provision` returned — Vercel's `{ drainId }` — so a restarted daemon re-validates the existing drain
// instead of creating a second one.

/** The handle a push provider's `provision` returned, kept per provider beside the snapshot. Holds no
 *  credential (connectors.md §6) — only the provider-side resource id and the endpoint it delivers to. */
interface HostedPushHandle {
  endpoint: string
  options: Record<string, unknown>
  provisionedAt: string
}

function pushHandlesPath(projectDir: string): string {
  return join(projectDir, 'neat-out', 'connectors-hosted.json')
}

async function readPushHandles(projectDir: string): Promise<Record<string, HostedPushHandle>> {
  try {
    const parsed = JSON.parse(await readFile(pushHandlesPath(projectDir), 'utf8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, HostedPushHandle>) : {}
  } catch {
    return {}
  }
}

async function writePushHandle(projectDir: string, provider: string, handle: HostedPushHandle): Promise<void> {
  const path = pushHandlesPath(projectDir)
  const handles = await readPushHandles(projectDir)
  handles[provider] = handle
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(handles, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
}

/**
 * The credential record a push provider's dispatch reads. Vercel's drain needs two secrets: the customer's
 * Vercel token (brokered by the CP) and the bearer the drain presents to this daemon's OTLP receiver — the
 * daemon's own, never the customer's.
 */
function pushCredentialRecord(
  provider: string,
  cred: DeliveredCredential,
  deps: HostedConnectorDeps,
): Record<string, unknown> {
  switch (provider) {
    case 'vercel':
      return { token: cred.accessToken, otelToken: deps.otelToken ?? deps.daemonToken }
    default:
      return { token: cred.accessToken }
  }
}

/**
 * Options for a push provider's provision. A Vercel drain is team-scoped and delivers to a URL, so both
 * must be known: the CP captures the team id at connect time (delivered as `projectRef`), and the
 * provisioner tells this daemon its own public URL. Absent either, the drain has no scope or nowhere to
 * deliver — the caller skips with the reason rather than provisioning something half-addressed.
 */
function hostedPushOptions(
  provider: string,
  summary: DaemonConnectionSummary,
  deps: HostedConnectorDeps,
): { options: Record<string, unknown>; endpoint: string } | { skip: string } {
  switch (provider) {
    case 'vercel': {
      if (!deps.publicUrl) {
        return { skip: 'no public URL for this daemon (NEAT_PUBLIC_URL) — a drain has nowhere to deliver' }
      }
      if (!summary.projectRef) return { skip: 'no Vercel team selected yet — drains are team-scoped' }
      const endpoint = `${deps.publicUrl.replace(/\/+$/, '')}/v1/traces`
      return { options: { teamId: summary.projectRef, endpoint }, endpoint }
    }
    default:
      return { skip: 'no hosted option mapping for this push provider' }
  }
}

/**
 * Run a push provider's lifecycle for one hosted connection: the SAME `validate → provision` that
 * `neat connector add <provider>` runs locally, with the credential brokered by the control plane. Provisions
 * once — a recorded handle for the same endpoint means the drain already exists, so a restart only
 * re-validates delivery. Never throws; every failure lands in `onSkip` with its reason, and `onProvisioned`
 * fires only once the provider has confirmed the drain reaches this daemon.
 */
async function provisionHostedPushProvider(
  summary: DaemonConnectionSummary,
  dispatch: PushProviderDispatch,
  input: StartHostedConnectorsInput,
): Promise<void> {
  const { deps, projectDir } = input
  const provider = summary.provider
  // Every outcome is recorded for GET /connectors (connectors.md §8.2) as well as reported to the caller: a
  // drain that couldn't be checked is a skip, a failed check or provision an error tick, a confirmed one ok.
  const id = hostedStatusId(provider, summary.connectionId)
  const onSkip = (p: string, reason: string): void => {
    recordConnectorSkip(id, reason)
    input.onSkip?.(p, reason)
  }
  const failed = (p: string, reason: string): void => {
    recordConnectorPoll(id, { outcome: 'error', at: new Date().toISOString(), error: sanitizePollError(reason) })
    input.onSkip?.(p, reason)
  }
  const onProvisioned = (p: string, note?: string): void => {
    recordConnectorPoll(id, { outcome: 'ok', at: new Date().toISOString(), signalsLastPoll: 0 })
    input.onProvisioned?.(p, note)
  }
  const mapped = hostedPushOptions(provider, summary, deps)
  if ('skip' in mapped) {
    onSkip(provider, mapped.skip)
    return
  }
  let cred: DeliveredCredential
  try {
    cred = await cpGet<DeliveredCredential>(credentialPath(deps, provider, summary.connectionId), deps)
  } catch (err) {
    onSkip(provider, `credential delivery failed — ${(err as Error).message}`)
    return
  }
  const credentials = pushCredentialRecord(provider, cred, deps)
  const existing = (await readPushHandles(projectDir))[provider]
  const alreadyProvisioned = existing !== undefined && existing.endpoint === mapped.endpoint
  const options = alreadyProvisioned ? { ...mapped.options, ...existing.options } : mapped.options
  const seam = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}

  const validation = await dispatch.validate({ credentials, options, ...seam })
  if (!validation.ok) {
    failed(provider, `drain delivery test failed — ${validation.reason}`)
    return
  }
  if (alreadyProvisioned) {
    onProvisioned(provider, 'drain already provisioned — delivery re-validated')
    return
  }
  const result = await dispatch.provision({ credentials, options, ...seam })
  if (!result.ok) {
    failed(provider, `drain provisioning failed — ${result.reason}`)
    return
  }
  await writePushHandle(projectDir, provider, {
    endpoint: mapped.endpoint,
    options: result.options ?? {},
    provisionedAt: new Date().toISOString(),
  })
  onProvisioned(provider, result.note)
}

/**
 * The pull connectors one control-plane connection drives. The control plane holds a single `gcp` grant for
 * the whole provider (INFRA-ADR-010: one consent, not one per connector), so the daemon fans it out to every
 * GCP connector, all of which read Cloud Logging `entries.list` with the same `{ projectId, accessToken }`.
 * A tenant with no load balancer, say, simply gets an empty poll from that one.
 */
const HOSTED_CONNECTORS_FOR: Record<string, readonly string[]> = {
  gcp: ['firebase', 'cloud-run', 'gcp-lb'],
}

/**
 * A per-tick credential source for one hosted provider: pull a short-lived credential from the CP and
 * cache it until just before its expiry, so a poll always runs with a live token but the CP is hit only
 * when the token is (near) stale, not every tick. A token-paste credential carries no expiry and is fetched
 * once. Handed to `startConnectorPollLoop` as `refreshCredentials`.
 */
export function createHostedCredentialSource(
  provider: string,
  deps: HostedConnectorDeps,
  connectionId?: string,
): () => Promise<Record<string, unknown>> {
  let cached: { record: Record<string, unknown>; expiresAtMs: number } | null = null
  return async () => {
    if (cached && cached.expiresAtMs - CREDENTIAL_REFRESH_SKEW_MS > Date.now()) return cached.record
    const cred = await cpGet<DeliveredCredential>(credentialPath(deps, provider, connectionId), deps)
    const record = credentialRecord(provider, cred)
    const parsed = cred.expiresAt ? Date.parse(cred.expiresAt) : Number.NaN
    cached = { record, expiresAtMs: Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY }
    return record
  }
}

/** The credential route for a connection: named when the control plane gave it an id (connectors.md §3c). */
function credentialPath(deps: HostedConnectorDeps, provider: string, connectionId?: string): string {
  const base = `/internal/projects/${deps.projectId}/connections/${provider}/credential`
  return connectionId ? `${base}?connection=${encodeURIComponent(connectionId)}` : base
}

export interface StartHostedConnectorsInput {
  deps: HostedConnectorDeps
  graph: NeatGraph
  /** The project's working directory, handed to each poll as ctx.projectDir. */
  projectDir: string
  /** The daemon's project name — ctx.project and the derived serviceName the observed edge originates from. */
  project: string
  /** The slot's incident ledger, for an incident-emitting connector (ADR-185). */
  errorsPath?: string
  /** Optional explicit Firebase resource-name -> NEAT-service overrides; inference covers the rest. */
  firebaseServiceMap?: FirebaseServiceMap
  /** Optional explicit Cloud Run service -> NEAT-service overrides (`serviceMap`). */
  cloudRunServiceMap?: Record<string, string>
  /** Optional explicit GCP load balancer backend service -> NEAT-service overrides (`backendServiceMap`). */
  gcpLbBackendServiceMap?: Record<string, string>
  onSkip?: (provider: string, reason: string) => void
  /** Test seam: the poll-loop starter (defaults to startConnectorPollLoop), so wiring can be asserted
   *  without firing a real provider poll. Mirrors api.ts's injectable `runPoll`. */
  startLoop?: typeof startConnectorPollLoop
  /** Test seam: the push-dispatch lookup (defaults to getPushProviderDispatch), so a drain's
   *  `validate → provision` can be asserted without a real provider call. */
  pushDispatch?: typeof getPushProviderDispatch
  /** Fires once a push provider's drain is confirmed reaching this daemon — provisioned, or re-validated on
   *  a restart. The signal the hosted side reads as "connected", as opposed to "a token is stored". */
  onProvisioned?: (provider: string, note?: string) => void
  /** How often to re-list connections from the control plane (default 60s). Test seam / tunable. */
  intervalMs?: number
}

/** A connection currently running its loops, tracked so a re-list pass can diff against it (#1217). */
interface RunningConnection {
  /** The project-selection fields whose change forces a stop-and-restart; see `connectionSignature`. */
  signature: string
  /** Tears down every loop this connection drives. */
  stop: () => void
  /** The connectors this connection drives, polling or not: what GET /connectors lists (§8.2). */
  entries: HostedEntry[]
  /** The connection as the control plane listed it: its provider and settings, for `hostedConnectionWrites`. */
  summary?: DaemonConnectionSummary
}

/** One connector a brokered connection drives, as GET /connectors lists it (connectors.md §8.2). */
interface HostedEntry {
  provider: string
  connector: string
  kind: 'pull' | 'push'
  connectionId?: string
  environment?: string
}

/** The tracker id a hosted connector records under: per connection when the control plane names it (§3c). */
function hostedStatusId(connector: string, connectionId?: string): string {
  return connectionId ? `hosted:${connector}:${connectionId}` : `hosted:${connector}`
}

/** The running-set key: the connection, else the provider for a control plane that lists one per provider. */
function connectionKey(c: DaemonConnectionSummary): string {
  return c.connectionId ?? c.provider
}

/**
 * Whether a hosted connection lets a write reach the gate (connectors.md §3c): its `writes` setting, off unless set.
 * The connection is the named one, or the provider's only running one; none running is off.
 */
export function hostedConnectionWrites(project: string, provider: string, connectionId?: string): boolean {
  const running = [...(runningByProject.get(project)?.values() ?? [])].filter((rc) => rc.summary?.provider === provider)
  const rc = connectionId !== undefined ? running.find((r) => r.summary?.connectionId === connectionId) : running.length === 1 ? running[0] : undefined
  return rc?.summary?.settings?.writes === true
}

/** Each project's running connections, keyed by project then provider: the set GET /connectors lists. */
const runningByProject = new Map<string, Map<string, RunningConnection>>()

/** Stop a connection's loops and forget its recorded status, so a restart reads `idle` again (§8.2). */
function stopConnection(rc: RunningConnection): void {
  rc.stop()
  for (const e of rc.entries) forgetConnectorStatus(hostedStatusId(e.connector, e.connectionId))
}

/**
 * The hosted connectors `project` runs, each with its live status from the tracker (connectors.md §8.2).
 * Empty on a local daemon and before the first discovery pass. A push drain has no poll cadence, so it never
 * reads `stale`: its state is its last confirmed outcome.
 */
export function listHostedConnectorStatus(project: string, now: number = Date.now()): HostedConnectorStatusEntry[] {
  const running = runningByProject.get(project)
  if (!running) return []
  const out: HostedConnectorStatusEntry[] = []
  for (const rc of running.values()) {
    for (const e of rc.entries) {
      const id = hostedStatusId(e.connector, e.connectionId)
      out.push({
        ...e,
        status: e.kind === 'push' ? getConnectorStatus(id, now, Number.POSITIVE_INFINITY) : getConnectorStatus(id, now),
      })
    }
  }
  return out.sort((a, b) => a.provider.localeCompare(b.provider) || a.connector.localeCompare(b.connector) || (a.connectionId ?? '').localeCompare(b.connectionId ?? ''))
}

/**
 * The fields that decide whether a connection is runnable and against which project. When this changes for a
 * provider already running (the customer picked a different project, or a pending selection resolved), the
 * connection is torn down and restarted against the new target. Provider is the running-map key, so it isn't
 * part of the signature.
 */
function connectionSignature(c: DaemonConnectionSummary): string {
  // The environment and its runtime label stamp evidence, and the settings set the cadence: a change to any
  // restarts the connection (connectors.md §3c).
  return `${c.projectRef ?? ''}|${c.needsProjectSelection ? 1 : 0}|${c.environment ?? ''}|${c.runtimeEnv ?? ''}|${JSON.stringify(c.settings ?? {})}`
}

/** Each project's connections as the control plane last listed them. */
const listedByProject = new Map<string, DaemonConnectionSummary[]>()

/** Whether a connection with no runtime label reads the account `c` does (connectors.md §3c). */
function readUnlabelled(project: string, c: DaemonConnectionSummary): boolean {
  return (listedByProject.get(project) ?? []).some(
    (other) => other.provider === c.provider && other.projectRef === c.projectRef && !other.runtimeEnv && connectionKey(other) !== connectionKey(c),
  )
}

/**
 * Start every poll loop one control-plane connection drives, and return a single stop that tears them all
 * down. This is the per-connection body of a discovery pass, factored out so the re-list loop can start and
 * stop connections one at a time (#1217). A connection that starts zero loops (no project picked, unknown
 * provider) still returns a no-op stop and is still recorded by the caller, so its skip is logged once rather
 * than on every re-list, and a later project pick registers as a signature change.
 */
function startConnectionLoops(
  c: DaemonConnectionSummary,
  input: StartHostedConnectorsInput,
  startLoop: typeof startConnectorPollLoop,
): Pick<RunningConnection, 'stop' | 'entries'> {
  const { deps, graph, projectDir, project, errorsPath } = input
  const stops: Array<() => void> = []
  const entries: HostedEntry[] = []
  // A connector that won't poll is recorded as a skip with its reason, so GET /connectors says why (§8.2).
  const onSkip = (name: string, reason: string): void => {
    recordConnectorSkip(hostedStatusId(name, c.connectionId), reason)
    input.onSkip?.(name, reason)
  }
  // One credential source per connection, shared by every connector it drives, so a fan-out of three
  // connectors is one control-plane fetch per token lifetime, not three.
  const credentialSource = createHostedCredentialSource(c.provider, deps, c.connectionId)
  const interval = c.settings?.pollIntervalSec
  for (const name of HOSTED_CONNECTORS_FOR[c.provider] ?? [c.provider]) {
    entries.push({
      provider: c.provider,
      connector: name,
      kind: 'pull',
      ...(c.connectionId ? { connectionId: c.connectionId } : {}),
      ...(c.environment ? { environment: c.environment } : {}),
    })
    const dispatch = PROVIDER_DISPATCH[name]
    if (!dispatch) {
      onSkip(name, 'no pull connector for this provider')
      continue
    }
    // A provider with a picker waits for a project. One without (Stripe: one key is one account) has no ref to
    // wait for; every option mapping that needs a ref refuses a missing one itself (below).
    if (c.needsProjectSelection) {
      onSkip(name, 'no project selected yet — not pullable')
      continue
    }
    const options = hostedOptions(name, c, project, input.firebaseServiceMap, {
      ...(input.cloudRunServiceMap ? { cloudRun: input.cloudRunServiceMap } : {}),
      ...(input.gcpLbBackendServiceMap ? { gcpLb: input.gcpLbBackendServiceMap } : {}),
    })
    if (!options) {
      onSkip(name, c.projectRef ? 'no hosted option mapping for this provider' : 'no project selected yet: not pullable')
      continue
    }
    let built
    try {
      built = dispatch.build(graph, options)
    } catch (err) {
      onSkip(name, (err as Error).message)
      continue
    }
    stops.push(
      startLoop(
        built.connector,
        // The connection's runtime label stamps its evidence, so staging never fuses into production (§3c).
        { projectDir, project, credentials: {}, ...(errorsPath ? { errorsPath } : {}), ...(c.runtimeEnv ? { env: c.runtimeEnv, accountReadUnlabelled: () => readUnlabelled(project, c) } : {}) },
        graph,
        built.resolveTarget,
        {
          connectorId: hostedStatusId(name, c.connectionId),
          ...(typeof interval === 'number' && interval >= 60 ? { intervalMs: interval * 1000 } : {}),
          // The credential is fetched by the CONNECTION's provider (`gcp`), not the connector's name.
          refreshCredentials: credentialSource,
        },
      ),
    )
  }
  return {
    stop: () => {
      for (const stop of stops) stop()
    },
    entries,
  }
}

/**
 * One discovery pass: list the project's connections from the control plane and reconcile them against the
 * running set — start loops for new connections, stop loops for removed ones, restart a connection whose
 * project selection changed, and leave unchanged ones running (#1217). Never throws: a control-plane read
 * failure logs via `onSkip` and leaves the running set intact, so a transient CP blip doesn't tear down
 * working loops — the slot survives exactly as it does a malformed connectors.json.
 */
async function runHostedConnectorsPass(
  input: StartHostedConnectorsInput,
  startLoop: typeof startConnectorPollLoop,
  running: Map<string, RunningConnection>,
): Promise<void> {
  const { deps, onSkip } = input
  let connections: DaemonConnectionSummary[]
  try {
    connections = await cpGet<DaemonConnectionSummary[]>(`/internal/projects/${deps.projectId}/connections`, deps)
  } catch (err) {
    onSkip?.('(all)', `control plane connection list unreadable — ${(err as Error).message}`)
    return
  }
  if (!Array.isArray(connections)) return
  listedByProject.set(input.project, connections)

  const lookupPush = input.pushDispatch ?? getPushProviderDispatch
  const seen = new Set<string>()
  for (const c of connections) {
    // Keyed by connection (§3c): a provider may hold one per environment. A control plane that lists no ids is
    // one per provider, so the provider is the key there, as before.
    const key = connectionKey(c)
    seen.add(key)
    const signature = connectionSignature(c)
    const existing = running.get(key)
    if (existing && existing.signature === signature) continue
    if (existing) stopConnection(existing) // signature changed (e.g. project re-picked): restart against the new one
    // A push provider provisions a drain instead of being polled — the same dispatch `neat connector add`
    // uses. There is nothing to tear down afterwards, because the drain lives provider-side until it is
    // deprovisioned; it still enters the running set so a later pass whose signature is unchanged re-validates
    // nothing and leaves the provider's API alone (#1217).
    const push = lookupPush(c.provider)
    if (push) {
      forgetConnectorStatus(hostedStatusId(c.provider, c.connectionId))
      await provisionHostedPushProvider(c, push, input)
      running.set(key, {
        signature,
        stop: () => {},
        summary: c,
        entries: [{ provider: c.provider, connector: c.provider, kind: 'push', ...(c.connectionId ? { connectionId: c.connectionId } : {}), ...(c.environment ? { environment: c.environment } : {}) }],
      })
      continue
    }
    running.set(key, { signature, summary: c, ...startConnectionLoops(c, input, startLoop) })
  }
  for (const [key, rc] of running) {
    if (seen.has(key)) continue
    stopConnection(rc) // gone from the control plane: stop its loops and drop its status
    running.delete(key)
  }
}

/**
 * Discover this project's connected providers from the control plane and start a poll loop for each, then
 * re-list on a cadence so a provider connected (or disconnected, or re-pointed at another project) after boot
 * is reconciled without an instance restart (#1217). Every connector's credential is still sourced from the
 * CP per tick (INFRA-ADR-011). Returns one stop that halts the schedule and tears every loop down. Never
 * throws: a discovery failure logs via `onSkip` and starts nothing that pass, and the next re-list recovers —
 * so the daemon slot survives a briefly unreachable control plane exactly as it survives a bad connectors.json.
 */
export async function startHostedConnectors(input: StartHostedConnectorsInput): Promise<() => void> {
  const startLoop = input.startLoop ?? startConnectorPollLoop
  const intervalMs = input.intervalMs ?? DEFAULT_RELIST_INTERVAL_MS
  const running = new Map<string, RunningConnection>()
  runningByProject.set(input.project, running)
  let stopped = false
  let inPass = false
  const tick = async () => {
    if (stopped || inPass) return
    inPass = true
    try {
      // Asks the control plane on a timer, between requests (cpu-hold.ts).
      await cpuHold.run('connector-list', () => runHostedConnectorsPass(input, startLoop, running))
    } finally {
      inPass = false
    }
  }
  // The boot pass is awaited (unlike hosted-repos' fire-and-forget boot) so the caller — and the tests, which
  // assert the started set synchronously — see the first discovery's loops up by the time this resolves.
  await tick()
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  return () => {
    stopped = true
    clearInterval(timer)
    for (const rc of running.values()) stopConnection(rc)
    running.clear()
    if (runningByProject.get(input.project) === running) {
      runningByProject.delete(input.project)
      listedByProject.delete(input.project)
    }
  }
}

export interface MaybeStartHostedConnectorsInput {
  graph: NeatGraph
  projectDir: string
  project: string
  errorsPath?: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  onSkip?: (provider: string, reason: string) => void
  /** How often to re-list connections (default 60s). Test seam; daemon.ts leaves it at the default. */
  intervalMs?: number
}

/**
 * The daemon slot calls this unconditionally; it starts hosted connectors only when the hosted-profile env
 * is present (NEAT_CP_URL + NEAT_CP_PROJECT_ID + NEAT_AUTH_TOKEN, all injected by the provisioner). Absent
 * — the local daemon — it's a no-op stop. This keeps daemon.ts one additive line rather than a hosted
 * branch inside the slot (hosted-platform.md: hosted wraps, never forks).
 */
export async function maybeStartHostedConnectors(input: MaybeStartHostedConnectorsInput): Promise<() => void> {
  const env = input.env ?? process.env
  const cpUrl = env.NEAT_CP_URL
  const projectId = env.NEAT_CP_PROJECT_ID
  const daemonToken = env.NEAT_AUTH_TOKEN
  if (!cpUrl || !projectId || !daemonToken) return () => {}
  return startHostedConnectors({
    deps: {
      cpUrl,
      projectId,
      daemonToken,
      ...(env.NEAT_PUBLIC_URL ? { publicUrl: env.NEAT_PUBLIC_URL } : {}),
      ...(env.NEAT_OTEL_TOKEN ? { otelToken: env.NEAT_OTEL_TOKEN } : {}),
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    },
    graph: input.graph,
    projectDir: input.projectDir,
    project: input.project,
    ...(parseFirebaseServiceMap(env.NEAT_FIREBASE_SERVICE_MAP)
      ? { firebaseServiceMap: parseFirebaseServiceMap(env.NEAT_FIREBASE_SERVICE_MAP) }
      : {}),
    ...(parseServiceNameMap(env.NEAT_CLOUD_RUN_SERVICE_MAP)
      ? { cloudRunServiceMap: parseServiceNameMap(env.NEAT_CLOUD_RUN_SERVICE_MAP) }
      : {}),
    ...(parseServiceNameMap(env.NEAT_GCP_LB_BACKEND_SERVICE_MAP)
      ? { gcpLbBackendServiceMap: parseServiceNameMap(env.NEAT_GCP_LB_BACKEND_SERVICE_MAP) }
      : {}),
    ...(input.errorsPath ? { errorsPath: input.errorsPath } : {}),
    ...(input.onSkip ? { onSkip: input.onSkip } : {}),
    ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
  })
}
