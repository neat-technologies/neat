import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type Policy } from '@neat.is/types'
import { formalGateProviders } from '../src/formal/gate-providers.js'
import { heldPolicies, type DefaultBranch } from '../src/formal/policy-sides.js'
import { evaluateGateProviders } from '../src/gate-providers.js'
import { LeanUnavailableError } from '../src/formal/lean.js'
import { sandboxProviders } from '../src/gate-cli.js'
import type { NeatGraph } from '../src/graph.js'

// neat#2715: a pull request is held to the base branch's policies as well as its own, so it can't
// drop or loosen one for itself. A `block` blast-radius policy is held by the TypeScript evaluator,
// so these run with no Lean: a new violation fails the condition whatever the proof said.

const noLean = { lean: async () => { throw new LeanUnavailableError('offline') } }
const provesAll = { lean: async () => ({}) as never, check: async () => ({ ok: true, output: "'ok' does not depend on any axioms", nonStandardAxioms: [], timedOut: false }) }
const policy = (id: string, over: Partial<Policy> = {}): Policy =>
  ({ id, name: id, severity: 'critical', rule: { type: 'blast-radius', nodeType: NodeType.ServiceNode, maxAffected: 1 }, ...over }) as Policy
const looser = { rule: { type: 'blast-radius', nodeType: NodeType.ServiceNode, maxAffected: 50 } } as Partial<Policy>

function graph(callers: number): NeatGraph {
  const g = new MultiDirectedGraph() as unknown as NeatGraph
  const add = (n: string): void => void g.addNode(`service:${n}`, { id: `service:${n}`, type: NodeType.ServiceNode, name: n, language: 'javascript' } as never)
  add('db')
  for (let i = 0; i < callers; i++) {
    add(`c${i}`)
    const id = `${EdgeType.CALLS}:c${i}->db`
    g.addEdgeWithKey(id, `service:c${i}`, 'service:db', { id, source: `service:c${i}`, target: 'service:db', type: EdgeType.CALLS, provenance: Provenance.EXTRACTED } as never)
  }
  return g
}

let dir: string
let baseDir: string
let headDir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-base-policies-'))
  baseDir = path.join(dir, 'base')
  headDir = path.join(dir, 'head')
  await fs.mkdir(baseDir)
  await fs.mkdir(headDir)
})
afterEach(async () => {
  delete process.env.NEAT_GATE_SUITE_FROM
  await fs.rm(dir, { recursive: true, force: true })
})

const policyJson = (at: string, policies: Policy[]) => fs.writeFile(path.join(at, 'policy.json'), JSON.stringify({ version: 1, policies }))
const neatJson = (at: string, value: unknown) => fs.writeFile(path.join(at, 'neat.json'), JSON.stringify(value))

/** The policy condition for a change that takes `db` from one caller to three, which `maxAffected: 1` forbids. */
async function run(headCallers = 3, over: { baseCallers?: number; defaultBranch?: DefaultBranch; prove?: object } = {}) {
  const provider = (await formalGateProviders({ baseDir, headDir, headConditions: null, prove: (over.prove ?? noLean) as never, ...(over.defaultBranch ? { defaultBranch: over.defaultBranch } : {}) })).find((p) => p.name === 'proven-policies')
  if (!provider) return undefined
  const r = await provider.run({ baseDir, headDir, baseGraph: graph(over.baseCallers ?? 1), headGraph: graph(headCallers) } as never)
  // A result can say it doesn't block, whatever its check is.
  return { ...r, required: r.required ?? provider.required, evidence: r.evidence as Record<string, unknown> }
}

