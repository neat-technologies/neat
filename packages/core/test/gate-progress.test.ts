import { afterEach, describe, expect, it } from 'vitest'
import { makeGraph } from '../src/graph.js'
import { evaluateGateProviders, type GateConditionProvider, type GateContext } from '../src/gate-providers.js'
import {
  deadlineOverrun,
  gateDeadlineFromEnv,
  MIN_CHECK_START_MS,
  reportCheck,
  reportStage,
  reportStep,
  setProgressSink,
  stderrProgressSink,
  type GateProgress,
} from '../src/gate-progress.js'

// neat#2208: the gate says where it is, and stops at the run's deadline with a verdict.

const ctx = (): GateContext => ({ baseDir: '/b', headDir: '/h', baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
const quick = (name: string): GateConditionProvider => ({ name, required: true, run: async () => ({ name, status: 'pass', judged: true, detail: 'ok' }) })

afterEach(() => setProgressSink(null))

describe('progress reports', () => {
  it('names stages, checks with counts, and steps under the current check', () => {
    const got: GateProgress[] = []
    setProgressSink((p) => got.push(p))
    reportStage('extract:base')
    reportStep('build')
    reportCheck('Recon Errors!', 2, 5)
    reportStep('boot')
    reportStage('verdict')
    expect(got).toEqual([
      { stage: 'extract:base' },
      { stage: 'build' },
      { stage: 'check:recon-errors-', done: 2, total: 5 },
      { stage: 'check:recon-errors-:boot' },
      { stage: 'verdict' },
    ])
  })

  it('writes NEAT-PROGRESS lines, and reports nothing without a sink', () => {
    reportStage('extract:head')
    const lines: string[] = []
    setProgressSink(stderrProgressSink((l) => lines.push(l)))
    reportCheck('tests', 1, 2)
    expect(lines).toEqual(['NEAT-PROGRESS {"stage":"check:tests","done":1,"total":2}\n'])
  })

  it('reads NEAT_GATE_DEADLINE as epoch ms, and ignores anything else', () => {
    expect(gateDeadlineFromEnv({ NEAT_GATE_DEADLINE: '1765900000000' })).toBe(1765900000000)
    expect(gateDeadlineFromEnv({ NEAT_GATE_DEADLINE: 'soon' })).toBeUndefined()
    expect(gateDeadlineFromEnv({})).toBeUndefined()
  })

  it('reports each check in turn while evaluating', async () => {
    const got: GateProgress[] = []
    setProgressSink((p) => got.push(p))
    await evaluateGateProviders([quick('a'), quick('b')], ctx())
    expect(got).toEqual([{ stage: 'check:a', done: 1, total: 2 }, { stage: 'check:b', done: 2, total: 2 }])
  })
})

describe('the run deadline', () => {
  it('keeps finished checks, stops the one running at the deadline, and starts no more', async () => {
    const hang: GateConditionProvider = { name: 'hang', required: true, run: () => new Promise(() => {}) }
    const { evaluated } = await evaluateGateProviders([quick('first'), hang, quick('after')], ctx(), { deadline: Date.now() + 200, minStartMs: 50 })
    expect(evaluated.map((e) => [e.condition.name, e.condition.status, e.condition.reason ?? null])).toEqual([
      ['first', 'pass', null],
      ['hang', 'unknown', 'budget'],
      ['after', 'unknown', 'budget'],
    ])
    expect(evaluated[1]!.condition.detail).toMatch(/stopped at the run's deadline/)
    expect(evaluated[2]!.condition.detail).toMatch(/not started/)
    expect(deadlineOverrun()).toBe(true)
  })

  it('starts no check with less than a minute left, and leaves out the ones that do not apply', async () => {
    const skip: GateConditionProvider = { ...quick('skip'), applies: async () => false }
    const { evaluated } = await evaluateGateProviders([skip, quick('late')], ctx(), { deadline: Date.now() + MIN_CHECK_START_MS - 1 })
    expect(evaluated.map((e) => [e.condition.name, e.condition.reason])).toEqual([['late', 'budget']])
  })

  it('runs every check to its own end without a deadline', async () => {
    const { evaluated } = await evaluateGateProviders([quick('a')], ctx())
    expect(evaluated[0]!.condition.status).toBe('pass')
  })
})
