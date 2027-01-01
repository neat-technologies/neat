import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseLoanRequest } from '../src/request'

test('reads a loan', () => {
  assert.deepEqual(parseLoanRequest({ toolId: 2, borrower: ' Ada ' }), { toolId: 2, borrower: 'Ada' })
})

test('refuses a loan with no borrower', () => {
  assert.equal(parseLoanRequest({ toolId: 2, borrower: ' ' }), null)
  assert.equal(parseLoanRequest(null), null)
})
