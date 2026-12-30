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
// RECON MODE (opt-in, neat#1991): turned on by `neat hooks --apply --recon` (a
//   ~/.neat/hooks/ship-recon-enabled flag) or NEAT_SHIP_RECON=1, forced off by NEAT_SHIP_RECON=0.
//   The hook then judges the ship by this change's Recon verdict, through
//   `neat recon-hook <push|merge> --command <cmd>`: a pass on exactly this commit and working
//   tree lets it through; otherwise it says why, and starts a run when the change has none. It
//   never runs Docker itself, since a run can take 30 minutes and the hook has 600 seconds.
//   On a hosted-bound project the helper asks hosted and starts nothing. Only a hosted run on
//   exactly this commit that didn't pass gets the not-passed note; every other answer, an error
//   reading hosted included, lets the command run with a note, and `neat gate` is not run.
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
// Recon mode asks the daemon a few bounded questions; it never waits out a run.
const RECON_TIMEOUT_MS = 60_000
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

function reconMode() {
  const env = process.env.NEAT_SHIP_RECON
  if (env === '1') return true
  if (env === '0') return false
  return existsSync(path.join(neatHome(), 'hooks', 'ship-recon-enabled'))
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
const hookCwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd()

// What a hosted-bound project gets in every case but a run on exactly this subject that didn't
// pass (cli-surface.md, the ship gate's hosted project; Jed on #2294): the command runs, with a note.
function hostedNote(d, scope) {
  const run = d.runId ? `, run ${d.runId}` : ''
  const judged = `The ${verb} goes ahead: the pull request's Recon check will judge it.`
  if (d.decision === 'passed') return `NEAT Recon passed on hosted for exactly this commit${scope}${run}. Clear to ${verb}.`
  if (d.decision === 'in-flight') return `NEAT Recon is still running on hosted for this commit${scope}${run}. ${judged}`
  if (d.decision === 'none') return `Hosted NEAT Recon has no verdict for this commit yet${scope}. ${judged}`
  if (d.decision === 'not-on-hosted') {
    return d.why === 'dirty'
      ? `Hosted NEAT Recon hasn't seen this change: the working tree has changes that are not committed, and hosted Recon judges only a commit you have pushed. Commit and push first; the pull request's Recon check judges what you push. The ${verb} goes ahead.`
      : `Hosted NEAT Recon hasn't seen this commit: it isn't on the remote yet, and hosted Recon judges only a commit you have pushed, so push first. ${judged}`
  }
  const why = typeof d.why === 'string' && d.why.trim() ? d.why.trim() : 'no answer came back'
  return `NEAT couldn't read hosted Recon's verdict for this change: ${why}. This is not a verdict, so the ${verb} goes ahead, and the pull request's Recon check still judges it.`
}

if (reconMode()) {
  // Fixed arguments, no shell: the command text is handed over as one argument.
  const rr = spawnSync(cmd, [...args, 'recon-hook', verb, '--command', command], {
    cwd: hookCwd,
    encoding: 'utf8',
    timeout: RECON_TIMEOUT_MS,
    env: process.env,
  })
  let d = null
  try {
    d = rr.status === 0 ? JSON.parse(rr.stdout) : null
  } catch {
    d = null
  }
  const scope = d && d.scope ? ` (scope ${d.scope})` : ''
  const hosted = !!d && d.where === 'hosted'
  // A hosted-bound project: never the local gate in its place, and never a deny NEAT's side caused.
  if (hosted && d.decision !== 'not-passed') emit({ additionalContext: hostedNote(d, scope) })
  if (d && d.decision === 'passed') {
    emit({ additionalContext: `NEAT Recon passed for exactly this change${scope}${d.runId ? `, run ${d.runId}` : ''}. Clear to ${verb}.` })
  }
  const out = []
  if (d && d.decision === 'in-flight') {
    out.push(`NEAT RECON IS STILL RUNNING. Do not ${verb} this change yet.`)
    out.push('')
    out.push(`Recon is checking this change${scope}${d.runId ? `, run ${d.runId}` : ''}. Wait for it: call recon_status until it says passed, then ${verb}.`)
  } else if (d && d.decision === 'not-passed') {
    out.push(`NEAT RECON HAS NOT PASSED for this change. Do not ${verb} this change.`)
    out.push('')
    const view = d.view
    out.push(
      hosted
        ? `Hosted Recon's verdict for exactly this commit is ${d.verdict}${view && view.reason ? ` (${view.reason})` : ''}${scope}${d.runId ? `, run ${d.runId}` : ''}.`
        : `Recon's verdict for exactly this commit and working tree is ${d.verdict}${scope}${d.runId ? `, run ${d.runId}` : ''}.`,
    )
    if (view && Array.isArray(view.conditions)) {
      for (const c of view.conditions.filter((c) => c.status !== 'pass')) {
        out.push(`  - ${c.name}: ${c.status === 'unknown' ? 'not run' : c.status}${c.reason ? ` (${c.reason})` : ''}`)
      }
    }
    if (view && Array.isArray(view.directives) && view.directives.length > 0) {
      out.push("For the user to fix on the repo's side:")
      for (const dir of view.directives) out.push(`  - [${dir.code}] ${dir.nodes.join(', ')}${dir.locus ? ` (${dir.locus.file})` : ''}`)
    }
    out.push('')
    out.push(
      hosted
        ? `Fix what's failing, then commit and push the fix: the pull request's Recon check judges the new commit. No run was started: this commit already has its verdict.`
        : `Fix what's failing, then call recon_run for the new change and ${verb} only once recon_status says passed. No run was started: this change already has its verdict.`,
    )
  } else if (d && (d.decision === 'started' || d.decision === 'busy')) {
    out.push(`NEAT RECON HAS NOT PASSED for this change. Do not ${verb} this change.`)
    out.push('')
    out.push(
      d.decision === 'started'
        ? `This change had no Recon run, so one has started${scope}${d.view && d.view.runId ? `: run ${d.view.runId}` : ''}. Call recon_status until it finishes, and ${verb} only once it says passed.`
        : `Another Recon run is in flight for a different state of this checkout, so none was started for this one. Wait for it, then call recon_run, and ${verb} only once recon_status says passed.`,
    )
  } else {
    const why = (d && d.why) || (rr.error ? rr.error.message : (rr.stderr || '').split('\n').find((l) => l.trim())) || 'no answer came back'
    out.push(`NEAT RECON COULD NOT RUN, so this change has not passed. Do not ${verb} it.`)
    out.push('')
    out.push(`The Recon check gave no verdict: ${String(why).trim()}`)
  }
  out.push('')
  if (blockMode()) {
    out.push(`NEAT blocked this ${verb} because ship blocking is on. To go back to a nudge, run \`neat skill --apply\` without --block-ship, or set NEAT_SHIP_BLOCK=0.`)
    emit({ permissionDecision: 'deny', permissionDecisionReason: out.join('\n') })
  }
  out.push(`This is a nudge, so the command will still run. ${BLOCK_HINT_ON} To judge by \`neat gate\` instead of Recon, run \`neat hooks --apply --no-recon\`.`)
  emit({ additionalContext: out.join('\n') })
}

const r = spawnSync(cmd, [...args, 'gate', '--json'], {
  cwd: hookCwd,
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
