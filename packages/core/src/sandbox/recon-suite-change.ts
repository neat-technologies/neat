// Agents propose suite changes, tightening only (recon-suite.md section 9, Recon S5, neat-infra#506).
//
// Core writes every byte of the patch: flows come from `FlowProposal.patch`, a backed-up finding's steps
// from `findingSteps`, and both files are written by `patchSuiteFiles`. `checkSuiteTightening` refuses any
// change outside the closed set (recon-agents rule 18), and `buildSuiteChange` runs it on its own output,
// so a consumer that only carries the files never carries a loosening.

import { createHash } from 'node:crypto'
import {
  QaConfigSchema,
  QaStepSchema,
  ReconAgentPassSchema,
  STEPS_LIMIT,
  type FlowProposal,
  type QaStep,
  type ReconFinding,
  type ReconFindingRefusalReason,
  type ReconSuite,
  type ReconSuiteChange,
  type ReconSuiteTightening,
} from '@neat.is/types'
import { redactSecretValues } from '../credential-scrub.js'
import { canonicalJson } from '../spec-diff.js'
import { isDeniedStep, parseFlowStepName } from './flow-steps.js'
import { reconFindingId, type ReproFinding } from './recon-repro.js'
import { parseReconSuite, suiteDenyWords } from './recon-suite.js'
import { patchSuiteFiles, selectPatch, suiteBasisOf, SuitePatchError } from './recon-suite-patch.js'

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** The only headers a committed finding step may send (recon-suite.md section 9c, point 4). */
export const FINDING_STEP_HEADERS: readonly string[] = ['accept', 'content-type']

/** A committed finding step's name: `finding:<12 hex> n/k METHOD`. */
const FINDING_STEP_NAME = /^(finding:[0-9a-f]{12}) ([1-9][0-9]*)\/([1-9][0-9]*)(?: |$)/

/** The finding id and position a step name carries, or null for a step not named after a finding. */
export function parseFindingStepName(name: string): { id: string; n: number; k: number } | null {
  const m = FINDING_STEP_NAME.exec(name)
  return m ? { id: m[1]!, n: Number(m[2]), k: Number(m[3]) } : null
}

/** Step *n* of *k* of a finding, named by its id, position and method only: never the agent's own name. */
export function findingStepName(id: string, i: number, k: number, step: QaStep): string {
  return `${id} ${i + 1}/${k} ${(step.request.method ?? 'GET').toUpperCase()}`.slice(0, 100)
}

export interface FindingStepsInput {
  // The agent pass `recon-repro` judged, as handed over.
  pass: unknown
  // `recon-repro`'s per-finding evidence (`ReconReproEvidence.findings`).
  repro: readonly ReproFinding[]
  // The step names `.neat/qa.json` already holds, so a finding already committed isn't proposed again.
  existingNames: readonly string[]
  // How many steps qa.json will hold before these: its own, plus any flow steps proposed with them.
  stepCount: number
  // The deny words of the recon.yml being changed (`flows.deny`), added to core's list.
  denyWords: readonly string[]
}

export interface FindingStepsResult {
  add: { id: string; steps: QaStep[] }[]
  refused: { finding: string; reason: ReconFindingRefusalReason }[]
}

/** Why a finding's steps can't be committed as they are, or null when they can (section 9c, points 3 and 4). */
function unsafeStep(f: ReconFinding, denyWords: readonly string[]): ReconFindingRefusalReason | null {
  if (f.steps.some((s) => isDeniedStep(s, denyWords))) return 'destructive-get'
  if (f.steps.some((s) => Object.keys(s.request.headers ?? {}).some((h) => !FINDING_STEP_HEADERS.includes(h.toLowerCase())))) return 'header'
  if (f.steps.some((s) => { const text = JSON.stringify(s.request); return redactSecretValues(text) !== text })) return 'credential'
  return null
}

