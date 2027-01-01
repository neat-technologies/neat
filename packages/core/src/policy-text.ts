// The text of a project's policies (ADR-333): `policy.json` as it is, or, when a valid `neat.json` beside it has a
// `policies` key, its policies written out in policy.json's shape. Every reader of policy.json reads through this, so
// the daemon's loop, the policy routes, the hosted repo sync and the gate's proofs all move together.
//
// Three cases, so that adding neat.json for one setting never switches a project's rules off:
// - neat.json has a `policies` key (an empty list included): its policies are the project's, and policy.json is
//   ignored, which the notice says when policy.json is there;
// - neat.json has no `policies` key: policy.json is read, and the notice says the policies come from it;
// - neat.json is broken: policy.json is read, and the notice says neat.json is broken and where.
// A neat.json that is a symbolic link, or larger than the settings file can be, is not read: it counts as broken.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { leavesRepository, notReadText } from './copy-links.js'
import { NEAT_JSON_PATH, NeatJsonSchema, type Policy } from '@neat.is/types'

export const POLICY_FILE_NAME = 'policy.json'
const NEAT_JSON_MAX_BYTES = 4 * 1024 * 1024

/** The neat.json beside a policy.json path, which the policy loop also watches. */
export function neatJsonBeside(policyPath: string): string {
  return path.join(path.dirname(policyPath), NEAT_JSON_PATH)
}

type NeatJsonPolicies = { state: 'absent' } | { state: 'none' } | { state: 'policies'; policies: Policy[] } | { state: 'broken'; reason: string }

async function neatJsonPolicies(policyPath: string): Promise<NeatJsonPolicies> {
  if (path.basename(policyPath) !== POLICY_FILE_NAME) return { state: 'absent' }
  const file = neatJsonBeside(policyPath)
  // A gate's checkout has no link that leads outside any more, so it is asked about before the file is.
  if (await leavesRepository(path.dirname(file), file)) return { state: 'broken', reason: notReadText(NEAT_JSON_PATH) }
  const st = await fs.lstat(file).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' || err.code === 'ENOTDIR' ? null : 'unknown' as const))
  if (st === null) return { state: 'absent' }
  if (st === 'unknown') return { state: 'broken', reason: `${NEAT_JSON_PATH} can't be opened` }
  if (!st.isFile()) return { state: 'broken', reason: `${NEAT_JSON_PATH} is ${st.isSymbolicLink() ? 'a symbolic link' : 'not a file'}` }
  if (st.size > NEAT_JSON_MAX_BYTES) return { state: 'broken', reason: `${NEAT_JSON_PATH} is larger than ${NEAT_JSON_MAX_BYTES / 1024} KB` }
  let raw: unknown
  try {
    raw = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return { state: 'broken', reason: `${NEAT_JSON_PATH} is not valid JSON` }
  }
  const parsed = NeatJsonSchema.safeParse(raw)
  if (!parsed.success) {
    // Only the top-level part and the kind of problem: deeper keys can be the repo's own, and values never appear.
    const issue = parsed.error.issues[0]!
    const part = issue.code === 'unrecognized_keys' || typeof issue.path[0] !== 'string' ? '(top level)' : issue.path[0]
    return { state: 'broken', reason: `${NEAT_JSON_PATH}: ${part}: ${issue.code === 'unrecognized_keys' ? 'unknown key' : issue.code}` }
  }
  return parsed.data.policies === undefined ? { state: 'none' } : { state: 'policies', policies: parsed.data.policies }
}

export interface PolicySource {
  /** The policies' text in policy.json's shape, or null when neither file holds any. */
  text: string | null
  /** Where the policies came from, when neat.json and policy.json are both in play; said wherever policies are judged. */
  notice?: string
  /**
   * Set when neat.json is broken and there's no policy.json to fall back to: the policies can't be read. Never read
   * as an empty list or as passing; a running daemon keeps the policies it last read (policy-triggers.ts).
   */
  unreadable?: string
}

/** The error a reader throws for an unreadable source, so it reads as a failure to parse, never as no policies. */
export class PoliciesUnreadableError extends Error {}

async function readPolicyFile(policyPath: string): Promise<string | null> {
  try {
    return await fs.readFile(policyPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/**
 * The policies for `policyPath` and, when both files are in play, a notice saying which was read. A policy.json that
 * can't be read for another reason than being absent throws, as a plain read would.
 */
export async function readPolicySource(policyPath: string): Promise<PolicySource> {
  const neat = await neatJsonPolicies(policyPath)
  if (neat.state === 'policies') {
    const text = JSON.stringify({ version: 1, policies: neat.policies })
    const old = await fs.lstat(policyPath).catch(() => null)
    return old ? { text, notice: 'policy.json is ignored: neat.json holds the policies' } : { text }
  }
  const text = await readPolicyFile(policyPath)
  if (neat.state === 'none') return text === null ? { text } : { text, notice: 'the policies come from policy.json: neat.json has no policies key' }
  if (neat.state === 'broken') {
    if (text === null) {
      const unreadable = `neat.json can't be read (${neat.reason}), and there's no policy.json to fall back to, so the policies can't be read`
      return { text, notice: unreadable, unreadable }
    }
    return { text, notice: `neat.json is broken (${neat.reason}), so the policies come from policy.json` }
  }
  return { text }
}

/** The policies' text for `policyPath` (readPolicySource without the notice). */
export async function readPolicyText(policyPath: string): Promise<string | null> {
  const source = await readPolicySource(policyPath)
  if (source.unreadable) throw new PoliciesUnreadableError(source.unreadable)
  return source.text
}

/**
 * Why the policies of the project at `dir` can't be read, when neat.json is broken with no policy.json beside it, or
 * undefined when they can (none at all included). The gate says it instead of leaving its policy check out.
 */
export async function policiesUnreadable(dir: string): Promise<string | undefined> {
  return (await readPolicySource(path.join(dir, POLICY_FILE_NAME)).catch(() => undefined))?.unreadable
}

/** Whether a valid neat.json in `dir` holds policies, so a check that runs only when a project has policies runs. */
export async function neatJsonHoldsPolicies(dir: string): Promise<boolean> {
  const neat = await neatJsonPolicies(path.join(dir, POLICY_FILE_NAME))
  return neat.state === 'policies' && neat.policies.length > 0
}
