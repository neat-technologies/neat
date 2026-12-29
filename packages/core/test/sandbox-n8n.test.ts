import { describe, it, expect } from 'vitest'
import { importId, n8nEnv, n8nInstanceArgs, n8nRunScript } from '../src/sandbox/n8n-run.js'
import { DEFAULT_LIMITS } from '../src/sandbox/docker.js'
import { SLACK_PACK } from '../src/sandbox/packs/slack.js'
import {
  isCovered,
  nodeCoverage,
  judgeN8nWorkflows,
  n8nStubHosts,
  N8N_PLACEHOLDER,
  placeholderCredentials,
  reduceExecuteOutput,
  startableCopy,
  WAY_OUT,
  type WorkflowRun,
} from '../src/sandbox/n8n-plan.js'

// The n8n-workflows check's pure half (sandbox-qa.md section 5, ADR-294, ADR-313 step B).

const code = (jsCode: string, language?: string) => ({ name: 'C', type: 'n8n-nodes-base.code', parameters: { jsCode, ...(language ? { language } : {}) } })

describe('which nodes are covered', () => {
  const served = { hosts: new Set(['api.example.com', 'slack.com']) }

  it('covers local node types, and a node whose every index host the stub serves', () => {
    expect(isCovered({ name: 'S', type: 'n8n-nodes-base.set' }, undefined, served)).toBe(true)
    expect(isCovered({ name: 'H', type: 'n8n-nodes-base.httpRequest' }, { hosts: ['api.example.com'], unknown: false }, served)).toBe(true)
  })

  it("covers a vendor node only when a repo fixture or a pack answers its hosts, never on the stub's {} alone", () => {
    const slack = { name: 'V', type: 'n8n-nodes-base.slack' }
    const index = { hosts: ['slack.com'], unknown: false }
    expect(isCovered(slack, index, served)).toBe(false)
    expect(isCovered(slack, index, { ...served, fixtureHosts: new Set(['slack.com']) })).toBe(true)
    expect(nodeCoverage(slack, index, { ...served, packs: [SLACK_PACK] })).toEqual({
      covered: true,
      packs: [{ ref: 'slack@1', label: "NEAT's Slack pack v1", hosts: ['slack.com'] }],
    })
    // A pack measured against another node type doesn't cover this one, even on its hosts.
    expect(isCovered(slack, index, { ...served, packs: [{ ...SLACK_PACK, nodes: ['n8n-nodes-base.other'] }] })).toBe(false)
    // A pack never stands in for a host the stub doesn't serve.
    expect(isCovered(slack, index, { hosts: new Set(), packs: [SLACK_PACK] })).toBe(false)
  })

  it('leaves unknown: an unserved host, an expression URL, no index host, and a non-HTTP node', () => {
    expect(isCovered({ name: 'H', type: 'n8n-nodes-base.httpRequest' }, { hosts: ['api.example.com', 'other.example.org'], unknown: false }, served)).toBe(false)
    expect(isCovered({ name: 'H', type: 'n8n-nodes-base.httpRequest' }, { hosts: [], unknown: true }, served)).toBe(false)
    expect(isCovered({ name: 'N', type: 'n8n-nodes-base.notion' }, { hosts: [], unknown: false }, served)).toBe(false)
    expect(isCovered({ name: 'P', type: 'n8n-nodes-base.postgres' }, undefined, served)).toBe(false)
  })

  it('covers a JavaScript Code node only when its code names no way out', () => {
    expect(isCovered(code('return items.map((i) => ({ json: { n: i.json.n * 2 } }))'), undefined, served)).toBe(true)
    // Every form caught, the indirect ones included (neat-5a on #2146).
    for (const src of [
      'await this.helpers.httpRequest({ url })',
      "const h = this['helpers']; await h.request(x)",
      'const r = await fetch(u)',
      "const axios = require('axios')",
      "const m = await import('node:https')",
      'new XMLHttpRequest()',
      'new WebSocket(u)',
    ]) {
      expect(WAY_OUT.test(src)).toBe(true)
      expect(isCovered(code(src), undefined, served)).toBe(false)
    }
    expect(isCovered(code('return items', 'python'), undefined, served)).toBe(false)
    expect(isCovered({ name: 'C', type: 'n8n-nodes-base.code', parameters: {} }, undefined, served)).toBe(false)
  })

  it('serves every host either side gives a node', () => {
    const base = new Map([['A', { hosts: ['b.example.com'] }]])
    const head = new Map([['A', { hosts: ['a.example.com', 'b.example.com'] }]])
    expect(n8nStubHosts(base, head)).toEqual(['a.example.com', 'b.example.com'])
  })
})