/**
 * A backed-up finding's steps, ready for `.neat/qa.json` (recon-suite.md section 9c). Only a finding whose
 * replay regressed, whose head-failing steps all passed on base, and whose steps are safe to commit and not
 * already there is proposed, in the pass's order and never split. Steps keep their service, request and
 * expectation, and are renamed `finding:<id> n/k METHOD`. Pure.
 */
export function findingSteps(input: FindingStepsInput): FindingStepsResult {
  const parsed = ReconAgentPassSchema.safeParse(input.pass)
  if (!parsed.success) throw new SuitePatchError('the agent pass does not match the expected shape')
  const byId = new Map(parsed.data.findings.map((f) => [reconFindingId(f), f]))
  const listed = new Set(input.existingNames.map((n) => parseFindingStepName(n)?.id).filter((id): id is string => id !== undefined))
  let room = Math.max(0, STEPS_LIMIT - input.stepCount)
  const add: FindingStepsResult['add'] = []
  const refused: FindingStepsResult['refused'] = []
  const seen = new Set<string>()
  for (const r of input.repro) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    const finding = byId.get(r.id)
    const reason: ReconFindingRefusalReason | null =
      finding === undefined ? 'unmatched'
      : r.outcome !== 'regressed' ? 'not-backed-up'
      : r.failing.some((s) => s.base.status !== 'pass') ? 'failed-on-base'
      : unsafeStep(finding, input.denyWords)
        ?? (listed.has(r.id) ? 'listed' : finding.steps.length > room ? 'qa-steps-cap' : null)
    if (reason !== null) {
      refused.push({ finding: r.id, reason })
      continue
    }
    room -= finding!.steps.length
    const k = finding!.steps.length
    add.push({ id: r.id, steps: finding!.steps.map((s, i) => ({ ...s, name: findingStepName(r.id, i, k, s) })) })
  }
  return { add, refused }
}

// ── the tightening check ──────────────────────────────────────────────────────────

export interface SuiteFiles {
  reconYml: string | null
  qaJson: string | null
}

export type TighteningCheck = { ok: true; tightening: ReconSuiteTightening[] } | { ok: false; reasons: string[] }

const RECON = '.neat/recon.yml'
const QA = '.neat/qa.json'
const same = (a: unknown, b: unknown): boolean => canonicalJson(a ?? null) === canonicalJson(b ?? null)

function readSuite(text: string | null, side: string, reasons: string[]): ReconSuite | null {
  if (text === null) return {}
  const read = parseReconSuite(text)
  if (!read.ok) {
    reasons.push(`${side}: ${read.reason}`)
    return null
  }
  return read.suite
}

function readQa(text: string | null, side: string, reasons: string[]): Record<string, unknown> | null {
  if (text === null) return {}
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    reasons.push(`${side}: ${QA}: not valid JSON`)
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !QaConfigSchema.safeParse(raw).success) {
    reasons.push(`${side}: ${QA}: not a valid QA file`)
    return null
  }
  return raw as Record<string, unknown>
}

/**
 * Whether `after` only tightens `before`, from the closed set (recon-suite.md section 9d). `null` is an
 * absent file. Reasons name the file, the key path and a code, never a value.
 */
