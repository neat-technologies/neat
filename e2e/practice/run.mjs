#!/usr/bin/env node
// Is this build of NEAT fit to release? Runs a packed build on a practice app: it must pass a good
// change and catch the broken ones. What each change really does is settled first, without NEAT.
//
//   node e2e/practice/run.mjs --packages <dir of .tgz> [--app toolshed] [--step all|truth|good|broken|removed|production] [--out <dir>]
//
// Exit 0 only when every step asked for is PASS. FAIL is NEAT being wrong (or the app not doing what
// practice.json says), NOT PROVEN is NEAT not having answered. Neither lets a release out.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { judge, judgeProduction, outcome } from './judge.mjs'

const HERE = import.meta.dirname
const CHANGES = ['good', 'broken', 'removed']
const STEPS = ['truth', ...CHANGES]
// Asked for by name only, so never part of a release: the comparison with production is switched off (neat#2626).
const EXTRA = ['production']
const { values: args } = parseArgs({
  options: { packages: { type: 'string' }, app: { type: 'string', default: 'toolshed' }, step: { type: 'string', default: 'all' }, out: { type: 'string' } },
})
const steps = args.step === 'all' ? STEPS : [args.step]
const appDir = path.join(HERE, args.app)
if (!steps.every((s) => [...STEPS, ...EXTRA].includes(s)) || !existsSync(path.join(appDir, 'practice.json'))) fail(`unknown step or app: --step ${args.step} --app ${args.app}`)
const spec = JSON.parse(readFileSync(path.join(appDir, 'practice.json'), 'utf8'))
const OUT = path.resolve(args.out ?? mkdtempSync(path.join(os.tmpdir(), 'neat-practice-')))
mkdirSync(OUT, { recursive: true })

function fail(message) {
  console.error(message)
  process.exit(2)
}

const MINUTE = 60_000
function sh(cmd, argv, { log, timeout = 10 * MINUTE, ...options } = {}) {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 1 << 28, timeout, stdio: ['ignore', 'pipe', 'pipe'], ...options })
  if (log) writeFileSync(path.join(OUT, log), `$ ${cmd} ${argv.join(' ')}\nexit ${r.status}\n${r.stdout}\n${r.stderr}`)
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}
const git = (dir, ...argv) => {
  const r = sh('git', ['-C', dir, '-c', 'user.name=practice', '-c', 'user.email=practice@example.invalid', '-c', 'commit.gpgsign=false', ...argv])
  if (r.code !== 0) throw new Error(`git ${argv[0]}: ${r.stderr}`)
}

/** A repository of the app on `main`, with a branch for the change when one is named. */
function checkout(change) {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), `neat-practice-${change}-`)), args.app)
  cpSync(path.join(appDir, 'app'), dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'The app')
  if (change !== 'base') {
    git(dir, 'switch', '-qc', 'change')
    git(dir, 'apply', path.join(appDir, `${change}.patch`))
    git(dir, 'commit', '-qam', `The ${change} change`)
  }
  return dir
}

// ---- What each change really does: the app run here, and its database asked. NEAT isn't involved.

