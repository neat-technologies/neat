import { describe, it, expect } from 'vitest'
import { QaStepSchema } from '@neat.is/types'
import { checkFlowSteps, flowStepName, flowToSteps, parseFlowStepName, planQaSteps, UNSEEDED_CLASSES } from '../src/sandbox/flow-steps.js'

// A mined flow as sandbox steps (recon-flows.md section 4, neat#1984).
const g = (pathTemplate: string, statusClass: '2xx' | '3xx' | '4xx' | '5xx' = '2xx', method = 'GET') => ({ method, pathTemplate, statusClass })

describe('flowToSteps', () => {
  it('turns each step into the route with stand-in path values, expecting any non-5xx answer unseeded', () => {
    const r = flowToSteps([g('/login'), g('/users/:id'), g('/cart/{item}', '3xx')])
    expect(r.cut).toBeUndefined()
    expect(r.steps).toEqual([
      { name: 'GET /login', request: { method: 'GET', path: '/login' }, expect: { class: ['2xx', '3xx', '4xx'] } },
      { name: 'GET /users/:id', request: { method: 'GET', path: '/users/1' }, expect: { class: ['2xx', '3xx', '4xx'] } },
      { name: 'GET /cart/{item}', request: { method: 'GET', path: '/cart/1' }, expect: { class: ['2xx', '3xx', '4xx'] } },
    ])
    for (const step of r.steps!) expect(QaStepSchema.safeParse(step).success).toBe(true)
    expect(UNSEEDED_CLASSES).toEqual(['2xx', '3xx', '4xx'])
  })

  it('on seeded data expects the class production most often saw', () => {
    const r = flowToSteps([g('/login'), g('/cart', '3xx')], { seeded: true })
    expect(r.steps!.map((s) => s.expect)).toEqual([{ class: ['2xx'] }, { class: ['3xx'] }])
  })

  it('cuts at the first unsafe method and keeps a safe prefix of two or more', () => {
    const r = flowToSteps([g('/a'), g('/b'), g('/checkout', '2xx', 'POST'), g('/c')])
    expect(r.steps!.map((s) => s.name)).toEqual(['GET /a', 'GET /b'])
    expect(r.cut).toEqual({ at: 2, reason: 'method' })
  })

  it('cuts at a destructive GET, core words and the suite\'s', () => {
    expect(flowToSteps([g('/a'), g('/b'), g('/logout')]).cut).toEqual({ at: 2, reason: 'destructive-get' })
    expect(flowToSteps([g('/a'), g('/b'), g('/export')], { denyWords: ['export'] }).cut).toEqual({ at: 2, reason: 'destructive-get' })
    expect(flowToSteps([g('/a'), g('/deleted-items')]).cut).toBeUndefined()
  })

  it('drops a flow cut to fewer than two steps, and says where', () => {
    expect(flowToSteps([g('/a'), g('/logout'), g('/b')])).toEqual({ steps: null, cut: { at: 1, reason: 'destructive-get' } })
    expect(flowToSteps([g('/a', '2xx', 'POST'), g('/b')])).toEqual({ steps: null, cut: { at: 0, reason: 'method' } })
  })

  it('takes HEAD as safe and upper-cases the method', () => {
    expect(flowToSteps([g('/a', '2xx', 'head'), g('/b', '2xx', 'get')]).steps!.map((s) => s.request.method)).toEqual(['HEAD', 'GET'])
  })
})

