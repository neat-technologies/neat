import fsSync, { promises as fs } from 'node:fs'
import { brokenNeatJson, neatJsonHoldsPolicies } from '../policy-text.js'
import path from 'node:path'
import git from 'isomorphic-git'
import type { Policy, PolicyViolation } from '@neat.is/types'
import { emptyPass, providerStatus, withNote, type GateConditionProvider, type GateProviderBody, type GateProviderResult } from '../gate-providers.js'
import { leavesRepository, notReadText } from '../copy-links.js'
import type { NeatGraph } from '../graph.js'
import { normalizeSpecPath } from '../openapi.js'
import { evaluateAllPolicies, loadPolicySources, loadPolicySpecs, type PolicySources } from '../policy.js'
import type { GateSpecs, SandboxHolds } from './openapi-encode.js'
import {
  FIRST_POLICIES_NOTE,
  defaultPoliciesHere,
  heldPolicies,
  isAbsent,
  isFirst,
  onDefaultNote,
  policyChangesNote,
  readBasePolicies,
  readDefaultPolicies,
  type BasePolicies,
  type DefaultBranch,
  type LentSpecs,
} from './policy-sides.js'
import { holdingOf, parseConditions, proveNoNewPolicyViolation, proveStatedConditions, type ProofResult, type ProveOptions, type StatedCondition } from './proofs.js'

// The gate's proof conditions (ADR-281), plugged in through the provider seam (#1776).
// Each maps a proof result onto a gate status: proven is `pass`, refuted is `fail`,
// unproven is `unknown`. A required unknown fails the verdict, so an unproven claim
// fails closed. Evidence lands in the stored run's `proofs` section.

// A proven claim judged something: the provider says which pass it is (gate-providers.ts).
function statusOf(r: ProofResult): ReturnType<typeof providerStatus> {
  return providerStatus(r.status === 'proven' ? 'judged' : r.status === 'refuted' ? 'fail' : 'unknown')
}

function toCondition(r: ProofResult): GateProviderBody {
  // The detail is posted on public pull requests: node ids and counts, never source.
  // A missing toolchain says so, so it reads apart from a claim Lean rejected.
  // The prover never ran: unknown with a NEAT-side reason (no-regression-gate.md section 5).
  if (r.leanUnavailable !== undefined) {
    return { status: 'unknown', reason: 'prover-unavailable', detail: `Lean toolchain unavailable: ${r.leanUnavailable}`, evidence: r }
  }
  return { ...statusOf(r), detail: r.claim, evidence: r }
}

/**
 * The head's `.neat/conditions.json` (formal-proofs.md section 6): the file to read, and,
 * when the local gate reads a working-tree copy that differs from the one committed at
 * HEAD, a note that it applies only locally.
 */
export interface HeadConditions {
  file: string
  uncommitted?: boolean
}

export interface FormalProviderOptions {
  /** The head checkout. */
  headDir: string
  /** The base checkout, whose policies the change is held to as well. Unset, registration counts base as having had some. */
  baseDir?: string
  /** The default branch, when base isn't it: its policies hold the change too. Unset, base is the default branch. */
  defaultBranch?: DefaultBranch
  /**
   * Where the head's stated conditions are. Undefined means the `.neat/conditions.json` at
   * the root of the git working tree holding `headDir` (or `headDir` itself outside git);
   * null means head has none.
   */
  headConditions?: HeadConditions | null
  /** A JSON file of conditions the agent states about its change (`--conditions`). */
  conditionsFile?: string
  /** A JSON object of condition index to Lean proof term, used only where NEAT's own proof fails. */
  agentProofsFile?: string
  /** How the proofs run (the Lean runner, timeouts). Tests pass a runner here. */
  prove?: ProveOptions
  /** What the run's sandbox holds for `proven-policies`: with --sandbox, the `openapi` check when it is in the run. */
  sandbox?: SandboxHolds
}

/**
 * What the TypeScript evaluator found for the policies the gate holds heuristically
 * (formal-proofs.md section 7, the grace period): the violations head has that base
 * didn't, by id. Not a proof.
 */
export interface HeuristicHold {
  policies: string[]
  newViolations: Array<Pick<PolicyViolation, 'id' | 'policyId' | 'message' | 'subject'>>
}

export function holdHeuristically(base: NeatGraph, head: NeatGraph, policies: Policy[], now: () => number = Date.now): HeuristicHold {
  const held = holdingOf(policies).heuristic
  const ctx = { now }
  const before = new Set(evaluateAllPolicies(base, held, ctx).map((v) => v.id))
  const newViolations = evaluateAllPolicies(head, held, ctx)
    .filter((v) => !before.has(v.id))
    .map((v) => ({ id: v.id, policyId: v.policyId, message: v.message, subject: v.subject }))
  return { policies: held.map((p) => p.id), newViolations }
}

