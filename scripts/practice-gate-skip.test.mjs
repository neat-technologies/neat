import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readSkip, SKIP_LINE } from './practice-gate-skip.mjs'

test('a tag that says nothing about it goes through the gate', () => {
  assert.deepEqual(readSkip('tag', 'v1.2.3\n'), { skip: false })
  assert.deepEqual(readSkip('tag', 'v1.2.3\n\nA security release.'), { skip: false })
})

test('the fixed line skips it, and nothing else in the tag matters', () => {
  assert.deepEqual(readSkip('tag', `v1.2.3\n\n${SKIP_LINE}\n`), { skip: true })
})

test('a commit message can never skip it', () => {
  assert.deepEqual(readSkip('commit', SKIP_LINE), { skip: false })
})

test('a line written any other way stops the release', () => {
  for (const line of [
    'Skip-practice-gate:',
    'Skip-practice-gate: yes',
    'Skip-practice-gate: security',
    'Skip-practice-gate: security release, a hole in the login',
    'Skip-practice-gate: security, a hole in the login',
    'Skip-practice-gate: we are in a hurry today',
    'skip practice gate: security release',
    `${SKIP_LINE}\n${SKIP_LINE}`,
  ]) {
    const { error } = readSkip('tag', `v1.2.3\n\n${line}`)
    assert.ok(error, line)
    assert.ok(!error.includes('login'), 'a reason is never repeated')
  }
})
