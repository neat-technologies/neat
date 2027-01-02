// Hosted-profile repo source for the "add your repos" track (connectors.md §3a, INFRA-ADR-011, #19).
//
// The local daemon extracts its mounted /workspace. The hosted daemon has no mount — the code it should
// graph is the set of GitHub repos the customer bound to this project through the hosted GitHub App. This
// module is the daemon's side of that: it asks the control plane which repos are bound
// (GET /internal/projects/:id/repos), shallow-clones each with the short-lived GitHub App installation
// token the CP hands back in the clone URL, extracts the working tree into the project graph (the SAME
// extractFromDirectory the local /workspace path runs — never a hosted fork, per hosted-platform.md), and
// reports the outcome back so the dashboard's RepoStatus reflects reality.
//
// Same hosted-profile discipline as connectors/hosted.ts (its sibling): the credential is CP-brokered,
// short-lived, used within the call, never written to disk or the snapshot, and never logged. Delivery
// auth is the project auth token the daemon was provisioned with (NEAT_AUTH_TOKEN) — the CP verifies it
// against the project's sealed auth envelope, exactly as it does the connector /internal routes.

import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import type { NeatGraph } from '../graph.js'
import { forgetTree, keepLinksInside, linksNote, treeLinksLeftOut } from '../copy-links.js'
import { cpuHold } from '../cpu-hold.js'
import { extractFromDirectory } from '../extract.js'
import { invalidateSourceBaseline, retainSourceBaselines } from '../extract/source-baseline.js'
import { readDirectoryPolicySources, type DirectoryPolicySources } from '../policy-sources.js'

// Mirror of the CP's repo-delivery shape (INFRA-ADR-011 repo half). Kept structural here so neat-core takes
// no dependency on the CP package — the same stance connectors/hosted.ts takes on DeliveredCredential.
interface RepoToSync {
  owner: string
  name: string
  /** The branch to clone; the CP resolves it from the installation. Optional — absent means clone the
   *  repository's own default branch. */
  defaultBranch?: string
  /** `https://x-access-token:<installationToken>@github.com/owner/name.git` — token minted per pull,
   *  short-lived. Never logged. */
  cloneUrl: string
  expiresAt?: string | null
  /** The CP's current status for the repo. The daemon syncs the ones still awaiting a pass ('syncing'); a
   *  terminal 'synced'/'failed' is left alone until the CP re-queues it (bind / push / resync flips it back
   *  to 'syncing'). Absent (an older CP that doesn't send it) is treated as "sync it". */
  syncStatus?: string
}

export interface HostedRepoSyncDeps {
  /** Control-plane base URL (NEAT_CP_URL). The daemon calls its `/internal` repo routes here. */
  cpUrl: string
  /** The control-plane project id (`prj_…`, NEAT_CP_PROJECT_ID) these repos belong to. */
  projectId: string
  /** The project auth token the daemon was provisioned with (NEAT_AUTH_TOKEN). Never logged. */
  daemonToken: string
  fetchImpl?: typeof fetch
}

/** Cap a CP call so a slow control plane can't stall the sync loop. */
const CP_REQUEST_TIMEOUT_MS = 10_000
/** Re-pull the bound-repo list on this cadence; the CP's `syncStatus` gates which actually re-clone. */
const DEFAULT_SYNC_INTERVAL_MS = 5 * 60_000
/**
 * How soon the loop tries again while it has never read the bound-repo list (neat-infra#706): after 5, 15,
 * 30, 60 and 120 seconds, then on the 5-minute timer as before. A daemon minutes old can be refused by the
 * control plane, and waiting for the timer left a new project with no graph for five minutes.
 */
export const FIRST_LIST_RETRY_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000, 120_000]
/** A single clone can't run forever — a wedged clone must not hold the pass open. */
const CLONE_TIMEOUT_MS = 5 * 60_000
// How long one run of passes may keep the CPU on a host that only gives it during requests.
const REPO_SYNC_HOLD_MAX_MS = 30 * 60_000

