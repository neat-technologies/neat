// Reading a project's policy sources off disk: `policy.json` and the OpenAPI specs its
// `openapi` rules name (policy-schema.md, ADR-297). Data only, no graph, so the hosted
// repo sync can read a clone with it before removing the clone (policy-evaluation.md,
// "A hosted project's policy set", #2230) and policy.ts's loader shares the spec read.

import { createHash } from 'node:crypto'
import path from 'node:path'
import { PolicyFileSchema, type Policy } from '@neat.is/types'
import { leavesRepository, notReadText } from './copy-links.js'
import { readPolicyText } from './policy-text.js'
import { loadOpenApiSpec, normalizeSpecPath, type OpenApiSpec, type OpenApiSpecError } from './openapi.js'

/** The specs a set of policies name, as read: the ones that loaded, and what failed. */
export interface NamedSpecs {
  specs: Map<string, OpenApiSpec>
  /** Specs that could not be read at all. Every policy read reports them. */
  errors: OpenApiSpecError[]
  /** Parts of read specs that were skipped (a remote or escaping ref). */
  skipped: OpenApiSpecError[]
}

/**
 * The OpenAPI specs a set of parsed policies name, each read once, from `root` (the
 * directory policy.json is in), keyed by their normalised repo-relative path.
 */
export async function readNamedSpecs(policies: readonly Policy[], root: string): Promise<NamedSpecs> {
  const specs = new Map<string, OpenApiSpec>()
  const errors: OpenApiSpecError[] = []
  const skipped: OpenApiSpecError[] = []
  const files = new Set<string>()
  for (const p of policies) if (p.rule.type === 'openapi') files.add(normalizeSpecPath(p.rule.spec))
  for (const file of files) {
    const r = await loadOpenApiSpec(root, file)
    if (r.spec) {
      specs.set(file, r.spec)
      skipped.push(...r.errors)
    } else {
      errors.push(...r.errors)
    }
  }
  return { specs, errors, skipped }
}

/**
 * What one directory's policy sources are. `loaded` with no policies when there is no
 * `policy.json`. `hash` moves when the file's bytes or a parsed spec does.
 */
export type DirectoryPolicySources =
  | ({ status: 'loaded'; policies: Policy[]; hash: string } & NamedSpecs)
  | { status: 'invalid'; error: string }

/**
 * Read `policy.json` and the specs it names from `root`. Never throws: a file that can't
 * be read or doesn't parse is `invalid`, with the reason. Messages name files relative to
 * `root` and never `root` itself, so nothing read here points at a directory the caller is
 * about to remove.
 */
export async function readDirectoryPolicySources(root: string): Promise<DirectoryPolicySources> {
  const scrub = (s: string): string => s.split(root).join('.')
  if (await leavesRepository(root, path.join(root, 'policy.json'))) return { status: 'invalid', error: notReadText('policy.json') }
  let raw: string
  try {
    // A valid neat.json at the root holds the policies instead (ADR-333, policy-text.ts).
    const text = await readPolicyText(path.join(root, 'policy.json'))
    if (text === null) return { status: 'loaded', policies: [], hash: '', specs: new Map(), errors: [], skipped: [] }
    raw = text
  } catch (err) {
    return { status: 'invalid', error: `policy.json could not be read: ${scrub((err as Error).message)}` }
  }
  let policies: Policy[]
  try {
    policies = PolicyFileSchema.parse(JSON.parse(raw) as unknown).policies
  } catch (err) {
    return { status: 'invalid', error: `policy.json failed to parse: ${scrub((err as Error).message)}` }
  }
  let named: NamedSpecs
  try {
    named = await readNamedSpecs(policies, root)
  } catch (err) {
    return { status: 'invalid', error: `the specs policy.json names could not be read: ${scrub((err as Error).message)}` }
  }
  const scrubbed = (list: OpenApiSpecError[]): OpenApiSpecError[] => list.map((e) => ({ file: e.file, message: scrub(e.message) }))
  const hash = createHash('sha256').update(raw)
  for (const file of [...named.specs.keys()].sort()) hash.update(`\0${file}\0${JSON.stringify(named.specs.get(file))}`)
  const errors = scrubbed(named.errors)
  hash.update(`\0${JSON.stringify(errors)}`)
  return { status: 'loaded', policies, hash: hash.digest('hex'), specs: named.specs, errors, skipped: scrubbed(named.skipped) }
}
