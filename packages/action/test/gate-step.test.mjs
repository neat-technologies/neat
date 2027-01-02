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

function fakeApi({ failCheck = false, enableError = null } = {}) {
  const calls = []
  return {
    calls,
    api: {
      postSticky: async (...a) => void calls.push(['comment', ...a]),
      createCheckRun: async (...a) => {
        if (failCheck) throw new Error('403')
        calls.push(['check', ...a])
      },
      enableAutoMerge: async (id) => {
        if (enableError) throw new Error(enableError)
        calls.push(['enable', id])
      },
      mergePullRequest: async (...a) => void calls.push(['merge', ...a]),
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

// An engine from ADR-348 on: no outcome handed in, so no `tests` in the verdict.
const untested = { conditions: [{ name: 'security', status: 'pass', detail: 'ok' }], findings: [], passed: true }

for (const result of ['cancelled', 'skipped', 'something else']) {
  test(`a test job that ended ${result} fails the gate and never merges`, async () => {
    const { calls, api } = fakeApi()
    process.exitCode = 0
    await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => untested, api, testsResult: result })
    assert.equal(calls.find((c) => c[0] === 'check')[4].conclusion, 'failure')
    assert.deepEqual(calls.at(-1), ['disable', 'PR_node'])
    assert.equal(process.exitCode, 1)
    process.exitCode = 0
  })
}

test('with no tests-result the gate can pass, and nothing is merged on it', async () => {
  const { calls, api } = fakeApi()
  process.exitCode = 0
  await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => untested, api, testsResult: '' })
  assert.equal(calls.find((c) => c[0] === 'check')[4].conclusion, 'success')
  assert.deepEqual(calls.at(-1), ['disable', 'PR_node'])
  assert.equal(process.exitCode, 0)
})

test("an older engine's own unknown tests condition is kept once", async () => {
  const { calls, api } = fakeApi()
  const older = { ...untested, passed: false, conditions: [...untested.conditions, { name: 'tests', status: 'unknown', detail: 'no test outcome provided' }] }
  await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => older, api, testsResult: 'cancelled' })
  assert.equal(calls.find((c) => c[0] === 'comment')[5].match(/Test suite green/g).length, 1)
  assert.deepEqual(calls.at(-1), ['disable', 'PR_node'])
  process.exitCode = 0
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

test('when GitHub refuses auto-merge because the PR is already mergeable, neat-action merges it pinned to the checked sha', async () => {
  const { calls, api } = fakeApi({ enableError: 'GitHub GraphQL: Pull request is in clean status' })
  await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => passing, api })
  assert.deepEqual(calls.at(-1), ['merge', 'o', 'r', 7, 'headsha'])
})

test('any other auto-merge refusal merges nothing', async () => {
  const { calls, api } = fakeApi({ enableError: 'GitHub GraphQL: Auto merge is not allowed for this repository' })
  await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => passing, api })
  assert.equal(calls.some((c) => c[0] === 'merge'), false)
})

test('a verdict that did not pass never reaches the merge API, whatever GitHub says', async () => {
  const { calls, api } = fakeApi({ enableError: 'Pull request is in clean status' })
  process.exitCode = 0
  await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => ({ ...passing, passed: false }), api })
  assert.equal(calls.some((c) => c[0] === 'merge'), false)
  process.exitCode = 0
})

// ADR-325: the engine gets only the limits the repo set; unset, it measures against its default and warns.
test('runGate passes no ceiling flags when the repo set none', async () => {
  const { runGate } = await import('../src/gate-step.mjs')
  const seen = []
  const { mkdirSync } = await import('node:fs')
  // The stub git makes the base worktree directory, as `git worktree add` would.
  const git = (_cmd, args) => (args[1] === 'add' ? mkdirSync(args[3], { recursive: true }) : undefined, '')
  runGate('basesha', { run: (args) => (seen.push(args), passing), git })
  assert.equal(seen.length, 1)
  assert.ok(!seen[0].includes('--max-files'))
  assert.ok(!seen[0].includes('--max-services'))
})

test('ceilingArgs and ceilingInput carry only what was set', async () => {
  const { ceilingArgs } = await import('../src/gate-step.mjs')
  const { ceilingInput } = await import('../src/config.mjs')
  assert.deepEqual(ceilingArgs(undefined, undefined), [])
  assert.deepEqual(ceilingArgs(80, undefined), ['--max-files', '80'])
  assert.deepEqual(ceilingArgs(undefined, 3), ['--max-services', '3'])
  assert.equal(ceilingInput(''), undefined)
  assert.equal(ceilingInput(undefined), undefined)
  assert.equal(ceilingInput('0'), undefined)
  assert.equal(ceilingInput('80'), 80)
})

test('an advisory blast radius posts a success check and merges on pass', async () => {
  const { calls, api } = fakeApi()
  process.exitCode = 0
  const warned = {
    conditions: [
      { name: 'blast-radius', status: 'fail', detail: '63 file(s), 4 service(s) (ceiling 50/10)' },
      { name: 'tests', status: 'pass', detail: 'test suite: pass' },
    ],
    findings: [],
    passed: true,
    advisory: ['blast-radius'],
  }
  await noRegressionGateStep('o', 'r', pr, 'basesha', { gate: () => warned, api })
  const check = calls.find((c) => c[0] === 'check')
  assert.equal(check[4].conclusion, 'success')
  assert.match(check[4].title, /only warns/)
  assert.deepEqual(calls.at(-1), ['enable', 'PR_node'])
  assert.equal(process.exitCode, 0)
})
