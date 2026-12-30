// The daemon's explore sessions (recon-explore.md, Recon S1, neat-infra#502). The user's coding agent
// asks for one; the daemon boots the checkout's app in the local sandbox and holds it for a bounded
// session, and every action the agent takes is carried out from one container on the app's network.
// What an action returns passes through to the caller and is never kept here: a session holds only
// its counts. Ending a session tears everything down and keeps the agent's findings, in
// recon-findings.md's shape, in one file per project beside the gate ledger, which every later
// local Recon run replays with no model.

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  RECON_EXPLORE_ACTIONS_LIMIT,
  RECON_EXPLORE_DEFAULT_MINUTES,
  RECON_EXPLORE_ENDED_KEPT,
  RECON_EXPLORE_MAX_MINUTES,
  RECON_FINDINGS_LIMIT,
  ReconAgentPassSchema,
  ReconExploreSessionViewSchema,
  type ReconAgentPass,
  type ReconExploreAction,
  type ReconExploreEndAnswer,
  type ReconExploreHttpResult,
  type ReconExploreSessionView,
  type ReconFinding,
} from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import { withExploreBox, type ExploreBootReason, type ExploreBox, type ExploreOptions, type ExploreOutcome } from './sandbox/explore.js'
import { isDeniedStep } from './sandbox/flow-steps.js'
import { reconFindingId } from './sandbox/recon-repro.js'
import { readReconSuite, suiteDenyWords } from './sandbox/recon-suite.js'

export type OpenExploreBox = (dir: string, graph: NeatGraph, options: ExploreOptions, use: (box: ExploreBox) => Promise<void>) => Promise<ExploreOutcome>

export interface ReconExploreDeps {
  /** The sandbox boot. Defaults to withExploreBox; tests stand in for Docker here. */
  open?: OpenExploreBox
  /** Passed to the boot (exec, limits, a local stub base). */
  options?: ExploreOptions
  actionsLimit?: number
  now?: () => Date
  newId?: () => string
}

/** The recon.yml the session's deny words come from is malformed: no session starts (unknown fails closed). */
export class ReconExploreSuiteError extends Error {}
/** The project's findings file is there and isn't a findings pass, so it isn't overwritten. */
export class ReconExploreFindingsFileError extends Error {}

type EndedBecause = NonNullable<ReconExploreSessionView['endedBecause']>

interface Session {
  id: string
  status: 'booting' | 'ready' | 'ended'
  startedAt: Date
  expiresAt: Date
  endedAt?: Date
  endedBecause?: EndedBecause
  reason?: ExploreBootReason
  detail?: string
  used: number
  bootMs?: number
  box?: ExploreBox
  denyWords: string[]
  timer: NodeJS.Timeout
  release: () => void
  // Settles once the box is torn down (or never came up).
  done: Promise<void>
}

/** What one action came to. Only `ok` carries anything the app returned. */
export type ExploreActResult =
  | { ok: true; result: ReconExploreHttpResult; session: ReconExploreSessionView }
  | { ok: false; error: 'unknown-session' | 'booting' | 'ended' | 'not-built' | 'limit' | 'destructive-get' | 'action-failed'; session?: ReconExploreSessionView }

/** Where the daemon keeps a project's findings: beside its gate ledger, never in the checkout. */
export function reconFindingsPath(gateRunsPath: string, project: string): string {
  return path.join(path.dirname(gateRunsPath), `recon-findings.${project.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
}

async function readFindingsFile(file: string): Promise<ReconFinding[]> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new ReconExploreFindingsFileError('the findings file could not be read')
  }
  let parsed: ReturnType<typeof ReconAgentPassSchema.safeParse>
  try {
    parsed = ReconAgentPassSchema.safeParse(JSON.parse(text))
  } catch {
    throw new ReconExploreFindingsFileError('the findings file is not JSON')
  }
  if (!parsed.success) throw new ReconExploreFindingsFileError('the findings file is not a findings pass')
  return parsed.data.findings
}

async function writeFindingsFile(file: string, pass: ReconAgentPass): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(pass, null, 2)}\n`, { mode: 0o600 })
  await fs.rename(tmp, file)
}

