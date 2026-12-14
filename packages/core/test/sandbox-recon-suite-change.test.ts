import { createHash } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import YAML from 'yaml'
import { ReconSuiteChangeSchema, type FlowProposal, type QaStep, type ReconFinding } from '@neat.is/types'
import { reconFindingId, type ReproFinding } from '../src/sandbox/recon-repro.js'
import {
  buildSuiteChange,
  checkSuiteTightening,
  findingSteps,
  parseFindingStepName,
} from '../src/sandbox/recon-suite-change.js'
import { SuitePatchError } from '../src/sandbox/recon-suite-patch.js'

// Agents propose suite changes, tightening only (recon-suite.md section 9).

const sha = (t: string) => createHash('sha256').update(t).digest('hex')

const step = (name: string, path: string, over: Partial<QaStep> = {}): QaStep => ({ name, request: { method: 'GET', path }, expect: { status: 200 }, ...over })

const finding = (steps: QaStep[], code: ReconFinding['code'] = 'server-error'): ReconFinding => ({ code, nodes: ['route:GET /cart'], steps })

const pass = (side: 'pass' | 'fail') => ({ status: side, httpStatus: side === 'pass' ? 200 : 500 }) as const

/** A replay outcome for `f`: regressed with step 0 failing on head and passing on base, unless told otherwise. */
function repro(f: ReconFinding, over: Partial<ReproFinding> = {}): ReproFinding {
  return { id: reconFindingId(f), code: f.code, outcome: 'regressed', failing: [{ index: 0, base: pass('pass'), head: pass('fail') }], ...over }
}

const cart = finding([step('the agent opened the cart', '/cart'), step('then checkout page', '/checkout')])
const qaJson = `${JSON.stringify({ app: { port: 3000 }, steps: [step('home', '/')] }, null, 2)}\n`
const reconYml = '# our suite\nplatforms: [web]\nchecks:\n  visual: warn\nflows:\n  deny: [archive]\n'

describe('findingSteps', () => {
  const base = { existingNames: ['home'], stepCount: 1, denyWords: [] }

  it('commits a regressed finding, renamed by id, position and method, everything else kept', () => {
    const r = findingSteps({ ...base, pass: { findings: [cart] }, repro: [repro(cart)] })
    const id = reconFindingId(cart)
    expect(r.refused).toEqual([])
    expect(r.add).toEqual([{ id, steps: [
      { ...cart.steps[0], name: `${id} 1/2 GET` },
      { ...cart.steps[1], name: `${id} 2/2 GET` },
    ] }])
    expect(JSON.stringify(r.add)).not.toContain('the agent opened')
    expect(parseFindingStepName(r.add[0]!.steps[1]!.name)).toEqual({ id, n: 2, k: 2 })
  })

  it('refuses each finding with the first reason that applies', () => {
    const preExisting = finding([step('a', '/a')])
    const bothFail = finding([step('b', '/b')])
    const destructive = finding([step('c', '/orders/archive')])
    const header = finding([step('d', '/d', { request: { method: 'GET', path: '/d', headers: { Authorization: 'x' } } })])
    const credential = finding([step('e', '/e?token=abcdef123456')])
    const fine = finding([step('f', '/f', { request: { method: 'POST', path: '/f', headers: { 'Content-Type': 'application/json' }, body: { qty: 1 } } })])
    const r = findingSteps({
      ...base,
      denyWords: ['archive'],
      pass: { findings: [preExisting, bothFail, destructive, header, credential, fine] },
      repro: [
        repro(preExisting, { outcome: 'pre-existing' }),
        repro(bothFail, { failing: [{ index: 0, base: pass('fail'), head: pass('fail') }] }),
        repro(destructive),
        repro(header),
        repro(credential),
        repro(fine),
        { id: 'finding:000000000000', code: 'dead-end', outcome: 'regressed', failing: [] },
      ],
    })
    expect(r.refused.map((x) => x.reason)).toEqual(['not-backed-up', 'failed-on-base', 'destructive-get', 'header', 'credential', 'unmatched'])
    expect(r.add.map((a) => a.id)).toEqual([reconFindingId(fine)])
  })

  it('never proposes a finding qa.json already holds, and never splits one past the 100-step cap', () => {
    const id = reconFindingId(cart)
    const listed = findingSteps({ ...base, existingNames: [`${id} 1/2 GET`, `${id} 2/2 GET`], pass: { findings: [cart] }, repro: [repro(cart)] })
    expect(listed.refused).toEqual([{ finding: id, reason: 'listed' }])
    const one = finding([step('x', '/x')])
    const full = findingSteps({ ...base, stepCount: 99, pass: { findings: [cart, one] }, repro: [repro(cart), repro(one)] })
    expect(full.refused).toEqual([{ finding: id, reason: 'qa-steps-cap' }])
    expect(full.add.map((a) => a.id)).toEqual([reconFindingId(one)])
  })

  it('throws on a pass that does not parse', () => {
    expect(() => findingSteps({ ...base, pass: { findings: 'nope' }, repro: [] })).toThrow(SuitePatchError)
  })
})

