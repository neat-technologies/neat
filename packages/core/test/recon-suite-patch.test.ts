import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import type { FlowProposal } from '@neat.is/types'
import { SuitePatchError, patchSuiteFiles, selectPatch, suiteBasisOf } from '../src/sandbox/recon-suite-patch.js'

// Applying a flow proposal to qa.json and recon.yml (recon-flows.md section 5; recon_suite_propose).

const A = `flow:${'a'.repeat(12)}`
const B = `flow:${'b'.repeat(12)}`
const step = (ref: string, n: number, p: string) => ({ name: `${ref} ${n}/1 GET ${p}`, request: { method: 'GET', path: p } })

describe('suiteBasisOf', () => {
  it("hashes recon.yml's text (the empty string when absent) and counts qa.json's steps", () => {
    expect(suiteBasisOf(null, null)).toEqual({ qaSteps: 0, reconFileHash: createHash('sha256').update('').digest('hex') })
    expect(suiteBasisOf('flows: {}\n', JSON.stringify({ steps: [1, 2] })).qaSteps).toBe(2)
    expect(() => suiteBasisOf(null, '{ nope')).toThrow(SuitePatchError)
  })
})

describe('patchSuiteFiles', () => {
  it('appends steps and refs, keeping comments, order and other keys, and never repeating a ref', () => {
    const yml = '# suite\nchecks:\n  ui: warn # keep\nflows:\n  add:\n    - ' + A + '\n  skip: []\n'
    const out = patchSuiteFiles({ reconYml: yml, qaJson: JSON.stringify({ app: { port: 3000 }, steps: [] }), steps: [step(B, 1, '/')], refs: [A, B] })
    expect(out.reconYml).toContain('# suite')
    expect(out.reconYml).toContain('ui: warn # keep')
    expect(out.reconYml.match(new RegExp(A, 'g'))).toHaveLength(1)
    expect(out.reconYml).toContain(B)
    expect(out.reconYml.indexOf('checks')).toBeLessThan(out.reconYml.indexOf('flows'))
    expect(JSON.parse(out.qaJson)).toEqual({ app: { port: 3000 }, steps: [step(B, 1, '/')] })
  })

  it('creates both files when absent', () => {
    const out = patchSuiteFiles({ reconYml: null, qaJson: null, steps: [step(A, 1, '/cart')], refs: [A] })
    expect(out.reconYml).toBe(`flows:\n  add:\n    - ${A}\n`)
    expect(JSON.parse(out.qaJson)).toEqual({ steps: [step(A, 1, '/cart')] })
  })

  it('refuses a recon.yml it would have to reshape', () => {
    expect(() => patchSuiteFiles({ reconYml: 'flows:\n  add: nope\n', qaJson: null, steps: [], refs: [A] })).toThrow(SuitePatchError)
    expect(() => patchSuiteFiles({ reconYml: '- a list\n', qaJson: null, steps: [], refs: [A] })).toThrow(SuitePatchError)
    expect(() => patchSuiteFiles({ reconYml: null, qaJson: '[]', steps: [], refs: [A] })).toThrow(SuitePatchError)
  })
})

describe('selectPatch', () => {
  const proposal = {
    add: [
      { ref: A, qaSteps: [step(A, 1, '/a')] },
      { ref: B, qaSteps: [step(B, 1, '/b')] },
    ],
    patch: { qa: { steps: [step(A, 1, '/a'), step(B, 1, '/b')] }, recon: { flows: { add: [A, B] } } },
  } as unknown as FlowProposal

  it('takes every proposed flow, or only the refs named, and refuses one not proposed', () => {
    expect(selectPatch(proposal).refs).toEqual([A, B])
    expect(selectPatch(proposal, [B])).toEqual({ steps: [step(B, 1, '/b')], refs: [B] })
    expect(() => selectPatch(proposal, [`flow:${'c'.repeat(12)}`])).toThrow(/not in this proposal/)
  })
})