describe('planQaSteps', () => {
  const A = 'flow:aaaaaaaaaaaa'
  const B = 'flow:bbbbbbbbbbbb'
  const s = (name: string, from: 'base' | 'head' | 'caller' = 'head') => ({ step: { name, request: { path: '/' } }, from })
  const names = (plan: ReturnType<typeof planQaSteps>) => (plan.ok ? plan.run.map((x) => x.step.name) : plan.reason)
  const set = [s('login', 'base'), s(`${A} 2/2 GET /b`, 'base'), s(`${A} 1/2 GET /a`, 'base'), s('health'), s(`${B} 1/2 GET /c`), s(`${B} 2/2 GET /d`)]

  it("leaves out what the suite's flows.skip names, a flow whole, and lists it", () => {
    const plan = planQaSteps(set, { accepted: [A, B], skip: [A, 'step:health'] })
    expect(names(plan)).toEqual(['login', `${B} 1/2 GET /c`, `${B} 2/2 GET /d`])
    expect(plan).toMatchObject({ ranFlows: [B], denied: [{ ref: A, reason: 'suite-skip', steps: 2 }, { ref: 'step:health', reason: 'suite-skip', steps: 1 }] })
  })

  it('with no selection runs every accepted flow, each as a block in n/k order where it first stands', () => {
    const plan = planQaSteps(set, { accepted: [A, B] })
    expect(names(plan)).toEqual(['login', `${A} 1/2 GET /a`, `${A} 2/2 GET /b`, 'health', `${B} 1/2 GET /c`, `${B} 2/2 GET /d`])
    expect(plan).toMatchObject({ ranFlows: [A, B], skippedFlows: [] })
  })

  it('with a selection runs only the selected flows, and every other step as before', () => {
    const plan = planQaSteps(set, { accepted: [A, B], selected: [B] })
    expect(names(plan)).toEqual(['login', 'health', `${B} 1/2 GET /c`, `${B} 2/2 GET /d`])
    expect(plan).toMatchObject({ ranFlows: [B], skippedFlows: [A] })
    expect(names(planQaSteps(set, { accepted: [A, B], selected: [] }))).toEqual(['login', 'health'])
  })

  it('skips a flow whole when a step now matches base deny words, and reports it (recon-flows.md section 5)', () => {
    const p = (name: string, path: string, method?: string) => ({ step: { name, request: { path, ...(method ? { method } : {}) } }, from: 'head' as const })
    const steps = [
      p('login', '/login'),
      p(`${A} 1/2 GET /orders`, '/orders'),
      p(`${A} 2/2 GET /orders/:id/archive`, '/orders/1/archive'),
      p(`${B} 1/2 GET /c`, '/c'),
      p(`${B} 2/2 GET /d`, '/d'),
    ]
    // Accepted before `archive` joined the list: it ran then.
    expect(planQaSteps(steps, { accepted: [A, B] })).toMatchObject({ ranFlows: [A, B], denied: [] })
    const plan = planQaSteps(steps, { accepted: [A, B] }, ['archive'])
    expect(names(plan)).toEqual(['login', `${B} 1/2 GET /c`, `${B} 2/2 GET /d`])
    expect(plan).toMatchObject({ ok: true, ranFlows: [B], skippedFlows: [], denied: [{ ref: A, reason: 'destructive-get' }] })
  })

  it("applies core's words, matches the path never the cut name, and skips a lone step alone", () => {
    const p = (name: string, path: string, method?: string) => ({ step: { name, request: { path, ...(method ? { method } : {}) } }, from: 'head' as const })
    const longName = `${A} 1/2 GET /${'x'.repeat(120)}`.slice(0, 100)
    const steps = [
      p('sign out', '/logout'),
      p('search', '/search?q=reset'),
      p('delete by post', '/items/1/delete', 'POST'),
      p(longName, `/${'x'.repeat(120)}/purge`),
      p(`${A} 2/2 GET /b`, '/b'),
    ]
    const plan = planQaSteps(steps, { accepted: [A] })
    // A query string isn't the path; a POST is never a destructive GET; the cut name lost `purge`, the path didn't.
    expect(names(plan)).toEqual(['search', 'delete by post'])
    expect(plan).toMatchObject({ denied: [{ ref: 'step:sign out', reason: 'destructive-get' }, { ref: A, reason: 'destructive-get' }] })
  })

  it('never judges a flow selection left out', () => {
    const p = (name: string, path: string) => ({ step: { name, request: { path } }, from: 'head' as const })
    const plan = planQaSteps([p(`${A} 1/2 GET /a`, '/a'), p(`${A} 2/2 GET /logout`, '/logout')], { accepted: [A], selected: [] })
    expect(plan).toMatchObject({ ranFlows: [], skippedFlows: [A], denied: [] })
  })

  it('a step using the reserved prefix for a flow flows.add does not accept is malformed', () => {
    expect(planQaSteps(set, { accepted: [A] })).toEqual({ ok: false, reason: `a QA step is named after ${B}, which flows.add does not accept` })
    expect(planQaSteps([s(`${A} 1/1 GET /a`)], { accepted: [] }).ok).toBe(false)
  })

  it('an accepted flow with no committed steps, or a missing or repeated position, is malformed', () => {
    expect(planQaSteps([s('login')], { accepted: [A] })).toEqual({ ok: false, reason: `${A} is in flows.add, but no QA step carries it` })
    expect(planQaSteps([s(`${A} 1/2 GET /a`)], { accepted: [A] }).ok).toBe(false)
    // A head that edits a base flow step leaves both in the base-then-head set: a repeat.
    expect(planQaSteps([s(`${A} 1/2 GET /a`, 'base'), s(`${A} 2/2 GET /b`, 'base'), s(`${A} 2/2 GET /b loosened`, 'head')], { accepted: [A] })).toEqual({
      ok: false,
      reason: `${A}'s QA steps are missing or repeat a position (a change that edits an accepted flow's step repeats it)`,
    })
    expect(planQaSteps([s(`${A} 1/2 GET /a`), s(`${A} 2/3 GET /b`)], { accepted: [A] }).ok).toBe(false)
  })

  it('checkFlowSteps is the one malformed rule, and planQaSteps answers what it does', () => {
    const cases: Array<[ReturnType<typeof s>[], string[]]> = [[set, [A]], [[s('login')], [A]], [[s(`${A} 1/2 GET /a`)], [A]]]
    for (const [steps, accepted] of cases) {
      const checked = checkFlowSteps(steps, accepted)
      expect(checked.ok).toBe(false)
      expect(planQaSteps(steps, { accepted })).toEqual(checked)
    }
    expect(checkFlowSteps(set, [A, B]).ok).toBe(true)
  })

  it('reads a step name the way flowStepName writes it, and leaves other names alone', () => {
    expect(parseFlowStepName(flowStepName(A, 2, 3, 'GET /x'))).toEqual({ ref: A, n: 3, k: 3 })
    for (const plain of ['login', 'flow:short 1/2 x', 'flow:aaaaaaaaaaaa 0/2 x', 'flow:aaaaaaaaaaaa1/2 x']) expect(parseFlowStepName(plain)).toBeNull()
  })
})
