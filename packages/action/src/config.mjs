// The action's inputs, read once from the environment GitHub Actions sets.
// Functions that tests drive with a changing env (the host URL and token) also
// re-read process.env at call time; see host.mjs.

import { mapTestsResult } from './gate.mjs'

const env = process.env

export const TOKEN = env.INPUT_GITHUB_TOKEN || env.GITHUB_TOKEN || ''
export const ENGINE = env.INPUT_ENGINE || 'neat.is'
export const SCAN_SUBPATH = env.INPUT_SCAN_PATH || ''
export const NEAT_API_URL = env.INPUT_NEAT_API_URL || ''
export const NEAT_API_TOKEN = env.INPUT_NEAT_API_TOKEN || ''
export const TONE = env.INPUT_TONE === 'professional' ? 'professional' : 'loud'
export const SNIPER_DISPATCH_URL = env.INPUT_SNIPER_DISPATCH_URL || ''
export const GRAPH_DIFF_URL = env.INPUT_GRAPH_DIFF_URL || ''
export const WORKSPACE = env.GITHUB_WORKSPACE || process.cwd()
export const SECURITY = env.INPUT_SECURITY === 'off' ? 'off' : 'on'
export const SECURITY_GATE = env.INPUT_SECURITY_GATE === 'fail' ? 'fail' : 'report'

// The pre-merge no-regression gate (ADR-277). Off by default; `report` runs it and
// comments the four conditions without blocking; `fail` also fails the check when
// the verdict does not pass. The ceiling and the test outcome feed the gate verb.
export const NO_REGRESSION_GATE =
  env.INPUT_NO_REGRESSION_GATE === 'fail' ? 'fail' : env.INPUT_NO_REGRESSION_GATE === 'report' ? 'report' : 'off'
// The blast-radius limits the repo set, or undefined (ADR-325). Unset, the gate measures against its
// default and going over it only warns; a limit set here blocks.
export const ceilingInput = (raw) => (Number(raw) >= 1 ? Math.floor(Number(raw)) : undefined)
export const GATE_MAX_FILES = ceilingInput(env.INPUT_GATE_MAX_FILES)
export const GATE_MAX_SERVICES = ceilingInput(env.INPUT_GATE_MAX_SERVICES)
export const GATE_TESTS_RAW = env.INPUT_GATE_TESTS || ''
export const GATE_TESTS = mapTestsResult(GATE_TESTS_RAW)
// Merge on pass (Deniz 2026-11-29). Off by default; `auto` turns on GitHub auto-merge
// for the PR when the gate verdict passed, and turns it off when it did not.
export const MERGE_ON_PASS = env.INPUT_MERGE_ON_PASS === 'auto' ? 'auto' : 'off'

/** The connected NEAT host, read at call time so tests can set it after import. */
export function apiUrl() {
  return process.env.INPUT_NEAT_API_URL || NEAT_API_URL
}