describe('placeholder credentials', () => {
  it('writes one per referenced id, with fixed placeholder values and never the display name', () => {
    const creds = placeholderCredentials([
      { name: 'A', type: 't', credentials: { slackApi: { id: 'c2', name: 'Real Slack' } as never } },
      { name: 'B', type: 't', credentials: { httpHeaderAuth: { id: 'c1' }, slackApi: { id: 'c2' } } },
      { name: 'C', type: 't', credentials: { 'bad type!': { id: 'c3' } } },
    ])
    expect(creds.map((c) => [c.id, c.type])).toEqual([['c1', 'httpHeaderAuth'], ['c2', 'slackApi']])
    expect(JSON.stringify(creds)).not.toContain('Real Slack')
    const { oauthTokenData, ...fields } = creds[0]!.data
    expect(Object.values(fields).every((v) => v === N8N_PLACEHOLDER)).toBe(true)
    // n8n refuses an OAuth2 credential with no token data before any call, so each carries a placeholder one.
    expect(oauthTokenData).toEqual({ access_token: N8N_PLACEHOLDER, refresh_token: N8N_PLACEHOLDER, token_type: 'Bearer', expires_in: 3599 })
  })

  it("gives a Google service account the run's signing key, the same for every credential in the process", () => {
    const creds = placeholderCredentials([
      { name: 'A', type: 't', credentials: { googleApi: { id: 'g1' } } },
      { name: 'B', type: 't', credentials: { googleApi: { id: 'g2' }, slackApi: { id: 's1' } } },
    ])
    const [g1, g2, s1] = creds
    expect(String(g1!.data.privateKey)).toMatch(/^-----BEGIN PRIVATE KEY-----/)
    expect(g2!.data.privateKey).toBe(g1!.data.privateKey)
    expect(g1!.data.email).toBe(`${N8N_PLACEHOLDER}@example.com`)
    expect(s1!.data.privateKey).toBeUndefined()
  })
})

describe('reading one n8n execute', () => {
  const out = (body: object) => ['Startup log line', '{', ...JSON.stringify(body, null, 2).split('\n').slice(1, -1), '}', 'trailing log'].join('\n')

  it('takes the run JSON between the bare braces and counts items per node', () => {
    const r = reduceExecuteOutput(out({
      status: 'success',
      data: { resultData: { runData: {
        Start: [{ executionStatus: 'success', data: { main: [[{ json: {} }]] } }],
        Fetch: [{ executionStatus: 'success', data: { main: [[{ json: { secret: 'BODY' } }, { json: {} }], null] } }],
      } } },
    }), 0)
    expect(r).toEqual({ status: 'success', nodes: { Start: { ran: true, items: 1 }, Fetch: { ran: true, items: 2 } } })
    expect(JSON.stringify(r)).not.toContain('BODY')
  })

  it('names the node it errored on, and is not-started when there is no run JSON', () => {
    const r = reduceExecuteOutput(out({ data: { resultData: { runData: { Start: [{ executionStatus: 'success', data: { main: [[{}]] } }], Call: [{ executionStatus: 'error' }] }, lastNodeExecuted: 'Call' } } }), 1)
    expect(r.status).toBe('error')
    expect(r.erroredAt).toBe('Call')
    expect(reduceExecuteOutput('The workflow with the id "x" does not exist.', 1)).toEqual({ status: 'not-started', nodes: {} })
  })
})

