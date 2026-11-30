import { promises as fs } from 'node:fs'
import path from 'node:path'
import { extractFromDirectory } from './extract.js'
import { makeGraph, type NeatGraph } from './graph.js'
import { loadPolicyFile } from './policy.js'
import { checkLean, ensureLean, LeanUnavailableError } from './formal/lean.js'
import {
  PROOF_SCOPE,
  parseConditions,
  proveNoNewPolicyViolation,
  proveNoPath,
  proveStatedConditions,
  type ProofResult,
} from './formal/proofs.js'

// The hidden `neat prove` verb (ADR-281). Each subcommand prints one JSON result on
// stdout. Exit 0 means proven over NEAT's graph, 1 means refuted or unproven (fail
// closed), 2 means the usage was wrong. Kept out of usage() and cli-surface.md, like
// `gate`; the gate reaches the same proofs through its condition providers.

const USAGE = `usage:
  neat prove gate
  neat prove no-path --dir <checkout> --from <node-id> --to <node-id> [--edge-types CALLS,IMPORTS]
  neat prove policies --base <dir> --head <dir> [--policy <policy.json>]
  neat prove conditions --base <dir> --head <dir> --conditions <file.json> [--proof <file.json>] [--policy <policy.json>]
`

function parseFlags(argv: string[], allowed: string[]): Map<string, string> | null {
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!
    const value = argv[i + 1]
    if (!allowed.includes(flag) || !value || value.startsWith('--') || flags.has(flag)) return null
    flags.set(flag, value)
  }
  return flags
}

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug }
  console.log = console.warn = console.error = console.info = console.debug = () => undefined
  try {
    return await fn()
  } finally {
    Object.assign(console, saved)
  }
}

async function graphOf(dir: string): Promise<NeatGraph> {
  if (!(await fs.stat(dir)).isDirectory()) throw new Error(`${dir} is not a directory`)
  const g = makeGraph()
  await quietly(() => extractFromDirectory(g, dir, { source: 'prove', announce: false }))
  return g
}

function print(result: unknown, ok: boolean): number {
  console.log(JSON.stringify(result, null, 2))
  return ok ? 0 : 1
}

/** `neat prove gate`: build the proof library and print what each gate theorem rests on. */
async function proveGate(): Promise<number> {
  const theorems = [
    'NeatProofs.Gate.passed_implies_required_ran',
    'NeatProofs.Gate.passed_implies_no_required_nonpass',
    'NeatProofs.Gate.failed_or_missing_blocks',
    'NeatProofs.Gate.verdict_ignores_nonrequired',
  ]
  let env
  try {
    env = await ensureLean()
  } catch (err) {
    const detail = err instanceof LeanUnavailableError ? err.message : 'Lean could not be prepared'
    return print({ property: 'gate-verdict', status: 'unproven', claim: 'unproven: the gate verdict model', detail }, false)
  }
  const check = await checkLean(env, `import NeatProofs\n${theorems.map((t) => `#print axioms ${t}`).join('\n')}\n`)
  const ok = check.ok && theorems.every((t) => check.output.includes(`'${t}' depends on axioms`))
  return print(
    {
      property: 'gate-verdict',
      status: ok ? 'proven' : 'unproven',
      claim: ok
        ? "proven over NEAT's model of the gate verdict: it passes only when every required condition ran and passed"
        : 'unproven: the gate verdict model',
      detail: check.output.trim(),
      conformance: 'packages/core/test/formal-gate-conformance.test.ts checks buildGateVerdict against this model',
    },
    ok,
  )
}

export async function runProveCommand(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv
  try {
    switch (sub) {
      case 'gate':
        if (rest.length > 0) break
        return await proveGate()
      case 'no-path': {
        const f = parseFlags(rest, ['--dir', '--from', '--to', '--edge-types'])
        if (!f || !f.has('--dir') || !f.has('--from') || !f.has('--to')) break
        const graph = await graphOf(path.resolve(f.get('--dir')!))
        const edgeTypes = f.get('--edge-types')?.split(',').map((s) => s.trim()).filter(Boolean)
        const r = await proveNoPath({ graph, from: f.get('--from')!, to: f.get('--to')!, ...(edgeTypes ? { edgeTypes } : {}) })
        return print(r, r.status === 'proven')
      }
      case 'policies': {
        const f = parseFlags(rest, ['--base', '--head', '--policy'])
        if (!f || !f.has('--base') || !f.has('--head')) break
        const head = path.resolve(f.get('--head')!)
        const policies = await loadPolicyFile(path.resolve(f.get('--policy') ?? path.join(head, 'policy.json')))
        const r = await proveNoNewPolicyViolation({ base: await graphOf(path.resolve(f.get('--base')!)), head: await graphOf(head), policies })
        return print(r, r.status === 'proven')
      }
      case 'conditions': {
        const f = parseFlags(rest, ['--base', '--head', '--conditions', '--proof', '--policy'])
        if (!f || !f.has('--base') || !f.has('--head') || !f.has('--conditions')) break
        const conditions = parseConditions(JSON.parse(await fs.readFile(path.resolve(f.get('--conditions')!), 'utf8')))
        let agentProofs: Record<number, string> | undefined
        if (f.has('--proof')) {
          const raw = JSON.parse(await fs.readFile(path.resolve(f.get('--proof')!), 'utf8')) as unknown
          if (!raw || typeof raw !== 'object' || Object.values(raw).some((v) => typeof v !== 'string')) {
            throw new Error('--proof must be a JSON object of condition index to Lean proof term')
          }
          agentProofs = Object.fromEntries(Object.entries(raw as Record<string, string>).map(([k, v]) => [Number(k), v]))
        }
        const headDir = path.resolve(f.get('--head')!)
        const base = await graphOf(path.resolve(f.get('--base')!))
        const head = await graphOf(headDir)
        const policies = await loadPolicyFile(path.resolve(f.get('--policy') ?? path.join(headDir, 'policy.json')))
        const r = await compareWithPolicies(
          await proveStatedConditions({ base, head, conditions, ...(agentProofs ? { agentProofs } : {}) }),
          policies.length > 0 ? await proveNoNewPolicyViolation({ base, head, policies }) : null,
        )
        return print(r, r.passed)
      }
    }
  } catch (err) {
    process.stderr.write(`neat prove: ${err instanceof Error ? err.message : String(err)}\n`)
    return 2
  }
  process.stderr.write(USAGE)
  return 2
}

/**
 * "Agent states, diff sandboxed, formal proof, compared vs heuristics in policies"
 * (Deniz, 2026-11-29). The stated conditions are proven over the head graph, then
 * set beside what the repo's policies say about the same change. The change passes
 * only when both agree it's clean.
 */
async function compareWithPolicies(stated: ProofResult, policies: ProofResult | null) {
  const policiesClean = policies === null || policies.status === 'proven'
  return {
    passed: stated.status === 'proven' && policiesClean,
    scope: PROOF_SCOPE,
    stated,
    policies,
    agreement:
      stated.status === 'proven' && !policiesClean
        ? 'the stated conditions hold but the repo policies flag this change'
        : stated.status !== 'proven' && policiesClean
          ? 'the repo policies pass but a stated condition is not proven'
          : 'consistent',
  }
}
