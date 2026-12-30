#!/usr/bin/env node
// Release check for the publish-system contract (#2406):
//
//  1. Inside the lockstep set, every @neat.is cross-dependency is an exact pin
//     to the set's version, in every dependency field. A caret on 0.x lets an
//     older umbrella resolve newer code, so a rollback or a reproduction runs
//     something else.
//  2. otel-node, which the installer writes into users' apps with a caret, is
//     versioned by what those apps receive: a patch release may not move a
//     runtime dependency to a new release line, add or remove one, or change
//     its engines (fails); a change to its load path (register.*, next.*, copies.cjs, src/wire.ts)
//     is reported for the person cutting the release to judge (warns), and
//     the release notes must mention otel-node (fails when they don't).
//
//  3. Every NEAT package version the installers write from another index is
//     served there (#2421): neat-otel, at the floor of NEAT_OTEL_PACKAGE in the
//     Python installer, must be on PyPI, and the last publish-python run for
//     its tag must have succeeded. Read from the installer source, never a copy.
//
//   node scripts/check-release-pins.mjs            # all checks, against the previous release tag
//   node scripts/check-release-pins.mjs --pins     # check 1 only (no git history or network needed)
//   node scripts/check-release-pins.mjs --index    # check 3 only (needs PyPI and the GitHub API via gh)
//
// Exit 1 on a failure. Warnings print as GitHub annotations when run in Actions.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const LOCKSTEP_DIRS = ['types', 'core', 'mcp', 'claude-skill', 'neat.is', 'otel-node']
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
const OTEL_NODE = 'packages/otel-node'
const LOAD_PATH = [`${OTEL_NODE}/register.cjs`, `${OTEL_NODE}/register.mjs`, `${OTEL_NODE}/next.cjs`, `${OTEL_NODE}/next.mjs`, `${OTEL_NODE}/copies.cjs`, `${OTEL_NODE}/src/wire.ts`]

const inActions = process.env.GITHUB_ACTIONS === 'true'
const errors = []
const warnings = []
const fail = (m) => errors.push(m)
const warn = (m) => warnings.push(m)

const read = (dir) => JSON.parse(readFileSync(`packages/${dir}/package.json`, 'utf8'))
const pkgs = LOCKSTEP_DIRS.map((dir) => ({ dir, json: read(dir) }))
const names = new Set(pkgs.map((p) => p.json.name))
const version = pkgs.find((p) => p.dir === 'core').json.version

const only = process.argv.includes('--index') ? 'index' : process.argv.includes('--pins') ? 'pins' : null

// 1. Exact pins inside the set.
for (const { dir, json } of only === 'index' ? [] : pkgs) {
  for (const field of DEP_FIELDS) {
    for (const [name, spec] of Object.entries(json[field] ?? {})) {
      if (!names.has(name)) continue
      if (spec !== version) {
        fail(`packages/${dir}/package.json ${field}["${name}"] is "${spec}"; lockstep cross-dependencies are exact pins to "${version}" (publish-system.md, #2406)`)
      }
    }
  }
}

// 2. otel-node against the previous release tag.
if (only === null) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
  const parse = (v) => v.replace(/^v/, '').split('-')[0].split('.').map(Number)
  const [maj, min, pat] = parse(version)
  const tags = git('tag', '--list', 'v[0-9]*.[0-9]*.[0-9]*')
    .split('\n')
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t))
    .map((t) => ({ t, v: parse(t) }))
    .filter(({ v }) => v[0] < maj || (v[0] === maj && (v[1] < min || (v[1] === min && v[2] < pat))))
    .sort((a, b) => a.v[0] - b.v[0] || a.v[1] - b.v[1] || a.v[2] - b.v[2])
  const prev = tags.at(-1)
  if (!prev) {
    warn(`no release tag below v${version} is reachable; skipped the otel-node check (fetch tags: actions/checkout fetch-depth 0)`)
  } else if (prev.v[0] === maj && prev.v[1] === min) {
    // A patch release: what changed in otel-node since the previous tag?
    const before = JSON.parse(git('show', `${prev.t}:${OTEL_NODE}/package.json`))
    const now = pkgs.find((p) => p.dir === 'otel-node').json
    // Every runtime dependency reaches users' apps through the caret the
    // installer writes, so compare them all, by release line: the major, or
    // the minor on 0.x (the range a caret allows). A new line, or a
    // dependency added or removed, ships as a minor; a range moved within
    // its line (a security floor) is reported.
    const lineOf = (spec) => {
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(spec))
      if (!m) return String(spec)
      return m[1] === '0' ? `0.${m[2]}` : m[1]
    }
    const a = before.dependencies ?? {}
    const b = now.dependencies ?? {}
    for (const n of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (a[n] === b[n]) continue
      if (a[n] === undefined || b[n] === undefined || lineOf(a[n]) !== lineOf(b[n])) {
        fail(`${OTEL_NODE}: dependency ${n} moved from ${a[n] ?? '(none)'} to ${b[n] ?? '(none)'} since ${prev.t}; that reaches every instrumented app through its caret, so it ships as a minor (${maj}.${min + 1}.0), not ${version}`)
      } else {
        warn(`${OTEL_NODE}: dependency ${n} moved from ${a[n]} to ${b[n]} since ${prev.t}, within its release line`)
      }
    }
    if (JSON.stringify(before.engines ?? {}) !== JSON.stringify(now.engines ?? {})) {
      fail(`${OTEL_NODE}: engines changed since ${prev.t} (${JSON.stringify(before.engines)} -> ${JSON.stringify(now.engines)}); ships as a minor, not ${version}`)
    }
    const commits = git('log', '--format=%h %s', `${prev.t}..HEAD`, '--', ...LOAD_PATH)
    if (commits) {
      // The release notes must tell users what changed in their apps.
      let notes
      try {
        notes = readFileSync(`docs/releases/v${version}.md`, 'utf8')
      } catch {
        notes = undefined
      }
      if (notes === undefined) {
        warn(`docs/releases/v${version}.md is missing; it must say what the otel-node load-path change does in users' apps`)
      } else if (!/otel-node/.test(notes)) {
        fail(`${OTEL_NODE} load path changed since ${prev.t}, but docs/releases/v${version}.md doesn't mention otel-node; say what changes in users' apps`)
      }
      warn(`${OTEL_NODE} load path changed since ${prev.t} in a patch release (${version}). Redaction and fail-closed fixes ship as patches; a change to the SDK's wiring or start-up behaviour ships as a minor:\n${commits}`)
    }
  }
}