/**
 * The specs the run's `openapi` rules name, read from each checkout (formal-proofs.md section 7):
 * head's from `headDir`, which `sources` already read, and base's from `baseDir`, at the same
 * paths. A named file base doesn't have at all is listed in `baseAbsent`, so base is held to
 * head's copy; one base has and can't read stays unread, so the rule fails closed at `block`.
 */
export async function readGateSpecs(baseDir: string, sources: PolicySources): Promise<GateSpecs> {
  const base = await loadPolicySpecs(sources.policies, baseDir)
  const named = new Set(sources.policies.flatMap((p) => (p.rule.type === 'openapi' ? [normalizeSpecPath(p.rule.spec)] : [])))
  const baseAbsent: string[] = []
  for (const file of named) {
    if (base.specs.has(file)) continue
    if (await leavesRepository(baseDir, path.resolve(baseDir, file))) continue
    if (await isAbsent(path.resolve(baseDir, file))) baseAbsent.push(file)
  }
  return { head: sources, base, baseAbsent: baseAbsent.sort() }
}

/** `read` with the specs head lacks taken from the default branch. Base lacks them too, so it is held to the same copy. */
async function withLentSpecs(read: PolicySources, lent: LentSpecs): Promise<PolicySources> {
  const named = await loadPolicySpecs(read.policies, lent.dir)
  const files = new Set(lent.files)
  const mine = <T extends { file: string }>(list: readonly T[]): T[] => list.filter((e) => files.has(normalizeSpecPath(e.file)))
  const notMine = <T extends { file: string }>(list: readonly T[]): T[] => list.filter((e) => !files.has(normalizeSpecPath(e.file)))
  return {
    ...read,
    specs: new Map([...read.specs, ...[...named.specs].filter(([file]) => files.has(file))]),
    errors: [...notMine(read.errors), ...mine(named.errors)],
  }
}

/**
 * `proven-policies`: the change creates no new violation of head's policies, nor of base's that
 * it drops or changes, nor of the default branch's when base is another branch (formal-proofs.md
 * section 1, neat#2715). Every policy counts, whatever its action (formal-proofs.md section 7). The encoded ones are
 * proven over NEAT's graph; a `block` policy of a grace-period type is held by the
 * TypeScript evaluator and fails the condition on a new violation, marked as heuristic;
 * an `openapi` rule's `violated` the run's sandbox holds (`sandbox`) is left to that sandbox
 * condition; a `block` policy nothing holds leaves it unknown. `first`: head's are the
 * project's first policies, which don't decide the run, and the result says so.
 */
