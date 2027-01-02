#!/usr/bin/env node
// Does this release go out before the practice gate (docs/contracts/publish-system.md)? Only when the
// annotated tag says so in a line of its own:
//
//   Skip-practice-gate: security release
//
// That line and the version are then all the tag may hold, so text that only mentions the line, such as
// release notes, can't set it off. The wording is fixed and has no room for a reason: a tag is public the moment it's pushed, and a
// reason could describe the hole. Logs the answer and writes `skip` to GITHUB_OUTPUT. A line written any
// other way stops the release, so a typo is never read as either answer. publish.yml and publish.sh ask it.
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const SKIP_LINE = 'Skip-practice-gate: security release'

/** What a ref's message says. `type` is git's: only an annotated tag (`tag`) can skip the gate. `version` is the tag's own name. */
export function readSkip(type, message, version) {
  if (type !== 'tag') return { skip: false }
  const lines = message.split('\n').filter((l) => /^\s*skip[-_ ]practice[-_ ]gate\b/i.test(l))
  if (lines.length === 0) return { skip: false }
  // The line itself is never repeated in the log: it may say what the fixed wording keeps out.
  if (lines.length > 1 || lines[0].trimEnd() !== SKIP_LINE) return { error: `the tag has a Skip-practice-gate line that isn't exactly "${SKIP_LINE}"` }
  if (message.split('\n').some((l) => ![version, SKIP_LINE, ''].includes(l.trimEnd()))) return { error: `the tag skips the practice gate and holds more than its version and "${SKIP_LINE}"` }
  return { skip: true }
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
    const signature = read('%(contents:signature)')
    said = readSkip(read('%(objecttype)'), read('%(contents)').replace(signature, ''), ref.slice('refs/tags/'.length))
    who = read('%(taggername) on %(taggerdate:iso-strict)')
  }
  if (said.error) {
    console.log(`::error::${said.error}. Nothing is published. Delete the tag and make it again.`)
    process.exit(1)
  }
  if (said.skip) {
    const text = `${ref.slice('refs/tags/'.length)} is published before the practice gate has run, as a security release (tagged by ${who}). The gate runs right after.`
    console.log(`::warning title=Practice gate skipped::${text}`)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Practice gate skipped\n\n${text}\n`)
  } else {
    console.log('The practice gate has to pass before anything is published.')
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `skip=${said.skip}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