describe('checkSuiteTightening', () => {
  const before = { reconYml, qaJson }
  const withYml = (y: string) => checkSuiteTightening(before, { reconYml: y, qaJson })

  it('accepts a platform and warn to block, and reports them', () => {
    const r = withYml('platforms: [web, mobile-web]\nchecks:\n  visual: block\nflows:\n  deny: [archive]\n')
    expect(r).toEqual({ ok: true, tightening: [{ kind: 'platforms', name: 'mobile-web' }, { kind: 'checks.block', name: 'visual' }] })
  })

  it.each([
    ['a skip', 'platforms: [web]\nchecks:\n  visual: warn\nflows:\n  deny: [archive]\n  skip: ["step:home"]\n', 'flows.skip: not-allowed'],
    ['a deny word', 'platforms: [web]\nchecks:\n  visual: warn\nflows:\n  deny: [archive, export]\n', 'flows.deny: not-allowed'],
    ['a warn', 'platforms: [web]\nchecks:\n  visual: warn\n  routes: warn\nflows:\n  deny: [archive]\n', 'checks.routes: loosened'],
    ['a budget raise', 'budgets: { minutes: 25 }\nplatforms: [web]\nchecks:\n  visual: warn\nflows:\n  deny: [archive]\n', 'budgets: not-allowed'],
    ['a budget cut, which an agent may not propose either', 'budgets: { minutes: 5 }\nplatforms: [web]\nchecks:\n  visual: warn\nflows:\n  deny: [archive]\n', 'budgets: not-allowed'],
    ['an auto-merge class', 'platforms: [web]\nchecks:\n  visual: warn\nflows:\n  deny: [archive]\nautoMerge:\n  classes: [advisory-bump]\n', 'autoMerge: not-allowed'],
    ['a removed platform', 'platforms: []\nchecks:\n  visual: warn\nflows:\n  deny: [archive]\n', 'platforms: removed'],
    ['a persona', 'personas: [idiot]\nplatforms: [web]\nchecks:\n  visual: warn\nflows:\n  deny: [archive]\n', 'personas: not-allowed'],
    ['test data', 'platforms: [web]\nchecks:\n  visual: warn\nflows:\n  deny: [archive]\ntestData:\n  database: seeded\n', 'testData: not-allowed'],
  ])('refuses %s', (_label, yml, reason) => {
    const r = withYml(yml)
    expect(r.ok).toBe(false)
    expect(r.ok ? [] : r.reasons).toContain(`.neat/recon.yml: ${reason}`)
  })

  it('refuses a block moved to warn, and a check removed', () => {
    const blocked = { reconYml: 'checks:\n  steps: block\n', qaJson }
    expect(checkSuiteTightening(blocked, { reconYml: 'checks:\n  steps: warn\n', qaJson })).toEqual({ ok: false, reasons: ['.neat/recon.yml: checks.steps: loosened'] })
    expect(checkSuiteTightening(blocked, { reconYml: 'checks: {}\n', qaJson })).toEqual({ ok: false, reasons: ['.neat/recon.yml: checks.steps: removed'] })
  })

  it('refuses any qa.json change but appended proposal steps', () => {
    const qa = (o: object) => JSON.stringify(o)
    const id = reconFindingId(cart)
    const appended = (steps: QaStep[]) => checkSuiteTightening(before, { reconYml, qaJson: qa({ app: { port: 3000 }, steps: [step('home', '/'), ...steps] }) })
    expect(appended([step(`${id} 1/1 GET`, '/cart')])).toEqual({ ok: true, tightening: [{ kind: 'qa.steps', finding: id, steps: 1 }] })
    expect(appended([step('my own step', '/x')])).toEqual({ ok: false, reasons: ['.neat/qa.json: steps: not-a-proposal'] })
    expect(appended([step(`${id} 1/2 GET`, '/cart')])).toEqual({ ok: false, reasons: ['.neat/qa.json: steps: incomplete'] })
    expect(appended([step('flow:0123456789ab 1/1 GET /', '/')])).toEqual({ ok: false, reasons: ['.neat/qa.json: steps: not-a-proposal'] })
    expect(checkSuiteTightening(before, { reconYml, qaJson: qa({ app: { port: 4000 }, steps: [step('home', '/')] }) }))
      .toEqual({ ok: false, reasons: ['.neat/qa.json: app: not-allowed'] })
    expect(checkSuiteTightening(before, { reconYml, qaJson: qa({ app: { port: 3000 }, steps: [step('home', '/', { expect: { status: [200, 500] } })] }) }))
      .toEqual({ ok: false, reasons: ['.neat/qa.json: steps: changed'] })
    expect(checkSuiteTightening(before, { reconYml, qaJson: qa({ app: { port: 3000 }, steps: [] }) })).toEqual({ ok: false, reasons: ['.neat/qa.json: steps: changed'] })
  })

  it('refuses a flow ref with no committed steps, and malformed files, naming no value', () => {
    const r = withYml('platforms: [web]\nchecks:\n  visual: warn\nflows:\n  deny: [archive]\n  add: ["flow:0123456789ab"]\n')
    expect(r).toEqual({ ok: false, reasons: ['.neat/recon.yml: flows.add: no-steps'] })
    const bad = checkSuiteTightening(before, { reconYml: 'checks:\n  tests: warn-sk_live_secretvalue\n', qaJson })
    expect(bad.ok).toBe(false)
    expect(JSON.stringify(bad)).not.toContain('sk_live')
    expect(checkSuiteTightening(before, { reconYml, qaJson: '{' })).toEqual({ ok: false, reasons: ['after: .neat/qa.json: not valid JSON'] })
  })
})

