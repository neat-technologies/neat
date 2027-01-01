#!/usr/bin/env node
// Is the build about to be published the one that passed the practice gate (docs/contracts/publish-system.md)?
//
//   node scripts/same-packages.mjs <folder that passed> <folder to publish>
//
// Both hold what `npm pack` made. Exit 0 only when they hold the same files, byte for byte.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const sums = (dir) =>
  new Map(readdirSync(dir).filter((f) => f.endsWith('.tgz')).map((f) => [f, createHash('sha256').update(readFileSync(path.join(dir, f))).digest('hex')]))

/** What keeps the two folders from being the same build, one line each. */
export function differences(passed, publishing) {
  const [a, b] = [sums(passed), sums(publishing)]
  if (a.size === 0) return ['the folder that passed the gate holds no package']
  return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap((f) => {
    if (!b.has(f)) return [`${f} passed the gate and isn't there to publish`]
    if (!a.has(f)) return [`${f} didn't go through the gate`]
    return a.get(f) === b.get(f) ? [] : [`${f} isn't the file that passed the gate (${a.get(f).slice(0, 12)} passed, ${b.get(f).slice(0, 12)} here)`]
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = differences(process.argv[2], process.argv[3])
  for (const line of found) console.log(`::error::${line}`)
  if (found.length > 0) {
    console.log('Nothing is published.')
    process.exit(1)
  }
  console.log(`The ${sums(process.argv[3]).size} packages are the ones that passed the practice gate.`)
}