export class ReconExploreSessions {
  private readonly live = new Map<string, Session>()
  private readonly ended = new Map<string, Session[]>()
  private readonly deps: Required<Omit<ReconExploreDeps, 'options'>> & { options: ExploreOptions }

  constructor(deps: ReconExploreDeps = {}) {
    this.deps = {
      open: deps.open ?? withExploreBox,
      options: deps.options ?? {},
      actionsLimit: deps.actionsLimit ?? RECON_EXPLORE_ACTIONS_LIMIT,
      now: deps.now ?? (() => new Date()),
      newId: deps.newId ?? (() => randomBytes(8).toString('hex')),
    }
  }

  private view(s: Session): ReconExploreSessionView {
    return ReconExploreSessionViewSchema.parse({
      sessionId: s.id,
      status: s.status,
      startedAt: s.startedAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      ...(s.endedAt ? { endedAt: s.endedAt.toISOString() } : {}),
      ...(s.endedBecause ? { endedBecause: s.endedBecause } : {}),
      ...(s.reason ? { reason: s.reason } : {}),
      ...(s.detail ? { detail: s.detail } : {}),
      actions: { used: s.used, limit: this.deps.actionsLimit },
      ...(s.bootMs !== undefined ? { bootMs: Math.round(s.bootMs) } : {}),
    })
  }

  private find(project: string, id: string): Session | undefined {
    const live = this.live.get(project)
    if (live?.id === id) return live
    return (this.ended.get(project) ?? []).find((s) => s.id === id)
  }

  private retire(project: string, s: Session): void {
    if (this.live.get(project) === s) this.live.delete(project)
    const list = (this.ended.get(project) ?? []).filter((e) => e !== s)
    list.push(s)
    this.ended.set(project, list.slice(-RECON_EXPLORE_ENDED_KEPT))
  }

  /** Mark the session ended and let its box go; resolves once everything is torn down. */
  private async stop(project: string, s: Session, because: EndedBecause): Promise<void> {
    if (s.status !== 'ended') {
      s.status = 'ended'
      s.endedBecause = because
      s.endedAt = this.deps.now()
      s.box = undefined
      clearTimeout(s.timer)
      s.release()
      this.retire(project, s)
    }
    await s.done
  }

  /** The live session for `project`, else start one. Throws ReconExploreSuiteError on a malformed recon.yml. */
  async start(project: string, scanPath: string, graph: NeatGraph, minutes?: number): Promise<{ started: boolean; session: ReconExploreSessionView }> {
    const running = this.live.get(project)
    if (running) return { started: false, session: this.view(running) }
    const suite = await readReconSuite(scanPath)
    if (!suite.ok) throw new ReconExploreSuiteError(`.neat/recon.yml is malformed (${suite.reason}), so the deny list is unknown`)
    // Another start may have won while the read awaited. No await from here until the slot is taken.
    const raced = this.live.get(project)
    if (raced) return { started: false, session: this.view(raced) }

    const life = Math.min(RECON_EXPLORE_MAX_MINUTES, minutes ?? RECON_EXPLORE_DEFAULT_MINUTES)
    const startedAt = this.deps.now()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const s: Session = {
      id: this.deps.newId(),
      status: 'booting',
      startedAt,
      expiresAt: new Date(startedAt.getTime() + life * 60_000),
      used: 0,
      denyWords: suiteDenyWords(suite),
      release,
      timer: setTimeout(() => void this.stop(project, s, 'timeout'), life * 60_000),
      done: Promise.resolve(),
    }
    s.timer.unref?.()
    this.live.set(project, s)
    s.done = this.deps
      .open(scanPath, graph, this.deps.options, async (box) => {
        if (s.status === 'ended') return
        s.box = box
        s.bootMs = box.bootMs
        s.status = 'ready'
        await held
      })
      .catch((err: unknown): ExploreOutcome => ({ ok: false, detail: `the sandbox failed: ${(err as Error).message}` }))
      .then((outcome) => {
        if (!outcome.ok && s.status !== 'ended') {
          s.reason = outcome.reason
          s.detail = outcome.detail
          s.status = 'ended'
          s.endedBecause = 'boot-failed'
          s.endedAt = this.deps.now()
          clearTimeout(s.timer)
          this.retire(project, s)
        }
      })
    return { started: true, session: this.view(s) }
  }

