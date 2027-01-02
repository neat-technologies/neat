// neat.json (ADR-333): the schema, and the converter from the old settings files. One case per old file shape,
// plus what stays out of the file and what a malformed file gives. No reader uses neat.json yet.

import { describe, expect, it } from 'vitest'
import { NeatJsonSchema } from '@neat.is/types'
import { convertToNeatJson } from '../src/sandbox/neat-json-convert.js'

const qa = {
  app: { start: 'npm start', port: 3000, ready: { path: '/health', timeoutSeconds: 60 }, env: { NODE_ENV: 'test' } },
  routes: { methods: ['GET', 'HEAD', 'POST'] },
  steps: [{ name: 'sign up', request: { method: 'POST', path: '/users', body: '{"email":"a@example.test"}' }, expect: { status: 201 } }],
  cases: [{ name: 'vendor down', request: { method: 'GET', path: '/items' }, faults: [{ host: 'api.vendor.test', method: 'GET', path: '/v1/items', fault: '500' }] }],
}

const stubs = { fixtures: [{ host: 'api.vendor.test', method: 'GET', path: '/v1/items/{id}', status: 200, body: { id: 1 } }] }

const reconYml = [
  'version: 1',
  'budgets:',
  '  minutes: 20',
  '  fixAttempts: 2',
  'personas: [expert]',
  'platforms: [web]',
  'flows:',
  '  add: ["flow:3f9a1c0b7d2e"]',
  '  skip: ["step:legacy probe"]',
  '  deny: [archive]',
  'checks:',
  '  replay: warn',
  'testData:',
  '  database: seeded',
  '  seed: db/seed.sql',
  'autoMerge:',
  '  classes: [advisory-bump]',
  '',
].join('\n')

const policy = {
  version: 1,
  policies: [{ id: 'p-blast', name: 'blast', severity: 'warning', rule: { type: 'blast-radius', nodeType: 'ServiceNode', maxAffected: 5 } }],
}

describe('convertToNeatJson', () => {
  it('carries qa.json, stubs.json, recon.yml and policy.json into one valid file', () => {
    const out = convertToNeatJson({
      qa: JSON.stringify(qa),
      stubs: JSON.stringify(stubs),
      recon: reconYml,
      policy: JSON.stringify(policy),
    })
    expect(out.problems).toEqual([])
    expect(out.carried).toEqual(['.neat/qa.json', '.neat/stubs.json', '.neat/recon.yml', 'policy.json'])
    expect(out.neatJson).toEqual({
      version: 1,
      app: qa.app,
      routes: qa.routes,
      steps: qa.steps,
      cases: qa.cases,
      stubs: stubs.fixtures,
      journeys: { add: ['flow:3f9a1c0b7d2e'], skip: ['step:legacy probe'], deny: ['archive'] },
      recon: {
        budgets: { minutes: 20, fixAttempts: 2 },
        personas: ['expert'],
        platforms: ['web'],
        checks: { replay: 'warn' },
        testData: { database: 'seeded', seed: 'db/seed.sql' },
        autoMerge: { classes: ['advisory-bump'] },
      },
      policies: policy.policies,
    })
    // What is written parses back to the same thing.
    expect(NeatJsonSchema.parse(JSON.parse(out.text))).toEqual(out.neatJson)
    expect(out.text.endsWith('}\n')).toBe(true)
  })

  it('gives just the version when the repository has none of the files', () => {
    const out = convertToNeatJson({})
    expect(out.neatJson).toEqual({ version: 1 })
    expect(out.text).toBe('{\n  "version": 1\n}\n')
    expect(out.carried).toEqual([])
    expect(out.problems).toEqual([])
  })

  it('leaves out empty parts: no fixtures, no policies, an empty recon.yml', () => {
    const out = convertToNeatJson({ stubs: '{"fixtures":[]}', policy: '{"version":1,"policies":[]}', recon: '' })
    expect(out.neatJson).toEqual({ version: 1 })
    expect(out.carried).toEqual(['.neat/stubs.json', '.neat/recon.yml', 'policy.json'])
  })

  it('names a top-level qa.json key neat.json has no place for, and carries the rest', () => {
    const out = convertToNeatJson({ qa: JSON.stringify({ ...qa, notes: 'keep me' }) })
    expect(out.problems).toEqual(['.neat/qa.json: notes: not a neat.json key, left out'])
    expect(out.neatJson.app).toEqual(qa.app)
    expect(JSON.stringify(out)).not.toContain('keep me')
  })

  it('takes nothing from a malformed file and names the file and key path, never the value', () => {
    const secret = 'sk_live_do_not_echo'
    const out = convertToNeatJson({
      qa: JSON.stringify({ app: { port: secret } }),
      stubs: '{ not json',
      recon: 'budgets:\n  minutes: !!js/function "x"\n',
      policy: JSON.stringify({ version: 1, policies: [policy.policies[0], policy.policies[0]] }),
    })
    expect(out.neatJson).toEqual({ version: 1 })
    expect(out.carried).toEqual([])
    expect(out.problems).toHaveLength(4)
    expect(out.problems[0]).toMatch(/^\.neat\/qa\.json: app\.port: invalid_type$/)
    expect(out.problems[1]).toBe('.neat/stubs.json: not valid JSON')
    expect(out.problems[2]).toBe('.neat/recon.yml: not valid YAML')
    expect(out.problems[3]).toMatch(/^policy\.json: policies\.1\.id: /)
    expect(JSON.stringify(out.problems)).not.toContain(secret)
  })

  it('one malformed file does not stop the others', () => {
    const out = convertToNeatJson({ qa: '{', stubs: JSON.stringify(stubs) })
    expect(out.carried).toEqual(['.neat/stubs.json'])
    expect(out.neatJson.stubs).toEqual(stubs.fixtures)
    expect(out.problems).toEqual(['.neat/qa.json: not valid JSON'])
  })

  it('names and leaves out an unknown key on a policy or a rule, and writes no default the author left out', () => {
    const written = {
      version: 1,
      policies: [
        { id: 'p-blast', name: 'blast', severity: 'warning', sevrity: 'error', rule: { type: 'blast-radius', nodeType: 'ServiceNode', maxAffected: 5, maxAfected: 2 } },
        { id: 'p-owner', name: 'owned', severity: 'info', rule: { type: 'ownership', nodeType: 'ServiceNode' } },
      ],
    }
    const out = convertToNeatJson({ policy: JSON.stringify(written) })
    // In the order zod reports them: the rule's own key comes before the policy's.
    expect(out.problems).toEqual([
      'policy.json: policies.0.rule.maxAfected: not a neat.json key, left out',
      'policy.json: policies.0.sevrity: not a neat.json key, left out',
    ])
    expect(out.carried).toEqual(['policy.json'])
    const text = JSON.parse(out.text) as { policies: Record<string, unknown>[] }
    expect(text.policies[0]).toEqual({ id: 'p-blast', name: 'blast', severity: 'warning', rule: { type: 'blast-radius', nodeType: 'ServiceNode', maxAffected: 5 } })
    // ownership's `field` defaults to `owner`: the file says nothing the author didn't, and a reader still gets it.
    expect(text.policies[1]).toEqual(written.policies[1])
    expect((out.neatJson.policies?.[1]?.rule as { field?: string }).field).toBe('owner')
  })

  it('keeps recorded traffic and stated conditions out of the file and hands them back untouched', () => {
    const traffic = '{"requests":[{"method":"GET","path":"/users/1","status":200}]}'
    const conditions = '[{"kind":"no-path","from":"service:web","to":"database:orders"}]'
    const out = convertToNeatJson({ traffic, conditions })
    expect(out.neatJson).toEqual({ version: 1 })
    expect(out.stored).toEqual({ traffic, conditions })
    expect(out.text).not.toContain('requests')
  })
})

