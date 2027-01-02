#!/usr/bin/env node
// Undo a broken release on npm: move `latest` back to the last good version and
// deprecate the broken one (publish-system.md, Undo through CI; #2699).
//
//   node scripts/npm-undo.mjs plan    checks everything and prints the commands
//   node scripts/npm-undo.mjs apply   checks again, then sends them
//
// Inputs come from the environment, never from a shell line: UNDO_BAD, UNDO_GOOD,
// UNDO_CONFIRM_BAD, UNDO_DRY_RUN, UNDO_DEPRECATE, UNDO_MESSAGE. `plan` also reads
// the `npm-undo` environment through GITHUB_TOKEN, because GitHub creates a missing
// environment with no protection the moment a job names it.
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** The lockstep packages, umbrella first, so a fresh `npm i neat.is` stops reaching the broken version first. */
export const UNDO_ORDER = ['neat.is', '@neat.is/claude-skill', '@neat.is/mcp', '@neat.is/core', '@neat.is/types', '@neat.is/otel-node']
/** Never moved: older cores take it through a caret range, and it has its own version line. */
export const NEVER_MOVED = ['@neat.is/instrumentation-registry']
export const UNDO_ENVIRONMENT = 'npm-undo'
const VERSION = /^\d+\.\d+\.\d+$/
const MESSAGE_MAX = 200

/** What is wrong with the inputs, or nothing. */
export function inputProblems({ bad, good, confirmBad, dryRun, ref, message }) {
  const out = []
  if (!VERSION.test(bad ?? '')) out.push(`bad must be a plain version like 0.14.6, not "${bad ?? ''}"`)
  if (!VERSION.test(good ?? '')) out.push(`good must be a plain version like 0.14.5, not "${good ?? ''}"`)
  if (bad && bad === good) out.push('bad and good are the same version')
  if (!dryRun && confirmBad !== bad) out.push('a real run needs the bad version typed again in confirm_bad')
  if (ref !== 'refs/heads/main') out.push(`run it from main, not ${ref ?? 'an unknown ref'}`)
  if (message !== undefined && message !== '' && (message.length > MESSAGE_MAX || /[\r\n]/.test(message))) {
    out.push(`message must be one line of at most ${MESSAGE_MAX} characters`)
  }
  return out
}

/** What is wrong with the `npm-undo` environment as GitHub describes it (null when it doesn't exist), or nothing. */
export function environmentProblems(environment) {
  if (!environment) return [`the environment ${UNDO_ENVIRONMENT} doesn't exist; create it with one required reviewer first (docs/runbook-publish.md)`]
  const rules = Array.isArray(environment.protection_rules) ? environment.protection_rules : []
  const reviewers = rules.filter((r) => r?.type === 'required_reviewers').flatMap((r) => (Array.isArray(r.reviewers) ? r.reviewers : []))
  if (reviewers.length === 0) return [`the environment ${UNDO_ENVIRONMENT} has no required reviewer; add Deniz or Kurt (docs/runbook-publish.md)`]
  return []
}

/**
 * What npm says against the undo, and which packages still need their `latest` moved.
 * `state` maps each package to `{ versions, latest }` as `npm view --json` gives them (null when npm has no such package).
 */
export function registryCheck(state, { bad, good }) {
  const problems = []
  const toMove = []
  for (const pkg of UNDO_ORDER) {
    const s = state[pkg]
    if (!s) {
      problems.push(`${pkg}: npm has no such package`)
      continue
    }
    const versions = Array.isArray(s.versions) ? s.versions : [s.versions]
    if (!versions.includes(bad)) problems.push(`${pkg}: ${bad} isn't on npm`)
    if (!versions.includes(good)) problems.push(`${pkg}: ${good} isn't on npm`)
    if (s.latest === bad) toMove.push(pkg)
    else if (s.latest !== good) problems.push(`${pkg}: latest is ${s.latest}, neither ${bad} nor ${good}; look before undoing`)
  }
  return { problems, toMove }
}

/** The npm commands an undo sends, in order, as argument lists. */
export function undoCommands({ bad, good, deprecate, message }, toMove) {
  const text = message || `${bad} does not work; use ${good} or a later version`
  const moves = toMove.map((pkg) => ['dist-tag', 'add', `${pkg}@${good}`, 'latest'])
  const deprecations = deprecate ? UNDO_ORDER.map((pkg) => ['deprecate', `${pkg}@${bad}`, text]) : []
  return [...moves, ...deprecations]
}

function inputsFromEnv(env = process.env) {
  return {
    bad: (env.UNDO_BAD ?? '').trim(),
    good: (env.UNDO_GOOD ?? '').trim(),
    confirmBad: (env.UNDO_CONFIRM_BAD ?? '').trim(),
    dryRun: env.UNDO_DRY_RUN !== 'false',
    deprecate: env.UNDO_DEPRECATE !== 'false',
    message: (env.UNDO_MESSAGE ?? '').trim(),
    ref: env.GITHUB_REF,
  }
}

function npmState() {
  const state = {}
  for (const pkg of UNDO_ORDER) {
    try {
      const out = JSON.parse(execFileSync('npm', ['view', pkg, 'versions', 'dist-tags', '--json'], { encoding: 'utf8' }))
      state[pkg] = { versions: out.versions, latest: out['dist-tags']?.latest }
    } catch {
      state[pkg] = null
    }
  }
  return state
}

async function readEnvironment(env = process.env) {
  const url = `${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}/environments/${UNDO_ENVIRONMENT}`
  const res = await fetch(url, { headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' } })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`reading the environment ${UNDO_ENVIRONMENT} answered ${res.status}`)
  return res.json()
}

const shown = (args) => `npm ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`

function say(lines) {
  const text = lines.join('\n')
  console.log(text)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`)
}

function stop(problems) {
  for (const p of problems) console.error(`::error::${p}`)
  process.exit(1)
}

async function main(mode) {
  if (mode !== 'plan' && mode !== 'apply') stop(['usage: npm-undo.mjs plan|apply'])
  const inputs = inputsFromEnv()
  const problems = inputProblems(inputs)
  if (mode === 'plan') problems.push(...environmentProblems(await readEnvironment()))
  if (problems.length > 0) stop(problems)
  const { problems: npmProblems, toMove } = registryCheck(npmState(), inputs)
  if (npmProblems.length > 0) stop(npmProblems)
  const commands = undoCommands(inputs, toMove)
  if (mode === 'plan') {
    say([
      `## npm undo: ${inputs.bad} back to ${inputs.good} (${inputs.dryRun ? 'dry run, nothing sent' : 'a real run follows, after approval'})`,
      '',
      ...commands.map((c) => `- \`${shown(c)}\``),
      '',
      `Not touched: ${NEVER_MOVED.join(', ')}, the container image and the GitHub Release.`,
    ])
    return
  }
  for (const c of commands) {
    console.log(shown(c))
    execFileSync('npm', c, { stdio: 'inherit' })
  }
  say(['## npm undo done', '', ...UNDO_ORDER.map((pkg) => `- ${pkg}: latest is ${npmState()[pkg]?.latest ?? 'unknown'}`)])
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv[2]).catch((err) => stop([err instanceof Error ? err.message : String(err)]))
}
