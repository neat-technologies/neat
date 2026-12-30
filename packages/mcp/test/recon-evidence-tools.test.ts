import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CasesEvidence, GateRunRecord, N8nWorkflowsEvidence, ReconRunView } from '@neat.is/types'
import { HttpError, type HttpClient } from '../src/client.js'
import { reconCasesPropose, reconEvidence, type ReconToolDeps } from '../src/tools.js'

// recon_evidence and recon_cases_propose (mcp-tools.md, the Recon tools). The daemon is a fake
// here; the runtime has none.

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('\n')
const RUN = '0123456789abcdef'

function clientFor(map: Record<string, unknown>): { client: HttpClient; paths: string[] } {
  const paths: string[] = []
  return {
    paths,
    client: {
      async get<T>(p: string): Promise<T> {
        paths.push(p)
        if (p in map) return map[p] as T
        const prefix = Object.keys(map).find((k) => k.endsWith('*') && p.startsWith(k.slice(0, -1)))
        if (prefix) return map[prefix] as T
        throw new HttpError(404, `404 on ${p}`)
      },
    },
  }
}

const view = (over: Partial<ReconRunView> = {}): ReconRunView => ({
  where: 'local', runId: RUN, status: 'completed', verdict: 'failed', blocks: true,
  subject: { scope: 'full' }, conditions: [], directives: [], ...over,
})

function localDeps(v: ReconRunView | null): ReconToolDeps {
  const fetchImpl = (async () => (v ? new Response(JSON.stringify(v), { status: 200 }) : new Response(JSON.stringify({ error: 'no Recon run yet' }), { status: 404 }))) as unknown as typeof fetch
  return { env: {}, binding: 'local', daemon: { endpoint: 'http://127.0.0.1:8080' }, fetchImpl }
}

const n8n: N8nWorkflowsEvidence = {
  workflows: [
    {
      key: 'wf1', name: 'Lead intake', outcome: 'regressed', base: 'success', head: 'success', nodesLeftOut: 0,
      nodes: [
        { name: 'Shape', covered: true, outcome: 'regressed', base: { ran: true, items: 1 }, head: { ran: true, items: 3 } },
        { name: 'CRM', covered: false, outcome: 'not-judged', base: { ran: true, items: 1 }, head: { ran: true, items: 1 } },
        { name: 'Trigger', covered: true, outcome: 'held', base: { ran: true, items: 1 }, head: { ran: true, items: 1 } },
      ],
    },
    { key: 'hook', name: 'Form hook', outcome: 'not-judged', why: 'not-startable', base: 'not-startable', head: 'not-startable', nodes: [], nodesLeftOut: 0 },
  ],
  workflowsLeftOut: 0,
}
const cases: CasesEvidence = {
  outcome: 'unknown',
  cases: [
    { name: 'case:aaaaaaaaaaaa POST', status: 'pass', detail: 'ok', target: { kind: 'app' } },
    { name: 'nightly', status: 'unknown', reason: 'fault-unproven', detail: 'fault 429 on POST api.vendor.test was never served', target: { kind: 'workflow', workflow: 'wf1' } },
  ],
  hosts: { served: 1, unservable: 1 },
}
const record = (over: Partial<GateRunRecord> = {}): GateRunRecord => ({
  reconRunId: RUN,
  headSha: 'b'.repeat(40),
  verdict: {
    passed: false,
    findings: [],
    conditions: [
      { name: 'n8n-workflows', status: 'fail', detail: '1 regression: Lead intake (wf1): Shape gave 1 items on base and 3 on head', coverage: { note: 'workflow nodes the stub covers', covered: 2, total: 4 } },
      { name: 'cases', status: 'unknown', reason: 'fault-unproven', detail: '2 cases: 1 passed, 0 failed, 1 unknown', coverage: { note: 'external hosts stubbed', covered: 1, total: 2 } },
    ],
  },
  sandbox: { 'n8n-workflows': n8n, cases },
  ...over,
})

