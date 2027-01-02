import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Policy } from '@neat.is/types'
import { leavesRepository } from '../copy-links.js'
import { normalizeSpecPath } from '../openapi.js'
import { brokenNeatJson } from '../policy-text.js'
import { loadPolicyFile, resolveOnViolation } from '../policy.js'
import { gateSuiteFromBase } from '../sandbox/suite-from.js'
import { canonicalJson } from '../spec-diff.js'

// Which policies a change is held to (formal-proofs.md section 1, neat#2715): head's, every policy of
// base's that head dropped or changed, so a change can't drop or loosen a rule for itself, and the
// default branch's when base is another branch, so a rule can't be left out by choosing another base.
// The proof and the sandbox `openapi` check both read it here.

/** Base's policies, or why they can't be read. */
export type BasePolicies = { ok: true; policies: Policy[] } | { ok: false; why: string }

export interface HeldPolicies {
  /** Head's policies, then base's that head no longer has as they were. */
  policies: Policy[]
  /** Ids of base's policies head doesn't have any more, and of those it has with another rule or a looser action. */
  removed: string[]
  changed: string[]
  /** Ids, in `policies`, of those held because the default branch has them. */
  onDefault: string[]
}

/** The default branch when base isn't it: a directory holding its policy files, or why NEAT has none. */
export type DefaultBranch = { dir: string } | { why: string }

/** The default branch's policies, or undefined when base is the default branch and there is nothing more to read. */
export async function readDefaultPolicies(branch: DefaultBranch | undefined): Promise<BasePolicies | undefined> {
  if (branch === undefined) return undefined
  return 'dir' in branch ? readBasePolicies(branch.dir) : { ok: false, why: branch.why }
}

export async function readBasePolicies(baseDir: string): Promise<BasePolicies> {
  const file = path.join(baseDir, 'policy.json')
  if (await leavesRepository(baseDir, file)) return { ok: false, why: 'its policy.json leads outside the repository' }
  // As on head, a policy.json beside a broken neat.json can hold older rules, so it isn't taken instead.
  const broken = await brokenNeatJson(baseDir)
  if (broken !== undefined) return { ok: false, why: broken }
  try {
    return { ok: true, policies: await loadPolicyFile(file) }
  } catch {
    // The error can quote the file, and this is posted on public pull requests.
    return { ok: false, why: "its policy.json can't be parsed" }
  }
}

export async function isAbsent(p: string): Promise<boolean> {
  try {
    await fs.lstat(p)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/** Specs neither base nor head has, read from the default branch's checkout instead. */
export interface LentSpecs {
  dir: string
  files: string[]
}

export interface DefaultHere {
  /** The default branch's policies this change can be held to. */
  here: Policy[]
  /** Ids of its `openapi` rules whose spec is on no side, so nothing can judge them. */
  noSpec: string[]
  lent?: LentSpecs
}

/**
 * The default branch's policies this change can be held to. An `openapi` rule whose spec neither base nor head has is
 * judged by the default branch's copy: left out, a branch made without the spec would escape the rule. With no copy
 * there either it would fail closed on every pull request into this branch, so it is left out and named.
 */
export async function defaultPoliciesHere(branch: DefaultBranch | undefined, onDefault: BasePolicies | undefined, baseDir: string, headDir: string): Promise<DefaultHere> {
  const here: Policy[] = []
  const noSpec: string[] = []
  const lent = new Set<string>()
  if (branch === undefined || !('dir' in branch) || !onDefault?.ok) return { here, noSpec }
  for (const p of onDefault.policies) {
    const spec = p.rule.type === 'openapi' ? normalizeSpecPath(p.rule.spec) : undefined
    const gone = spec !== undefined && (await isAbsent(path.resolve(baseDir, spec))) && (await isAbsent(path.resolve(headDir, spec)))
    if (gone && (await isAbsent(path.resolve(branch.dir, spec)))) {
      noSpec.push(p.id)
      continue
    }
    if (gone) lent.add(spec)
    here.push(p)
  }
  return { here, noSpec, ...(lent.size > 0 ? { lent: { dir: branch.dir, files: [...lent].sort() } } : {}) }
}

/** Whether head's `h` holds a change to everything base's `b` did. */
const covers = (h: Policy, b: Policy): boolean =>
  canonicalJson(h.rule) === canonicalJson(b.rule) && (resolveOnViolation(h) === resolveOnViolation(b) || resolveOnViolation(h) === 'block')

export function heldPolicies(base: readonly Policy[], head: readonly Policy[], onDefault: readonly Policy[] = []): HeldPolicies {
  const held: HeldPolicies = { policies: [...head], removed: [], changed: [], onDefault: [] }
  const onHead = new Set(head.map((p) => p.id))
  const ids = new Set(onHead)
  // Two policies with one id would share their violations' ids, and one's old violation would hide the other's new one.
  const hold = (p: Policy, branch: string): string => {
    const id = ids.has(p.id) ? `${p.id} [as on the ${branch} branch]` : p.id
    ids.add(id)
    held.policies.push({ ...p, id })
    return id
  }
  for (const b of base) {
    if (head.some((h) => covers(h, b))) continue
    held[onHead.has(b.id) ? 'changed' : 'removed'].push(b.id)
    // The default branch has the same rule with a stricter action: that one holds.
    if (onDefault.some((d) => covers(d, b) && !covers(b, d))) continue
    hold(b, 'base')
  }
  for (const d of onDefault) {
    if ([...head, ...base].some((p) => covers(p, d))) continue
    held.onDefault.push(hold(d, 'default'))
  }
  return held
}

/** What the customer reads about the policies a change removes or changes, or undefined when it does neither. */
export function policyChangesNote({ removed, changed }: Pick<HeldPolicies, 'removed' | 'changed'>): string | undefined {
  const list = (verb: string, ids: string[]): string[] => (ids.length > 0 ? [`${verb} the ${ids.length === 1 ? 'policy' : 'policies'} ${ids.join(', ')}`] : [])
  const what = [...list('removes', removed), ...list('changes', changed)]
  if (what.length === 0) return undefined
  return `this change ${what.join(' and ')}, and the base branch's policies still apply to it: to retire a policy and add code it forbade, merge the policy change first and the code after`
}

/** What the customer reads about policies that hold the change only because the default branch has them. */
export function onDefaultNote(ids: readonly string[]): string | undefined {
  if (ids.length === 0) return undefined
  return `this change is also held to the default branch's ${ids.length === 1 ? 'policy' : 'policies'} ${ids.join(', ')}`
}

export const FIRST_POLICIES_NOTE = "these are the project's first policies, so they don't decide this pull request; they apply to later ones once merged"

/** Whether head's policies are the project's first: base is the default branch, or that branch's can be read too, and there are none. */
export const isFirst = (base: BasePolicies, onDefault?: BasePolicies): boolean =>
  base.ok && base.policies.length === 0 && (onDefault === undefined || (onDefault.ok && onDefault.policies.length === 0)) && gateSuiteFromBase()
