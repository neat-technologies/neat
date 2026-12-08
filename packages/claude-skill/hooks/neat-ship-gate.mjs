#!/usr/bin/env node
// NEAT ship gate: a Claude Code PreToolUse hook on Bash.
//
// When the agent is about to ship a change (`git push` or `gh pr merge`), this hook
// runs `neat gate --json` in the agent's working directory: the no-regression gate
// over this branch's fork point and the working tree.
//
//   PASS: a one-line note that the gate passed. The command runs.
//
//   NOT PASSED, OR THE GATE COULD NOT RUN (default, a nudge): a forceful note that
//     leads with the fail, lists every condition that is not passing, and tells the
//     agent plainly not to push or merge until `neat gate` passes. The command still
//     runs. Deniz ruled this default on 2026-11-29: a nudge, and a strong one.
//
//   BLOCK (opt-in): the same note, but the push or merge is denied. Turned on by
//     `neat skill --apply --block-ship` (a ~/.neat/hooks/ship-block-enabled flag) or
//     NEAT_SHIP_BLOCK=1, and forced off by NEAT_SHIP_BLOCK=0.
//
// Fail-closed: a gate that errors or can't be found reads as not passed. Never a pass.
// NEAT_SHIP_GATE=0 turns the hook off entirely.
//
// The `neat` it runs: NEAT_GATE_CLI (a path to the CLI script), else the one
// `neat skill --apply` recorded in ~/.neat/hooks/ship-gate.json, else `neat` on PATH.

import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

// A push or a merge anywhere in the command line, after a separator or at the start.
const SHIP = /(?:^|[;&|(]\s*|\s)(git\s+push|gh\s+pr\s+merge)(?=\s|$|[;&|)])/
const GATE_TIMEOUT_MS = 540_000
const BLOCK_HINT_ON = 'To have NEAT block push and merge until the gate passes, run `neat skill --apply --block-ship` or set NEAT_SHIP_BLOCK=1.'

function neatHome() {
  const o = process.env.NEAT_HOME
  return o && o.length > 0 ? path.resolve(o) : path.join(os.homedir(), '.neat')
}

function readStdin() {
  return new Promise((resolve) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      data += chunk
    })
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', () => resolve(data))
  })
}

function blockMode() {
  const env = process.env.NEAT_SHIP_BLOCK
  if (env === '1') return true
  if (env === '0') return false
  return existsSync(path.join(neatHome(), 'hooks', 'ship-block-enabled'))
}

// [command, args] that run the neat CLI.
function neatCommand() {
  const fromEnv = process.env.NEAT_GATE_CLI
  if (fromEnv) return [process.execPath, [fromEnv]]
  try {
    const recorded = JSON.parse(readFileSync(path.join(neatHome(), 'hooks', 'ship-gate.json'), 'utf8'))
    if (typeof recorded.cli === 'string' && existsSync(recorded.cli)) return [process.execPath, [recorded.cli]]
  } catch {
    // nothing recorded; fall through to PATH
  }
  return ['neat', []]
}

function emit(output) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...output } }))
  process.exit(0)
}

const raw = await readStdin()
let input = {}
try {
  input = JSON.parse(raw)
} catch {
  process.exit(0)
}
if (process.env.NEAT_SHIP_GATE === '0') process.exit(0)
if (input.tool_name !== 'Bash') process.exit(0)
const command = typeof input.tool_input?.command === 'string' ? input.tool_input.command : ''
const match = SHIP.exec(command)
if (!match) process.exit(0)
const verb = match[1].startsWith('gh') ? 'merge' : 'push'

const [cmd, args] = neatCommand()
const r = spawnSync(cmd, [...args, 'gate', '--json'], {
  cwd: typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd(),
  encoding: 'utf8',
  timeout: GATE_TIMEOUT_MS,
  env: process.env,
})

let run = null
if (r.status === 0 || r.status === 1) {
  try {
    run = JSON.parse(r.stdout)
  } catch {
    run = null
  }
}
const verdict = run && run.verdict && Array.isArray(run.verdict.conditions) ? run.verdict : null

if (r.status === 0 && verdict && verdict.passed === true) {
  emit({ additionalContext: `NEAT gate passed for this change (base ${String(run.baseSha ?? '').slice(0, 7)}). Clear to ${verb}.` })
}

const block = blockMode()
const lines = []
if (verdict) {
  const failing = verdict.conditions.filter((c) => c.status !== 'pass')
  lines.push(`NEAT GATE DID NOT PASS. Do not ${verb} this change.`)
  lines.push('')
  lines.push(`\`neat gate\` checked this change against ${run.baseSha ? String(run.baseSha).slice(0, 7) : 'its base'}, and these conditions are not passing:`)
  // The wire name stays `security`; the note says what it measures (ADR-291).
  const label = (name) => (name === 'security' ? 'security (dependency advisories only)' : name)
  for (const c of failing) lines.push(`  - ${label(c.name)}: ${c.status === 'unknown' ? 'not run' : c.status}. ${c.detail}`)
} else {
  const why = (r.error ? r.error.message : (r.stderr || '').split('\n').find((l) => l.trim())) || 'no verdict came back'
  lines.push(`NEAT GATE COULD NOT RUN, so this change has not passed. Do not ${verb} it.`)
  lines.push('')
  lines.push(`\`neat gate\` gave no verdict: ${why.trim()}`)
}
lines.push('')
lines.push(`Fix what is failing, then run \`neat gate\` and ${verb} only when it says passed. A change that has not passed the gate reaches users unverified, and nobody reviews it after you.`)
lines.push('')
if (block) {
  lines.push(`NEAT blocked this ${verb} because ship blocking is on. To go back to a nudge, run \`neat skill --apply\` without --block-ship, or set NEAT_SHIP_BLOCK=0.`)
  emit({ permissionDecision: 'deny', permissionDecisionReason: lines.join('\n') })
}
lines.push(`This is a nudge, so the command will still run. ${BLOCK_HINT_ON}`)
emit({ additionalContext: lines.join('\n') })