describe("base's policies hold the change (neat#2715)", () => {
  const weakened: Array<[string, () => Promise<void>, { removed: string[]; changed: string[] }]> = [
    ['deletes policy.json', async () => {}, { removed: ['narrow'], changed: [] }],
    ['empties policy.json', () => policyJson(headDir, []), { removed: ['narrow'], changed: [] }],
    ['removes one policy of two', () => policyJson(headDir, [policy('other', looser)]), { removed: ['narrow'], changed: [] }],
    ['loosens the rule', () => policyJson(headDir, [policy('narrow', looser)]), { removed: [], changed: ['narrow'] }],
    ['turns block into log', () => policyJson(headDir, [policy('narrow', { onViolation: 'log' })]), { removed: [], changed: ['narrow'] }],
    ['adds neat.json with no policies', () => neatJson(headDir, { policies: [] }), { removed: ['narrow'], changed: [] }],
  ]
  for (const [what, write, policyChanges] of weakened) {
    it(`fails a change that ${what} and breaks the rule`, async () => {
      await policyJson(baseDir, [policy('narrow')])
      await write()
      const r = await run()
      expect(r).toMatchObject({ status: 'fail', required: true, evidence: { policyChanges } })
      expect(r!.detail).toContain(`this change ${policyChanges.removed.length ? 'removes' : 'changes'} the policy narrow`)
      expect(r!.detail).toContain('merge the policy change first and the code after')
    })
  }

  // The ways a change can end up with no policies and nobody noticing (review of #2656), from a base with them in
  // either file. Each keeps the check in the run, required, and never a pass: a broken file is unknown, a gone one is judged.
  const rules = JSON.stringify([policy('narrow')])
  const gone: Array<[string, string | undefined, 'unknown' | 'fail', string]> = [
    ['misspells the key', `{"pollicies":${rules}}`, 'unknown', 'looks like "policies"'],
    ['misspells the key over an empty list', '{"plicies":[]}', 'unknown', 'looks like "policies"'],
    ['puts bare rules under another key', JSON.stringify({ rules: [policy('narrow').rule] }), 'unknown', 'looks like "policies"'],
    ['leaves an empty list under another key', '{"rules":[]}', 'fail', 'removes the policy narrow'],
    ['writes the key twice, the last one empty', `{"policies":${rules},"policies":[]}`, 'unknown', 'written twice'],
    ['deletes the file', undefined, 'fail', 'removes the policy narrow'],
  ]
  for (const from of ['policy.json', 'neat.json']) {
    for (const [what, text, status, says] of gone) {
      it(`never loses ${from}'s policies when the change ${what}`, async () => {
        await (from === 'policy.json' ? policyJson(baseDir, [policy('narrow')]) : neatJson(baseDir, { policies: [policy('narrow')] }))
        if (text !== undefined) await fs.writeFile(path.join(headDir, 'neat.json'), text)
        const r = await run()
        expect(r).toMatchObject({ status, required: true })
        expect(r!.detail).toContain(says)
      })
    }
  }

  it('names a removed policy when the change breaks nothing', async () => {
    await policyJson(baseDir, [policy('narrow')])
    const r = await run(1)
    expect(r!.status).not.toBe('fail')
    expect(r!.detail).toContain('removes the policy narrow')
  })

  it('reads a move to neat.json, a new id and a tighter action as no change', async () => {
    await policyJson(baseDir, [policy('narrow', { onViolation: 'log' })])
    await neatJson(headDir, { policies: [policy('renamed', { description: 'moved' })] })
    const r = await run()
    expect(r!.status).toBe('fail')
    expect(r!.evidence.policyChanges).toBeUndefined()
    expect(r!.detail).not.toContain('this change')
  })

  it("keeps base's version and head's apart, so one's old violation can't hide the other's new one", () => {
    const held = heldPolicies([policy('narrow')], [policy('narrow', looser)])
    expect(held.policies.map((p) => p.id)).toEqual(['narrow', 'narrow [as on the base branch]'])
  })

  it("checks and names a project's first policies without deciding the pull request", async () => {
    await policyJson(headDir, [policy('narrow')])
    const r = await run()
    expect(r).toMatchObject({ status: 'fail', required: false, evidence: { firstPolicies: true } })
    expect(r!.detail).toContain("the project's first policies")
  })

  it('lets policies decide when the base may not be the default branch', async () => {
    process.env.NEAT_GATE_SUITE_FROM = 'none'
    await policyJson(headDir, [policy('narrow')])
    const r = await run()
    expect(r).toMatchObject({ status: 'fail', required: true })
    expect(r!.detail).not.toContain('first policies')
  })

  // The change breaks none of its own rules. No Lean here, so the prover is a stub that holds everything.
  it("never passes, and never blocks, a repair when base's policies can't be read", async () => {
    await neatJson(baseDir, { policies: 'none' })
    await policyJson(baseDir, [policy('narrow')])
    await neatJson(headDir, { policies: [policy('narrow')] })
    const provider = (await formalGateProviders({ baseDir, headDir, headConditions: null, prove: provesAll })).filter((p) => p.name === 'proven-policies')
    const { evaluated } = await evaluateGateProviders(provider, { baseDir, headDir, baseGraph: graph(1), headGraph: graph(1) } as never)
    expect(evaluated).toMatchObject([{ required: false, condition: { status: 'unknown' } }])
    expect(evaluated[0]!.condition.reason).toBeUndefined()
    expect(evaluated[0]!.condition.detail).toMatch(/^this change breaks none of its own policies; the base branch's policies can't be read \(.+\), so NEAT didn't check this change against them and this is not a pass/)
  })

  it('blocks a change that breaks its own policies when base\'s can\'t be read', async () => {
    await fs.writeFile(path.join(baseDir, 'policy.json'), '{ "secret-name": ')
    await policyJson(headDir, [policy('narrow')])
    const r = await run()
    expect(r).toMatchObject({ status: 'fail', required: true })
    expect(r!.detail).toContain("the base branch's policies can't be read")
    expect(JSON.stringify(r)).not.toContain('secret-name')
  })

  it("is unknown when base's can't be read and head has none", async () => {
    await fs.writeFile(path.join(baseDir, 'policy.json'), '{')
    expect(await run()).toMatchObject({ status: 'unknown', required: true })
  })

  it('stays out of a run where neither side has policies', async () => {
    expect(await run()).toBeUndefined()
  })
})

describe("the default branch's policies hold a change into another branch too (neat#2715)", () => {
  let mainDir: string
  const onMain = (): DefaultBranch => ({ dir: mainDir })
  beforeEach(async () => {
    mainDir = path.join(dir, 'main')
    await fs.mkdir(mainDir)
    process.env.NEAT_GATE_SUITE_FROM = 'none'
  })

  it('fails a change into a branch that has no policies when it breaks one', async () => {
    await policyJson(mainDir, [policy('narrow')])
    const r = await run(3, { defaultBranch: onMain() })
    expect(r).toMatchObject({ status: 'fail', required: true, evidence: { defaultPolicies: ['narrow'] } })
    expect(r!.detail).toContain("this change is also held to the default branch's policy narrow")
    // The change removed nothing: its base never had it.
    expect(r!.detail).not.toContain('removes')
    expect(r!.evidence).not.toHaveProperty('policyChanges')
  })

  it('takes the stricter action when base has the same rule with a looser one', async () => {
    const looseAction = policy('narrow', { onViolation: 'log' })
    await policyJson(mainDir, [policy('narrow')])
    for (const at of [baseDir, headDir]) await policyJson(at, [looseAction])
    const r = await run(3, { defaultBranch: onMain() })
    expect(r).toMatchObject({ status: 'fail', required: true, evidence: { defaultPolicies: ['narrow [as on the default branch]'] } })
    // Whichever side is stricter holds, once.
    const held = (b: Policy[], h: Policy[], d: Policy[]) => heldPolicies(b, h, d).policies.map((p) => [p.id, p.onViolation ?? 'block'])
    expect(held([looseAction], [], [policy('narrow')])).toEqual([['narrow', 'block']])
    expect(held([policy('narrow')], [], [looseAction])).toEqual([['narrow', 'block']])
    expect(held([policy('narrow')], [], [policy('narrow')])).toEqual([['narrow', 'block']])
  })

  it("applies both when the rules differ and neither can be called the stricter", async () => {
    for (const at of [baseDir, headDir]) await policyJson(at, [policy('narrow', looser)])
    await policyJson(mainDir, [policy('narrow')])
    expect(heldPolicies([policy('narrow', looser)], [policy('narrow', looser)], [policy('narrow')]).policies.map((p) => p.id)).toEqual(['narrow', 'narrow [as on the default branch]'])
    expect((await run(3, { defaultBranch: onMain() }))!.status).toBe('fail')
    // Three sides with one id and three rules stay three policies.
    const third = policy('narrow', { rule: { type: 'blast-radius', nodeType: NodeType.ServiceNode, maxAffected: 9 } } as Partial<Policy>)
    expect(heldPolicies([third], [policy('narrow', looser)], [policy('narrow')]).policies.map((p) => p.id)).toEqual(['narrow', 'narrow [as on the base branch]', 'narrow [as on the default branch]'])
  })

  it("doesn't count a break the branch already had", async () => {
    await policyJson(mainDir, [policy('narrow')])
    expect((await run(3, { baseCallers: 3, defaultBranch: onMain(), prove: provesAll }))!.status).toBe('pass')
  })

  it("is unknown, and doesn't block, when they can't be read", async () => {
    await policyJson(baseDir, [policy('narrow')])
    await policyJson(headDir, [policy('narrow')])
    await fs.writeFile(path.join(mainDir, 'policy.json'), '{"secret": ')
    for (const [branch, why] of [[onMain(), "its policy.json can't be parsed"], [{ why: "NEAT can't find that branch here" }, "NEAT can't find that branch here"]] as const) {
      const r = await run(1, { defaultBranch: branch, prove: provesAll })
      expect(r).toMatchObject({ status: 'unknown', required: false })
      expect(r).not.toHaveProperty('reason')
      expect(r!.detail).toBe(`this change breaks none of its own policies or the base branch's; the default branch's policies can't be read (${why}), so NEAT didn't check this change against them and this is not a pass`)
      // Base's still decide a change that breaks them.
      expect(await run(3, { defaultBranch: branch })).toMatchObject({ status: 'fail' })
    }
  })

  it("says so when they can't be read and no other side has any", async () => {
    const r = await run(1, { defaultBranch: { why: "NEAT can't find that branch here" } })
    expect(r).toMatchObject({ status: 'unknown', required: false })
    expect(r!.detail).toBe("the default branch's policies can't be read (NEAT can't find that branch here) and neither this change nor its base has any, so no policy was checked and this is not a pass")
  })

  it("lets a branch's first policies decide when the default branch has some", async () => {
    delete process.env.NEAT_GATE_SUITE_FROM
    await policyJson(mainDir, [policy('other', looser)])
    await policyJson(headDir, [policy('narrow')])
    expect(await run(3, { defaultBranch: onMain() })).toMatchObject({ status: 'fail', required: true })
  })

  it("judges an openapi rule by the default branch's copy of a spec neither side has", async () => {
    // A branch made without the spec, and a change into it: leaving the rule out would let any such branch escape it.
    await policyJson(mainDir, [policy('api', { rule: { type: 'openapi', spec: 'openapi.json', service: 'db', checks: ['undeclared'] } } as unknown as Partial<Policy>)])
    await fs.writeFile(path.join(mainDir, 'openapi.json'), JSON.stringify({ openapi: '3.0.3', info: { title: 'db', version: '1' }, paths: { '/a': { get: { responses: { 200: { description: 'ok' } } } } } }))
    const prove = { ...provesAll, check: async () => ({ ok: true, output: "'ok' does not depend on any axioms\n'okspec' does not depend on any axioms", nonStandardAxioms: [], timedOut: false }) }
    const r = await run(1, { defaultBranch: onMain(), prove })
    expect(r).toMatchObject({ status: 'pass', required: true, evidence: { defaultPolicies: ['api'], encoded: ['api'] } })
    expect(r!.detail).toContain("openapi.json isn't on this branch, so the default branch's copy was used")
    // Unreadable there: the rule holds nothing, so it fails closed.
    await fs.writeFile(path.join(mainDir, 'openapi.json'), '{')
    expect(await run(1, { defaultBranch: onMain(), prove })).toMatchObject({ status: 'unknown', required: true, evidence: { encoded: [] } })
  })

  it("names an openapi rule for a spec no side has, and isn't blocked by it", async () => {
    const api = policy('api', { rule: { type: 'openapi', spec: 'openapi.json', checks: ['violated'] } } as unknown as Partial<Policy>)
    await policyJson(mainDir, [api, policy('narrow')])
    const r = await run(1, { defaultBranch: onMain(), prove: provesAll })
    expect(r!.status).toBe('pass')
    expect(r!.detail).toContain("the default branch's policy api can't be checked here, because neither this branch nor the default branch has the API description named there")
    // A spec the change removed is the change's to answer for.
    await fs.writeFile(path.join(baseDir, 'openapi.json'), '{}')
    expect((await run(1, { defaultBranch: onMain(), prove: provesAll }))!.detail).not.toContain("can't be checked here")
  })
})

describe("the sandbox openapi check takes base's rules too", () => {
  const spec = policy('spec', { rule: { type: 'openapi', spec: 'openapi.yaml', service: 'api' } } as Partial<Policy>)
  const openapi = async () => (await sandboxProviders(baseDir, headDir, undefined)).find((p) => p.name === 'openapi')

  it('stays in the run, required, when the change drops the rule', async () => {
    await policyJson(baseDir, [spec])
    await policyJson(headDir, [])
    expect((await openapi())?.required).toBe(true)
  })

  it('stays in the run, required, when only the default branch has the rule', async () => {
    const mainDir = path.join(dir, 'main')
    await fs.mkdir(mainDir)
    await policyJson(mainDir, [spec])
    const onMain = async () => (await sandboxProviders(baseDir, headDir, undefined, undefined, undefined, { dir: mainDir })).find((p) => p.name === 'openapi')
    expect(await onMain()).toBeUndefined() // no side has the spec
    await fs.writeFile(path.join(mainDir, 'openapi.yaml'), 'openapi: 3.0.3')
    expect((await onMain())?.required).toBe(true)
  })

  it("isn't required for the project's first rules", async () => {
    await policyJson(headDir, [spec])
    expect((await openapi())?.required).toBe(false)
  })
})