export function policyProofProvider(prove: ProveOptions = {}, sandbox: SandboxHolds = {}, first = false, defaultBranch?: DefaultBranch): GateConditionProvider {
  return {
    name: 'proven-policies',
    required: !first,
    runWeighted: true,
    section: 'proofs',
    async run(ctx) {
      if (await leavesRepository(ctx.headDir, path.join(ctx.headDir, 'policy.json'))) return { name: 'proven-policies', status: 'unknown', reason: 'sandbox-unavailable', detail: notReadText('policy.json') }
      // A broken neat.json is the repo's to fix. The policy.json beside it is not judged instead: it can hold older rules
      // than neat.json did, and a pass on those would say the wrong thing (#2656).
      const broken = await brokenNeatJson(ctx.headDir)
      if (broken !== undefined) return policiesNotRead(broken)
      const head = await loadPolicySources(path.join(ctx.headDir, 'policy.json'))
      const base = await readBasePolicies(ctx.baseDir)
      const onDefault = await readDefaultPolicies(defaultBranch)
      const unread = [
        ...(base.ok ? [] : [`the base branch's policies can't be read (${base.why})`]),
        ...(onDefault === undefined || onDefault.ok ? [] : [`the default branch's policies can't be read (${onDefault.why})`]),
      ]
      const { here, noSpec, lent } = await defaultPoliciesHere(defaultBranch, onDefault, ctx.baseDir, ctx.headDir)
      const held = heldPolicies(base.ok ? base.policies : [], head.policies, here)
      if (unread.length > 0 && held.policies.length === 0) {
        return { name: 'proven-policies', status: 'unknown', detail: `${unread.join(', ')} and ${base.ok ? 'neither this change nor its base has any' : 'this change has none'}, so no policy was checked and this is not a pass` }
      }
      const { policies, removed, changed } = held
      const read: PolicySources = policies.length === head.policies.length ? head : { ...head, ...(await loadPolicySpecs(policies, ctx.headDir)), policies }
      const sources = lent === undefined ? read : await withLentSpecs(read, lent)
      // Which of neat.json and policy.json the policies came from, when both are in play (ADR-333).
      const own = await proveSources(ctx, sources)
      // Rules that count, and nobody could read them: never a pass, and not a block either, so the
      // pull request that repairs the file can merge.
      const proven: GateProviderResult = unread.length === 0 || own.status !== 'pass' ? own : {
        name: 'proven-policies',
        status: 'unknown',
        required: false,
        detail: base.ok ? "this change breaks none of its own policies or the base branch's" : 'this change breaks none of its own policies',
        evidence: own.evidence,
      }
      const evidence = { ...(proven.evidence as object), ...(removed.length + changed.length > 0 ? { policyChanges: { removed, changed } } : {}), ...(held.onDefault.length > 0 ? { defaultPolicies: held.onDefault } : {}), ...(first ? { firstPolicies: true } : {}) }
      const notes = [
        head.notice,
        policyChangesNote(held),
        onDefaultNote(held.onDefault),
        noSpec.length === 0 ? undefined : `the default branch's ${noSpec.length === 1 ? 'policy' : 'policies'} ${noSpec.join(', ')} can't be checked here, because neither this branch nor the default branch has the API description named there`,
        lent === undefined ? undefined : `${lent.files.join(', ')} ${lent.files.length === 1 ? "isn't" : "aren't"} on this branch, so the default branch's copy was used`,
        first ? FIRST_POLICIES_NOTE : undefined,
        unread.length === 0 ? undefined : `${unread.join(' and ')}, so NEAT didn't check this change against them and this is not a pass`,
      ].filter((n): n is string => n !== undefined)
      return notes.reduce(withNote, { ...proven, evidence } as GateProviderResult)
    },
  }

  async function proveSources(ctx: Parameters<GateConditionProvider['run']>[0], sources: PolicySources): Promise<GateProviderResult> {
    const policies = sources.policies
    const specs = policies.some((p) => p.rule.type === 'openapi') ? await readGateSpecs(ctx.baseDir, sources) : undefined
    const r = await proveNoNewPolicyViolation({ base: ctx.baseGraph, head: ctx.headGraph, policies, sandbox, ...(specs ? { specs } : {}) }, prove)
    // Proven over nothing: no policy encoded and none held heuristically, so the proof checked
    // nothing (an empty policy.json, or rules held by another check). Flagged, never a plain pass.
    if (r.status === 'proven' && r.encoded.length === 0 && r.heuristic.length === 0) {
      return emptyPass('proven-policies', r.claim, { note: 'policies proven', covered: 0, total: 0, empty: 'nothing-to-check' }, { evidence: r })
    }
    const condition = toCondition(r)
    if (r.heuristic.length === 0) return { name: 'proven-policies', ...condition }
    const hold = holdHeuristically(ctx.baseGraph, ctx.headGraph, policies)
    const evidence = { ...r, heuristicHold: hold }
    if (hold.newViolations.length === 0) {
      return { name: 'proven-policies', ...condition, detail: `${condition.detail}; held heuristically, not proven: ${hold.policies.join(', ')}`, evidence }
    }
    // A new violation fails the condition whatever the proof said; it is the evaluator's
    // finding, not Lean's, and the detail says so.
    const byPolicy = [...new Set(hold.newViolations.map((v) => v.policyId))]
    return {
      name: 'proven-policies',
      status: 'fail',
      detail: `held heuristically, not proven: ${hold.newViolations.length} new violation(s) of ${byPolicy.join(', ')}`,
      evidence,
    }
  }
}

/**
 * The policy check's answer when neat.json is broken: unknown, in words that can't be taken for a pass. It carries no
 * `reason`, because a host prints a reason's own sentence in place of this one.
 */
function policiesNotRead(why: string): GateProviderResult {
  return { name: 'proven-policies', status: 'unknown', detail: `neat.json can't be read (${why}), so NEAT can't tell which policies are the project's. No policy was checked, so this is not a pass; fix neat.json` }
}

/**
 * Whether base had policies head has to be held to, asked when head's can't be read or are gone. A policy.json that is
 * there but can't be read counts, and so does a base nobody named; a base whose neat.json is broken with no policy.json
 * beside it doesn't, since the pull request didn't lose anything there.
 */