describe('starting a workflow n8n execute can run', () => {
  const wf = (trigger: string) => ({
    id: 'w1',
    nodes: [{ id: 't', name: 'Every hour', type: trigger, typeVersion: 1.2, position: [0, 0], parameters: { rule: { interval: [{}] } } }, { name: 'Next', type: 'n8n-nodes-base.set', typeVersion: 3, parameters: {} }],
    connections: { 'Every hour': { main: [[{ node: 'Next', type: 'main', index: 0 }]] } },
  })

  it('swaps a clock trigger for a Manual Trigger of the same name, keeping its connections', () => {
    const copy = startableCopy(wf('n8n-nodes-base.scheduleTrigger'))!
    const nodes = copy.nodes as Array<Record<string, unknown>>
    expect(nodes[0]).toEqual({ id: 't', name: 'Every hour', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} })
    expect(copy.connections).toEqual(wf('x').connections)
    for (const t of ['cron', 'interval']) expect(startableCopy(wf(`n8n-nodes-base.${t}`))).not.toBeNull()
  })

  it('leaves a Manual Trigger workflow as it is, and starts no webhook or app-triggered one', () => {
    const manual = wf('n8n-nodes-base.manualTrigger')
    expect(startableCopy(manual)).toEqual(manual)
    expect(startableCopy(wf('n8n-nodes-base.webhook'))).toBeNull()
    expect(startableCopy(wf('n8n-nodes-base.stripeTrigger'))).toBeNull()
  })
})