describe('buildSuiteChange', () => {
  const flowRef = 'flow:0123456789ab'
  const flowSteps = [step(`${flowRef} 1/2 GET /`, '/', { expect: { class: ['2xx', '3xx', '4xx'] } }), step(`${flowRef} 2/2 GET /cart`, '/cart', { expect: { class: ['2xx', '3xx', '4xx'] } })]
  const proposal = (basis = { qaSteps: 1, reconFileHash: sha(reconYml) }): FlowProposal => ({
    env: 'production',
    add: [{ ref: flowRef, steps: [{ method: 'GET', template: '/', statusClass: '2xx' }, { method: 'GET', template: '/cart', statusClass: '2xx' }], sessions: 4, qaSteps: flowSteps }],
    patch: { qa: { steps: flowSteps }, recon: { flows: { add: [flowRef] } } },
    listed: [], deferred: [], cut: [], cutCounts: { method: 0, 'destructive-get': 0 },
    refusedSessions: { rate: 0, cap: 0 }, sessions: 4, basis,
  })

  it('builds both files from a flow proposal and a backed-up finding, comments kept, and checks out', () => {
    const { change, refused } = buildSuiteChange({ reconYml, qaJson, flows: { proposal: proposal() }, findings: { pass: { findings: [cart] }, repro: [repro(cart)] } })
    expect(refused).toEqual([])
    expect(ReconSuiteChangeSchema.parse(change)).toEqual(change)
    const id = reconFindingId(cart)
    expect(change!.tightening).toEqual([{ kind: 'qa.steps', finding: id, steps: 2 }, { kind: 'flows.add', ref: flowRef }])
    expect(change!.basis).toEqual({ qaJsonHash: sha(qaJson), reconFileHash: sha(reconYml) })
    const yml = change!.files.reconYml!.text
    expect(yml).toContain('# our suite')
    expect(YAML.parse(yml).flows).toEqual({ deny: ['archive'], add: [flowRef] })
    expect(change!.files.reconYml!.hash).toBe(sha(yml))
    const steps = (JSON.parse(change!.files.qaJson!.text) as { steps: QaStep[] }).steps.map((s) => s.name)
    expect(steps).toEqual(['home', flowSteps[0]!.name, flowSteps[1]!.name, `${id} 1/2 GET`, `${id} 2/2 GET`])
    expect(checkSuiteTightening({ reconYml, qaJson }, { reconYml: yml, qaJson: change!.files.qaJson!.text }).ok).toBe(true)
  })

  it('leaves recon.yml out of a findings-only change, so an absent file stays absent', () => {
    const { change } = buildSuiteChange({ reconYml: null, qaJson: null, findings: { pass: { findings: [cart] }, repro: [repro(cart)] } })
    expect(change!.files.reconYml).toBeUndefined()
    expect(change!.basis).toEqual({ qaJsonHash: sha(''), reconFileHash: sha('') })
    expect(JSON.parse(change!.files.qaJson!.text).steps).toHaveLength(2)
  })

  it('adds a platform and a block, and drops what the file already says', () => {
    const { change } = buildSuiteChange({ reconYml, qaJson, platforms: ['web', 'mobile-web'], block: ['visual'] })
    expect(change!.tightening).toEqual([{ kind: 'platforms', name: 'mobile-web' }, { kind: 'checks.block', name: 'visual' }])
    expect(change!.files.qaJson).toBeUndefined()
    expect(YAML.parse(change!.files.reconYml!.text).checks).toEqual({ visual: 'block' })
  })

  it('returns no change, with the refusals, when nothing is left to propose', () => {
    expect(buildSuiteChange({ reconYml, qaJson, findings: { pass: { findings: [cart] }, repro: [repro(cart, { outcome: 'not-reproduced', failing: [] })] } }))
      .toEqual({ change: null, refused: [{ finding: reconFindingId(cart), reason: 'not-backed-up' }] })
  })

  it('refuses a flow proposal built against other files', () => {
    expect(() => buildSuiteChange({ reconYml, qaJson, flows: { proposal: proposal({ qaSteps: 0, reconFileHash: sha(reconYml) }) } })).toThrow(/propose again/)
    expect(() => buildSuiteChange({ reconYml: `${reconYml}\n`, qaJson, flows: { proposal: proposal() } })).toThrow(SuitePatchError)
  })

  it('never hands out a change that fails its own check', () => {
    // A caller-supplied condition name that isn't one: the check refuses it, so the build throws.
    expect(() => buildSuiteChange({ reconYml, qaJson, block: ['Not A Condition'] })).toThrow(/not tightening only/)
  })
})

