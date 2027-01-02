import path from 'node:path'
import type { Policy } from '@neat.is/types'
import { leavesRepository } from '../copy-links.js'
import { brokenNeatJson } from '../policy-text.js'
import { loadPolicyFile, resolveOnViolation } from '../policy.js'
import { gateSuiteFromBase } from '../sandbox/suite-from.js'
import { canonicalJson } from '../spec-diff.js'

// Which policies a change is held to (formal-proofs.md section 1, neat#2715): head's, and every
// policy of base's that head dropped or changed, so a change can't drop or loosen a rule for itself.
// The proof and the sandbox `openapi` check both read it here.

/** Base's policies, or why they can't be read. */
export type BasePolicies = { ok: true; policies: Policy[] } | { ok: false; why: string }

export interface HeldPolicies {
  /** Head's policies, then base's that head no longer has as they were. */
  policies: Policy[]
  /** Ids of base's policies head doesn't have any more, and of those it has with another rule or a looser action. */
  removed: string[]
  changed: string[]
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

/** Whether head's `h` holds a change to everything base's `b` did. */
const covers = (h: Policy, b: Policy): boolean =>
  canonicalJson(h.rule) === canonicalJson(b.rule) && (resolveOnViolation(h) === resolveOnViolation(b) || resolveOnViolation(h) === 'block')

export function heldPolicies(base: readonly Policy[], head: readonly Policy[]): HeldPolicies {
  const held: HeldPolicies = { policies: [...head], removed: [], changed: [] }
  const ids = new Set(head.map((p) => p.id))
  for (const b of base) {
    if (head.some((h) => covers(h, b))) continue
    const kept = ids.has(b.id)
    held[kept ? 'changed' : 'removed'].push(b.id)
    // Two policies with one id would share their violations' ids, and one's old violation would hide the other's new one.
    held.policies.push(kept ? { ...b, id: `${b.id} [as on the base branch]` } : b)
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

export const FIRST_POLICIES_NOTE = "these are the project's first policies, so they don't decide this pull request; they apply to later ones once merged"

/** Whether head's policies are the project's first: base is the default branch, its policies can be read, and there are none. */
export const isFirst = (base: BasePolicies): boolean => base.ok && base.policies.length === 0 && gateSuiteFromBase()