describe('NeatJsonSchema', () => {
  it('rejects a key it does not name, at the top and inside a part', () => {
    expect(NeatJsonSchema.safeParse({ qa: {} }).success).toBe(false)
    expect(NeatJsonSchema.safeParse({ recon: { flows: {} } }).success).toBe(false)
    expect(NeatJsonSchema.safeParse({ journeys: { other: [] } }).success).toBe(false)
    expect(NeatJsonSchema.safeParse({ behaviour: { retries: 3 } }).success).toBe(false)
  })

  it('rejects an unknown key on a policy and on a rule, which policy.json would drop', () => {
    const p = policy.policies[0]!
    expect(NeatJsonSchema.safeParse({ policies: [p] }).success).toBe(true)
    expect(NeatJsonSchema.safeParse({ policies: [{ ...p, sevrity: 'error' }] }).success).toBe(false)
    expect(NeatJsonSchema.safeParse({ policies: [{ ...p, rule: { ...p.rule, maxAfected: 2 } }] }).success).toBe(false)
  })

  it('takes journey, flow and step references, and only the ruled behaviour values', () => {
    expect(NeatJsonSchema.safeParse({ journeys: { add: ['journey:0123456789ab', 'flow:3f9a1c0b7d2e', 'step:sign up'] } }).success).toBe(true)
    expect(NeatJsonSchema.safeParse({ journeys: { add: ['journey:xyz'] } }).success).toBe(false)
    expect(NeatJsonSchema.safeParse({ behaviour: { training: { pullRequests: 10 }, flaky: 'note', sniperFixes: 'branch' } }).success).toBe(true)
    expect(NeatJsonSchema.safeParse({ behaviour: { flaky: 'ignore' } }).success).toBe(false)
    expect(NeatJsonSchema.safeParse({ behaviour: { sniperFixes: 'main' } }).success).toBe(false)
  })

  it('keeps the rules of the files it replaces: duplicate fixtures, duplicate policy ids, an unwarnable check', () => {
    const fixture = stubs.fixtures[0]
    expect(NeatJsonSchema.safeParse({ stubs: [fixture, fixture] }).success).toBe(false)
    expect(NeatJsonSchema.safeParse({ policies: [policy.policies[0], policy.policies[0]] }).success).toBe(false)
    expect(NeatJsonSchema.safeParse({ recon: { checks: { security: 'warn' } } }).success).toBe(false)
  })
})
