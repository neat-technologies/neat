import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readSkip } from './practice-gate-skip.mjs'

test('a tag that says nothing about it goes through the gate', () => {
  assert.deepEqual(readSkip('tag', 'v1.2.3\n'), { skip: false })
  assert.deepEqual(readSkip('tag', 'v1.2.3\n\nA security release.'), { skip: false })
})

test('a security release with a reason skips it', () => {
  assert.deepEqual(readSkip('tag', 'v1.2.3\n\nSkip-practice-gate: security, a dependency advisory\n'), { skip: true, why: 'a dependency advisory' })
})

test('a commit message can never skip it', () => {
  assert.deepEqual(readSkip('commit', 'Skip-practice-gate: security, a dependency advisory'), { skip: false })
})

test('a line written any other way stops the release', () => {
  for (const line of [
    'Skip-practice-gate:',
    'Skip-practice-gate: yes',
    'Skip-practice-gate: security',
    'Skip-practice-gate: security, asap',
    'Skip-practice-gate: we are in a hurry today',
    'skip practice gate: security, a dependency advisory',
    'Skip-practice-gate: security, a dependency advisory\nSkip-practice-gate: security, and another one',
  ]) {
    assert.ok(readSkip('tag', `v1.2.3\n\n${line}`).error, line)
  }
})
