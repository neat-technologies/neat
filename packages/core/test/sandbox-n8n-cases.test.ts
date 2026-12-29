import { describe, it, expect } from 'vitest'
import { QaCaseSchema } from '@neat.is/types'
import { executeScript, isN8nCase, judgeWorkflowCase, SERVER_ENV, serverScript, webhookWorkflows } from '../src/sandbox/n8n-cases.js'
import { DEFAULT_LIMITS } from '../src/sandbox/docker.js'
import { n8nEnv, n8nInstanceArgs } from '../src/sandbox/n8n-run.js'
import { withWebhookIds } from '../src/sandbox/n8n-plan.js'
import type { StubLogRow } from '../src/sandbox/stub-server.js'

// Cases that reach n8n (sandbox-qa.md section 10, ADR-313 step C).

describe('which cases reach n8n, and their shape', () => {
  it('takes a webhook case by service n8n and a workflow case by workflow', () => {
    expect(isN8nCase({ name: 'a', service: 'n8n', request: { path: '/webhook/x' } })).toBe(true)
    expect(isN8nCase({ name: 'b', workflow: 'wf1' })).toBe(true)
    expect(isN8nCase({ name: 'c', request: { path: '/x' } })).toBe(false)
  })

  it('takes a request or a workflow, exactly one, and no expect, service or profiles with a workflow', () => {
    expect(QaCaseSchema.safeParse({ name: 'w', workflow: 'wf1', effects: [{ host: 'slack.com', method: 'POST', path: '/api/chat.postMessage', exactly: 1 }] }).success).toBe(true)
    expect(QaCaseSchema.safeParse({ name: 'w', request: { path: '/x' }, workflow: 'wf1' }).success).toBe(false)
    expect(QaCaseSchema.safeParse({ name: 'w' }).success).toBe(false)
    expect(QaCaseSchema.safeParse({ name: 'w', workflow: 'wf1', expect: { status: 200 } }).success).toBe(false)
    expect(QaCaseSchema.safeParse({ name: 'w', workflow: 'wf1', service: 'n8n' }).success).toBe(false)
  })
})

describe('the instance scripts', () => {
  it('publishes only the webhook workflows before starting the server', () => {
    const s = serverScript(['wfA', 'wfB'], true)
    expect(s).toMatch(/import:credentials/)
    expect(s).toMatch(/n8n publish:workflow --id=wfA/)
    expect(s).toMatch(/n8n publish:workflow --id=wfB/)
    expect(s.trim().endsWith('exec n8n start')).toBe(true)
    expect(s).not.toMatch(/update:workflow/)
    expect(s).toMatch(/publish:workflow --id=wfA > \/dev\/null 2>&1 \|\| \{ echo wfA > \/home\/node\/neat-publish-failed; exit 4; \}/)
  })

  it('listens on IPv4, so the server starts on a host with no IPv6', () => {
    const args = n8nInstanceArgs({ name: 'i', id: 'r', network: 'n', image: 'img', env: { ...n8nEnv('k'), ...SERVER_ENV }, limits: DEFAULT_LIMITS, alias: 'n8n' })
    expect(args).toContain('N8N_LISTEN_ADDRESS=0.0.0.0')
    expect(args).not.toContain('--publish')
  })

  it('runs a workflow case once, to its own output file', () => {
    expect(executeScript('wfS', false)).toMatch(/timeout 120 n8n execute --id wfS > \/home\/node\/neat-out\/run\.out/)
  })

  it('picks the workflows with an enabled webhook trigger', () => {
    const e = (key: string, type: string, disabled = false) => ({ w: { wid: key, key, name: key, service: 's', file: `${key}.json` }, id: key, json: {}, original: {}, nodes: [{ name: 'T', type, ...(disabled ? { disabled } : {}) }] })
    expect(webhookWorkflows([e('a', 'n8n-nodes-base.webhook'), e('b', 'n8n-nodes-base.scheduleTrigger'), e('c', 'n8n-nodes-base.webhook', true)]).map((x) => x.id)).toEqual(['a'])
  })
})

