import { createHash } from 'node:crypto'
import {
  EdgeType,
  N8N_EVIDENCE_NODES_LIMIT,
  N8N_EVIDENCE_WORKFLOWS_LIMIT,
  NodeType,
  parseFrontierId,
  type GateCondition,
  type GraphEdge,
  type N8nNodeEvidence,
  type N8nNotJudgedWhy,
  type N8nWorkflowEvidence,
  type N8nWorkflowsEvidence,
  type SymbolNode,
  type WorkflowNode,
} from '@neat.is/types'
import type { GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'

// The pure half of the `n8n-workflows` check (sandbox-qa.md section 5, ADR-294, ADR-313 step B):
// which workflows run, which of their nodes are covered, the placeholder credentials, what one
// `n8n execute` answered, and the verdict from base against head. Docker lives in n8n-run.ts.

/** NEAT's default n8n image (ADR-294 decision 2), pinned by digest. */
export const N8N_IMAGE = 'n8nio/n8n:3.4.4@sha256:239af82b5092901ccf086942e1312a535faf6e329053ba653dad310eba119d19'
/**
 * The user the instance runs as: the image's `node`, uid 1000 in that digest (neat#1911's spike),
 * given by number because sandbox-qa.md section 1 keeps an image's user only as a numeric,
 * non-zero uid. It owns /home/node, where n8n keeps its database and the run's outputs.
 */
export const N8N_USER = '1000:1000'

/**
 * n8n's own node types that make no outside call: triggers NEAT starts, flow control and data
 * shaping. Closed. Code is not here: a JavaScript Code node is covered by what its code names.
 */
export const N8N_LOCAL_TYPES: ReadonlySet<string> = new Set(
  [
    'manualTrigger', 'scheduleTrigger', 'cron', 'interval', 'start', 'executeWorkflowTrigger', 'executeWorkflow', 'webhook', 'respondToWebhook',
    'set', 'if', 'switch', 'merge', 'filter', 'noOp', 'splitInBatches', 'wait', 'dateTime', 'itemLists',
    'aggregate', 'sort', 'limit', 'removeDuplicates', 'splitOut', 'summarize', 'renameKeys', 'compareDatasets',
    'stopAndError', 'crypto', 'html', 'xml', 'markdown', 'stickyNote',
  ].map((t) => `n8n-nodes-base.${t}`),
)

const CODE = 'n8n-nodes-base.code'
// What lets JavaScript reach the network from a Code node: n8n's helpers (named in any form,
// `this.helpers.httpRequest` or `this['helpers']`), fetch, or a module. Any of them, anywhere in
// the code, and the node is not covered: a pure transform never needs them, so erring here only
// leaves a node unjudged.
export const WAY_OUT = /helpers|\bfetch\b|\brequire\s*\(|\bimport\b|XMLHttpRequest|WebSocket/

/** One workflow the graph holds, keyed as the run imports it. */
export interface PlannedWorkflow {
  wid: string
  key: string
  name: string
  service: string
  /** The export's path relative to its owning service. */
  file: string
}

/** The n8n workflows in a graph, sorted by key. */
export function n8nWorkflows(graph: NeatGraph): PlannedWorkflow[] {
  const out: PlannedWorkflow[] = []
  graph.forEachNode((id, a) => {
    const n = a as WorkflowNode
    if (n.type !== NodeType.WorkflowNode || n.platform !== 'n8n' || !n.file || !n.service) return
    out.push({ wid: id, key: n.key, name: n.name, service: n.service, file: n.file })
  })
  return out.sort((x, y) => x.key.localeCompare(y.key))
}

/** A step's hosts from step A's index, and whether the index left its target unknown. */
export function stepHostsInGraph(graph: NeatGraph, wid: string): Map<string, { hosts: string[]; unknown: boolean; type: string }> {
  const out = new Map<string, { hosts: string[]; unknown: boolean; type: string }>()
  if (!graph.hasNode(wid)) return out
  for (const eid of graph.outboundEdges(wid)) {
    const e = graph.getEdgeAttributes(eid) as GraphEdge
    if (e.type !== EdgeType.CONTAINS) continue
    const step = graph.getNodeAttributes(e.target) as SymbolNode
    if (step.type !== NodeType.SymbolNode || step.kind !== 'workflow-step') continue
    const hosts: string[] = []
    for (const sid of graph.outboundEdges(e.target)) {
      const se = graph.getEdgeAttributes(sid) as GraphEdge
      const host = se.type === EdgeType.CALLS ? parseFrontierId(se.target) : null
      if (host) hosts.push(host)
    }
    out.set(step.qualname, { hosts: hosts.sort(), unknown: step.outbound !== undefined, type: step.stepType ?? '' })
  }
  return out
}

/** The raw node fields the planner reads from an export inside the run. Never stored. */
export interface ExportNode {
  name: string
  type: string
  parameters?: { language?: unknown; jsCode?: unknown }
  credentials?: Record<string, { id?: unknown }>
}

/** n8n's Postgres node: covered only when the run has a seeded database (sandbox-qa.md section 10). */
export const N8N_POSTGRES = 'n8n-nodes-base.postgres'

/**
 * Whether a node is covered, given the stub's hosts (sandbox-qa.md section 5). With a seeded
 * database in the run (section 10), a Postgres node is covered too: a real service answers it.
 */
export function isCovered(node: ExportNode, index: { hosts: string[]; unknown: boolean } | undefined, stubHosts: ReadonlySet<string>, run: { database?: boolean } = {}): boolean {
  if (N8N_LOCAL_TYPES.has(node.type)) return true
  if (node.type === N8N_POSTGRES) return run.database === true
  if (node.type === CODE) {
    const lang = node.parameters?.language
    if (lang !== undefined && lang !== 'javaScript') return false
    const code = node.parameters?.jsCode
    return typeof code === 'string' && !WAY_OUT.test(code)
  }
  if (!index || index.unknown || index.hosts.length === 0) return false
  return index.hosts.every((h) => stubHosts.has(h))
}

/** The hosts the stub serves for a run: every host the index gives a node of either side. */
export function n8nStubHosts(...sides: Array<Map<string, { hosts: string[] }>>): string[] {
  const hosts = new Set<string>()
  for (const side of sides) for (const v of side.values()) for (const h of v.hosts) hosts.add(h)
  return [...hosts].sort()
}

/** The fixed placeholder every credential field gets. Never a real value. */
export const N8N_PLACEHOLDER = 'neat-placeholder'
const PLACEHOLDER_DATA = Object.freeze({
  accessToken: N8N_PLACEHOLDER, apiKey: N8N_PLACEHOLDER, token: N8N_PLACEHOLDER, password: N8N_PLACEHOLDER,
  user: N8N_PLACEHOLDER, name: N8N_PLACEHOLDER, value: N8N_PLACEHOLDER, clientId: N8N_PLACEHOLDER, clientSecret: N8N_PLACEHOLDER,
})

export interface N8nCredential {
  id: string
  name: string
  type: string
  data: Record<string, string | number | boolean>
}

/**
 * One placeholder credential per `{ type, id }` the exports reference, for `n8n import:credentials`.
 * With `postgres`, a credential of type `postgres` gets the run's seeded database instead
 * (sandbox-qa.md section 10): a connection inside the run, never a real one.
 */
export function placeholderCredentials(nodes: readonly ExportNode[], run: { postgres?: N8nCredential['data'] } = {}): N8nCredential[] {
  const seen = new Map<string, N8nCredential>()
  for (const n of nodes) {
    for (const [type, ref] of Object.entries(n.credentials ?? {})) {
      const id = typeof ref?.id === 'string' || typeof ref?.id === 'number' ? String(ref.id) : null
      if (!id || seen.has(id) || !/^[\w-]{1,64}$/.test(type)) continue
      const data = type === 'postgres' && run.postgres ? { ...run.postgres } : { ...PLACEHOLDER_DATA }
      seen.set(id, { id, name: N8N_PLACEHOLDER, type, data })
    }
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id))
}

const MANUAL_TRIGGER = 'n8n-nodes-base.manualTrigger'
/** Triggers NEAT starts by swapping them for a Manual Trigger of the same name (sandbox-qa.md section 5). */
export const N8N_CLOCK_TRIGGERS: ReadonlySet<string> = new Set(['scheduleTrigger', 'cron', 'interval'].map((t) => `n8n-nodes-base.${t}`))

const CALLEE_TRIGGER = 'n8n-nodes-base.executeWorkflowTrigger'

/** Who starts a workflow `n8n execute` can't: its caller (a sub-workflow), or a webhook or app trigger. */
export function startedBy(json: Record<string, unknown>): 'caller' | 'trigger' {
  const nodes = Array.isArray(json.nodes) ? (json.nodes as Array<Record<string, unknown>>) : []
  return nodes.some((n) => n.type === CALLEE_TRIGGER && n.disabled !== true) ? 'caller' : 'trigger'
}

/**
 * The copy of an export NEAT imports: a clock trigger becomes a Manual Trigger of the same name,
 * id and position, so its connections and references by name still hold. Null when the workflow
 * can't be started by `n8n execute` this way (no Manual Trigger and no clock trigger: a webhook or
 * an app trigger), so it stays unknown and a webhook case judges it. The checkout is never touched.
 */
export function startableCopy(json: Record<string, unknown>): Record<string, unknown> | null {
  const nodes = Array.isArray(json.nodes) ? (json.nodes as Array<Record<string, unknown>>) : []
  let startable = nodes.some((n) => n.type === MANUAL_TRIGGER && n.disabled !== true)
  const swapped = nodes.map((n) => {
    if (typeof n.type !== 'string' || !N8N_CLOCK_TRIGGERS.has(n.type) || n.disabled === true) return n
    startable = true
    return { ...(n.id !== undefined ? { id: n.id } : {}), name: n.name, type: MANUAL_TRIGGER, typeVersion: 1, position: n.position ?? [0, 0], parameters: {} }
  })
  return startable ? { ...json, nodes: swapped } : null
}

/**
 * The copy's webhook nodes each carry a `webhookId`. n8n registers a published webhook under it,
 * and one without it is never served at its path (measured on 3.4.4, neat#1911). Exports from
 * n8n's editor always have one; a hand-written export may not, so it gets one derived from the
 * workflow's key and the node's name: stable across runs, and the checkout is never touched.
 */
export function withWebhookIds(json: Record<string, unknown>, key: string): Record<string, unknown> {
  if (!Array.isArray(json.nodes)) return json
  const nodes = (json.nodes as Array<Record<string, unknown>>).map((n) => {
    if (n.type !== 'n8n-nodes-base.webhook' || (typeof n.webhookId === 'string' && n.webhookId !== '')) return n
    const h = createHash('sha256').update(`${key}\u0000${String(n.name)}`).digest('hex')
    return { ...n, webhookId: `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}` }
  })
  return { ...json, nodes }
}

/** What one workflow's run answered: its status and, per node, whether it ran and its output item count. */
export interface WorkflowRun {
  status: 'success' | 'error' | 'not-started' | 'not-startable'
  /** Why a workflow isn't started on its own: another workflow calls it, or a webhook or app trigger starts it. */
  startedBy?: 'caller' | 'trigger'
  /** The node it errored on, when it errored. */
  erroredAt?: string
  nodes: Record<string, { ran: boolean; items: number }>
}

/**
 * Reduce one `n8n execute` output to a WorkflowRun. The run JSON is the block from the first line
 * that is exactly `{` to the last that is exactly `}` (#1911's spike); startup logs around it are
 * ignored. Node output bodies are read only to count items and are never kept.
 */
export function reduceExecuteOutput(stdout: string, exitCode: number): WorkflowRun {
  const lines = stdout.split('\n')
  const start = lines.findIndex((l) => l === '{')
  const end = lines.lastIndexOf('}')
  if (start === -1 || end <= start) return { status: 'not-started', nodes: {} }
  let run: { data?: { resultData?: { runData?: Record<string, Array<{ executionStatus?: string; data?: { main?: Array<unknown[] | null> } }>>; lastNodeExecuted?: string; error?: unknown } }; status?: string }
  try {
    run = JSON.parse(lines.slice(start, end + 1).join('\n'))
  } catch {
    return { status: 'not-started', nodes: {} }
  }
  const nodes: WorkflowRun['nodes'] = {}
  let erroredAt: string | undefined
  for (const [name, runs] of Object.entries(run.data?.resultData?.runData ?? {})) {
    const last = Array.isArray(runs) ? runs[runs.length - 1] : undefined
    const items = (last?.data?.main ?? []).reduce((n: number, out) => n + (Array.isArray(out) ? out.length : 0), 0)
    nodes[name] = { ran: last !== undefined, items }
    if (last?.executionStatus === 'error') erroredAt = name
  }
  const errored = exitCode !== 0 || run.status === 'error' || run.data?.resultData?.error !== undefined
  if (errored && erroredAt === undefined) erroredAt = run.data?.resultData?.lastNodeExecuted
  return { status: errored ? 'error' : 'success', ...(errored && erroredAt ? { erroredAt } : {}), nodes }
}

export interface WorkflowJudged {
  key: string
  name: string
  base: WorkflowRun | null
  head: WorkflowRun | null
  covered: ReadonlySet<string>
  /** Every node the workflow has, for the coverage total whether or not it ran. */
  nodeCount: number
  /** Every node's name, base's and head's, so evidence lists a node that ran on neither side too. */
  nodeNames?: readonly string[]
  /** In head only: new in this change, judged on head alone with no base to compare (neat#2211). */
  isNew?: boolean
}

/** The `n8n-workflows` condition from each workflow's base and head runs (sandbox-qa.md section 5). */
export function judgeN8nWorkflows(workflows: readonly WorkflowJudged[]): GateProviderResult {
  const name = 'n8n-workflows'
  const failures: string[] = []
  const unknowns: string[] = []
  const judged: N8nWorkflowEvidence[] = []
  let nodesCovered = 0
  let nodesTotal = 0
  // Covered nodes that ran on base and were compared with head: the check's evidence. With none,
  // nothing was judged, and that is never a pass (sandbox-qa.md section 5).
  let compared = 0
  // New workflows that ran clean on head: passed on head alone, said so in the detail.
  const added: string[] = []
  for (const w of workflows) {
    const label = `${w.name} (${w.key})`
    nodesTotal += w.nodeCount
    // Per node, for the reader (sandbox-qa.md section 5): what the check below decides, node by node.
    const nodeOutcome = new Map<string, N8nNodeEvidence['outcome']>()
    let why: N8nNotJudgedWhy | undefined
    let regressed = false
    const record = (): void => {
      judged.push(workflowEvidence(w, regressed ? 'regressed' : why ? 'not-judged' : 'held', regressed ? undefined : why, nodeOutcome))
    }
    if (w.isNew) {
      // A workflow the change adds has no base: head's own run is the evidence (ruled by the
      // orchestrator, 2026-12-16). A covered node that errors on head fails it; a clean run of
      // covered nodes is a pass, said to be new.
      if (w.head?.status === 'not-startable') {
        const by = w.head.startedBy
        unknowns.push(by === 'caller' ? `${label}: new, started by another workflow, run through its caller` : `${label}: new, started by a webhook or an app trigger, judged by a webhook case`)
        why = by === 'caller' ? 'started-by-caller' : 'not-startable'
      } else if (!w.head || w.head.status === 'not-started') {
        unknowns.push(`${label}: new, could not start`)
        why = 'not-started'
      } else {
        nodesCovered += w.covered.size
        if (w.head.status === 'error' && w.head.erroredAt !== undefined && w.covered.has(w.head.erroredAt)) {
          failures.push(`${label}: new in this change, errored on head at ${w.head.erroredAt}`)
          nodeOutcome.set(w.head.erroredAt, 'regressed')
          regressed = true
        } else if (w.head.status === 'error') {
          unknowns.push(`${label}: new, errored on head at a node the stub can't serve`)
          why = 'errored-uncovered'
        } else {
          const ran = Object.entries(w.head.nodes).filter(([node, h]) => h.ran && w.covered.has(node)).length
          compared += ran
          if (ran > 0) added.push(label)
        }
      }
      record()
      continue
    }
    if (w.base?.status === 'not-startable' || w.head?.status === 'not-startable') {
      const by = w.head?.startedBy ?? w.base?.startedBy
      unknowns.push(by === 'caller' ? `${label}: started by another workflow, run through its caller` : `${label}: started by a webhook or an app trigger, judged by a webhook case`)
      why = by === 'caller' ? 'started-by-caller' : 'not-startable'
      record()
      continue
    }
    if (!w.base || !w.head || w.base.status === 'not-started' || w.head.status === 'not-started') {
      unknowns.push(`${label}: could not start`)
      why = 'not-started'
      record()
      continue
    }
    nodesCovered += w.covered.size
    if (w.base.status === 'success' && w.head.status === 'error') {
      if (w.head.erroredAt !== undefined && w.covered.has(w.head.erroredAt)) {
        failures.push(`${label}: completed on base, errored on head at ${w.head.erroredAt}`)
        nodeOutcome.set(w.head.erroredAt, 'regressed')
        regressed = true
      } else {
        unknowns.push(`${label}: errored on head at a node the stub can't serve`)
        why = 'errored-uncovered'
      }
      record()
      continue
    }
    for (const [node, b] of Object.entries(w.base.nodes)) {
      if (!b.ran) continue
      const h = w.head.nodes[node]
      if (!w.covered.has(node)) {
        if (!h?.ran) {
          unknowns.push(`${label}: ${node} didn't run on head, and the stub can't serve it`)
          why ??= 'uncovered-silent'
        }
        continue
      }
      compared++
      if (!h?.ran) failures.push(`${label}: ${node} ran on base and not on head`)
      else if (h.items !== b.items) failures.push(`${label}: ${node} gave ${b.items} items on base and ${h.items} on head`)
      else continue
      nodeOutcome.set(node, 'regressed')
      regressed = true
    }
    record()
  }
  const coverage: GateCondition['coverage'] = { note: 'workflow nodes the stub covers', covered: nodesCovered, total: nodesTotal }
  const evidence = boundN8nEvidence(judged)
  const tail = (xs: string[]) => `${xs.slice(0, 5).join('; ')}${xs.length > 5 ? '; ...' : ''}`
  if (failures.length > 0) {
    return { name, status: 'fail', detail: `${failures.length} regression${failures.length === 1 ? '' : 's'}: ${tail(failures)}${unknowns.length > 0 ? ` (${unknowns.length} not judged)` : ''}`, coverage, evidence }
  }
  const ran = workflows.filter((w) => w.base && w.head && !['not-started', 'not-startable'].includes(w.base.status) && !['not-started', 'not-startable'].includes(w.head.status)).length
  if (compared === 0) {
    // Nothing the stub covers ran, on base or on a new workflow's head: no evidence, never a pass.
    // The repo's side: a fixture for a host (.neat/stubs.json) or a startable workflow would give some.
    const why = unknowns.length > 0 ? `: ${tail(unknowns)}` : ''
    return {
      name,
      status: 'unknown',
      reason: 'nothing-judged',
      detail: `no covered workflow node ran, so nothing was judged (${ran} of ${workflows.length} workflows ran)${why}`,
      coverage: { ...coverage, note: `${coverage.note}; none ran, so nothing was judged` },
      evidence,
    }
  }
  const news = added.length > 0 ? `; ${added.length} new in this change, no base to compare: ${tail(added)}` : ''
  const detail = `${ran} of ${workflows.length} workflows compared, no covered node regressed${news}${unknowns.length > 0 ? `; ${unknowns.length} not judged: ${tail(unknowns)}` : ''}`
  return { name, status: 'pass', detail, coverage, evidence }
}

const NODE_ORDER: Record<N8nNodeEvidence['outcome'], number> = { regressed: 0, 'not-judged': 1, held: 2, 'not-run': 3 }

/** One workflow's evidence: every node it has, with what the check made of it, regressed first. */
function workflowEvidence(
  w: WorkflowJudged,
  outcome: N8nWorkflowEvidence['outcome'],
  why: N8nNotJudgedWhy | undefined,
  decided: ReadonlyMap<string, N8nNodeEvidence['outcome']>,
): N8nWorkflowEvidence {
  const names = new Set([...(w.nodeNames ?? []), ...Object.keys(w.base?.nodes ?? {}), ...Object.keys(w.head?.nodes ?? {})])
  const nodes: N8nNodeEvidence[] = [...names].map((node) => {
    const b = w.base?.nodes[node]
    const h = w.head?.nodes[node]
    const covered = w.covered.has(node)
    const ran = Boolean(b?.ran || h?.ran)
    // A node the check didn't fail is held when covered and it ran; an uncovered one that ran is never judged.
    const nodeOutcome = decided.get(node) ?? (!ran ? 'not-run' : covered ? 'held' : 'not-judged')
    return {
      name: node,
      covered,
      outcome: nodeOutcome,
      ...(b ? { base: { ran: b.ran, items: b.items } } : {}),
      ...(h ? { head: { ran: h.ran, items: h.items } } : {}),
    }
  })
  nodes.sort((x, y) => NODE_ORDER[x.outcome] - NODE_ORDER[y.outcome] || x.name.localeCompare(y.name))
  return {
    key: w.key,
    name: w.name,
    outcome,
    ...(why ? { why } : {}),
    ...(w.base ? { base: w.base.status } : {}),
    ...(w.head ? { head: w.head.status } : {}),
    ...(w.head?.erroredAt !== undefined ? { erroredAt: w.head.erroredAt } : {}),
    nodes,
    nodesLeftOut: 0,
  }
}

const WORKFLOW_ORDER: Record<N8nWorkflowEvidence['outcome'], number> = { regressed: 0, 'not-judged': 1, held: 2 }

/**
 * The stored evidence, bounded (sandbox-qa.md section 5): at most 100 workflows, regressed first,
 * and 500 node entries in all, each workflow's nodes in its own order. What the bound leaves out is
 * counted, never dropped silently.
 */
export function boundN8nEvidence(all: readonly N8nWorkflowEvidence[]): N8nWorkflowsEvidence {
  const ordered = [...all].sort((x, y) => WORKFLOW_ORDER[x.outcome] - WORKFLOW_ORDER[y.outcome] || x.key.localeCompare(y.key))
  const kept = ordered.slice(0, N8N_EVIDENCE_WORKFLOWS_LIMIT)
  // Each kept workflow's nodes, in rank order across workflows, until the node budget is spent.
  let room = N8N_EVIDENCE_NODES_LIMIT
  const ranked = kept.flatMap((w, wi) => w.nodes.map((n, ni) => ({ wi, ni, rank: NODE_ORDER[n.outcome] })))
  ranked.sort((a, b) => a.rank - b.rank || a.wi - b.wi || a.ni - b.ni)
  const keep = new Set<string>()
  for (const r of ranked) {
    if (room === 0) break
    keep.add(`${r.wi}:${r.ni}`)
    room--
  }
  const workflows = kept.map((w, wi) => {
    const nodes = w.nodes.filter((_n, ni) => keep.has(`${wi}:${ni}`))
    return { ...w, nodes, nodesLeftOut: w.nodes.length - nodes.length }
  })
  return { workflows, workflowsLeftOut: ordered.length - kept.length }
}
