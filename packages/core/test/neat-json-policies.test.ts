// Policies from neat.json (ADR-333): every reader of policy.json reads a valid neat.json beside it instead,
// the policy loop reloads when neat.json changes, and the gate's policy proof runs for policies in neat.json.
// A broken neat.json falls back to policy.json; one that is a symbolic link isn't read.

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formalGateProviders } from '../src/formal/gate-providers.js'
import { getGraph } from '../src/graph.js'
import { loadPolicyFile } from '../src/policy.js'
import { readDirectoryPolicySources } from '../src/policy-sources.js'
import { neatJsonHoldsPolicies } from '../src/policy-text.js'
import { startPolicyTriggers } from '../src/policy-triggers.js'
import { classifyChange } from '../src/watch.js'

const policy = (id: string) => ({ id, name: id, severity: 'warning', rule: { type: 'blast-radius', nodeType: 'ServiceNode', maxAffected: 5 } })
const policyJson = JSON.stringify({ version: 1, policies: [policy('from-policy-json')] })
const neatJson = (ids: string[]) => JSON.stringify({ version: 1, policies: ids.map(policy) })

const made: string[] = []
afterEach(async () => {
  for (const dir of made.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

async function repo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-json-policies-'))
  made.push(dir)
  for (const [rel, text] of Object.entries(files)) await fs.writeFile(path.join(dir, rel), text, 'utf8')
  return dir
}

const ids = (policies: { id: string }[]) => policies.map((p) => p.id)

describe('policies from neat.json', () => {
  it('reads neat.json instead of policy.json when it is valid, in each reader', async () => {
    const dir = await repo({ 'policy.json': policyJson, 'neat.json': neatJson(['from-neat-json']) })
    expect(ids(await loadPolicyFile(path.join(dir, 'policy.json')))).toEqual(['from-neat-json'])
    const sources = await readDirectoryPolicySources(dir)
    expect(sources.status === 'loaded' && ids(sources.policies)).toEqual(['from-neat-json'])
  })

  it('a valid neat.json without policies means no policies, as an absent policy.json would', async () => {
    const dir = await repo({ 'policy.json': policyJson, 'neat.json': '{"version":1}' })
    expect(await loadPolicyFile(path.join(dir, 'policy.json'))).toEqual([])
    expect(await neatJsonHoldsPolicies(dir)).toBe(false)
  })

  it('reads policy.json as before when neat.json is broken, absent, or a symbolic link', async () => {
    const broken = await repo({ 'policy.json': policyJson, 'neat.json': '{"policies":[{"id":"x"}]}' })
    expect(ids(await loadPolicyFile(path.join(broken, 'policy.json')))).toEqual(['from-policy-json'])

    const absent = await repo({ 'policy.json': policyJson })
    expect(ids(await loadPolicyFile(path.join(absent, 'policy.json')))).toEqual(['from-policy-json'])

    const target = await repo({ 'neat.json': neatJson(['elsewhere']) })
    const linked = await repo({ 'policy.json': policyJson })
    await fs.symlink(path.join(target, 'neat.json'), path.join(linked, 'neat.json'))
    expect(ids(await loadPolicyFile(path.join(linked, 'policy.json')))).toEqual(['from-policy-json'])
  })

  it("registers the gate's policy proof when only neat.json holds policies", async () => {
    const onlyNeatJson = await repo({ 'neat.json': neatJson(['p1']) })
    expect(await neatJsonHoldsPolicies(onlyNeatJson)).toBe(true)
    const names = (await formalGateProviders({ headDir: onlyNeatJson, headConditions: null })).map((p) => p.name)
    expect(names).toContain('proven-policies')

    const none = await repo({ 'neat.json': '{"version":1}' })
    expect((await formalGateProviders({ headDir: none, headConditions: null })).map((p) => p.name)).not.toContain('proven-policies')
  })

  it('treats a change to neat.json as a policy change, and the loop reloads on it', async () => {
    expect(classifyChange('neat.json')).toEqual(new Set(['policies']))

    const dir = await repo({ 'neat.json': neatJson(['first']) })
    const loaded: string[][] = []
    const loop = await startPolicyTriggers({
      project: 'neat-json',
      graph: getGraph('neat-json-policies-test'),
      policyPath: path.join(dir, 'policy.json'),
      violationsPath: path.join(dir, 'violations.ndjson'),
      pollMs: 20,
      onLoaded: (state) => {
        if (state.status === 'loaded') loaded.push(ids(state.policies))
      },
    })
    try {
      expect(loaded.at(-1)).toEqual(['first'])
      await new Promise((r) => setTimeout(r, 30))
      await fs.writeFile(path.join(dir, 'neat.json'), neatJson(['first', 'second']), 'utf8')
      for (let i = 0; i < 100 && loaded.at(-1)?.length !== 2; i++) await new Promise((r) => setTimeout(r, 20))
      expect(loaded.at(-1)).toEqual(['first', 'second'])
    } finally {
      loop.stop()
    }
  })
})
