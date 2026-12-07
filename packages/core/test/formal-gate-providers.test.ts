import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SecurityDiff } from '@neat.is/types'
import { formalGateProviders } from '../src/formal/gate-providers.js'
import { LeanUnavailableError } from '../src/formal/lean.js'
import { gateFromCheckouts, type GateCheckoutsDeps } from '../src/pr-verdict.js'

// ADR-281's proof conditions on the gate seam. They are registered conditionally
// (proven-policies only when the head has a policy.json, stated-conditions only when the
// agent stated conditions), and once registered they are required and fail closed.

const noLean = { lean: async () => { throw new LeanUnavailableError('offline') } }

const cleanDiff = (): SecurityDiff =>
  ({
    advisories: 'mirror', asOf: '2026-11-30T00:00:00Z', stale: 0, errors: [],
    base: { ref: 'base', inventory: 0 }, head: { ref: 'head', inventory: 0 },
    introduced: [], removed: [], stillPresent: [], context: { introduced: [], removed: [] },
  }) as SecurityDiff

const deps: GateCheckoutsDeps = {
  extract: async () => ({ extractionErrors: 0, skippedFiles: 0 }),
  scanDiff: async () => cleanDiff(),
}

let dir: string
let baseDir: string
let headDir: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-formal-gate-'))
  baseDir = path.join(dir, 'base')
  headDir = path.join(dir, 'head')
  await fs.mkdir(baseDir)
  await fs.mkdir(headDir)
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('formal gate providers', () => {
  it('registers nothing without a policy.json or stated conditions', async () => {
    expect(await formalGateProviders({ headDir })).toEqual([])
  })

  it('registers proven-policies only when the head has a policy.json', async () => {
    await fs.writeFile(path.join(headDir, 'policy.json'), JSON.stringify({ version: 1, policies: [] }))
    const providers = await formalGateProviders({ headDir })
    expect(providers.map((p) => [p.name, p.required, p.section])).toEqual([['proven-policies', true, 'proofs']])
  })

  it('does not take a policy.json directory for a policy file', async () => {
    await fs.mkdir(path.join(headDir, 'policy.json'))
    expect(await formalGateProviders({ headDir })).toEqual([])
  })

  it('registers stated-conditions only when conditions are given', async () => {
    const conditionsFile = path.join(dir, 'conditions.json')
    const providers = await formalGateProviders({ headDir, conditionsFile })
    expect(providers.map((p) => [p.name, p.required])).toEqual([['stated-conditions', true]])
  })

  it('fails the verdict closed when a registered proof cannot run', async () => {
    await fs.writeFile(
      path.join(headDir, 'policy.json'),
      JSON.stringify({
        version: 1,
        policies: [{ id: 'own', name: 'own', severity: 'error', rule: { type: 'ownership', nodeType: 'ServiceNode', field: 'owner' } }],
      }),
    )
    const conditionsFile = path.join(dir, 'conditions.json')
    await fs.writeFile(conditionsFile, JSON.stringify([{ kind: 'no-new-node-of-type', nodeType: 'ServiceNode' }]))
    const providers = await formalGateProviders({ headDir, conditionsFile, prove: noLean })
    const verdict = await gateFromCheckouts({ baseDir, headDir, gate: { tests: 'pass' }, providers, deps })

    const byName = Object.fromEntries(verdict.conditions.map((c) => [c.name, c.status]))
    expect(byName['proven-policies']).toBe('unknown')
    expect(byName['stated-conditions']).toBe('unknown')
    expect(verdict.passed).toBe(false)
    // The detail says the toolchain is missing, apart from a claim Lean rejected.
    for (const c of verdict.conditions.filter((c) => c.name === 'proven-policies' || c.name === 'stated-conditions')) {
      expect(c.detail).toBe('Lean toolchain unavailable: offline')
    }
  })
})
