// Policies from neat.json (ADR-333): every reader of policy.json reads a valid neat.json beside it instead,
// the policy loop reloads when neat.json changes, and the gate's policy proof runs for policies in neat.json.
// A broken neat.json, a symbolic link included, falls back to policy.json for the daemon and the reads, never in the gate.

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sandboxProviders } from '../src/gate-cli.js'
import { evaluateGateProviders } from '../src/gate-providers.js'
import { LeanUnavailableError } from '../src/formal/lean.js'
import { formalGateProviders, policyProofProvider } from '../src/formal/gate-providers.js'
import { getGraph, makeGraph } from '../src/graph.js'
import { loadPolicyFile, loadPolicySources } from '../src/policy.js'
import { readAuthoredPolicies, readPolicySources } from '../src/policy-status.js'
import { readDirectoryPolicySources } from '../src/policy-sources.js'
import { neatJsonState } from '../src/sandbox/neat-json-read.js'
import { neatJsonHoldsPolicies, readPolicySource } from '../src/policy-text.js'
import { startPolicyTriggers } from '../src/policy-triggers.js'
import { classifyChange } from '../src/watch.js'

const policy = (id: string) => ({ id, name: id, severity: 'warning', rule: { type: 'blast-radius', nodeType: 'ServiceNode', maxAffected: 5 } })
const policyJson = JSON.stringify({ version: 1, policies: [policy('from-policy-json')] })
const neatJson = (ids: string[]) => JSON.stringify({ version: 1, policies: ids.map(policy) })

