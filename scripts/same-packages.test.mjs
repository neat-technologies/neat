import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { differences } from './same-packages.mjs'

const folder = (files) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'same-packages-'))
  for (const [f, text] of Object.entries(files)) writeFileSync(path.join(dir, f), text)
  return dir
}

test('the same files are the same build', () => {
  assert.deepEqual(differences(folder({ 'a-1.tgz': 'x', 'b-1.tgz': 'y' }), folder({ 'a-1.tgz': 'x', 'b-1.tgz': 'y', 'notes.txt': 'z' })), [])
})

test('a changed, missing or extra package is not', () => {
  const found = differences(folder({ 'a-1.tgz': 'x', 'b-1.tgz': 'y' }), folder({ 'a-1.tgz': 'X', 'c-1.tgz': 'z' }))
  assert.equal(found.length, 3)
  assert.match(found[0], /^a-1\.tgz isn't the file that passed/)
  assert.match(found[1], /^b-1\.tgz passed the gate and isn't there/)
  assert.match(found[2], /^c-1\.tgz didn't go through/)
})

test('an empty folder never counts as a gate that passed', () => {
  assert.equal(differences(folder({}), folder({})).length, 1)
})
