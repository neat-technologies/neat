// The `tests` condition for a HubSpot write: a sandbox replay of the n8n workflows that
// read the changed object (ADR-303, on ADR-295 decision 8 and ADR-294's stub path).
//
// Deniz ruled what `tests` means for a CRM write: "Sandbox replay of n8n". For one
// record update this module
//
//   1. finds the n8n workflows whose steps read the changed object type (the reader
//      lookup, a small function #1944 step 3's step-to-object edges can replace),
//   2. builds a stub per run that answers HubSpot's CRM reads of the changed record
//      with its current values (base) or with the proposed values applied (head), and
//      answers everything else with ADR-294's fixed body,
//   3. hands each workflow to an n8n replay runner twice, base then head, and
//   4. compares the two runs by ADR-294 decision 7, so `tests` passes only when no
//      covered workflow regressed.
//
// The runner is ADR-294's sandbox run (an n8n container on an internal network whose
// only peer is the stub). It is passed in: this module never starts a container, never
// opens a socket and never calls fetch, and a runner that can't run makes `tests`
// `unknown`, which refuses the write. Record values reach the stub in memory and
// nowhere else. The condition's detail carries workflow and step names, outcomes and
// counts, never a property value (sandbox-qa.md section 2).

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GateCondition, ServiceNode, WorkflowNode } from '@neat.is/types'
import { NodeType, serviceId } from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import { MAX_WORKFLOW_BYTES } from '../../extract/n8n/detect.js'
import { looksLikeN8nWorkflow } from '../../extract/n8n/parse.js'
import type { ConnectorWriteRequest } from '../write.js'
import { scrubHubspotString } from './scrub.js'
import { HUBSPOT_PROVIDER } from './types.js'
import {
  HUBSPOT_UPDATE_RECORD,
  hubspotUpdateRefusal,
  type HubspotPropertyValue,
  type HubspotRecordUpdatePayload,
} from './write.js'

export type ReplaySide = 'base' | 'head'

/** One n8n workflow export as the scan holds it. `workflow` is the raw export. */
export interface N8nWorkflowExport {
  // The WorkflowNode id the export was extracted as.
  workflowNodeId: string
  name: string
  // The export, parameters included. Handed to the runner only, never to a verdict.
  workflow: Record<string, unknown>
}

/** A workflow with at least one enabled step that reads the changed object type. */
export interface HubspotReadingWorkflow extends N8nWorkflowExport {
  readingSteps: string[]
}

/**
 * Which workflows read an object type. Null when the workflows couldn't be read at all.
 * On main this reads the n8n exports' HubSpot steps; #1944 step 3's step-to-object edges
 * can replace it without touching the replay.
 */
export type HubspotReaderLookup = (objectType: string) => Promise<HubspotReadingWorkflow[] | null>

// ── Which steps read an object ──────────────────────────────────────────────

const HUBSPOT_NODE = 'n8n-nodes-base.hubspot'
const HUBSPOT_TRIGGER = 'n8n-nodes-base.hubspotTrigger'
const HTTP_REQUEST = 'n8n-nodes-base.httpRequest'

// The n8n HubSpot node's resource names, and HubSpot's own names and type ids for the
// four write-scoped objects.
const OBJECT_ALIASES: Record<string, readonly string[]> = {
  contacts: ['contacts', 'contact', '0-1'],
  companies: ['companies', 'company', '0-2'],
  deals: ['deals', 'deal', '0-3'],
  tickets: ['tickets', 'ticket', '0-5'],
}

// The HubSpot node's operations that read records.
const READ_OPERATIONS: ReadonlySet<string> = new Set([
  'get',
  'getAll',
  'search',
  'searchByDomain',
  'getRecentlyCreated',
  'getRecentlyModified',
  'getRecentlyCreatedUpdated',
])