export function checkSuiteTightening(before: SuiteFiles, after: SuiteFiles): TighteningCheck {
  const reasons: string[] = []
  const b = readSuite(before.reconYml, 'before', reasons)
  const a = readSuite(after.reconYml, 'after', reasons)
  const qb = readQa(before.qaJson, 'before', reasons)
  const qa = readQa(after.qaJson, 'after', reasons)
  if (!b || !a || !qb || !qa) return { ok: false, reasons }

  const tightening: ReconSuiteTightening[] = []
  const refuse = (path: string, code: string) => reasons.push(`${RECON}: ${path}: ${code}`)

  // recon.yml: these keys never change in an agent's proposal.
  for (const key of ['version', 'budgets', 'personas', 'testData', 'autoMerge'] as const) {
    if (!same(b[key], a[key])) refuse(key, 'not-allowed')
  }
  if (!same(b.flows?.skip, a.flows?.skip)) refuse('flows.skip', 'not-allowed')
  if (!same(b.flows?.deny, a.flows?.deny)) refuse('flows.deny', 'not-allowed')

  // Lists that may only grow, each addition a tightening.
  const grown = (path: string, was: readonly string[] = [], now: readonly string[] = []): string[] => {
    if (was.some((v) => !now.includes(v))) refuse(path, 'removed')
    return [...new Set(now.filter((v) => !was.includes(v)))]
  }
  const newPlatforms = grown('platforms', b.platforms, a.platforms)
  const newFlows = grown('flows.add', b.flows?.add, a.flows?.add)
  for (const ref of newFlows) {
    if (!/^flow:[0-9a-f]{12}$/.test(ref)) refuse('flows.add', 'not-a-flow')
  }
  for (const name of newPlatforms) tightening.push({ kind: 'platforms', name })

  // checks: warn may become block, and a new entry may only be block.
  const bc = b.checks ?? {}
  const ac = a.checks ?? {}
  for (const [name, level] of Object.entries(bc)) {
    if (!(name in ac)) refuse(`checks.${name}`, 'removed')
    else if (level === 'block' && ac[name] !== 'block') refuse(`checks.${name}`, 'loosened')
  }
  for (const [name, level] of Object.entries(ac)) {
    if (bc[name] === level) continue
    if (level !== 'block') refuse(`checks.${name}`, 'loosened')
    else if (/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) tightening.push({ kind: 'checks.block', name })
    else refuse(`checks.${name}`, 'not-a-condition')
  }

  // qa.json: only `steps` changes, and only by appending.
  for (const key of new Set([...Object.keys(qb), ...Object.keys(qa)])) {
    if (key !== 'steps' && !same(qb[key], qa[key])) reasons.push(`${QA}: ${key}: not-allowed`)
  }
  const sb = Array.isArray(qb.steps) ? qb.steps : []
  const sa = Array.isArray(qa.steps) ? qa.steps : []
  if (sa.length < sb.length || sb.some((s, i) => !same(s, sa[i]))) reasons.push(`${QA}: steps: changed`)
  const appended = sa.slice(sb.length).map((s) => QaStepSchema.parse(s))

  // Each appended step belongs to a flow newly accepted or to a finding, and each group is complete.
  const groups = new Map<string, { k: number; ns: number[] }>()
  for (const step of appended) {
    const flow = parseFlowStepName(step.name)
    const finding = flow ? null : parseFindingStepName(step.name)
    const key = flow?.ref ?? finding?.id
    const pos = flow ?? finding
    if (!key || !pos || (flow && !newFlows.includes(flow.ref))) {
      reasons.push(`${QA}: steps: not-a-proposal`)
      continue
    }
    const g = groups.get(key) ?? { k: pos.k, ns: [] }
    if (g.k !== pos.k) reasons.push(`${QA}: steps: incomplete`)
    g.ns.push(pos.n)
    groups.set(key, g)
  }
  for (const [key, g] of groups) {
    const complete = g.ns.length === g.k && [...g.ns].sort((x, y) => x - y).every((n, i) => n === i + 1)
    if (!complete) reasons.push(`${QA}: steps: incomplete`)
    if (key.startsWith('finding:')) tightening.push({ kind: 'qa.steps', finding: key, steps: g.k })
  }
  for (const ref of newFlows) {
    if (!groups.has(ref)) refuse('flows.add', 'no-steps')
    else tightening.push({ kind: 'flows.add', ref })
  }
  // A finding id that was already committed before is not new: the group above would duplicate it.
  const committed = new Set(sb.map((s) => parseFindingStepName((s as { name?: string }).name ?? '')?.id).filter(Boolean))
  if ([...groups.keys()].some((k) => committed.has(k))) reasons.push(`${QA}: steps: listed`)

  return reasons.length > 0 ? { ok: false, reasons: [...new Set(reasons)] } : { ok: true, tightening }
}

