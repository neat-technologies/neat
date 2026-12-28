// Applying an accepted flow proposal to the two committed files (recon-flows.md section 5;
// mcp-tools.md, `recon_suite_propose`): the steps go into `.neat/qa.json` `steps`, and the refs
// into `.neat/recon.yml` `flows.add`. Pure text in, text out. recon.yml is edited as a YAML
// document, so the user's comments, key order and every other key survive.

import { createHash } from 'node:crypto'
import { type Document, isMap, isScalar, isSeq, parseYamlDocument } from '../safe-parse.js'
import type { FlowProposal, QaCase, QaStep } from '@neat.is/types'

export class SuitePatchError extends Error {}

/** The recon.yml document, or the file's own malformed error when it is invalid or nested too deeply. */
function reconDocument(text: string) {
  try {
    return parseYamlDocument(text, { uniqueKeys: true })
  } catch {
    throw new SuitePatchError('.neat/recon.yml is not valid YAML')
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** What the proposal was built against, recomputed from the files as they are now. */
export function suiteBasisOf(reconYml: string | null, qaJson: string | null): { qaSteps: number; reconFileHash: string } {
  let qaSteps = 0
  if (qaJson !== null) {
    let parsed: unknown
    try {
      parsed = JSON.parse(qaJson)
    } catch {
      throw new SuitePatchError('.neat/qa.json is not valid JSON')
    }
    const steps = (parsed as { steps?: unknown } | null)?.steps
    qaSteps = Array.isArray(steps) ? steps.length : 0
  }
  return { qaSteps, reconFileHash: sha256(reconYml ?? '') }
}

/** The steps and refs to apply: every proposed flow, or only the `refs` named, each of which must be proposed. */
export function selectPatch(proposal: FlowProposal, refs?: readonly string[]): { steps: QaStep[]; refs: string[] } {
  if (!refs || refs.length === 0) return { steps: [...proposal.patch.qa.steps], refs: [...proposal.patch.recon.flows.add] }
  const byRef = new Map(proposal.add.map((f) => [f.ref, f]))
  const unknown = refs.filter((r) => !byRef.has(r))
  if (unknown.length > 0) throw new SuitePatchError(`not in this proposal: ${unknown.join(', ')}`)
  const picked = [...new Set(refs)]
  return { steps: picked.flatMap((r) => byRef.get(r)!.qaSteps), refs: picked }
}

/**
 * Both files' new text. `null` means the file is absent. Steps are appended to qa.json's
 * `steps`; refs not already in recon.yml's `flows.add` are appended to it. `platforms` not
 * already listed are appended to `platforms`, and each of `block` is set to `block` under
 * `checks` (recon-suite.md section 9). `cases` are appended to qa.json's `cases`, which is left
 * untouched when none are given.
 */
export function patchSuiteFiles(input: {
  reconYml: string | null
  qaJson: string | null
  steps: readonly QaStep[]
  refs: readonly string[]
  platforms?: readonly string[]
  block?: readonly string[]
  cases?: readonly QaCase[]
}): {
  reconYml: string
  qaJson: string
} {
  let qa: Record<string, unknown> = {}
  if (input.qaJson !== null) {
    try {
      const parsed = JSON.parse(input.qaJson) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      qa = parsed as Record<string, unknown>
    } catch {
      throw new SuitePatchError('.neat/qa.json is not a JSON object')
    }
  }
  const existing = Array.isArray(qa.steps) ? (qa.steps as unknown[]) : []
  // A cases-only change leaves a file with no `steps` key without one.
  const next: Record<string, unknown> = input.steps.length === 0 && qa.steps === undefined && (input.cases?.length ?? 0) > 0 ? { ...qa } : { ...qa, steps: [...existing, ...input.steps] }
  if (input.cases && input.cases.length > 0) {
    if (qa.cases !== undefined && !Array.isArray(qa.cases)) throw new SuitePatchError('.neat/qa.json cases is not a list')
    next.cases = [...((qa.cases as unknown[] | undefined) ?? []), ...input.cases]
  }
  const qaJson = `${JSON.stringify(next, null, 2)}\n`

  const doc = reconDocument(input.reconYml ?? '')
  if (doc.errors.length > 0) throw new SuitePatchError('.neat/recon.yml is not valid YAML')
  if (doc.contents === null) doc.contents = doc.createNode({}) as unknown as typeof doc.contents
  if (!isMap(doc.contents)) throw new SuitePatchError('.neat/recon.yml is not a mapping')
  const current = doc.getIn(['flows', 'add'])
  const have = isSeq(current) ? current.items.map((i) => (isScalar(i) ? String(i.value) : String(i))) : []
  if (current !== undefined && !isSeq(current)) throw new SuitePatchError('.neat/recon.yml flows.add is not a list')
  const flows = doc.get('flows')
  if (flows !== undefined && !isMap(flows)) throw new SuitePatchError('.neat/recon.yml flows is not a mapping')
  for (const ref of input.refs) {
    if (have.includes(ref)) continue
    if (isSeq(doc.getIn(['flows', 'add']))) doc.addIn(['flows', 'add'], ref)
    else doc.setIn(['flows', 'add'], doc.createNode([ref]))
    have.push(ref)
  }
  appendAll(doc, 'platforms', input.platforms ?? [])
  if (input.block && input.block.length > 0) {
    const checks = doc.get('checks')
    if (checks !== undefined && !isMap(checks)) throw new SuitePatchError('.neat/recon.yml checks is not a mapping')
    for (const name of input.block) doc.setIn(['checks', name], 'block')
  }
  return { reconYml: doc.toString(), qaJson }
}

/** Append each value not already in the top-level list `key`, creating the list when absent. */
function appendAll(doc: Document, key: string, values: readonly string[]): void {
  if (values.length === 0) return
  const current = doc.get(key)
  if (current !== undefined && !isSeq(current)) throw new SuitePatchError(`.neat/recon.yml ${key} is not a list`)
  const have = isSeq(current) ? current.items.map((i) => (isScalar(i) ? String(i.value) : String(i))) : []
  for (const v of values) {
    if (have.includes(v)) continue
    if (isSeq(doc.get(key))) doc.addIn([key], v)
    else doc.set(key, doc.createNode([v]))
    have.push(v)
  }
}

// ── A person's own edit (recon-suite.md section 10, `recon_suite_configure`) ─────────

/** One key to set, or to remove when `value` is absent. `path` is a dotted key path. */
export interface ReconSuiteEdit {
  path: string
  value?: unknown
}

/**
 * The key paths an edit may name. `flows.add` is not one: a flow ref resolves only to the steps
 * committed with it, so accepting a flow goes through `recon_suite_propose`. `checks.<name>`
 * takes any condition name.
 */
const EDITABLE_PATHS = new Set([
  'budgets.minutes', 'budgets.fixAttempts', 'personas', 'platforms', 'flows.skip', 'flows.deny',
  'testData.accounts', 'testData.seeds', 'testData.database', 'testData.seed', 'testData.seedHook', 'autoMerge.classes',
])
const CHECK_PATH = /^checks\.[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/

/**
 * Apply `edits` to recon.yml as a YAML document, so comments, key order and every other key
 * survive. `null` (no file) starts from `starter`. The result must parse as a suite: a change
 * that would leave the file malformed is refused with the parser's reason (file, key path and
 * code, never a value), and nothing is returned for it.
 */
export function editReconSuiteText(
  reconYml: string | null,
  edits: readonly ReconSuiteEdit[],
  starter: string,
  parse: (text: string) => { ok: true } | { ok: false; reason: string },
): string {
  if (edits.length === 0) throw new SuitePatchError('no edits given')
  const doc = reconDocument(reconYml ?? starter)
  if (doc.errors.length > 0) throw new SuitePatchError('.neat/recon.yml is not valid YAML')
  if (doc.contents === null) doc.contents = doc.createNode({}) as unknown as typeof doc.contents
  if (!isMap(doc.contents)) throw new SuitePatchError('.neat/recon.yml is not a mapping')
  for (const edit of edits) {
    const isCheck = CHECK_PATH.test(edit.path)
    if (!EDITABLE_PATHS.has(edit.path) && !isCheck) {
      throw new SuitePatchError(
        edit.path === 'flows.add'
          ? 'flows.add is accepted through recon_suite_propose, which commits the flow\'s steps with it'
          : `${edit.path} is not a recon.yml key this tool edits`,
      )
    }
    // `checks.<name>` keeps the condition name whole, dots and all.
    const keys = isCheck ? ['checks', edit.path.slice('checks.'.length)] : edit.path.split('.')
    const parent = keys.length > 1 ? doc.getIn(keys.slice(0, -1)) : doc.contents
    if (parent !== undefined && parent !== null && !isMap(parent)) {
      throw new SuitePatchError(`.neat/recon.yml ${keys.slice(0, -1).join('.')} is not a mapping`)
    }
    if (edit.value === undefined) {
      if (doc.hasIn(keys)) doc.deleteIn(keys)
      // A mapping the removal emptied goes too, so `checks:` is never left with nothing under it.
      if (keys.length > 1) {
        const left = doc.getIn(keys.slice(0, -1))
        if (isMap(left) && left.items.length === 0) doc.deleteIn(keys.slice(0, -1))
      }
    } else {
      doc.setIn(keys, doc.createNode(edit.value))
    }
  }
  const text = doc.toString()
  const read = parse(text)
  if (!read.ok) throw new SuitePatchError(`that would make the file malformed (${read.reason})`)
  return text
}