const HUBAPI_OBJECTS = /^https?:\/\/api\.hubapi\.com\/crm\/v3\/objects\/([^/?#]+)(\/[^?#]*)?/

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function names(objectType: string, value: string): boolean {
  return (OBJECT_ALIASES[objectType] ?? [objectType]).includes(value)
}

// An n8n expression (`={{ ... }}`) is only known at run time.
function isExpression(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('=')
}

/**
 * Whether one export step reads records of `objectType`. A HubSpot node whose resource
 * or operation is unset or an expression counts as a reader: the replay runs more
 * workflows rather than miss one. An HTTP Request counts only with a literal
 * `api.hubapi.com/crm/v3/objects/<type>` URL. A disabled step never runs, so never counts.
 */
export function stepReadsHubspotObject(step: unknown, objectType: string): boolean {
  if (!isObject(step) || step.disabled === true) return false
  const params = isObject(step.parameters) ? step.parameters : {}
  if (step.type === HUBSPOT_NODE) {
    const resource = params.resource
    if (typeof resource !== 'string' || isExpression(resource)) return true
    if (!names(objectType, resource)) return false
    const operation = params.operation
    if (typeof operation !== 'string' || isExpression(operation)) return true
    return READ_OPERATIONS.has(operation)
  }
  if (step.type === HUBSPOT_TRIGGER) {
    const events = isObject(params.eventsUi) ? params.eventsUi.eventValues : undefined
    if (!Array.isArray(events) || events.length === 0) return true
    return events.some((e) => isObject(e) && typeof e.name === 'string' && names(objectType, e.name.split('.')[0] ?? ''))
  }
  if (step.type === HTTP_REQUEST) {
    const url = params.url
    if (typeof url !== 'string' || isExpression(url)) return false
    const m = HUBAPI_OBJECTS.exec(url)
    if (!m || !names(objectType, decodeURIComponent(m[1]!))) return false
    const rawMethod = params.method ?? params.requestMethod ?? 'GET'
    const method = typeof rawMethod === 'string' ? rawMethod.toUpperCase() : ''
    if (method === 'GET') return true
    const rest = m[2] ?? ''
    return method === 'POST' && (rest === '/search' || rest === '/batch/read')
  }
  return false
}

/** The exports with at least one step reading `objectType`, each naming those steps. */
export function n8nWorkflowsReadingHubspotObject(
  exports: readonly N8nWorkflowExport[],
  objectType: string,
): HubspotReadingWorkflow[] {
  const out: HubspotReadingWorkflow[] = []
  for (const e of exports) {
    const steps = Array.isArray(e.workflow.nodes) ? e.workflow.nodes : []
    const readingSteps: string[] = []
    for (const step of steps) {
      if (stepReadsHubspotObject(step, objectType) && isObject(step) && typeof step.name === 'string') {
        if (!readingSteps.includes(step.name)) readingSteps.push(step.name)
      }
    }
    if (readingSteps.length > 0) out.push({ ...e, readingSteps })
  }
  return out
}

/**
 * Read the n8n exports the graph extracted (ADR-293), from the scan root. A workflow is
 * read from `<scanRoot>/<service repoPath>/<file>`; one whose file is gone, too large,
 * outside the scan root or no longer a workflow is skipped.
 */
export async function loadN8nExportsFromGraph(graph: NeatGraph, scanRoot: string): Promise<N8nWorkflowExport[]> {
  const root = path.resolve(scanRoot)
  const out: N8nWorkflowExport[] = []
  for (const id of graph.nodes()) {
    const node = graph.getNodeAttributes(id) as Partial<WorkflowNode>
    if (node.type !== NodeType.WorkflowNode || node.platform !== 'n8n') continue
    if (typeof node.file !== 'string' || typeof node.service !== 'string') continue
    const owner = serviceId(node.service)
    const repoPath = graph.hasNode(owner) ? ((graph.getNodeAttributes(owner) as Partial<ServiceNode>).repoPath ?? '') : ''
    const abs = path.resolve(root, repoPath, node.file)
    if (abs !== root && !abs.startsWith(root + path.sep)) continue
    try {
      const stat = await fs.stat(abs)
      if (stat.size > MAX_WORKFLOW_BYTES) continue
      const parsed: unknown = JSON.parse(await fs.readFile(abs, 'utf8'))
      if (!looksLikeN8nWorkflow(parsed)) continue
      out.push({ workflowNodeId: id, name: node.name ?? id, workflow: parsed as Record<string, unknown> })
    } catch {
      continue
    }
  }
  return out
}

/** The reader lookup on main: the graph's n8n exports, read from the scan root. */
export function hubspotReadersFromGraph(graph: NeatGraph, scanRoot: string): HubspotReaderLookup {
  return async (objectType) => n8nWorkflowsReadingHubspotObject(await loadN8nExportsFromGraph(graph, scanRoot), objectType)
}

// ── The stub ────────────────────────────────────────────────────────────────

export interface ReplayStubRequest {
  method: string
  // The request path, with or without a query string.
  path: string
}

export interface ReplayStubAnswer {
  status: number
  body: unknown
}

/** What a run's stub serves. One stub per workflow per side. */
export interface HubspotReplayStub {
  readonly side: ReplaySide
  answer(request: ReplayStubRequest): ReplayStubAnswer
  // How many answers carried the changed record.
  readonly recordReads: number
}

// ADR-294 decision 3: every request the stub doesn't know gets status 200 and this body.
export const REPLAY_STUB_FIXED_BODY: Readonly<Record<string, never>> = Object.freeze({})

// The same on both sides, so a timestamp never reads as a regression.
const STUB_TIMESTAMP = '2026-01-01T00:00:00.000Z'

/**
 * The stub for one run. It answers HubSpot's v3 CRM reads of the changed record (by id,
 * list, search and batch read on its object type) with the record holding `properties`,
 * and everything else with the fixed body. It reaches nothing.
 */
export function createHubspotReplayStub(input: {
  side: ReplaySide
  objectType: string
  recordId: string
  properties: Record<string, HubspotPropertyValue>
}): HubspotReplayStub {
  const props: Record<string, string | null> = {}
  for (const [k, v] of Object.entries(input.properties)) props[k] = v === null ? null : String(v)
  props.hs_object_id = input.recordId
  const record = () => ({
    id: input.recordId,
    properties: { ...props },
    createdAt: STUB_TIMESTAMP,
    updatedAt: STUB_TIMESTAMP,
    archived: false,
  })
  let reads = 0
  return {
    side: input.side,
    get recordReads() {
      return reads
    },
    answer(request) {
      const method = request.method.toUpperCase()
      const pathOnly = request.path.split('?')[0] ?? ''
      const m = /^\/crm\/v3\/objects\/([^/]+)(\/.*)?$/.exec(pathOnly)
      if (m && names(input.objectType, decodeURIComponent(m[1]!))) {
        const rest = m[2] ?? ''
        if (method === 'GET' && (rest === '' || rest === '/')) {
          reads++
          return { status: 200, body: { results: [record()] } }
        }
        if (method === 'GET' && rest === `/${input.recordId}`) {
          reads++
          return { status: 200, body: record() }
        }
        if (method === 'POST' && rest === '/search') {
          reads++
          return { status: 200, body: { total: 1, results: [record()] } }
        }
        if (method === 'POST' && rest === '/batch/read') {
          reads++
          return { status: 200, body: { status: 'COMPLETE', results: [record()] } }
        }
      }
      return { status: 200, body: { ...REPLAY_STUB_FIXED_BODY } }
    },
  }
}

// ── The runner and the comparison ───────────────────────────────────────────

export interface N8nReplayNodeOutcome {
  ran: boolean
  items: number
}

/** What one n8n run reports (ADR-294 decision 6). Never node output. */
export interface N8nReplayRun {
  // `not-started`: n8n couldn't find or start the workflow's start node.
  status: 'completed' | 'errored' | 'not-started'
  nodes: Record<string, N8nReplayNodeOutcome>
  // Nodes the runner knows the stub can't serve (ADR-294 decision 7): unknown, never a fail.
  uncovered?: string[]
}

/**
 * Runs one workflow against one stub, in the sandbox. ADR-294's container run implements
 * this. Throwing means the replay couldn't run (no Docker, no image, a timeout).
 */
export interface N8nReplayRunner {
  run(input: { workflow: HubspotReadingWorkflow; side: ReplaySide; stub: HubspotReplayStub }): Promise<N8nReplayRun>
}

/** The record's current values for the properties a write changes. Null when unreadable. */
export type HubspotBaseReader = (input: {
  objectType: string
  recordId: string
  propertyNames: string[]
}) => Promise<Record<string, HubspotPropertyValue> | null>

export interface HubspotReplayDeps {
  readers: HubspotReaderLookup
  readBase: HubspotBaseReader
  runner: N8nReplayRunner
}

export type HubspotReplayOutcome = 'held' | 'regressed' | 'unknown'

export interface HubspotReplayWorkflowResult {
  workflow: string
  name: string
  readingSteps: string[]
  outcome: HubspotReplayOutcome
  reason: string
}

export interface HubspotReplayResult {
  condition: GateCondition
  workflows: HubspotReplayWorkflowResult[]
}

function clean(value: string): string {
  const scrubbed = scrubHubspotString(value)
  return scrubbed.length > 120 ? `${scrubbed.slice(0, 117)}...` : scrubbed
}

/**
 * ADR-294 decision 7, base run against head run, for a workflow that read the changed
 * record on both sides. A workflow that never read it from the stub, or that n8n
 * couldn't start, is unknown.
 */
export function compareReplayRuns(
  base: N8nReplayRun,
  head: N8nReplayRun,
  recordReads: { base: number; head: number },
): { outcome: HubspotReplayOutcome; reason: string } {
  if (base.status === 'not-started' || head.status === 'not-started') {
    return { outcome: 'unknown', reason: 'n8n could not start it' }
  }
  if (recordReads.base === 0 || recordReads.head === 0) {
    return { outcome: 'unknown', reason: 'it never read the changed record from the stub' }
  }
  if (base.status === 'completed' && head.status === 'errored') {
    return { outcome: 'regressed', reason: 'it completed on base and errored on head' }
  }
  const uncovered = new Set([...(base.uncovered ?? []), ...(head.uncovered ?? [])])
  for (const [name, b] of Object.entries(base.nodes)) {
    if (!b.ran || uncovered.has(name)) continue
    const h = head.nodes[name]
    if (!h || !h.ran) return { outcome: 'regressed', reason: `step ${clean(name)} ran on base and not on head` }
    if (h.items !== b.items) {
      return { outcome: 'regressed', reason: `step ${clean(name)} returned ${b.items} items on base and ${h.items} on head` }
    }
  }
  return { outcome: 'held', reason: 'head held up against base' }
}

function tests(status: GateCondition['status'], detail: string): GateCondition {
  return { name: 'tests', status, detail }
}

/**
 * The `tests` condition for one HubSpot write. Never throws: anything that stops the
 * replay from running makes the condition `unknown`, which refuses the write.
 */
export async function replayHubspotWrite(
  request: ConnectorWriteRequest,
  deps: HubspotReplayDeps,
): Promise<HubspotReplayResult> {
  const none = (status: GateCondition['status'], detail: string): HubspotReplayResult => ({
    condition: tests(status, detail),
    workflows: [],
  })
  if (request.provider !== HUBSPOT_PROVIDER || request.operation !== HUBSPOT_UPDATE_RECORD) {
    return none('unknown', 'not a HubSpot record update, so there is nothing to replay')
  }
  if (hubspotUpdateRefusal(request.payload)) return none('unknown', 'the record update is not one the replay can stage')
  const payload = request.payload as HubspotRecordUpdatePayload
  const { objectType, recordId } = payload

  let readers: HubspotReadingWorkflow[] | null
  try {
    readers = await deps.readers(objectType)
  } catch {
    readers = null
  }
  if (readers === null) return none('unknown', 'the n8n workflows could not be read, so none were replayed')
  if (readers.length === 0) {
    return none('unknown', `no n8n workflow in the scan reads ${objectType}, so there was nothing to replay`)
  }

  const propertyNames = Object.keys(payload.properties).sort()
  let current: Record<string, HubspotPropertyValue> | null
  try {
    current = await deps.readBase({ objectType, recordId, propertyNames })
  } catch {
    current = null
  }
  if (!current) return none('unknown', "the record's current values could not be read, so there is no base to replay")
  const base: Record<string, HubspotPropertyValue> = {}
  for (const name of propertyNames) base[name] = name in current ? (current[name] ?? null) : null
  const head: Record<string, HubspotPropertyValue> = { ...base, ...payload.properties }

  const results: HubspotReplayWorkflowResult[] = []
  for (const workflow of readers) {
    const stubs = {
      base: createHubspotReplayStub({ side: 'base', objectType, recordId, properties: base }),
      head: createHubspotReplayStub({ side: 'head', objectType, recordId, properties: head }),
    }
    let baseRun: N8nReplayRun
    let headRun: N8nReplayRun
    try {
      baseRun = await deps.runner.run({ workflow, side: 'base', stub: stubs.base })
      headRun = await deps.runner.run({ workflow, side: 'head', stub: stubs.head })
    } catch {
      return none('unknown', 'the n8n replay could not run in the sandbox')
    }
    const compared = compareReplayRuns(baseRun, headRun, { base: stubs.base.recordReads, head: stubs.head.recordReads })
    results.push({
      workflow: workflow.workflowNodeId,
      name: clean(workflow.name),
      readingSteps: workflow.readingSteps.map(clean),
      ...compared,
    })
  }

  const covered = results.filter((r) => r.outcome !== 'unknown')
  const unknown = results.length - covered.length
  const regressed = covered.filter((r) => r.outcome === 'regressed')
  const plural = (n: number) => (n === 1 ? 'workflow' : 'workflows')
  const uncoveredNote = unknown > 0 ? `; ${unknown} ${plural(unknown)} could not be covered` : ''
  if (regressed.length > 0) {
    const first = regressed[0]!
    return {
      condition: tests(
        'fail',
        `${regressed.length} of ${covered.length} n8n ${plural(covered.length)} reading ${objectType} regressed in the sandbox replay: ${first.name}: ${first.reason}${uncoveredNote}`,
      ),
      workflows: results,
    }
  }
  if (covered.length === 0) {
    return {
      condition: tests('unknown', `none of the ${results.length} n8n ${plural(results.length)} reading ${objectType} could be covered by the replay`),
      workflows: results,
    }
  }
  return {
    condition: tests(
      'pass',
      `replayed ${covered.length} n8n ${plural(covered.length)} reading ${objectType} against the stub, base then head, and none regressed${uncoveredNote}`,
    ),
    workflows: results,
  }
}