// ── building a change ──────────────────────────────────────────────────────────

export interface BuildSuiteChangeInput extends SuiteFiles {
  // A flow proposal from the daemon (recon-flows.md section 5), and optionally the refs to take from it.
  flows?: { proposal: FlowProposal; refs?: readonly string[] }
  // A judged agent pass: the pass as handed over and `recon-repro`'s per-finding evidence.
  findings?: { pass: unknown; repro: readonly ReproFinding[] }
  platforms?: readonly string[]
  block?: readonly string[]
}

export interface BuildSuiteChangeResult {
  // Null when nothing is left to propose.
  change: ReconSuiteChange | null
  refused: ReconSuiteChange['refused']
}

/**
 * The whole suite change for the files as read (recon-suite.md section 9a). Throws `SuitePatchError` when
 * a flow proposal was built against other files, a file can't be read, or the result fails the tightening
 * check. Pure.
 */
export function buildSuiteChange(input: BuildSuiteChangeInput): BuildSuiteChangeResult {
  const basis = { qaJsonHash: sha256(input.qaJson ?? ''), reconFileHash: sha256(input.reconYml ?? '') }
  const current = suiteBasisOf(input.reconYml, input.qaJson)
  const base = parseReconSuite(input.reconYml ?? '')
  if (!base.ok) throw new SuitePatchError(base.reason)

  let flowSteps: QaStep[] = []
  let refs: string[] = []
  if (input.flows) {
    const p = input.flows.proposal.basis
    if (p.qaSteps !== current.qaSteps || p.reconFileHash !== current.reconFileHash) {
      throw new SuitePatchError('the flow proposal was built against other files; propose again')
    }
    ;({ steps: flowSteps, refs } = selectPatch(input.flows.proposal, input.flows.refs))
  }

  let found: FindingStepsResult = { add: [], refused: [] }
  if (input.findings) {
    const held = input.qaJson === null ? undefined : (JSON.parse(input.qaJson) as { steps?: unknown } | null)?.steps
    const existing = Array.isArray(held) ? (held as { name?: unknown }[]) : []
    found = findingSteps({
      pass: input.findings.pass,
      repro: input.findings.repro,
      existingNames: existing.map((s) => (typeof s?.name === 'string' ? s.name : '')),
      stepCount: current.qaSteps + flowSteps.length,
      denyWords: suiteDenyWords(base),
    })
  }

  const steps = [...flowSteps, ...found.add.flatMap((f) => f.steps)]
  const platforms = (input.platforms ?? []).filter((p) => !(base.suite.platforms ?? []).includes(p))
  const block = (input.block ?? []).filter((c) => base.suite.checks?.[c] !== 'block')
  if (steps.length === 0 && refs.length === 0 && platforms.length === 0 && block.length === 0) {
    return { change: null, refused: found.refused }
  }

  const patched = patchSuiteFiles({ reconYml: input.reconYml, qaJson: input.qaJson, steps, refs, platforms, block })
  const reconChanged = refs.length > 0 || platforms.length > 0 || block.length > 0
  const after: SuiteFiles = { reconYml: reconChanged ? patched.reconYml : input.reconYml, qaJson: steps.length > 0 ? patched.qaJson : input.qaJson }
  const check = checkSuiteTightening({ reconYml: input.reconYml, qaJson: input.qaJson }, after)
  if (!check.ok) throw new SuitePatchError(`the change is not tightening only: ${check.reasons.join('; ')}`)

  const file = (text: string) => ({ text, hash: sha256(text) })
  return {
    change: {
      version: 1,
      files: {
        ...(steps.length > 0 ? { qaJson: file(patched.qaJson) } : {}),
        ...(reconChanged ? { reconYml: file(patched.reconYml) } : {}),
      },
      basis,
      tightening: check.tightening,
      refused: found.refused,
    },
    refused: found.refused,
  }
}
