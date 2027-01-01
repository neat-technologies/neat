import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseStatus } from '../src/status'

test('reads a status', () => {
  assert.equal(parseStatus({ status: 'delivered' }), 'delivered')
})

test('refuses one a parcel cannot have', () => {
  assert.equal(parseStatus({ status: 'lost' }), null)
  assert.equal(parseStatus(null), null)
})
