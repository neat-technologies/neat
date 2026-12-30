// The text of a project's policies (ADR-333): `policy.json` as it is, or, when a valid `neat.json` sits beside it,
// its `policies` written out in policy.json's shape. Every reader of policy.json reads through this, so the
// daemon's loop, the policy routes, the hosted repo sync and the gate's proofs all move together.
//
// A broken neat.json doesn't block (ADR-333 decision 5): policy.json is read as before. A neat.json that is a
// symbolic link is not read.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { NEAT_JSON_PATH, NeatJsonSchema } from '@neat.is/types'

export const POLICY_FILE_NAME = 'policy.json'

/** The neat.json beside a policy.json path, which the policy loop also watches. */
export function neatJsonBeside(policyPath: string): string {
  return path.join(path.dirname(policyPath), NEAT_JSON_PATH)
}

async function policiesFromNeatJson(policyPath: string): Promise<string | null> {
  if (path.basename(policyPath) !== POLICY_FILE_NAME) return null
  const file = neatJsonBeside(policyPath)
  const st = await fs.lstat(file).catch(() => null)
  if (!st || !st.isFile()) return null
  let raw: unknown
  try {
    raw = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return null
  }
  const parsed = NeatJsonSchema.safeParse(raw)
  if (!parsed.success) return null
  return JSON.stringify({ version: 1, policies: parsed.data.policies ?? [] })
}

/**
 * The policies' text for `policyPath`: from a valid neat.json beside it, else the file itself, else null when
 * neither is there. A policy.json that can't be read for another reason throws, as a plain read would.
 */
export async function readPolicyText(policyPath: string): Promise<string | null> {
  const fromNeatJson = await policiesFromNeatJson(policyPath)
  if (fromNeatJson !== null) return fromNeatJson
  try {
    return await fs.readFile(policyPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** Whether a valid neat.json in `dir` holds policies, so a check that runs only when a project has policies runs. */
export async function neatJsonHoldsPolicies(dir: string): Promise<boolean> {
  const text = await policiesFromNeatJson(path.join(dir, POLICY_FILE_NAME))
  return text !== null && (JSON.parse(text) as { policies: unknown[] }).policies.length > 0
}