/** Replace an inline `x-access-token:<token>@` so a clone URL never reaches a log or the CP verbatim. */
function scrubToken(s: string): string {
  return s.replace(/x-access-token:[^@\s]+@/g, 'x-access-token:***@')
}

async function cpGet<T>(pathname: string, deps: HostedRepoSyncDeps): Promise<T> {
  const f = deps.fetchImpl ?? fetch
  const res = await f(`${deps.cpUrl.replace(/\/+$/, '')}${pathname}`, {
    headers: { authorization: `Bearer ${deps.daemonToken}`, accept: 'application/json' },
    signal: AbortSignal.timeout(CP_REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`control plane ${pathname} → HTTP ${res.status}`)
  return (await res.json()) as T
}

interface StatusUpdate {
  syncStatus: 'syncing' | 'synced' | 'failed'
  detail?: string
  lastSyncAt?: string
}

async function cpPostStatus(
  deps: HostedRepoSyncDeps,
  owner: string,
  name: string,
  body: StatusUpdate,
): Promise<void> {
  const f = deps.fetchImpl ?? fetch
  const url =
    `${deps.cpUrl.replace(/\/+$/, '')}/internal/projects/${deps.projectId}` +
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/status`
  const res = await f(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${deps.daemonToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CP_REQUEST_TIMEOUT_MS),
  })
  // A 404 means the binding is gone (the repo was unbound mid-sync) — a stale report is a no-op, not a
  // failure worth reporting back or retrying.
  if (!res.ok && res.status !== 404) throw new Error(`control plane status POST → HTTP ${res.status}`)
}

/**
 * Clone seam. The default uses isomorphic-git — a pure-JS shallow clone, so the daemon image needs no `git`
 * binary and the token never reaches a process argv. It's `import()`ed lazily inside the default so it stays
 * out of the CLI's startup path (only the hosted daemon ever calls it). Injected in tests, so no pass ever
 * touches the network or isomorphic-git. Never logs the URL (it carries the installation token).
 */
export type CloneRepo = (cloneUrl: string, ref: string | undefined, destDir: string) => Promise<void | string>

export const defaultCloneRepo: CloneRepo = async (cloneUrl, ref, destDir) => {
  const [{ default: git }, httpMod, fs] = await Promise.all([
    import('isomorphic-git'),
    import('isomorphic-git/http/node'),
    import('node:fs'),
  ])
  const http = (httpMod as { default?: unknown }).default ?? httpMod
  // The CP delivers the token in the URL userinfo (x-access-token:<token>@github.com). Lift it out and pass
  // it via onAuth so isomorphic-git authenticates without the token surviving in the recorded remote URL.
  const parsed = new URL(cloneUrl)
  const password = parsed.password || parsed.username
  const username = parsed.password ? parsed.username : 'x-access-token'
  const cleanUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  const clone = git.clone({
    fs,
    http: http as never,
    dir: destDir,
    url: cleanUrl,
    // Absent ref → isomorphic-git clones the remote's default branch.
    ...(ref ? { ref } : {}),
    singleBranch: true,
    depth: 1,
    onAuth: () => ({ username, password }),
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`clone timed out after ${CLONE_TIMEOUT_MS}ms`)), CLONE_TIMEOUT_MS)
  })
  try {
    await Promise.race([clone, timeout])
    await keepLinksInside(destDir)
    return await git.resolveRef({ fs, dir: destDir, ref: 'HEAD' })
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Clone one commit. The pr-verdict route needs a PR's base and head as they were, not a branch tip, so this
 * fetches the commit by SHA at depth 1 and checks it out. Same credential handling as `defaultCloneRepo`: the
 * token is lifted out of the URL and handed to isomorphic-git through `onAuth`, so it is never recorded in
 * the clone's config or put on a process argv, and the URL is never logged.
 */
export type CloneCommit = (cloneUrl: string, sha: string, destDir: string) => Promise<void>

export const defaultCloneCommit: CloneCommit = async (cloneUrl, sha, destDir) => {
  const [{ default: git }, { cloneHttp }, fs] = await Promise.all([import('isomorphic-git'), import('./clone-http.js'), import('node:fs')])
  // A transport that fails a short answer as `aborted`, never as a missing commit (neat#2486).
  const http = cloneHttp()
  const parsed = new URL(cloneUrl)
  const password = parsed.password || parsed.username
  const username = parsed.password ? parsed.username : 'x-access-token'
  const cleanUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  const clone = (async () => {
    await git.init({ fs, dir: destDir })
    // isomorphic-git's fetch maps what it receives through the remote's refspec, so the remote has to exist
    // in config — with the token-free URL; the credential only ever travels through onAuth.
    await git.addRemote({ fs, dir: destDir, remote: 'origin', url: cleanUrl })
    await git.fetch({
      fs,
      http: http as never,
      dir: destDir,
      remote: 'origin',
      // A full SHA is fetched as itself; the remote doesn't have to advertise a ref that points at it.
      ref: sha,
      remoteRef: sha,
      singleBranch: true,
      depth: 1,
      tags: false,
      ...(password ? { onAuth: () => ({ username, password }) } : {}),
    })
    await git.checkout({ fs, dir: destDir, ref: sha, force: true })
  })().catch((err: unknown) => {
    // A response cut short can surface later as a commit that isn't there; the transport's own error is the cause.
    throw http.failure() ?? err
  })
  // Same ceiling as a branch clone: a stalled fetch must not hold the caller open. isomorphic-git can't be
  // cancelled, so the abandoned fetch runs on until it fails or finishes, writing into a directory the
  // caller removes.
  clone.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`clone timed out after ${CLONE_TIMEOUT_MS}ms`)), CLONE_TIMEOUT_MS)
  })
  try {
    await Promise.race([clone, timeout])
    await keepLinksInside(destDir)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Exposed for callers that report a clone failure: a clone URL must never reach a log or a response. */
export function scrubCloneToken(s: string): string {
  return scrubToken(s)
}

export interface RepoSyncInput {
  deps: HostedRepoSyncDeps
  graph: NeatGraph
  /** The daemon's project name — for log lines only; the graph is the slot's own. */
  project: string
  /** Test seam: the clone impl (defaults to system git). */
  cloneRepo?: CloneRepo
  /** Test seam: the extractor (defaults to extractFromDirectory). */
  extract?: typeof extractFromDirectory
  /** How often to re-pull the bound-repo list (default 5 min). */
  intervalMs?: number
  /** Waits before each early retry while the list has never been read (default `FIRST_LIST_RETRY_MS`). */
  firstListRetryMs?: readonly number[]
  /** Root under which each pass mkdtemp's a fresh clone dir (default os.tmpdir()). */
  tmpRoot?: string
  onSkip?: (repo: string, reason: string) => void
  onError?: (repo: string, err: Error) => void
  /** Test seam for the reported lastSyncAt. */
  now?: () => number
  /**
   * Sync every listed repo this pass regardless of its control-plane status — the boot pass sets it (#1215).
   * A fresh instance's graph holds nothing, and the CP's `synced` describes a *past* instance on a past disk,
   * so the first pass after boot must re-extract everything; later passes fall back to `needsSync`.
   * A predicate narrows that to the repos still owed their boot extraction.
   */
  forceResync?: boolean | ((repo: string) => boolean)
  /** Called with `owner/name` once a repo's clone has been extracted this pass, complete or not. */
  onExtracted?: (repo: string) => void
  /**
   * Called with `owner/name` and the repo's `policy.json` and the specs it names, read from
   * the clone after it was extracted and before it is removed (policy-evaluation.md, "A
   * hosted project's policy set"). Not called for a repo whose clone or extraction failed.
   */
  onPolicySources?: (repo: string, sources: DirectoryPolicySources) => void
  /** Called with every bound repo's `owner/name` each time the control plane's list is read. */
  onBoundRepos?: (repos: string[]) => void
}

/**
 * Whether a repo needs a sync pass under the steady-state rule: the CP has (re-)queued it (`syncing`), or it
 * carries no status (an older CP). `synced`/`failed` are terminal here — but only for *later* passes. The
 * boot pass (`forceResync`, #1215) ignores this and re-extracts everything, because a fresh instance's graph
 * holds nothing regardless of what the CP remembers from a past instance.
 */
function needsSync(r: RepoToSync): boolean {
  return r.syncStatus === undefined || r.syncStatus === 'syncing'
}

function validRepoRow(row: unknown): row is RepoToSync {
  if (!row || typeof row !== 'object') return false
  const r = row as Partial<RepoToSync>
  if (typeof r.owner !== 'string' || typeof r.name !== 'string' || typeof r.cloneUrl !== 'string') return false
  if (!/^[A-Za-z0-9_.-]+$/.test(r.owner) || !/^[A-Za-z0-9_.-]+$/.test(r.name)) return false
  if (r.syncStatus !== undefined && !['syncing', 'synced', 'failed'].includes(r.syncStatus)) return false
  try {
    const url = new URL(r.cloneUrl)
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.port &&
      !url.search && !url.hash && url.pathname === `/${r.owner}/${r.name}.git`
  } catch { return false }
}

/** Clone and extract one repo, reporting the outcome to the CP. Resolves true when it extracted. */
async function syncOneRepo(r: RepoToSync, input: RepoSyncInput): Promise<boolean> {
  const { deps, graph } = input
  const cloneRepo = input.cloneRepo ?? defaultCloneRepo
  const extract = input.extract ?? extractFromDirectory
  const label = `${r.owner}/${r.name}`
  const tmpRoot = input.tmpRoot ?? os.tmpdir()
  let dir: string | undefined
  try {
    invalidateSourceBaseline(graph, label, 'syncing')
    dir = await mkdtemp(path.join(tmpRoot, 'neat-repo-'))
    // Reflect the resync while it runs so the console pill is honest (#1215): a fresh instance re-extracting a
    // repo the CP still calls `synced` shouldn't leave it looking done mid-clone. Best-effort — a status ping
    // that fails must never abort the extraction that follows.
    await cpPostStatus(deps, r.owner, r.name, { syncStatus: 'syncing', detail: 'cloning' }).catch(() => {})
    const sha = await cloneRepo(r.cloneUrl, r.defaultBranch, dir)
    // Extraction merges into the slot's live graph by scanPath-relative path, so a fresh clone dir each
    // pass upserts the same FileNodes and the ghost-retire sweep drops files removed from the repo.
    //
    // `source` is what keeps that sweep inside this repo (ADR-233). Without it the pass swept the whole
    // graph against one clone dir, so every other bound repo's files read as deleted and were retired —
    // the node loss in #1294, and the empty EXTRACTED layer after a restore in #1291. The token has to
    // outlive the directory, which the clone dir does not: it is mkdtemp'd here and removed in `finally`.
    const extracted = await extract(graph, dir, {
      source: label,
      // The clone is the repository's default branch, so a proposal the merged code
      // now declares graduates (ADR-310).
      defaultBranch: true,
      ...(typeof sha === 'string' ? { sourceCommit: { repository: label, sha } } : {}),
    })
    // The repo's policies, read while the clone is still here: nothing keeps the directory.
    if (input.onPolicySources) input.onPolicySources(label, await readDirectoryPolicySources(dir))
    input.onExtracted?.(label)
    // A returned pass can still be incomplete: parser failures and deliberately skipped files leave part of
    // the source unrepresented. That decides the source baseline and nothing else. The graph did land, and
    // re-cloning the same commit would fail the same way, so the repo reports synced and waits for its next
    // push like any other.
    const errors = extracted?.extractionErrors ?? 0
    const skipped = extracted?.skippedFiles ?? 0
    const incomplete = errors > 0 || skipped > 0
    if (incomplete) invalidateSourceBaseline(graph, label)
    // Report the extraction outcome so the dashboard shows a live result rather than the bind-time
    // "queued for sync" — the CP merges `detail` only when we send it.
    const nodes = extracted?.nodesAdded ?? 0
    const edges = extracted?.edgesAdded ?? 0
    const links = linksNote(treeLinksLeftOut(dir))
    await cpPostStatus(deps, r.owner, r.name, {
      syncStatus: 'synced',
      detail:
        `extracted ${nodes} node${nodes === 1 ? '' : 's'}, ${edges} edge${edges === 1 ? '' : 's'}` +
        (incomplete ? ` (incomplete: ${errors} errors, ${skipped} skipped files)` : '') +
        (links ? `; ${links}` : '').slice(0, 300),
      lastSyncAt: new Date(input.now?.() ?? Date.now()).toISOString(),
    })
    return true
  } catch (err) {
    invalidateSourceBaseline(graph, label)
    input.onError?.(label, err as Error)
    // Best-effort failure report — a pass never throws, so one bad repo can't stop the others or the loop.
    await cpPostStatus(deps, r.owner, r.name, {
      syncStatus: 'failed',
      detail: scrubToken((err as Error).message).slice(0, 300),
    }).catch(() => {})
    return false
  } finally {
    if (dir) forgetTree(dir)
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * One sync pass: pull the bound-repo list from the CP and sync each repo that needs it. `forceResync` (the
 * boot pass, #1215) syncs every listed repo regardless of status; otherwise `needsSync` decides. Returns
 * whether the repo list was actually read — the loop uses that to hold the boot resync open until a pass
 * lands, so a control-plane blip at boot doesn't burn the one-time full resync. Never throws — a list-read
 * failure logs via `onSkip` and the pass ends, exactly as a connector discovery failure leaves the slot
 * intact. Exported so tests can await a deterministic pass.
 */
export async function runRepoSyncPass(input: RepoSyncInput): Promise<boolean> {
  return (await runRepoSyncPassCounted(input)).listed
}

/** What one pass did: whether the bound-repo list was read, and how the repos it took on came out. */
export interface RepoSyncPassCounts {
  listed: boolean
  synced: number
  failed: number
}

/** `runRepoSyncPass`, returning the per-repo tally as well — what the on-demand trigger reports (#1293). */
export async function runRepoSyncPassCounted(input: RepoSyncInput): Promise<RepoSyncPassCounts> {
  const counts: RepoSyncPassCounts = { listed: false, synced: 0, failed: 0 }
  let repos: RepoToSync[]
  try {
    repos = await cpGet<RepoToSync[]>(`/internal/projects/${input.deps.projectId}/repos`, input.deps)
  } catch (err) {
    invalidateSourceBaseline(input.graph)
    input.onSkip?.('(all)', `control plane repo list unreadable — ${(err as Error).message}`)
    return counts
  }
  if (!Array.isArray(repos)) {
    invalidateSourceBaseline(input.graph)
    return counts
  }
  counts.listed = true
  const validRepos = repos.filter(validRepoRow)
  const invalidCount = repos.length - validRepos.length
  if (invalidCount) {
    counts.failed += invalidCount
    for (let index = 0; index < invalidCount; index++) {
      input.onSkip?.('(invalid)', 'control plane repo row invalid')
    }
  }
  // Evidence is per repo: an unbound repo's entry goes, and one the CP now calls failed stops counting.
  retainSourceBaselines(input.graph, validRepos.map((r) => `${r.owner}/${r.name}`))
  input.onBoundRepos?.(validRepos.map((r) => `${r.owner}/${r.name}`))
  for (const r of validRepos) {
    if (r.syncStatus === 'failed') invalidateSourceBaseline(input.graph, `${r.owner}/${r.name}`)
  }
  for (const r of validRepos) {
    // The boot pass re-extracts everything (#1215); later passes fall back to the CP-status rule.
    const forced =
      typeof input.forceResync === 'function'
        ? input.forceResync(`${r.owner}/${r.name}`)
        : input.forceResync === true
    if (!forced && !needsSync(r)) continue
    if (await syncOneRepo(r, input)) counts.synced++
    else counts.failed++
  }
  return counts
}

/** A finished pass, as the on-demand trigger reports it. */
export interface RepoSyncPassSummary extends RepoSyncPassCounts {
  startedAt: string
  finishedAt: string
}

/**
 * The answer to "sync now" (#1293). `started` — nothing was running, a pass has begun. `queued` — a pass was
 * already running, and one more will follow it. Joining the running pass outright would be wrong: it read
 * the bound-repo list before this request, so a repo bound since would be missed; the follow-up re-reads the
 * list. Any number of requests during one pass coalesce into that single follow-up. `lastPass` is the most
 * recent pass to finish, absent until one has.
 */
export interface RepoSyncRequestResult {
  status: 'started' | 'queued'
  lastPass?: RepoSyncPassSummary
}

/** What `startRepoSync` hands back: the stop it always returned, carrying the on-demand trigger. */
export type RepoSyncHandle = (() => void) & {
  /** Start a pass now, or queue one behind the pass in flight. Returns at once; never throws. */
  syncNow: () => RepoSyncRequestResult
  /** Resolves when no pass is running and none is queued. A test seam. */
  settled: () => Promise<void>
}

/**
 * Start the repo-sync loop: a boot pass (fire-and-forget, so a clone+extract never stalls slot bootstrap)
 * plus a repeating pass on `intervalMs`. Returns one stop that halts the schedule; an in-flight pass is
 * allowed to finish. Passes never overlap (a slow pass skips the next tick rather than piling up). The stop
 * also carries `syncNow`, so a bind, a Resync or a push doesn't have to wait for the timer (#1293).
 */
export async function startRepoSync(input: RepoSyncInput): Promise<RepoSyncHandle> {
  const intervalMs = input.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS
  const now = (): number => input.now?.() ?? Date.now()
  let stopped = false
  // The run in flight, if any — one pass plus whatever follow-up was queued behind it.
  let inFlight: Promise<void> | null = null
  // Set by a "sync now" that arrived mid-pass: run once more when this pass ends.
  let again = false
  let lastPass: RepoSyncPassSummary | undefined
  // The first pass to actually reach the CP re-extracts every bound repo (#1215): a fresh instance's graph
  // holds nothing, so the CP's `synced` from a past instance must not skip it. The obligation is per repo: one
  // is discharged once its clone has been extracted, so a failed clone retries that repo alone and a repo that
  // keeps failing, or a row this daemon doesn't recognise, never holds the others open.
  const bootExtracted = new Set<string>()
  // Until one pass has read the bound-repo list, a failed read is tried again soon, not at the next tick.
  const firstListRetryMs = input.firstListRetryMs ?? FIRST_LIST_RETRY_MS
  let everListed = false
  let listRetries = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  const retryFirstList = (): void => {
    if (everListed || stopped || retryTimer || listRetries >= firstListRetryMs.length) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      tick()
    }, firstListRetryMs[listRetries++])
    if (typeof retryTimer.unref === 'function') retryTimer.unref()
  }
  const pass = async (): Promise<void> => {
    try {
      do {
        again = false
        const startedAt = new Date(now()).toISOString()
        const counts = await runRepoSyncPassCounted({
          ...input,
          forceResync: (repo) => !bootExtracted.has(repo),
          onExtracted: (repo) => {
            bootExtracted.add(repo)
            input.onExtracted?.(repo)
          },
        })
        lastPass = { ...counts, startedAt, finishedAt: new Date(now()).toISOString() }
        if (counts.listed) everListed = true
      } while (again && !stopped)
    } finally {
      inFlight = null
      retryFirstList()
    }
  }
  // The timer's tick: skipped while a pass runs, so passes never overlap or pile up.
  const tick = (): void => {
    if (stopped || inFlight) return
    inFlight = run()
  }
  // A pass runs on a timer or after its request was answered 202, and a clone
  // with its extraction can take minutes (cpu-hold.ts).
  const run = (): Promise<void> => cpuHold.run('repo-sync', pass, { maxMs: REPO_SYNC_HOLD_MAX_MS })
  tick()
  const timer = setInterval(tick, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  const stop = (): void => {
    stopped = true
    clearInterval(timer)
    if (retryTimer) clearTimeout(retryTimer)
  }
  return Object.assign(stop, {
    syncNow: (): RepoSyncRequestResult => {
      const summary = lastPass ? { lastPass } : {}
      if (inFlight) {
        again = true
        return { status: 'queued', ...summary }
      }
      inFlight = run()
      return { status: 'started', ...summary }
    },
    settled: async (): Promise<void> => {
      while (inFlight) await inFlight
    },
  })
}

export interface MaybeStartRepoSyncInput {
  graph: NeatGraph
  project: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  cloneRepo?: CloneRepo
  extract?: typeof extractFromDirectory
  intervalMs?: number
  tmpRoot?: string
  onSkip?: (repo: string, reason: string) => void
  onError?: (repo: string, err: Error) => void
  /** Called with `owner/name` once a repo's clone has been extracted, complete or not. */
  onExtracted?: (repo: string) => void
  onPolicySources?: RepoSyncInput['onPolicySources']
  onBoundRepos?: RepoSyncInput['onBoundRepos']
}

/** Whether `maybeStartRepoSync` would start the loop: the hosted-profile env is present (NEAT_CP_URL, NEAT_CP_PROJECT_ID, NEAT_AUTH_TOKEN). */
export function repoSyncConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.NEAT_CP_URL && env.NEAT_CP_PROJECT_ID && env.NEAT_AUTH_TOKEN)
}

/**
 * The daemon slot calls this unconditionally; it starts repo-sync only when the hosted-profile env is
 * present (NEAT_CP_URL + NEAT_CP_PROJECT_ID + NEAT_AUTH_TOKEN, all injected by the provisioner). Absent —
 * the local daemon — it's a no-op stop, so the slot's line is additive and the local path is unchanged
 * (hosted-platform.md: hosted wraps, never forks). Mirrors maybeStartHostedConnectors.
 */
export async function maybeStartRepoSync(
  input: MaybeStartRepoSyncInput,
): Promise<(() => void) & Partial<Pick<RepoSyncHandle, 'syncNow' | 'settled'>>> {
  const env = input.env ?? process.env
  const cpUrl = env.NEAT_CP_URL
  const projectId = env.NEAT_CP_PROJECT_ID
  const daemonToken = env.NEAT_AUTH_TOKEN
  if (!cpUrl || !projectId || !daemonToken) return () => {}
  return startRepoSync({
    deps: { cpUrl, projectId, daemonToken, ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}) },
    graph: input.graph,
    project: input.project,
    ...(input.cloneRepo ? { cloneRepo: input.cloneRepo } : {}),
    ...(input.extract ? { extract: input.extract } : {}),
    ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
    ...(input.tmpRoot ? { tmpRoot: input.tmpRoot } : {}),
    ...(input.onSkip ? { onSkip: input.onSkip } : {}),
    ...(input.onError ? { onError: input.onError } : {}),
    ...(input.onExtracted ? { onExtracted: input.onExtracted } : {}),
    ...(input.onPolicySources ? { onPolicySources: input.onPolicySources } : {}),
    ...(input.onBoundRepos ? { onBoundRepos: input.onBoundRepos } : {}),
  })
}