async function baseHadPolicies(baseDir: string | undefined, base: BasePolicies | undefined): Promise<boolean> {
  if (baseDir === undefined || base === undefined) return true
  if (base.ok) return base.policies.length > 0
  const policyFile = path.join(baseDir, 'policy.json')
  return (await isFile(policyFile)) || (await leavesRepository(baseDir, policyFile))
}

/** Where an agent's conditions for its change live, relative to the git root (formal-proofs.md section 6). */
export const CONDITIONS_FILE = path.join('.neat', 'conditions.json')

/** At most this many conditions, after the file and `--conditions` are joined. */
export const CONDITIONS_LIMIT = 50

/** The note a local gate adds when the conditions file it read isn't the committed one. */
export const UNCOMMITTED_NOTE = '.neat/conditions.json applies locally; commit it for the GitHub check'

/** The root of the git working tree holding `dir`, or `dir` itself outside git. */
export async function gitRootOf(dir: string): Promise<string> {
  try {
    return await git.findRoot({ fs: fsSync, filepath: path.resolve(dir) })
  } catch {
    return path.resolve(dir)
  }
}

async function defaultHeadConditions(headDir: string): Promise<HeadConditions | null> {
  const file = path.join(await gitRootOf(headDir), CONDITIONS_FILE)
  return (await isFile(file)) || (await leavesRepository(headDir, file)) ? { file } : null
}

/** Where a set of stated conditions came from, named in a detail the agent reads. */
interface ConditionSource {
  label: string
  file: string
  /** The repo's own file: not read when it leads outside. `--conditions` names any file. */
  ofRepo?: true
  /** Appended to an empty-list error: how to stop stating nothing. */
  emptyHint?: string
}

type Loaded = { ok: true; conditions: StatedCondition[] } | { ok: false; detail: string }

// A detail names the source, the index and the field, never the file's contents: it is
// posted on public pull requests.
async function loadConditions(src: ConditionSource): Promise<Loaded> {
  if (src.ofRepo && (await leavesRepository(path.dirname(path.dirname(src.file)), src.file))) return { ok: false, detail: notReadText(src.label) }
  let text: string
  try {
    text = await fs.readFile(src.file, 'utf8')
  } catch (err) {
    return { ok: false, detail: `${src.label}: ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'file not found' : 'could not be read'}` }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, detail: `${src.label}: not valid JSON` }
  }
  try {
    return { ok: true, conditions: parseConditions(raw) }
  } catch (err) {
    const empty = Array.isArray(raw) && raw.length === 0
    return { ok: false, detail: `${src.label}: ${(err as Error).message}${empty && src.emptyHint ? src.emptyHint : ''}` }
  }
}

/**
 * The key two conditions share when they are the same (formal-proofs.md section 6):
 * structural equality, with `edgeTypes` defaulting to `["CALLS"]` and sorted. An absent
 * field is a wildcard and keys apart from any present value.
 */
export function conditionKey(c: StatedCondition): string {
  switch (c.kind) {
    case 'no-path':
      return JSON.stringify([c.kind, c.from, c.to, [...(c.edgeTypes ?? ['CALLS'])].sort()])
    case 'no-new-edge':
      return JSON.stringify([c.kind, c.from ?? null, c.to ?? null, c.edgeType ?? null])
    case 'keeps-edge':
      return JSON.stringify([c.kind, c.from, c.to, c.edgeType])
    case 'no-new-node-of-type':
      return JSON.stringify([c.kind, c.nodeType])
    case 'no-path-avoiding':
      return JSON.stringify([c.kind, c.from, c.to, c.through, [...(c.edgeTypes ?? ['CALLS'])].sort()])
  }
}

/**
 * `stated-conditions`: each condition the agent stated, proven over the head graph of its
 * change. Conditions come from the head's `.neat/conditions.json` and from `conditionsFile`
 * (`--conditions`), joined with the file's first and a repeat counted once. Agent proofs are
 * keyed by position in `conditionsFile`, and one for a dropped repeat applies to the kept
 * copy. A source that is missing, unreadable, not JSON, empty or malformed, or more than
 * 50 conditions in all, makes the condition unknown, with a detail that says what to fix.
 */
