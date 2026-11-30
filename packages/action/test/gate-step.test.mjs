import { test } from 'node:test'
import assert from 'node:assert/strict'

// The no-regression gate step with a fake GitHub API: the comment, the named
// "NEAT gate" check, and merge on pass (docs/contracts/no-regression-gate.md section 4).
// config.mjs reads its inputs at import, so they are set before the import.

process.env.INPUT_GITHUB_TOKEN = 'test-token'
process.env.INPUT_NO_REGRESSION_GATE = 'fail'
process.env.INPUT_MERGE_ON_PASS = 'auto'
const { noRegressionGateStep } = await import('../src/gate-step.mjs')

const pr = { number: 7, node_id: 'PR_node', head: { sha: 'headsha' } }
const passing = {
  conditions: [{ name: 'tests', status: 'pass', detail: 'test suite: pass' }],
  findings: [],
  passed: true,
}

function fakeApi({ failCheck = false } = {}) {
  const calls = []
  return {
    calls,
    api: {
      postSticky: async (...a) => void calls.push(['comment', ...a]),
      createCheckRun: async (...a) => {
        if (failCheck) throw new Error('403')
        calls.push(['check', ...a])
      },
      enableAutoMerge: async (id) => void calls.push(['enable', id]),
      disableAutoMerge: async (id) => void calls.push(['disable', id]),
    },
  }
}

test('a passing verdict posts the comment, a success check on the head sha, and turns auto-merge on', async () => {
  const { calls, api } = fakeApi()
  process.exitCode = 0
  await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => passing, api })
  assert.deepEqual(calls.map((c) => c[0]), ['comment', 'check', 'enable'])
  const check = calls.find((c) => c[0] === 'check')
  assert.equal(check[3], 'headsha')
  assert.equal(check[4].conclusion, 'success')
  assert.deepEqual(calls.at(-1), ['enable', 'PR_node'])
  assert.equal(process.exitCode, 0)
})

test('an unevaluable gate fails the check and the job, and turns auto-merge off', async () => {
  const { calls, api } = fakeApi()
  process.exitCode = 0
  await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => null, api })
  assert.equal(calls.find((c) => c[0] === 'check')[4].conclusion, 'failure')
  assert.deepEqual(calls.at(-1), ['disable', 'PR_node'])
  assert.equal(process.exitCode, 1)
  process.exitCode = 0
})

test('a token without checks: write still posts the comment and acts on merge', async () => {
  const { calls, api } = fakeApi({ failCheck: true })
  await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => passing, api })
  assert.deepEqual(calls.map((c) => c[0]), ['comment', 'enable'])
})