describe('proposed cases (recon-suite.md section 9c, cases)', () => {
  const vendorCase = {
    name: 'the agent says: retries on 429',
    request: { method: 'POST', path: '/orders', headers: { 'content-type': 'application/json' }, body: { sku: 'a' } },
    expect: { status: 201 },
    faults: [{ host: 'api.vendor.test', method: 'POST', path: '/v1/send', fault: '429' }],
    effects: [{ host: 'api.vendor.test', method: 'POST', path: '/v1/send', exactly: 1 }],
  }
  const workflowCase = { name: 'nightly sync', workflow: 'wf-sync' }

  it('appends checked cases under names core gives them, and says which it refused by index', () => {
    const { change, refusedCases } = buildSuiteChange({
      reconYml: null,
      qaJson,
      cases: {
        proposed: [
          vendorCase,
          workflowCase,
          { name: 'bad', workflow: 'wf-unknown' },
          { name: 'secret', request: { path: '/x', headers: { authorization: 'Bearer abc' } } },
          { name: 'overlap', request: { path: '/x' }, faults: [{ host: 'h.test', fault: '500' }, { host: 'h.test', fault: '429' }] },
          { name: 'nonsense', request: { path: 'no-slash' } },
          { name: 'reset', request: { method: 'GET', path: '/reset' } },
          { ...vendorCase, name: 'same again' },
        ],
        workflowKeys: ['wf-sync'],
      },
    })
    expect(ReconSuiteChangeSchema.parse(change)).toBeTruthy()
    expect(refusedCases).toEqual([
      { index: 2, reason: 'unknown-workflow' },
      { index: 3, reason: 'header' },
      { index: 4, reason: 'overlapping-faults' },
      { index: 5, reason: 'invalid' },
      { index: 6, reason: 'destructive-get' },
      { index: 7, reason: 'listed' },
    ])
    expect(change!.files.reconYml).toBeUndefined()
    const qa = JSON.parse(change!.files.qaJson!.text) as { steps: QaStep[]; cases: { name: string }[] }
    expect(qa.steps).toHaveLength(1)
    expect(qa.cases.map((c) => c.name)).toEqual([expect.stringMatching(/^case:[0-9a-f]{12} POST$/), expect.stringMatching(/^case:[0-9a-f]{12} workflow$/)])
    expect(change!.files.qaJson!.text).not.toContain('the agent says')
    expect(change!.tightening.map((t) => t.kind)).toEqual(['qa.cases', 'qa.cases'])
    expect(change!.basis.qaJsonHash).toBe(sha(qaJson))
  })

  it('proposes nothing a second time once the case is committed', () => {
    const first = buildSuiteChange({ reconYml: null, qaJson, cases: { proposed: [vendorCase], workflowKeys: [] } })
    const again = buildSuiteChange({ reconYml: null, qaJson: first.change!.files.qaJson!.text, cases: { proposed: [vendorCase], workflowKeys: [] } })
    expect(again.change).toBeNull()
    expect(again.refusedCases).toEqual([{ index: 0, reason: 'listed' }])
  })

  it('leaves a qa.json with no steps key without one', () => {
    const { change } = buildSuiteChange({ reconYml: null, qaJson: '{}\n', cases: { proposed: [workflowCase], workflowKeys: ['wf-sync'] } })
    expect(Object.keys(JSON.parse(change!.files.qaJson!.text) as object)).toEqual(['cases'])
  })

  it('refuses a case that was changed, removed, or appended under a name not its own', () => {
    const { change } = buildSuiteChange({ reconYml: null, qaJson, cases: { proposed: [vendorCase], workflowKeys: [] } })
    const withCase = change!.files.qaJson!.text
    const parsed = JSON.parse(withCase) as { cases: Record<string, unknown>[] }
    const renamed = JSON.stringify({ ...parsed, cases: [{ ...parsed.cases[0], name: 'my own name' }] })
    expect(checkSuiteTightening({ reconYml: null, qaJson }, { reconYml: null, qaJson: renamed })).toMatchObject({ ok: false, reasons: ['.neat/qa.json: cases: not-a-proposal'] })
    const loosened = JSON.stringify({ ...parsed, cases: [{ ...parsed.cases[0], effects: undefined }] })
    expect(checkSuiteTightening({ reconYml: null, qaJson: withCase }, { reconYml: null, qaJson: loosened })).toMatchObject({ ok: false })
    const removed = JSON.stringify({ ...parsed, cases: [] })
    expect(checkSuiteTightening({ reconYml: null, qaJson: withCase }, { reconYml: null, qaJson: removed })).toMatchObject({ ok: false, reasons: ['.neat/qa.json: cases: changed'] })
  })
})
