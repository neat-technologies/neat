// `neat.json` (ADR-333): one settings file at the repository root, in place of `.neat/qa.json`,
// `.neat/recon.yml`, `.neat/stubs.json` and `policy.json`. Each key keeps the shape and limits of the
// file it came from. Recorded traffic, stated conditions and saved journeys are not in it: NEAT stores
// them. Every key is optional, and an unknown key is rejected at every level. A reader goes through
// parseNeatJson, which leaves an unknown top-level key out and names it, so one doesn't turn the file off.

import { z } from 'zod'
import { QaConfigSchema, STUB_FIXTURES_LIMIT, StubFixtureSchema, stubFixtureKey } from './sandbox.js'
import { ReconFlowRefSchema, ReconNameSchema, ReconSuiteSchema } from './recon.js'
import {
  BlastRadiusRuleSchema,
  CompatibilityRuleSchema,
  ConditionRuleSchema,
  FieldGuardRuleSchema,
  OpenApiRuleSchema,
  OwnershipRuleSchema,
  PolicyRuleTypeSchema,
  PolicySchema,
  ProvenanceRuleSchema,
  StructuralRuleSchema,
} from './policy.js'

export const NEAT_JSON_PATH = 'neat.json'

/**
 * A journey reference: `journey:<12 hex>` for a journey NEAT saved, or what `.neat/recon.yml` already
 * accepts (`flow:<12 hex>` for a mined flow, `step:<name>` for an entry in `steps`).
 */
export const NeatJourneyRefSchema = z.union([z.string().regex(/^journey:[0-9a-f]{12}$/), ReconFlowRefSchema])

const qa = QaConfigSchema.shape

// policy.json's shapes strip a key they don't name. neat.json's are strict, as every other part is, so a
// misspelled key inside a policy or a rule is an error rather than a setting that silently does nothing.
// policy.json's own reader is unchanged.
export const NeatPolicyRuleSchema = z.discriminatedUnion('type', [
  StructuralRuleSchema.strict(),
  CompatibilityRuleSchema.strict(),
  ProvenanceRuleSchema.strict(),
  OwnershipRuleSchema.strict(),
  BlastRadiusRuleSchema.strict(),
  FieldGuardRuleSchema.strict(),
  OpenApiRuleSchema.strict(),
  ConditionRuleSchema.strict(),
])
export const NeatPolicySchema = PolicySchema.extend({ rule: NeatPolicyRuleSchema }).strict()

export const NeatJsonSchema = z
  .object({
    $schema: z.string().url().optional(),
    version: z.literal(1).optional(),
    app: qa.app,
    routes: qa.routes,
    steps: qa.steps,
    cases: qa.cases,
    stubs: z
      .array(StubFixtureSchema)
      .max(STUB_FIXTURES_LIMIT)
      .superRefine((fixtures, ctx) => {
        const seen = new Set<string>()
        fixtures.forEach((f, i) => {
          const key = stubFixtureKey(f)
          if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i], message: `two fixtures for ${key}` })
          seen.add(key)
        })
      })
      .optional(),
    journeys: z
      .object({
        add: z.array(NeatJourneyRefSchema).optional(),
        skip: z.array(NeatJourneyRefSchema).optional(),
        deny: z.array(ReconNameSchema).optional(),
      })
      .strict()
      .optional(),
    recon: ReconSuiteSchema.omit({ version: true, flows: true }).optional(),
    policies: z
      .array(NeatPolicySchema)
      .superRefine((policies, ctx) => {
        const seen = new Set<string>()
        policies.forEach((p, i) => {
          if (seen.has(p.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, 'id'], message: 'duplicate policy id' })
          seen.add(p.id)
        })
      })
      .optional(),
    behaviour: z
      .object({
        // Pull requests NEAT reports on before it blocks (the Training Phase). Default 10.
        training: z.object({ pullRequests: z.number().int().min(0).max(1000).optional() }).strict().optional(),
        // A flaky test: retry, and open a pull request that fixes it (`fix-pr`, the default), or say so only (`note`).
        flaky: z.enum(['fix-pr', 'note']).optional(),
        // Where Sniper's fixes go. Only `branch`, the pull request's own branch, is decided.
        sniperFixes: z.enum(['branch']).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export type NeatJson = z.infer<typeof NeatJsonSchema>

export type NeatJsonRead = { ok: true; value: NeatJson; unknownKeys: string[] } | { ok: false; reason: string }

const KNOWN_KEYS: ReadonlySet<string> = new Set(Object.keys(NeatJsonSchema.shape))

/** Whether a key may be repeated in a run's text: only a plain name, since a run's text can be public. */
export const isPlainKey = (key: string): boolean => /^[A-Za-z_$][\w$-]{0,39}$/.test(key)
const sayKey = (key: string): string => (isPlainKey(key) ? `"${key}"` : 'one whose name is not plain text')

// A top-level key that isn't `policies` and seems meant to be: leaving it out would switch the rules off.
const meantAsPolicies = (key: string, value: unknown): boolean => {
  const name = key.toLowerCase()
  return name.startsWith('poli') || lettersApart(name, 'policies') <= 2 || lettersApart(name, 'policy') <= 2 || holdsPolicy(value)
}

const RULE_TYPES: ReadonlySet<unknown> = new Set(PolicyRuleTypeSchema.options)

// A policy (it has a `rule`) or a bare rule (a policy rule's `type`), in a list, in a map, or in a whole policy.json put
// under one key. Three levels reach each of those; the walk goes no deeper.
function holdsPolicy(value: unknown, levels = 3): boolean {
  if (typeof value !== 'object' || value === null) return false
  if (!Array.isArray(value) && ('rule' in value || RULE_TYPES.has((value as { type?: unknown }).type))) return true
  return levels > 0 && Object.values(value).some((v) => holdsPolicy(v, levels - 1))
}

/** How many letters have to be added, dropped or changed to turn `a` into `b`. A long name is far from both, unmeasured. */
function lettersApart(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return Infinity
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)))
    row = next
  }
  return row[b.length]!
}