  get(project: string, id: string): ReconExploreSessionView | null {
    const s = this.find(project, id)
    return s ? this.view(s) : null
  }

  /** Carry out one action. The answer is the caller's to pass on; nothing of it is kept. */
  async act(project: string, id: string, action: ReconExploreAction): Promise<ExploreActResult> {
    const s = this.find(project, id)
    if (!s) return { ok: false, error: 'unknown-session' }
    if (s.status === 'booting') return { ok: false, error: 'booting', session: this.view(s) }
    if (s.status === 'ended' || !s.box) return { ok: false, error: 'ended', session: this.view(s) }
    if (action.kind !== 'http') return { ok: false, error: 'not-built', session: this.view(s) }
    if (isDeniedStep({ name: 'explore', request: action.request }, s.denyWords)) {
      return { ok: false, error: 'destructive-get', session: this.view(s) }
    }
    if (s.used >= this.deps.actionsLimit) return { ok: false, error: 'limit', session: this.view(s) }
    s.used += 1
    const result = await s.box.http(action.request)
    if (!result) return { ok: false, error: 'action-failed', session: this.view(s) }
    return { ok: true, result, session: this.view(s) }
  }

  /**
   * End the session (tearing it down) and keep its findings. A finding with a destructive GET is
   * refused, and so is one past RECON_FINDINGS_LIMIT. Null for an unknown session.
   */
  async end(project: string, id: string, pass: ReconAgentPass, gateRunsPath: string | undefined): Promise<ReconExploreEndAnswer | null> {
    const s = this.find(project, id)
    if (!s) return null
    await this.stop(project, s, 'ended')
    const refused: ReconExploreEndAnswer['refused'] = []
    const candidates: Array<{ index: number; finding: ReconFinding; id: string }> = []
    pass.findings.forEach((finding, index) => {
      const fid = reconFindingId(finding)
      if (finding.steps.some((step) => isDeniedStep(step, s.denyWords))) refused.push({ index, id: fid, reason: 'destructive-get' })
      else candidates.push({ index, finding, id: fid })
    })
    if (!gateRunsPath) {
      return { session: this.view(s), kept: [], refused }
    }
    const file = reconFindingsPath(gateRunsPath, project)
    const existing = await readFindingsFile(file)
    const ids = new Set(existing.map((f) => reconFindingId(f)))
    const merged = [...existing]
    const kept: ReconExploreEndAnswer['kept'] = []
    for (const c of candidates) {
      if (ids.has(c.id)) {
        kept.push({ id: c.id, code: c.finding.code })
        continue
      }
      if (merged.length >= RECON_FINDINGS_LIMIT) {
        refused.push({ index: c.index, id: c.id, reason: 'limit' })
        continue
      }
      ids.add(c.id)
      merged.push(c.finding)
      kept.push({ id: c.id, code: c.finding.code })
    }
    if (merged.length > existing.length) await writeFindingsFile(file, { findings: merged })
    refused.sort((a, b) => a.index - b.index)
    return { session: this.view(s), kept, refused, total: merged.length, ...(merged.length > 0 ? { findingsFile: file } : {}) }
  }

  /** End every live session, for the daemon closing. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.live.entries()].map(([project, s]) => this.stop(project, s, 'daemon-closed')))
  }
}