describe('recon_evidence', () => {
  it('shows each workflow and the nodes that regressed or were not judged, each case with its target, and both coverage notes', async () => {
    const out = text(await reconEvidence(clientFor({ '/gate/verdict': record() }).client, localDeps(view()), {}))
    expect(out).toMatch(/Evidence of local Recon run 0123456789abcdef \(failed/)
    expect(out).toMatch(/a pass speaks only for what was covered/)
    expect(out).toContain('coverage: 2 of 4 workflow nodes the stub covers')
    expect(out).toContain('Lead intake (wf1): regressed; base success, head success')
    expect(out).toContain('regressed  Shape: base 1 item, head 3 items')
    expect(out).toContain("not judged (the stub can't serve it)  CRM (uncovered)")
    expect(out).toMatch(/\+ 1 held: call recon_evidence with workflow="wf1"/)
    expect(out).toContain('Form hook (hook): not judged: started by a webhook or an app trigger')
    expect(out).toContain('coverage: 1 of 2 external hosts stubbed')
    expect(out).toContain("not run  nightly [workflow wf1] (fault-unproven, NEAT's side): fault 429")
    expect(out).toContain('pass  case:aaaaaaaaaaaa POST [app]')
  })

  it('lists every node of one workflow when asked', async () => {
    const out = text(await reconEvidence(clientFor({ '/gate/verdict': record() }).client, localDeps(view()), { workflow: 'wf1' }))
    expect(out).toContain('held  Trigger')
    expect(out).not.toContain('Form hook')
  })

  it('says per-node evidence was not recorded on an older run, never that nothing ran', async () => {
    const out = text(await reconEvidence(clientFor({ '/gate/verdict': record({ sandbox: {} }) }).client, localDeps(view()), {}))
    expect(out).toMatch(/Per-workflow and per-node evidence wasn't recorded for this run/)
    expect(out).toMatch(/Per-case evidence wasn't recorded/)
  })

  it('has no evidence for a run in flight, or one that ended without a record', async () => {
    expect(text(await reconEvidence(clientFor({}).client, localDeps(view({ verdict: 'in-flight', status: 'running' })), {}))).toMatch(/still running, so it has no evidence yet/)
    const lost = text(await reconEvidence(clientFor({ '/gate/verdict': record({ reconRunId: 'ffffffffffffffff' }) }).client, localDeps(view({ verdict: 'unknown', reason: 'worker-lost' })), {}))
    expect(lost).toMatch(/without a stored record, so it has no evidence/)
    expect(text(await reconEvidence(clientFor({}).client, localDeps(null), {}))).toMatch(/No Recon run yet/)
  })
})

describe('recon_cases_propose', () => {
  let root: string
  let repo: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-cases-'))
    repo = path.join(root, 'app')
    await fs.mkdir(path.join(repo, '.neat'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  const QA = `${JSON.stringify({ steps: [{ name: 'health', request: { path: '/health' } }] }, null, 2)}\n`
  const known = { node: { type: 'WorkflowNode', platform: 'n8n', key: 'wf-sync', file: 'workflows/sync.json' } }
  const routes = (inProject = true) => ({
    '/graph/node/workflow%3An8n%3Awf-sync': known,
    '/recon/suite?dir=*': { present: false, reconFileHash: '', dirInProject: inProject },
  })
  const webhook = { name: 'the form posts', service: 'n8n', request: { method: 'POST', path: '/webhook/form-token', body: { email: 'a@b.test' } }, expect: { status: 200 } }

  it('previews without apply: names each case for its content, refuses the rest by index, and writes nothing', async () => {
    await fs.writeFile(path.join(repo, '.neat', 'qa.json'), QA)
    const { client, paths } = clientFor(routes())
    const out = text(await reconCasesPropose(client, { cases: [webhook, { name: 'sync', workflow: 'wf-sync' }, { name: 'gone', workflow: 'wf-gone' }], dir: repo }))
    expect(out).toMatch(/2 case\(s\) to add, 1 refused.*Nothing was written/s)
    expect(out).toMatch(/add {6}case:[0-9a-f]{12} POST \[n8n webhook\]/)
    expect(out).toMatch(/add {6}case:[0-9a-f]{12} workflow \[workflow wf-sync\]/)
    expect(out).toContain('refused  case 2: it names a workflow key the graph holds no n8n workflow export for [unknown-workflow]')
    expect(out).not.toContain('form-token')
    expect(paths).toContain('/graph/node/workflow%3An8n%3Awf-gone')
    expect(await fs.readFile(path.join(repo, '.neat', 'qa.json'), 'utf8')).toBe(QA)
  })

  it('writes qa.json only, keeping its steps, and never recon.yml', async () => {
    await fs.writeFile(path.join(repo, '.neat', 'qa.json'), QA)
    const out = text(await reconCasesPropose(clientFor(routes()).client, { cases: [webhook], apply: true, dir: repo }))
    expect(out).toMatch(/Added 1 case\(s\) to .*qa\.json.*Commit \.neat\/qa\.json/s)
    const qa = JSON.parse(await fs.readFile(path.join(repo, '.neat', 'qa.json'), 'utf8'))
    expect(qa.steps).toHaveLength(1)
    expect(qa.cases[0].name).toMatch(/^case:[0-9a-f]{12} POST$/)
    expect(qa.cases[0].request.path).toBe('/webhook/form-token')
    expect((await fs.readdir(path.join(repo, '.neat'))).sort()).toEqual(['qa.json'])
  })

  it('writes nothing outside the project, and returns the cases over HTTP', async () => {
    expect(text(await reconCasesPropose(clientFor(routes(false)).client, { cases: [webhook], apply: true, dir: repo }))).toMatch(/outside the daemon's project/)
    const remote = text(await reconCasesPropose(clientFor(routes()).client, { cases: [webhook], apply: true, dir: repo, remote: true }))
    expect(remote).toMatch(/reached over HTTP, so nothing was written/)
    expect(remote).toContain('"service": "n8n"')
    await expect(fs.readFile(path.join(repo, '.neat', 'qa.json'), 'utf8')).rejects.toThrow()
  })

  it('says when every case was refused', async () => {
    const out = text(await reconCasesPropose(clientFor(routes()).client, { cases: [{ name: 'bad', request: { path: '/x', headers: { 'x-api-key': 'k' } } }] }))
    expect(out).toMatch(/every one of the 1 was refused/)
    expect(out).toContain('[header]')
  })
})
