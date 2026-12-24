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
//     its engines (fails); a change to its load path (register.*, copies.cjs, src/wire.ts)
//     is reported for the person cutting the release to judge (warns), and
//     the release notes must mention otel-node (fails when they don't).
//
//   node scripts/check-release-pins.mjs            # both checks, against the previous release tag
//   node scripts/check-release-pins.mjs --pins     # check 1 only (no git history needed)
//
// Exit 1 on a failure. Warnings print as GitHub annotations when run in Actions.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const LOCKSTEP_DIRS = ['types', 'core', 'mcp', 'claude-skill', 'neat.is', 'otel-node']
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
const OTEL_NODE = 'packages/otel-node'
const LOAD_PATH = [`${OTEL_NODE}/register.cjs`, `${OTEL_NODE}/register.mjs`, `${OTEL_NODE}/copies.cjs`, `${OTEL_NODE}/src/wire.ts`]

const inActions = process.env.GITHUB_ACTIONS === 'true'
const errors = []
const warnings = []
const fail = (m) => errors.push(m)
const warn = (m) => warnings.push(m)

const read = (dir) => JSON.parse(readFileSync(`packages/${dir}/package.json`, 'utf8'))
const pkgs = LOCKSTEP_DIRS.map((dir) => ({ dir, json: read(dir) }))
const names = new Set(pkgs.map((p) => p.json.name))
const version = pkgs.find((p) => p.dir === 'core').json.version

// 1. Exact pins inside the set.
for (const { dir, json } of pkgs) {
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
if (!process.argv.includes('--pins')) {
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

for (const w of warnings) console.log(inActions ? `::warning::${w.replace(/\n/g, '%0A')}` : `warning: ${w}`)
for (const e of errors) console.log(inActions ? `::error::${e}` : `error: ${e}`)
if (errors.length > 0) process.exit(1)
console.log(`release pins: ok (${version})`)