// 3. What the installer requires from PyPI is served there, and was published green.
if (only !== 'pins') {
  const PY_INSTALLER = 'packages/core/src/installers/python.ts'
  const src = readFileSync(PY_INSTALLER, 'utf8')
  const m = /const NEAT_OTEL_PACKAGE = \{ name: '([^']+)', version: '([^']+)' \}/.exec(src)
  const floor = m && /^(?:>=|==|~=)\s*(\d+(?:\.\d+)*)/.exec(m[2])
  if (!m) {
    fail(`${PY_INSTALLER}: NEAT_OTEL_PACKAGE not found; the release check reads the neat-otel range the installer writes from it`)
  } else if (!floor) {
    fail(`${PY_INSTALLER}: NEAT_OTEL_PACKAGE's range "${m[2]}" names no version (>=, == or ~=) for the release check to verify`)
  } else {
    const [, name, range] = m
    const want = floor[1]
    const tag = `${name}-v${want}`
    // PyPI: the exact version, with files that are not all yanked.
    let served
    try {
      const res = await fetch(`https://pypi.org/pypi/${name}/json`, { signal: AbortSignal.timeout(15_000) })
      if (res.status === 404) served = []
      else if (!res.ok) throw new Error(`HTTP ${res.status}`)
      else {
        const releases = (await res.json()).releases ?? {}
        served = Object.entries(releases)
          .filter(([, files]) => Array.isArray(files) && files.some((f) => !f.yanked))
          .map(([v]) => v)
      }
    } catch (e) {
      fail(`could not ask PyPI whether it serves ${name} ${want} (${e.message}); the installer writes ${name}${range}, so the release waits until that is verified`)
    }
    if (served && !served.includes(want)) {
      fail(`${name} ${want} is not on PyPI (it serves ${served.join(', ') || 'nothing'}), but ${PY_INSTALLER} writes ${name}${range} into users' projects; publish ${tag} first (publish-python), or lower NEAT_OTEL_PACKAGE to a served version`)
    }
    // The last publish-python run for the tag.
    const repo = process.env.GITHUB_REPOSITORY ?? 'NEAT-Technologies/neat'
    let run
    try {
      const out = execFileSync(
        'gh',
        ['api', `repos/${repo}/actions/workflows/publish-python.yml/runs?branch=${tag}&per_page=1`, '--jq', '.workflow_runs[0] // empty | [.status, (.conclusion // ""), .html_url] | @tsv'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim()
      run = out ? out.split('\t') : null
    } catch (e) {
      fail(`could not read the publish-python runs for ${tag} from the GitHub API (${(e.stderr || e.message).toString().trim()}); set GH_TOKEN with actions: read`)
      run = undefined
    }
    if (run === null) {
      if (served?.includes(want)) warn(`no publish-python run for ${tag}; PyPI serves ${name} ${want}, so it was published another way`)
      else fail(`no publish-python run for ${tag}: push the tag to publish ${name} ${want}`)
    } else if (run) {
      const [status, conclusion, url] = run
      if (status !== 'completed' || conclusion !== 'success') {
        fail(`the last publish-python run for ${tag} is ${status === 'completed' ? conclusion : status}, not success (${url}); ${PY_INSTALLER} writes ${name}${range}, so ${name} ${want} must publish green before this npm release`)
      }
    }
    if (errors.length === 0) console.log(`${name}: ${PY_INSTALLER} writes ${name}${range}; PyPI serves ${want}${run ? ', and its publish-python run succeeded' : ''}`)
  }
}

for (const w of warnings) console.log(inActions ? `::warning::${w.replace(/\n/g, '%0A')}` : `warning: ${w}`)
for (const e of errors) console.log(inActions ? `::error::${e}` : `error: ${e}`)
if (errors.length > 0) process.exit(1)
console.log(`release pins: ok (${version})`)
