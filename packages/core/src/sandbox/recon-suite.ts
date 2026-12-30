// The Recon suite file, `.neat/recon.yml` (docs/contracts/recon-suite.md, Recon D8): reading it
// quietly and strictly, and resolving the suite a run runs under from the default preset, the
// base checkout's file and the head checkout's file. Base governs; head can only tighten. The
// resolver owns the resolved suite's hash, and no other module hashes the suite.

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parseYamlDocument } from '../safe-parse.js'
import {
  RECON_YML_STARTER,
  ReconSuiteSchema,
  type ReconSuite,
  type ReconSuitePreset,
  type ResolvedReconSuite,
} from '@neat.is/types'
import { canonicalJson } from '../spec-diff.js'
import type { GateConditionProvider } from '../gate-providers.js'
import { gitRootOf } from '../formal/gate-providers.js'
import { leavesRepository, notReadText } from '../copy-links.js'
import { schemaReason } from './repo-json.js'
import { keepsNeatJson, neatJsonState, reconFromNeatJson } from './neat-json-read.js'

export const RECON_SUITE_PATH = path.join('.neat', 'recon.yml')
const LABEL = '.neat/recon.yml'

export type ReconSuiteRead =
  // `text`: the file as read ('' when absent), for a reader that hashes it (a flow proposal's basis).
  | { ok: true; suite: ReconSuite; present: boolean; text?: string }
  // `text` on a malformed file that was read, so its hash is still the file's.
  | { ok: false; reason: string; text?: string }


/**
 * Base's suite when the run may not take a relaxation from it (recon-suite.md section 5, neat#2477): every key but the ones that
 * only relax, a `warn` and an auto-merge class. A relaxation is taken only from a known base. `flows.deny` and
 * `flows.skip` stay, so nothing they leave out is sent, and `withholdUnnamedSkips` keeps them from earning a pass.
 */
export function suiteFromUnnamedBase(read: ReconSuiteRead): ReconSuiteRead {
  if (!read.ok) return read
  const { checks, autoMerge: _dropped, ...kept } = read.suite
  const block = Object.fromEntries(Object.entries(checks ?? {}).filter(([, level]) => level === 'block'))
  return { ...read, suite: { ...kept, ...(Object.keys(block).length > 0 ? { checks: block } : {}) } }
}

/**
 * The checks that read `flows.deny` and `flows.skip`, when those came from a base the run may not relax from: what they
 * leave out is never sent, and a pass becomes `unknown`, since it may rest on a relaxation. A fail stays a fail.
 */
export function withholdUnnamedSkips(providers: readonly GateConditionProvider[], base: ReconSuiteRead): GateConditionProvider[] {
  const listed = base.ok && (base.suite.flows?.deny?.length ?? 0) + (base.suite.flows?.skip?.length ?? 0) > 0
  if (!listed) return [...providers]
  return providers.map((p) => ({
    ...p,
    run: async (ctx) => {
      const out = await p.run(ctx)
      if (out.status !== 'pass') return out
      const { coverage: _coverage, judged: _judged, ...rest } = out
      return {
        ...rest,
        status: 'unknown',
        reason: 'sandbox-unavailable',
        detail: `${out.detail}; ${LABEL} leaves flows or routes out, and the run may not take a relaxation from its base, so this can't count as a pass`,
      }
    },
  }))
}

/** Whether the run may take a relaxation from base's files (`NEAT_GATE_SUITE_FROM`, recon-worker.md rule 5): unset or `base`. */
export function gateSuiteFromBase(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NEAT_GATE_SUITE_FROM === undefined || env.NEAT_GATE_SUITE_FROM === 'base'
}

/** Parse the file's text. Any parser error or warning, including an explicit tag, is malformed. */
export function parseReconSuite(text: string): ReconSuiteRead {
  let raw: unknown
  try {
    const doc = parseYamlDocument(text, { logLevel: 'silent', uniqueKeys: true })
    if (doc.errors.length > 0 || doc.warnings.length > 0) return { ok: false, reason: `${LABEL}: not valid YAML` }
    raw = doc.toJS()
  } catch {
    return { ok: false, reason: `${LABEL}: not valid YAML` }
  }
  const result = ReconSuiteSchema.safeParse(raw ?? {})
  if (!result.success) return { ok: false, reason: schemaReason(LABEL, result.error.issues[0]!) }
  return { ok: true, suite: result.data, present: true }
}

/** Read the suite from the root of the git working tree (or checkout) holding `dir`. */
export async function readReconSuite(dir: string): Promise<ReconSuiteRead> {
  let text: string
  const root = await gitRootOf(dir)
  // A valid neat.json holds the suite (ADR-333). Without one, or with a broken one, the old file.
  const settings = await neatJsonState(root)
  const fromNeatJson = settings.state === 'ok' ? reconFromNeatJson(settings.value) : undefined
  if (fromNeatJson !== undefined) return { ok: true, suite: fromNeatJson, present: true, text: '' }
  if (await leavesRepository(root, path.join(root, RECON_SUITE_PATH))) return { ok: false, reason: notReadText(LABEL) }
  try {
    text = await fs.readFile(path.join(root, RECON_SUITE_PATH), 'utf8')
  } catch (err) {
    // Only an absent file is the preset. One that is there and can't be read (a directory, no
    // permission) is malformed: unknown fails closed, so it must never read as missing.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, suite: {}, present: false, text: '' }
    return { ok: false, reason: `${LABEL}: could not be read` }
  }
  const parsed = parseReconSuite(text)
  return { ...parsed, text }
}