describe('webhook ids in the imported copy', () => {
  it("gives a webhook node without one a stable id, and keeps an export's own", () => {
    const wf = { nodes: [{ name: 'Hook', type: 'n8n-nodes-base.webhook' }, { name: 'Own', type: 'n8n-nodes-base.webhook', webhookId: 'kept' }, { name: 'S', type: 'n8n-nodes-base.set' }] }
    const a = withWebhookIds(wf, 'k').nodes as Array<Record<string, unknown>>
    expect(a[0]!.webhookId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)
    expect((withWebhookIds(wf, 'k').nodes as Array<Record<string, unknown>>)[0]!.webhookId).toBe(a[0]!.webhookId)
    expect((withWebhookIds(wf, 'other').nodes as Array<Record<string, unknown>>)[0]!.webhookId).not.toBe(a[0]!.webhookId)
    expect(a[1]!.webhookId).toBe('kept')
    expect(a[2]!.webhookId).toBeUndefined()
    expect((wf.nodes[0] as Record<string, unknown>).webhookId).toBeUndefined()
  })
})

describe("a workflow case's run against its stub log", () => {
  const row = (host: string, extra: Partial<StubLogRow> = {}): StubLogRow => ({ host, method: 'POST', path: '/x', status: 200, ms: 1, ...extra })
  const covered = new Set(['Pick', 'Post', 'Shape'])
  const hosts = new Map<string, string[]>([['Post', ['slack.com']], ['Pick', []]])
  const err = (at: string) => ({ status: 'error' as const, erroredAt: at, nodes: {} })

  it('lets a completed run go on to the side effects', () => {
    expect(judgeWorkflowCase('c', { status: 'success', nodes: {} }, covered, hosts, [])).toBeNull()
  })

  it('fails a local error at a covered node, and one whose every call a fixture or fault answered', () => {
    expect(judgeWorkflowCase('c', err('Pick'), covered, hosts, [])).toMatchObject({ status: 'fail' })
    expect(judgeWorkflowCase('c', err('Post'), covered, hosts, [row('slack.com', { template: '/api/chat.postMessage' })])).toMatchObject({ status: 'fail' })
    expect(judgeWorkflowCase('c', err('Post'), covered, hosts, [row('slack.com', { fault: { kind: 'status', status: 500 } as never })])).toMatchObject({ status: 'fail' })
  })

  it('is unknown for a local error when any call in the case got the default answer upstream', () => {
    // Slack accepts {}, then a Code node reads a field {} lacks and throws (neat-5a on #2161).
    expect(judgeWorkflowCase('c', err('Pick'), covered, hosts, [row('slack.com')])).toMatchObject({ status: 'unknown' })
    expect(judgeWorkflowCase('c', err('Pick'), covered, hosts, [row('slack.com', { template: '/api/chat.postMessage' })])).toMatchObject({ status: 'fail' })
  })

  it("is unknown after a NEAT pack's answer, never a fail: the stand-in may be what the workflow choked on", () => {
    const packed = row('slack.com', { template: '/api/chat.postMessage', pack: 'slack@1' })
    const r = judgeWorkflowCase('c', err('Post'), covered, hosts, [packed])
    expect(r).toMatchObject({ status: 'unknown' })
    expect(r!.detail).toContain("NEAT's Slack pack v1")
    expect(judgeWorkflowCase('c', err('Pick'), covered, hosts, [packed])).toMatchObject({ status: 'unknown' })
    // A fault the case named is the case's own answer, pack or not.
    expect(judgeWorkflowCase('c', err('Post'), covered, hosts, [row('slack.com', { fault: '500', pack: 'slack@1' })])).toMatchObject({ status: 'fail' })
  })

  it("is unknown after the stub's default answer, at an uncovered node, or with no call to attribute", () => {
    expect(judgeWorkflowCase('c', err('Post'), covered, hosts, [row('slack.com')])).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(judgeWorkflowCase('c', err('Post'), covered, hosts, [row('slack.com', { template: '/a' }), row('slack.com')])).toMatchObject({ status: 'unknown' })
    expect(judgeWorkflowCase('c', err('Notion'), covered, hosts, [])).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    expect(judgeWorkflowCase('c', err('Post'), covered, hosts, [])).toMatchObject({ status: 'unknown' })
    expect(judgeWorkflowCase('c', { status: 'error', nodes: {} }, covered, hosts, [])).toMatchObject({ status: 'unknown' })
    expect(judgeWorkflowCase('c', null, covered, hosts, [])).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
  })

  it("names a workflow n8n execute can't start as the case's plan, not the stub's decision (sandbox-qa.md)", () => {
    expect(judgeWorkflowCase('c', { status: 'not-startable', nodes: {} } as never, covered, hosts, [])).toMatchObject({ status: 'unknown', reason: 'no-runtime-plan' })
  })
})