async function truth() {
  const url = process.env.PRACTICE_DATABASE_URL
  // The database is emptied before each run, so it has to be one made for this.
  if (!url || new URL(url).pathname !== '/practice') fail('truth needs PRACTICE_DATABASE_URL, a Postgres database named "practice" that it may empty')
  const psql = (input) => sh('psql', ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-d', url, '-f', '-'], { input, stdio: ['pipe', 'pipe', 'pipe'] })
  const checks = []
  const check = (name, ok, seen) => void checks.push({ name, ok, seen: String(seen) })
  const { still, send, ask } = spec.truth

  for (const side of ['base', ...CHANGES]) {
    const want = spec.truth[side]
    const dir = checkout(side)
    const env = { ...process.env, CI: '1', NEXT_TELEMETRY_DISABLED: '1', DATABASE_URL: url, PORT: String(spec.port) }
    const built = ['install --frozen-lockfile', 'build', 'test'].every((c) => sh('pnpm', c.split(' '), { cwd: dir, env, log: `truth-${side}-${c.split(' ')[0]}.txt` }).code === 0)
    check(`${side}: installs, builds and passes its own tests`, built, '')
    const seeded = psql(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;\n${readFileSync(path.join(dir, spec.seed), 'utf8')}`)
    check(`${side}: the database is filled`, seeded.code === 0, seeded.stderr.trim())
    if (!built || seeded.code !== 0) continue

    // Its own process group, so the whole app stops with it.
    const app = spawn('pnpm', ['start'], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    for (const s of [app.stdout, app.stderr]) s.on('data', (d) => appendFileSync(path.join(OUT, `truth-${side}-app.txt`), d))
    const ended = new Promise((done) => app.once('exit', done))
    try {
      const call = async ({ method = 'GET', path: p, body }) => {
        const r = await fetch(`http://127.0.0.1:${spec.port}${p}`, {
          method,
          signal: AbortSignal.timeout(30_000),
          ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
        }).catch((e) => ({ status: `no answer (${e.cause?.code ?? e.name})`, text: async () => '' }))
        return { status: r.status, text: await r.text() }
      }
      for (let i = 0; i < 60 && app.exitCode === null && (await call({ path: spec.ready })).status !== 200; i++) await new Promise((r) => setTimeout(r, 1000))
      const page = await call(still)
      check(`${side}: ${still.path} still answers ${still.status} with "${still.contains}"`, page.status === still.status && page.text.includes(still.contains), page.status)
      const sent = await call(send)
      check(`${side}: ${send.method} ${send.path} answers ${want.status}`, sent.status === want.status, sent.status)
      const rows = psql(ask)
      check(`${side}: the database says "${want.answer}"`, rows.code === 0 && rows.stdout.trim() === want.answer, rows.stdout.trim() || rows.stderr.trim())
    } finally {
      if (app.exitCode === null) process.kill(-app.pid, 'SIGTERM')
      await ended
    }
  }
  return checks
}

// ---- NEAT's answer, from the packed build, installed the way a user installs it.

let neat
function installNeat() {
  if (neat) return neat
  if (!args.packages) fail('--packages <dir> is needed: the .tgz files `npm pack` made of every package')
  const from = path.resolve(args.packages)
  const packed = readdirSync(from).filter((f) => f.endsWith('.tgz'))
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'neat-practice-install-')))
  writeFileSync(path.join(dir, 'package.json'), '{"name":"practice-install","private":true}\n')
  const r = sh('npm', ['install', '--no-audit', '--no-fund', ...packed.map((f) => path.join(from, f))], { cwd: dir, log: 'install-neat.txt' })
  // A NEAT package missing from the folder would be fetched from npm, and an older release tested in its place.
  const lock = r.code === 0 ? JSON.parse(readFileSync(path.join(dir, 'package-lock.json'), 'utf8')).packages : {}
  const ours = Object.entries(lock).filter(([p]) => /(^|\/)node_modules\/(@neat\.is\/[^/]+|neat\.is)$/.test(p))
  const fetched = ours.filter(([, p]) => !p.resolved?.startsWith('file:')).map(([p]) => p)
  const version = lock['node_modules/neat.is']?.version
  const sums = packed.map((f) => `${createHash('sha256').update(readFileSync(path.join(from, f))).digest('hex')}  ${f}`).join('\n')
  writeFileSync(path.join(OUT, 'packages.txt'), `${sums}\n`)
  neat = {
    bin: path.join(dir, 'node_modules/.bin/neat'),
    checks: [
      { name: 'the packed build installs', ok: r.code === 0 && version ? true : null, seen: version ? `neat.is ${version}` : `npm exit ${r.code}` },
      { name: 'every NEAT package comes from it', ok: ours.length > 0 && fetched.length === 0 ? true : null, seen: fetched.length > 0 ? `from npm: ${fetched.join(', ')}` : `${ours.length} packages` },
    ],
  }
  return neat
}