/**
 * Give a repository its starter suite file (recon-suite.md section 10), the preset written out with
 * every key commented: `neat init` calls it. Only at the root of a git working tree (or a directory
 * outside git), where Recon reads the file; a project inside a larger repository gets none. Never
 * overwrites: a file that is there, readable or not, is left alone. Returns the path written, or null.
 */
export async function ensureReconSuiteStarter(dir: string): Promise<string | null> {
  const root = await gitRootOf(dir)
  if (path.resolve(root) !== path.resolve(dir)) return null
  // A repository that keeps its settings in neat.json gets no recon.yml beside it (ADR-333).
  if (await keepsNeatJson(root)) return null
  const file = path.join(root, RECON_SUITE_PATH)
  await fs.mkdir(path.dirname(file), { recursive: true })
  try {
    await fs.writeFile(file, RECON_YML_STARTER, { encoding: 'utf8', flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null
    throw err
  }
  return file
}

export interface ResolveReconSuiteInput {
  preset: ReconSuitePreset
  base: ReconSuiteRead
  head: ReconSuiteRead
}

export interface ResolvedReconSuiteResult {
  suite: ResolvedReconSuite
  // sha256 of the resolved suite as canonical JSON (keys sorted, lists in resolved order).
  hash: string
  // A malformed side: its file loosens nothing, and the run's Recon conditions are unknown.
  malformed: { side: 'base' | 'head'; reason: string }[]
}

const union = (a: readonly string[], b: readonly string[] = []): string[] => [...new Set([...a, ...b])]

/**
 * The accepted flow refs (recon-suite.md section 5, `flows.add`): base's and head's together,
 * since a change can add a flow, which only adds steps to walk, and can't drop one until it
 * merges. A malformed side adds none. The one owner of the rule: the resolver and the gate's
 * steps check both read it.
 */
export function suiteFlowRefs(base: ReconSuiteRead, head: ReconSuiteRead): string[] {
  return union(base.ok ? (base.suite.flows?.add ?? []) : [], head.ok ? head.suite.flows?.add : [])
}

/**
 * The destructive-GET words a run adds to core's list (recon-suite.md section 5, `flows.deny`):
 * base's only. A deny word makes the routes check and the flow emitter skip a route, which
 * loosens the run, so a change can't add one for itself: its words apply once it merges (D8
 * ruling 3, "head adds, can't loosen"). A malformed base adds none. The one owner of the rule:
 * the resolver and the gate's routes check both read it.
 */
export function suiteDenyWords(base: ReconSuiteRead): string[] {
  return base.ok ? [...(base.suite.flows?.deny ?? [])] : []
}

/**
 * The sandbox's and Recon's conditions under the resolved suite's `checks` (recon-suite.md section
 * 3): one set to `warn` is non-required, so it is listed and never affects `passed`. The file can't
 * warn a built-in or a proof (it is malformed if it tries), and one a provider already leaves
 * non-required, such as `visual`, is its own to weigh.
 */
export function withSuiteChecks<P extends { name: string; required: boolean }>(providers: readonly P[], checks: ResolvedReconSuite['checks']): P[] {
  return providers.map((p) => (p.required && checks[p.name] === 'warn' ? { ...p, required: false } : p))
}

/**
 * Resolve the suite (recon-suite.md section 5). The file overrides the preset key by key; budgets
 * never rise above the preset's maxima; head can lower budgets, add personas, platforms and flows,
 * turn `warn` into `block`, and remove auto-merge classes. Nothing else from head applies until it
 * is merged. `testData` and `flows.deny` are read from base only.
 */
export function resolveReconSuite({ preset, base, head }: ResolveReconSuiteInput): ResolvedReconSuiteResult {
  const malformed: ResolvedReconSuiteResult['malformed'] = []
  if (!base.ok) malformed.push({ side: 'base', reason: base.reason })
  if (!head.ok) malformed.push({ side: 'head', reason: head.reason })
  const b: ReconSuite = base.ok ? base.suite : {}
  const h: ReconSuite = head.ok ? head.suite : {}

  const lower = (max: number, ...values: (number | undefined)[]): number =>
    values.reduce<number>((acc, v) => (v === undefined ? acc : Math.min(acc, v)), max)

  const checks: Record<string, 'block' | 'warn'> = { ...(b.checks ?? {}) }
  for (const [name, level] of Object.entries(h.checks ?? {})) if (level === 'block') checks[name] = 'block'

  const baseClasses = b.autoMerge?.classes ?? []
  const classes = h.autoMerge ? baseClasses.filter((c) => h.autoMerge!.classes.includes(c)) : baseClasses

  const suite: ResolvedReconSuite = {
    budgets: {
      minutes: lower(preset.budgets.minutes, b.budgets?.minutes, h.budgets?.minutes),
      fixAttempts: lower(preset.budgets.fixAttempts, b.budgets?.fixAttempts, h.budgets?.fixAttempts),
    },
    personas: union(b.personas ?? preset.personas, h.personas),
    platforms: union(b.platforms ?? preset.platforms, h.platforms),
    flows: {
      add: suiteFlowRefs(base, head),
      skip: [...(b.flows?.skip ?? [])],
      deny: suiteDenyWords(base),
    },
    checks,
    testData: {
      accounts: [...(b.testData?.accounts ?? [])],
      seeds: [...(b.testData?.seeds ?? [])],
      ...(b.testData?.database ? { database: b.testData.database } : {}),
      ...(b.testData?.seed ? { seed: b.testData.seed } : {}),
    },
    autoMerge: { classes },
  }
  const hash = createHash('sha256').update(canonicalJson(suite)).digest('hex')
  return { suite, hash, malformed }
}
