import { describe, it, expect } from 'vitest'
import { CasesEvidenceSchema, N8nWorkflowsEvidenceSchema, N8N_EVIDENCE_NODES_LIMIT, type N8nWorkflowEvidence } from '@neat.is/types'
import { boundN8nEvidence, judgeN8nWorkflows, type WorkflowRun } from '../src/sandbox/n8n-plan.js'
import { caseTarget } from '../src/sandbox/cases-provider.js'

// What `n8n-workflows` and `cases` keep for a reader (sandbox-qa.md section 5).

const run = (status: WorkflowRun['status'], nodes: WorkflowRun['nodes'], extra: Partial<WorkflowRun> = {}): WorkflowRun => ({ status, nodes, ...extra })
const ok = { ran: true, items: 1 }

describe('n8n-workflows evidence', () => {
  it('lists each node with its outcome, regressed first, and names a node that ran on neither side', () => {
    const r = judgeN8nWorkflows([
      {
        key: 'k', name: 'Lead intake',
        base: run('success', { Trigger: ok, Shape: ok, Send: ok }),
        head: run('success', { Trigger: ok, Shape: { ran: true, items: 3 }, Send: ok }),
        covered: new Set(['Trigger', 'Shape']),
        nodeCount: 4, nodeNames: ['Trigger', 'Shape', 'Send', 'Disabled'],
      },
    ])
    expect(r.status).toBe('fail')
    const ev = N8nWorkflowsEvidenceSchema.parse(r.evidence)
    const w = ev.workflows[0]!
    expect(w).toMatchObject({ key: 'k', outcome: 'regressed', base: 'success', head: 'success', nodesLeftOut: 0 })
    expect(w.nodes.map((n) => [n.name, n.outcome])).toEqual([
      ['Shape', 'regressed'],
      ['Send', 'not-judged'],
      ['Trigger', 'held'],
      ['Disabled', 'not-run'],
    ])
    expect(w.nodes[0]).toMatchObject({ covered: true, base: { ran: true, items: 1 }, head: { ran: true, items: 3 } })
  })

  it('says why a workflow was not judged, and keeps the node head errored at', () => {
    const r = judgeN8nWorkflows([
      { key: 'hook', name: 'Webhook flow', base: run('not-startable', {}, { startedBy: 'trigger' }), head: run('not-startable', {}, { startedBy: 'trigger' }), covered: new Set(), nodeCount: 1, nodeNames: ['Webhook'] },
      { key: 'err', name: 'Vendor', base: run('success', { A: ok, B: ok }), head: run('error', { A: ok, B: ok }, { erroredAt: 'B' }), covered: new Set(['A']), nodeCount: 2 },
    ])
    // Nothing covered ran, so nothing was judged: unknown with its reason, never a pass (neat#2211).
    expect(r).toMatchObject({ status: 'unknown', reason: 'nothing-judged' })
    const ev = N8nWorkflowsEvidenceSchema.parse(r.evidence)
    expect(ev.workflows.map((w) => [w.key, w.outcome, w.why, w.erroredAt])).toEqual([
      ['err', 'not-judged', 'errored-uncovered', 'B'],
      ['hook', 'not-judged', 'not-startable', undefined],
    ])
  })

  it('bounds the node entries and counts what it left out, never dropping a regressed node first', () => {
    const many = (key: string, outcome: N8nWorkflowEvidence['outcome'], n: number, nodeOutcome: 'held' | 'regressed'): N8nWorkflowEvidence => ({
      key, name: key, outcome, nodesLeftOut: 0,
      nodes: Array.from({ length: n }, (_, i) => ({ name: `n${i}`, covered: true, outcome: nodeOutcome })),
    })
    const ev = boundN8nEvidence([many('a-held', 'held', 400, 'held'), many('b-bad', 'regressed', 200, 'regressed')])
    const total = ev.workflows.reduce((s, w) => s + w.nodes.length, 0)
    expect(total).toBe(N8N_EVIDENCE_NODES_LIMIT)
    expect(ev.workflows[0]).toMatchObject({ key: 'b-bad', nodesLeftOut: 0 })
    expect(ev.workflows[1]).toMatchObject({ key: 'a-held', nodesLeftOut: 100 })
    expect(ev.workflowsLeftOut).toBe(0)
    expect(JSON.stringify(ev).length).toBeLessThan(64 * 1024)
  })
})

describe('cases evidence', () => {
  it('names where each case went, and never keeps a webhook path', () => {
    const request = { method: 'POST', path: '/webhook/secret-token' }
    expect(caseTarget({ name: 'a', request })).toEqual({ kind: 'app' })
    expect(caseTarget({ name: 'b', service: 'api', request })).toEqual({ kind: 'service', service: 'api' })
    expect(caseTarget({ name: 'c', service: 'n8n', request })).toEqual({ kind: 'webhook' })
    expect(caseTarget({ name: 'd', workflow: 'wf1' })).toEqual({ kind: 'workflow', workflow: 'wf1' })
    expect(JSON.stringify(caseTarget({ name: 'c', service: 'n8n', request }))).not.toContain('secret-token')
  })

  it('reads a run stored before targets were kept', () => {
    expect(CasesEvidenceSchema.safeParse({ outcome: 'passed', cases: [{ name: 'x', status: 'pass', detail: 'ok' }], hosts: { served: 1, unservable: 0 } }).success).toBe(true)
  })
})