export function statedConditionsProvider(
  sources: { head?: HeadConditions | null; conditionsFile?: string; agentProofsFile?: string },
  prove: ProveOptions = {},
): GateConditionProvider {
  return {
    name: 'stated-conditions',
    required: true,
    section: 'proofs',
    async run(ctx) {
      const unknown = (detail: string) => ({ name: 'stated-conditions', status: 'unknown' as const, detail })
      const list: ConditionSource[] = []
      if (sources.head) list.push({ label: '.neat/conditions.json', file: sources.head.file, ofRepo: true, emptyHint: ', or delete the file' })
      if (sources.conditionsFile) list.push({ label: '--conditions', file: sources.conditionsFile })
      if (list.length === 0) return unknown('no conditions were stated')

      const conditions: StatedCondition[] = []
      const at = new Map<string, number>()
      // Position in the --conditions file, to its position in the joined list.
      const flagIndex = new Map<number, number>()
      for (const src of list) {
        const loaded = await loadConditions(src)
        if (!loaded.ok) return unknown(loaded.detail)
        loaded.conditions.forEach((c, i) => {
          const key = conditionKey(c)
          let pos = at.get(key)
          if (pos === undefined) {
            pos = conditions.push(c) - 1
            at.set(key, pos)
          }
          if (src.label === '--conditions') flagIndex.set(i, pos)
        })
      }
      if (conditions.length > CONDITIONS_LIMIT) return unknown(`more than ${CONDITIONS_LIMIT} conditions stated (${conditions.length}); state fewer`)

      let agentProofs: Record<number, string> | undefined
      if (sources.agentProofsFile) {
        const raw = JSON.parse(await fs.readFile(sources.agentProofsFile, 'utf8')) as Record<string, unknown>
        agentProofs = Object.fromEntries(
          Object.entries(raw).flatMap(([k, v]) => {
            const pos = /^\d+$/.test(k) ? flagIndex.get(Number(k)) : undefined
            return typeof v === 'string' && pos !== undefined ? [[pos, v]] : []
          }),
        )
      }
      const r = await proveStatedConditions(
        { base: ctx.baseGraph, head: ctx.headGraph, conditions, ...(agentProofs ? { agentProofs } : {}) },
        prove,
      )
      const c = toCondition(r)
      return { name: 'stated-conditions', ...c, ...(sources.head?.uncommitted ? { detail: `${c.detail}; ${UNCOMMITTED_NOTE}` } : {}) }
    },
  }
}

/**
 * The proof providers for one gate run, registered conditionally: `proven-policies` only
 * when base, head or the default branch has policies, or any of them can't be read, `stated-conditions` only when head has a
 * `.neat/conditions.json` or `conditionsFile` is given. A registered proof provider is
 * required, except over a base that had no policies, so an unproven claim (Lean unavailable, a timeout, a claim outside the
 * encodable fragment) fails closed.
 */
export async function formalGateProviders(opts: FormalProviderOptions): Promise<GateConditionProvider[]> {
  const providers: GateConditionProvider[] = []
  // One that leads outside is not read, and never taken for a repo with no policy.
  const policyFile = path.join(opts.headDir, 'policy.json')
  // Policies in neat.json are proven the same way (ADR-333). A broken neat.json keeps the check in the run, which then
  // answers unknown; that blocks when base had policies, and a broken first neat.json alone doesn't (decision 5).
  const broken = (await brokenNeatJson(opts.headDir)) !== undefined
  const outside = await leavesRepository(opts.headDir, policyFile)
  const onHead = broken || outside || (await isFile(policyFile)) || (await neatJsonHoldsPolicies(opts.headDir))
  // Base's policies hold the change too, so deleting them never takes the check out of the run (neat#2715).
  const base = opts.baseDir === undefined ? undefined : await readBasePolicies(opts.baseDir)
  // So do the default branch's when base is another branch: a base without them doesn't take the check out either.
  const onDefault = await readDefaultPolicies(opts.defaultBranch)
  const counts = (side: BasePolicies | undefined): boolean => side !== undefined && (!side.ok || side.policies.length > 0)
  if (onHead || counts(base) || counts(onDefault)) {
    // Head's own policies decide unless they're the project's first. With none to read on head, it's whether base had any.
    const first = !outside && !broken && base !== undefined && isFirst(base, onDefault)
    const provider = policyProofProvider(opts.prove, opts.sandbox, first, opts.defaultBranch)
    providers.push(onHead && !broken ? provider : { ...provider, required: outside || (onDefault?.ok === true && onDefault.policies.length > 0) || (await baseHadPolicies(opts.baseDir, base)) })
  }
  const head = opts.headConditions === undefined ? await defaultHeadConditions(opts.headDir) : opts.headConditions
  if (head || opts.conditionsFile) {
    providers.push(
      statedConditionsProvider(
        {
          ...(head ? { head } : {}),
          ...(opts.conditionsFile ? { conditionsFile: opts.conditionsFile } : {}),
          ...(opts.agentProofsFile ? { agentProofsFile: opts.agentProofsFile } : {}),
        },
        opts.prove,
      ),
    )
  }
  return providers
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile()
  } catch {
    return false
  }
}
