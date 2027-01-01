#!/usr/bin/env node
// Does this release go out before the practice gate (docs/contracts/publish-system.md)? Only when the
// annotated tag says so in a line of its own:
//
//   Skip-practice-gate: security, <why>
//
// Prints nothing but the log and writes `skip` to GITHUB_OUTPUT. A line that isn't written this way
// stops the release, so a typo is never read as either answer.
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** What a ref's message says. `type` is git's: only an annotated tag (`tag`) can skip the gate. */
export function readSkip(type, message) {
  if (type !== 'tag') return { skip: false }
  const lines = message.split('\n').filter((l) => /^\s*skip[-_ ]practice[-_ ]gate\b/i.test(l))
  if (lines.length === 0) return { skip: false }
  const why = /^Skip-practice-gate: security, (\S.{9,})$/.exec(lines[0].trimEnd())?.[1]
  if (lines.length > 1 || !why) return { error: 'the tag has a Skip-practice-gate line that isn\'t "Skip-practice-gate: security, <why, in at least ten characters>"' }
  return { skip: true, why }
}

function main() {
  const ref = process.env.GITHUB_REF ?? ''
  let said = { skip: false }
  let who = ''
  if (ref.startsWith('refs/tags/')) {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
    // actions/checkout can leave an annotated tag as a plain ref to its commit, so it is fetched again.
    git('fetch', '--quiet', '--force', '--depth=1', 'origin', `${ref}:${ref}`)
    const read = (format) => git('for-each-ref', ref, `--format=${format}`).trim()
    said = readSkip(read('%(objecttype)'), read('%(contents)'))
    who = read('%(taggername) on %(taggerdate:iso-strict)')
  }
  if (said.error) {
    console.log(`::error::${said.error}. Nothing is published. Delete the tag and make it again.`)
    process.exit(1)
  }
  if (said.skip) {
    const text = `${ref.slice('refs/tags/'.length)} is published before the practice gate has run, as a security release: ${said.why} (tagged by ${who}). The gate runs right after.`
    console.log(`::warning title=Practice gate skipped::${text}`)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Practice gate skipped\n\n${text}\n`)
  } else {
    console.log('The practice gate has to pass before anything is published.')
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `skip=${said.skip}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