/** The first top-level key written twice in `text`, which is valid JSON. JSON.parse keeps the last one and says nothing. */
function repeatedTopLevelKey(text: string): string | undefined {
  const seen = new Set<string>()
  let depth = 0
  for (const m of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?|[[\]{}]/g)) {
    const token = m[0]
    if (token === '{' || token === '[') depth++
    else if (token === '}' || token === ']') depth--
    else if (depth === 1 && m[1] !== undefined) {
      // Parsed, so a key written with an escape is the same key.
      const key = JSON.parse(token.slice(0, token.length - m[1].length)) as string
      if (seen.has(key)) return key
      seen.add(key)
    }
  }
  return undefined
}

/** `neat.json` from its text: readNeatJson's answer, and broken when it isn't JSON or writes a top-level key twice. */
export function parseNeatJson(text: string): NeatJsonRead {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, reason: `${NEAT_JSON_PATH} is not valid JSON` }
  }
  const repeated = repeatedTopLevelKey(text)
  if (repeated !== undefined) return { ok: false, reason: `${NEAT_JSON_PATH}: a top-level key is written twice: ${sayKey(repeated)}` }
  return readNeatJson(raw)
}

/**
 * A parsed `neat.json`. A top-level key NEAT doesn't know (a newer setting, a misspelling) is left out and named in
 * `unknownKeys`; the rest still counts. One that seems to hold the policies makes the file broken instead. A reason
 * names the top-level part and the kind of problem only: deeper keys can be the repo's own, and values never appear.
 */
export function readNeatJson(raw: unknown): NeatJsonRead {
  let known = raw
  let unknownKeys: string[] = []
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const unknown = Object.entries(raw).filter(([key]) => !KNOWN_KEYS.has(key))
    const policies = unknown.find(([key, value]) => meantAsPolicies(key, value))
    if (policies) return { ok: false, reason: `${NEAT_JSON_PATH}: unknown key ${sayKey(policies[0])}, which looks like "policies"` }
    unknownKeys = unknown.map(([key]) => sayKey(key))
    known = Object.fromEntries(Object.entries(raw).filter(([key]) => KNOWN_KEYS.has(key)))
  }
  const parsed = NeatJsonSchema.safeParse(known)
  if (parsed.success) return { ok: true, value: parsed.data, unknownKeys }
  const issue = parsed.error.issues[0]!
  const part = typeof issue.path[0] === 'string' ? issue.path[0] : '(top level)'
  return { ok: false, reason: `${NEAT_JSON_PATH}: ${part}: ${issue.code === 'unrecognized_keys' ? 'unknown key' : issue.code}` }
}

/** What is said about the keys readNeatJson left out, or undefined when there are none. */
export function unknownKeysNote(unknownKeys: readonly string[]): string | undefined {
  if (unknownKeys.length === 0) return undefined
  const more = unknownKeys.length > 5 ? ` and ${unknownKeys.length - 5} more` : ''
  return `${NEAT_JSON_PATH} has ${unknownKeys.length === 1 ? 'a key' : 'keys'} this version of NEAT doesn't know, left out: ${unknownKeys.slice(0, 5).join(', ')}${more}`
}
