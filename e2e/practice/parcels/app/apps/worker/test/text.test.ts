import assert from 'node:assert/strict'
import { test } from 'node:test'
import { movedText } from '../src/text'

test('names the parcel that moved', () => {
  assert.equal(movedText('PX-1'), 'Your parcel PX-1 has moved')
})