function gate(which, log, extra = []) {
  const { bin } = installNeat()
  const home = mkdtempSync(path.join(os.tmpdir(), 'neat-practice-home-'))
  // A user's machine, not ours: nothing of this repository's environment reaches NEAT.
  const env = { PATH: process.env.PATH, HOME: home, NEAT_HOME: path.join(home, '.neat'), ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) }
  const started = Date.now()
  const ran = sh(bin, ['gate', '--base', 'main', '--head', 'change', '--sandbox', ...extra, '--json'], { cwd: checkout(which), env, timeout: 40 * MINUTE })
  const took = Math.round((Date.now() - started) / 1000)
  writeFileSync(path.join(OUT, `${log}-gate.json`), ran.stdout)
  writeFileSync(path.join(OUT, `${log}-gate-stderr.txt`), ran.stderr)
  console.log(`neat gate on the ${which} change: exit ${ran.code} after ${took}s`)
  return ran
}

function change(which) {
  const { checks } = installNeat()
  if (outcome(checks) !== 'PASS') return checks
  return [...checks, ...judge(which, { cases: spec.neat.cases, ...spec.neat.changes[which] }, gate(which, which))]
}

/** The change that deletes a route, twice: with made-up production data that uses the route, and without (production-comparison.md). */
function production() {
  const checks = [...installNeat().checks]
  if (outcome(checks) !== 'PASS') return checks
  const { change: which, route, others } = spec.neat.production
  const ago = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString()
  const entry = (r) => ({ service: 'the-name-production-uses', seenOnly: true, calls: 12, lastSeenAt: ago(2), ...r })
  for (const used of [true, false]) {
    const log = `production-${used ? 'used' : 'unused'}`
    const file = path.join(OUT, `${log}.json`)
    const list = { state: 'routes', environment: 'production', readAt: ago(0), watchedSince: ago(24 * 90), lastSeenAt: ago(2), leftOut: 0, routes: [...others, ...(used ? [route] : [])].map(entry) }
    writeFileSync(file, JSON.stringify(list, null, 2))
    checks.push(...judgeProduction(used, route, gate(which, log, ['--production', file, '--private-repository'])))
  }
  return checks
}

// ---- The report.

const WORD = new Map([[true, 'pass'], [false, 'FAIL'], [null, 'NOT PROVEN']])
const results = []
for (const step of steps) {
  let checks
  try {
    checks = step === 'truth' ? await truth() : step === 'production' ? production() : change(step)
  } catch (e) {
    checks = [{ name: 'the step ran to its end', ok: null, seen: e.message }]
  }
  const result = outcome(checks)
  results.push({ app: args.app, step, result, checks })
  console.log(`\n${args.app}, ${step}: ${result}`)
  for (const c of checks) console.log(`  ${WORD.get(c.ok).padEnd(10)}  ${c.name}${c.seen ? ` | ${c.seen.slice(0, 600)}` : ''}`)
}
writeFileSync(path.join(OUT, `result-${args.step}.json`), `${JSON.stringify(results, null, 2)}\n`)
if (process.env.GITHUB_STEP_SUMMARY) {
  const cell = (s) => s.replace(/[|\n]/g, ' ').slice(0, 300)
  const rows = results.flatMap((r) => [`\n### ${r.app}, ${r.step}: ${r.result}\n`, '| Result | Check | What was seen |', '|---|---|---|', ...r.checks.map((c) => `| ${WORD.get(c.ok)} | ${cell(c.name)} | ${cell(c.seen)} |`)])
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${rows.join('\n')}\n`)
}
console.log(`\nlogs: ${OUT}`)
process.exit(results.every((r) => r.result === 'PASS') ? 0 : 1)