// The prover isn't what these tests are about.
const noLean = { lean: async () => { throw new LeanUnavailableError('offline') } }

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

  it('keeps reading policy.json when neat.json has no policies key, and says so', async () => {
    const dir = await repo({ 'policy.json': policyJson, 'neat.json': JSON.stringify({ version: 1, app: { port: 3000 } }) })
    expect(ids(await loadPolicyFile(path.join(dir, 'policy.json')))).toEqual(['from-policy-json'])
    expect(await readPolicySource(path.join(dir, 'policy.json'))).toMatchObject({ notice: 'the policies come from policy.json: neat.json has no policies key' })
    expect(await neatJsonHoldsPolicies(dir)).toBe(false)
  })

  it('takes an explicitly empty list as no policies, and says policy.json is ignored', async () => {
    const dir = await repo({ 'policy.json': policyJson, 'neat.json': JSON.stringify({ version: 1, policies: [] }) })
    expect(await loadPolicyFile(path.join(dir, 'policy.json'))).toEqual([])
    expect((await readPolicySource(path.join(dir, 'policy.json'))).notice).toBe('policy.json is ignored: neat.json holds the policies')
  })

  it('says nothing when only one of the two files is there', async () => {
    expect((await readPolicySource(path.join(await repo({ 'policy.json': policyJson }), 'policy.json'))).notice).toBeUndefined()
    expect((await readPolicySource(path.join(await repo({ 'neat.json': neatJson(['p']) }), 'policy.json'))).notice).toBeUndefined()
  })

  it('carries the notice to GET /policies, /policies/status and the policy proof', async () => {
    const dir = await repo({ 'policy.json': policyJson, 'neat.json': neatJson(['from-neat-json']) })
    const authored = await readAuthoredPolicies(path.join(dir, 'policy.json'), getGraph('neat-json-policies-notice'))
    expect(authored.ok && authored.body.notice).toBe('policy.json is ignored: neat.json holds the policies')
    const sources = await readPolicySources(path.join(dir, 'policy.json'))
    expect(sources.ok && sources.notice).toBe('policy.json is ignored: neat.json holds the policies')
    const loaded = await loadPolicySources(path.join(dir, 'policy.json'))
    expect(loaded.notice).toBe('policy.json is ignored: neat.json holds the policies')
  })

  it('reads policy.json as before when neat.json is broken, absent, or a symbolic link', async () => {
    const broken = await repo({ 'policy.json': policyJson, 'neat.json': '{"policies":[{"id":"x"}]}' })
    expect(ids(await loadPolicyFile(path.join(broken, 'policy.json')))).toEqual(['from-policy-json'])
    expect((await readPolicySource(path.join(broken, 'policy.json'))).notice).toBe('neat.json is broken (neat.json: policies: invalid_type), so the policies come from policy.json')

    const absent = await repo({ 'policy.json': policyJson })
    expect(ids(await loadPolicyFile(path.join(absent, 'policy.json')))).toEqual(['from-policy-json'])

    const target = await repo({ 'neat.json': neatJson(['elsewhere']) })
    const linked = await repo({ 'policy.json': policyJson })
    await fs.symlink(path.join(target, 'neat.json'), path.join(linked, 'neat.json'))
    expect(ids(await loadPolicyFile(path.join(linked, 'policy.json')))).toEqual(['from-policy-json'])
    expect((await readPolicySource(path.join(linked, 'policy.json'))).notice).toMatch(/^neat\.json is broken \(neat\.json points outside the repository/)
  })

  // The gate's own list of checks, and what each one answers, for a base and a head.
  async function gateChecks(baseDir: string | undefined, headDir: string) {
    const providers = await formalGateProviders({ headDir, headConditions: null, prove: noLean, ...(baseDir ? { baseDir } : {}) })
    const { evaluated } = await evaluateGateProviders(providers, { baseDir: baseDir ?? headDir, headDir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
    return evaluated.map((e) => ({ name: e.condition.name, status: e.condition.status, reason: e.condition.reason, required: e.required, detail: e.condition.detail }))
  }
  // No reason: a host prints a reason's own sentence in place of this detail.
  const notAPass = { name: 'proven-policies', status: 'unknown', reason: undefined, detail: expect.stringMatching(/neat\.json can't be read .*No policy was checked, so this is not a pass/) }

  it.each([
    ['invalid JSON', '{ not json', 'is not valid JSON'],
    ['a misspelled key', JSON.stringify({ version: 1, policys: [] }), 'unknown key "policys", which looks like "policies"'],
    ['the rules under another key', JSON.stringify({ rules: [policy('p1')] }), 'unknown key "rules", which looks like "policies"'],
    ['a misspelled key with an empty list', '{"pollicies":[]}', 'unknown key "pollicies", which looks like "policies"'],
    ['a shorter misspelling', '{"plicies":[]}', 'unknown key "plicies", which looks like "policies"'],
    ['bare rules under another key', JSON.stringify({ rules: [policy('p1').rule] }), 'unknown key "rules", which looks like "policies"'],
    ['policies by name under another key', JSON.stringify({ guards: { p1: policy('p1') } }), 'unknown key "guards", which looks like "policies"'],
    ['a whole policy.json under another key', JSON.stringify({ checks: { version: 1, policies: [policy('p1').rule] } }), 'unknown key "checks", which looks like "policies"'],
    ['policies twice, the last one empty', `{"policies":${JSON.stringify([policy('p1')])},"policies":[]}`, 'a top-level key is written twice: "policies"'],
    ['policies twice, once with an escape', `{"policies":${JSON.stringify([policy('p1')])},"\\u0070olicies":[]}`, 'a top-level key is written twice: "policies"'],
    ['another key twice', '{"app":{"port":1},"app":{}}', 'a top-level key is written twice: "app"'],
    ['a policy that is not one', JSON.stringify({ version: 1, policies: [{ id: 'x' }] }), 'policies: '],
  ])('keeps the policy check in the gate when neat.json is broken and there is no policy.json: %s', async (_what, text, why) => {
    const head = await repo({ 'neat.json': text })
    // Base's policies were in neat.json, or in the policy.json this pull request removes: either way the check blocks.
    for (const base of [await repo({ 'neat.json': neatJson(['p1']) }), await repo({ 'policy.json': policyJson }), undefined]) {
      const checks = await gateChecks(base, head)
      expect(checks).toEqual([{ ...notAPass, required: true }])
      expect(checks[0]!.detail).toContain(why)
    }
  })

  it.each([
    ['a trailing comma', `${neatJson(['new-rule']).slice(0, -1)},}`],
    ['a wrong type', '{"policies":{}}'],
    ['a misspelled key', '{"policys":[]}'],
  ])('never judges the gate on the policy.json beside a broken neat.json: %s', async (_what, text) => {
    const base = await repo({ 'neat.json': neatJson(['new-rule']), 'policy.json': policyJson })
    const head = await repo({ 'neat.json': text, 'policy.json': policyJson })
    // The daemon's read still takes policy.json, and says so.
    expect(ids(await loadPolicyFile(path.join(head, 'policy.json')))).toEqual(['from-policy-json'])
    // Base on policy.json alone, and base as broken as head, had those rules to hold head to as well.
    for (const from of [base, await repo({ 'policy.json': policyJson }), head, undefined]) {
      expect(await gateChecks(from, head)).toEqual([{ ...notAPass, required: true }])
    }
    expect(await gateChecks(await repo({}), head)).toEqual([{ ...notAPass, required: false }])
  })

  it("takes no openapi rules for the sandbox from the policy.json beside a broken neat.json", async () => {
    const withRule = JSON.stringify({ version: 1, policies: [{ id: 'api', name: 'api', severity: 'warning', rule: { type: 'openapi', spec: 'openapi.yaml', checks: ['violated'] } }] })
    const names = async (files: Record<string, string>) => {
      const head = await repo(files)
      return (await sandboxProviders(await repo({}), head, undefined)).map((p) => p.name)
    }
    expect(await names({ 'policy.json': withRule })).toContain('openapi')
    expect(await names({ 'policy.json': withRule, 'neat.json': '{ not json' })).not.toContain('openapi')
  })

  it('reads the rules of a neat.json with a top-level key it does not know, and names the key', async () => {
    const note = `neat.json has a key this version of NEAT doesn't know, left out: "fromANewerNeat"`
    const own = await repo({ 'neat.json': JSON.stringify({ fromANewerNeat: true, policies: [policy('own')] }) })
    expect(await loadPolicySources(path.join(own, 'policy.json'))).toMatchObject({ policies: [{ id: 'own' }], notice: note })
    const beside = await repo({ 'neat.json': '{"fromANewerNeat":true}', 'policy.json': policyJson })
    expect(await loadPolicySources(path.join(beside, 'policy.json'))).toMatchObject({ policies: [{ id: 'from-policy-json' }], notice: `the policies come from policy.json: neat.json has no policies key; ${note}` })
    for (const head of [own, beside]) {
      const [check] = await gateChecks(head, head)
      expect(check).toMatchObject({ name: 'proven-policies', required: true })
      expect(check!.detail).toContain(note)
      expect(check!.detail).not.toContain("can't be read")
    }
    // Inside a policy, an unknown key is still an error.
    const inside = await repo({ 'neat.json': JSON.stringify({ policies: [{ ...policy('own'), sevrity: 'error' }] }) })
    expect(await gateChecks(inside, inside)).toMatchObject([{ status: 'unknown' }])
  })

  it('takes a newer setting, or a key repeated below the top level, for neither policies nor a broken file', async () => {
    const text = '{"notify":[{"type":"slack"}],"journal":{"app":1},"app":{"env":{"A":"{\\"app\\":1, \\"app\\":2}"}},"stubs":[]}'
    const dir = await repo({ 'policy.json': policyJson, 'neat.json': text })
    expect((await readPolicySource(path.join(dir, 'policy.json'))).notice).toContain('left out: "notify", "journal"')
    expect(ids(await loadPolicyFile(path.join(dir, 'policy.json')))).toEqual(['from-policy-json'])
    expect((await neatJsonState(dir)).state).toBe('ok')
  })

  it('says it in the gate without blocking when base had no policies, or could not be read either', async () => {
    const head = await repo({ 'neat.json': '{ not json' })
    for (const files of [{}, { 'neat.json': '{"version":1}' }, { 'neat.json': '{ not json' }] as Record<string, string>[]) {
      expect(await gateChecks(await repo(files), head)).toEqual([{ ...notAPass, required: false }])
    }
  })

  it('takes a neat.json that is a link as unreadable, never as no policies', async () => {
    const base = await repo({ 'neat.json': neatJson(['p1']) })
    const inside = await repo({ 'settings.json': neatJson(['p1']) })
    await fs.symlink('settings.json', path.join(inside, 'neat.json'))
    const outside = await repo({})
    await fs.symlink(path.join(base, 'neat.json'), path.join(outside, 'neat.json'))
    for (const [head, why] of [[inside, 'is a symbolic link'], [outside, 'points outside the repository']] as const) {
      expect(await readPolicySources(path.join(head, 'policy.json'))).toMatchObject({ ok: false })
      const checks = await gateChecks(base, head)
      expect(checks).toEqual([{ ...notAPass, required: true }])
      expect(checks[0]!.detail).toContain(why)
    }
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

  it('never reads a broken neat.json with no policy.json as no policies', async () => {
    const dir = await repo({ 'neat.json': '{ not json' })
    const policyPath = path.join(dir, 'policy.json')
    const source = await readPolicySource(policyPath)
    expect(source.text).toBeNull()
    expect(source.unreadable).toMatch(/^neat\.json can't be read \(neat\.json is not valid JSON\), and there's no policy\.json to fall back to/)
    await expect(loadPolicyFile(policyPath)).rejects.toThrow(/can't be read/)
    expect(await readPolicySources(policyPath)).toMatchObject({ ok: false, error: 'the policies could not be read' })
    const proof = await policyProofProvider().run({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
    expect(proof).toMatchObject({ name: 'proven-policies', status: 'unknown' })
  })

  it('keeps the last policies a running loop read when neat.json breaks with nothing to fall back to', async () => {
    const dir = await repo({ 'neat.json': neatJson(['kept']) })
    const states: Array<{ status: string; ids?: string[] }> = []
    const errors: string[] = []
    const loop = await startPolicyTriggers({
      project: 'neat-json-kept',
      graph: getGraph('neat-json-kept-test'),
      policyPath: path.join(dir, 'policy.json'),
      violationsPath: path.join(dir, 'violations.ndjson'),
      pollMs: 20,
      onLoaded: (st) => states.push(st.status === 'loaded' ? { status: 'loaded', ids: ids(st.policies) } : { status: st.status }),
      onError: (e) => errors.push(e.message),
    })
    try {
      expect(loop.state()).toMatchObject({ status: 'loaded' })
      await new Promise((r) => setTimeout(r, 30))
      await fs.writeFile(path.join(dir, 'neat.json'), '{ broken', 'utf8')
      for (let i = 0; i < 100 && errors.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
      expect(errors.at(-1)).toMatch(/the policies last read stay in force until it's fixed$/)
      const st = loop.state()
      expect(st.status === 'loaded' && ids(st.policies)).toEqual(['kept'])
      expect(states.every((x) => x.status === 'loaded')).toBe(true)
    } finally {
      loop.stop()
    }
  })

  it('starts with the policies unreadable, not empty, when neat.json is already broken', async () => {
    const dir = await repo({ 'neat.json': '{ broken' })
    const errors: string[] = []
    const loop = await startPolicyTriggers({
      project: 'neat-json-fresh',
      graph: getGraph('neat-json-fresh-test'),
      policyPath: path.join(dir, 'policy.json'),
      violationsPath: path.join(dir, 'violations.ndjson'),
      pollMs: 0,
      onError: (e) => errors.push(e.message),
    })
    try {
      expect(loop.state()).toMatchObject({ status: 'invalid' })
      expect(errors.join('\n')).toMatch(/can't be read/)
    } finally {
      loop.stop()
    }
  })
})