describe('the verdict, base against head', () => {
  const run = (status: WorkflowRun['status'], nodes: WorkflowRun['nodes'], erroredAt?: string): WorkflowRun => ({ status, nodes, ...(erroredAt ? { erroredAt } : {}) })
  const ok = { ran: true, items: 1 }

  it('passes when nothing covered regressed, and counts coverage', () => {
    const r = judgeN8nWorkflows([{ key: 'k', name: 'W', base: run('success', { A: ok, B: ok }), head: run('success', { A: ok, B: ok }), covered: new Set(['A']), nodeCount: 2 }])
    expect(r).toMatchObject({ status: 'pass', coverage: { covered: 1, total: 2 } })
  })

  it('fails a workflow that completed on base and errors on head at a covered node, and only then', () => {
    const base = run('success', { A: ok, B: ok })
    expect(judgeN8nWorkflows([{ key: 'k', name: 'W', base, head: run('error', { A: ok, B: { ran: true, items: 0 } }, 'B'), covered: new Set(['A', 'B']) , nodeCount: 2 }]).status).toBe('fail')
    const unjudged = judgeN8nWorkflows([{ key: 'k', name: 'W', base, head: run('error', { A: ok, B: { ran: true, items: 0 } }, 'B'), covered: new Set(['A']) , nodeCount: 2 }])
    // It errored at a node the stub can't serve, and nothing else was compared: never a pass.
    expect(unjudged.status).toBe('unknown')
    expect(unjudged).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(unjudged.detail).toMatch(/nothing was judged.*errored on head at a node the stub can't serve/)
  })

  it('fails a covered node that stops running or changes its item count; never an uncovered one', () => {
    const base = run('success', { A: ok, B: ok })
    expect(judgeN8nWorkflows([{ key: 'k', name: 'W', base, head: run('success', { A: ok }), covered: new Set(['A', 'B']) , nodeCount: 2 }]).detail).toMatch(/B ran on base and not on head/)
    expect(judgeN8nWorkflows([{ key: 'k', name: 'W', base, head: run('success', { A: { ran: true, items: 3 }, B: ok }), covered: new Set(['A', 'B']) , nodeCount: 2 }]).detail).toMatch(/A gave 1 items on base and 3 on head/)
    expect(judgeN8nWorkflows([{ key: 'k', name: 'W', base, head: run('success', { A: ok }), covered: new Set(['A']) , nodeCount: 2 }]).status).toBe('pass')
  })

  it('counts a webhook-started workflow as not judged, and its nodes in the coverage total', () => {
    const r = judgeN8nWorkflows([
      { key: 'k', name: 'W', base: run('success', { A: ok }), head: run('success', { A: ok }), covered: new Set(['A']), nodeCount: 1 },
      { key: 'h', name: 'Hooked', base: run('not-startable', {}), head: run('not-startable', {}), covered: new Set(), nodeCount: 3 },
      { key: 'c', name: 'Callee', base: { status: 'not-startable', startedBy: 'caller', nodes: {} }, head: { status: 'not-startable', startedBy: 'caller', nodes: {} }, covered: new Set(), nodeCount: 2 },
    ])
    expect(r).toMatchObject({ status: 'pass', coverage: { covered: 1, total: 6 } })
    expect(r.detail).toMatch(/^1 of 3 workflows compared.*Hooked \(h\): started by a webhook or an app trigger.*Callee \(c\): started by another workflow, run through its caller/)
  })

  it("counts a workflow that couldn't start as not judged, never a pass of it", () => {
    const r = judgeN8nWorkflows([{ key: 'k', name: 'W', base: run('not-started', {}), head: run('success', {}), covered: new Set() , nodeCount: 2 }])
    expect(r.status).toBe('unknown')
    expect(r.detail).toMatch(/nothing was judged \(0 of 1 workflows ran\).*could not start/)
  })

  it('is unknown, never a pass, when no covered node ran on base, however many workflows held', () => {
    const r = judgeN8nWorkflows([
      { key: 'k', name: 'W', base: run('success', { A: ok }), head: run('success', { A: ok }), covered: new Set(), nodeCount: 1 },
      { key: 'h', name: 'Hooked', base: run('not-startable', {}), head: run('not-startable', {}), covered: new Set(), nodeCount: 3 },
    ])
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged', coverage: { note: expect.stringMatching(/none ran, so nothing was judged/) } })
    expect(r.detail).toMatch(/^no covered workflow node ran, so nothing was judged \(1 of 2 workflows ran\)/)
  })

  it("judges a workflow new in this change on head alone: a clean run passes, said to be new", () => {
    const r = judgeN8nWorkflows([{ key: 'n', name: 'Fresh', base: null, head: run('success', { A: ok, B: ok }), covered: new Set(['A', 'B']), nodeCount: 2, isNew: true }])
    expect(r.status).toBe('pass')
    expect(r.detail).toMatch(/1 new in this change, no base to compare: Fresh \(n\)/)
  })

  it('fails a new workflow whose covered node errors on head, and leaves an uncovered error unjudged', () => {
    const bad = judgeN8nWorkflows([{ key: 'n', name: 'Fresh', base: null, head: run('error', { A: ok, B: { ran: true, items: 0 } }, 'B'), covered: new Set(['A', 'B']), nodeCount: 2, isNew: true }])
    expect(bad.status).toBe('fail')
    expect(bad.detail).toMatch(/Fresh \(n\): new in this change, errored on head at B/)
    const uncovered = judgeN8nWorkflows([{ key: 'n', name: 'Fresh', base: null, head: run('error', { A: ok, B: { ran: true, items: 0 } }, 'B'), covered: new Set(['A']), nodeCount: 2, isNew: true }])
    expect(uncovered).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
  })
})

describe('the run', () => {
  it('sets only the offline-key settings and limits, never a host value', () => {
    const env = n8nEnv('k123')
    expect(env).toMatchObject({ N8N_ENV_FEAT_ENCRYPTION_KEY_ROTATION: 'false', N8N_ENCRYPTION_KEY: 'k123' })
    expect(Object.keys(env).every((k) => k.startsWith('N8N_') || k.startsWith('EXECUTIONS_'))).toBe(true)
  })

  it('runs the instance as uid 1000 by number, capped, with no capabilities and nothing mounted', () => {
    const args = n8nInstanceArgs({ name: 'i', id: 'r1', network: 'net', image: 'img', env: { A: 'b' }, limits: DEFAULT_LIMITS })
    expect(args[args.indexOf('--user') + 1]).toBe('1000:1000')
    expect(args).toEqual(expect.arrayContaining(['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--network', 'net', '--label', 'neat-sandbox=r1']))
    expect(args.some((a) => a === '-v' || a === '--volume' || a === '--mount' || a === '-p' || a === '--publish' || a === '--env-file')).toBe(false)
    expect(args.slice(-4)).toEqual(['--entrypoint', 'sh', 'img', '/tmp/neat/run.sh'])
  })

  it('imports under its own id when keyed by it, else under one derived from the key', () => {
    expect(importId({ wid: 'w', key: 'wfA0001', name: 'A', service: 's', file: 'a.json' }, 'wfA0001')).toBe('wfA0001')
    expect(importId({ wid: 'w', key: 's/flows/a.json', name: 'A', service: 's', file: 'flows/a.json' }, null)).toMatch(/^neat[0-9a-f]{12}$/)
  })

  it('imports, then runs each workflow with a time limit, each output to its own file', () => {
    const s = n8nRunScript(['a1', 'b2'], true)
    expect(s).toMatch(/import:credentials/)
    expect(s).toMatch(/timeout \d+ n8n execute --id a1 > \/home\/node\/neat-out\/a1\.out/)
    expect(n8nRunScript(['a1'], false)).not.toMatch(/import:credentials/)
  })
})
