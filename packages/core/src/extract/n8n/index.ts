import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { FrontierNode, GraphEdge, RouteNode, ServiceNode, SymbolNode, WorkflowNode } from '@neat.is/types'
import {
  EdgeType,
  NodeType,
  Provenance,
  confidenceForExtracted,
  extractedEdgeId,
  frontierId,
  routeId,
  serviceId,
  symbolId,
  workflowId,
} from '@neat.is/types'
import type { NeatGraph } from '../../graph.js'
import type { DiscoveredService } from '../shared.js'
import { recordExtractionError } from '../errors.js'
import { ensureFileNode, extractionSource } from '../calls/shared.js'
import { declared } from '../declare.js'
import { findWorkflowCandidates, withinSizeCap, type WorkflowCandidate } from './detect.js'
import { communityPackageOf, parseN8nWorkflow, type N8nWorkflow } from './parse.js'
import { crmAccessOf, linkN8nCrmSteps } from './crm.js'
import { stepHosts, webhookRoute } from './hosts.js'
import { codeBody, codeSymbols } from './code.js'
import { disambiguate } from '../symbols.js'
import { triggerOf } from './triggers.js'
import { EXECUTE_WORKFLOW_TRIGGER, subWorkflowRef, subWorkflowTrigger, type SubWorkflowUnknown } from './subworkflow.js'
import { upsertRouteNode } from '../route-node.js'

// n8n workflow extraction, piece 1 (ADR-293, static-extraction.md "n8n workflow
// extraction"). A workflow export becomes:
//
//   service ──CONTAINS──▶ file ──CONTAINS──▶ workflow
//                          file ──CONTAINS──▶ step      (SymbolNode, kind workflow-step)
//                      workflow ──CONTAINS──▶ step
//                          step ──CALLS──▶ step         (main, with outputIndex)
//                         agent ──CALLS──▶ sub-node     (ai_*, with connectionType)
//                          step ──CALLS──▶ HubSpot object (ADR-304, crm.ts)
//                          step ──CONTAINS──▶ symbol    (defined in its code, code.ts)
//                          step ──CALLS──▶ callee's trigger step, or the callee workflow
//                                          (a sub-workflow call, subworkflow.ts)
//
// A trigger step also records what starts it (`trigger`, triggers.ts), and adds no edge.
// What a code step's body imports is drawn with the service's other package imports
// (dependencies/imports-to-deps.ts). The versions n8n and its community packages run
// at are read in the dependency phase (versions.ts). Outbound hosts are a later piece.
// pinData, every parameter outside the allowlist and a credential's display name are
// never read: the parse schema drops them before they reach this module. A step's
// credentials are `{ type, id }` only (ADR-293 decision 7). A HubSpot step's resource,
// operation and trigger events are read (ADR-304).

const PLATFORM = 'n8n'

interface ParsedWorkflow {
  candidate: WorkflowCandidate
  workflow: N8nWorkflow
  text: string
}

export interface N8nPhaseResult {
  nodesAdded: number
  edgesAdded: number
  workflows: number
  // True when the scan root owns at least one workflow because no discovered
  // service contains it. The retire sweep then has source to sweep against even
  // in a repo with no manifest.
  rootOwned: boolean
}

export async function addN8nWorkflows(
  graph: NeatGraph,
  services: DiscoveredService[],
  scanPath: string,
): Promise<N8nPhaseResult> {
  return mintWorkflows(graph, services, scanPath, false)
}

/**
 * The workflows and their steps, and nothing they connect to. A security-scoped pass
 * reads these: an n8n advisory's card names the steps that use its node (security-card.md
 * §2f).
 */
export async function addN8nWorkflowSteps(
  graph: NeatGraph,
  services: DiscoveredService[],
  scanPath: string,
): Promise<N8nPhaseResult> {
  return mintWorkflows(graph, services, scanPath, true)
}

async function mintWorkflows(
  graph: NeatGraph,
  services: DiscoveredService[],
  scanPath: string,
  stepsOnly: boolean,
): Promise<N8nPhaseResult> {
  let nodesAdded = 0
  let edgesAdded = 0

  // ── Pass 1: find and parse every export, so keys can be decided across the scan.
  const parsed: ParsedWorkflow[] = []
  for (const candidate of await findWorkflowCandidates(services, scanPath)) {
    if (!(await withinSizeCap(candidate.absPath))) continue
    let text: string
    try {
      text = await fs.readFile(candidate.absPath, 'utf8')
    } catch (err) {
      recordExtractionError('n8n workflow', candidate.absPath, err)
      continue
    }
    const outcome = parseN8nWorkflow(text)
    if (outcome.kind === 'error') {
      recordExtractionError('n8n workflow', candidate.absPath, outcome.error)
      continue
    }
    if (outcome.kind === 'workflow') parsed.push({ candidate, workflow: outcome.workflow, text })
  }
  if (parsed.length === 0) return { nodesAdded, edgesAdded, workflows: 0, rootOwned: false }

  // The pass's exports by platform id, before any call is drawn, so a sub-workflow call
  // resolves whatever order the files were walked in (static-extraction.md, n8n,
  // "Sub-workflow calls"). An id two exports carry resolves to neither.
  const byPlatformId = new Map<string, ParsedWorkflow>()

  // A platform id keys a workflow only when exactly one export in the scan carries
  // it (ADR-293 decision 2). Two files sharing an id are both keyed by path.
  const idCounts = new Map<string, number>()
  for (const p of parsed) {
    const id = platformId(p.workflow)
    if (id !== null) idCounts.set(id, (idCounts.get(id) ?? 0) + 1)
  }
  for (const p of parsed) {
    const id = platformId(p.workflow)
    if (id !== null && idCounts.get(id) === 1) byPlatformId.set(id, p)
  }

  // ── Pass 2: mint.
  let rootOwned = false
  // Each export's file node and the workflow it holds this pass, for the reconcile below.
  const minted: Array<{ fileNodeId: string; wid: string; service: string; relPath: string }> = []
  const written = new Set<string>()
  // Where each export's sub-workflow calls land once it is minted, the calls waiting on
  // them, and every step this pass minted, for the stale-edge drop after.
  const callTargets = new Map<ParsedWorkflow, { wid: string; trigger: string | null; triggerDisabled: boolean }>()
  const subCalls: Array<{ from: string; callee: ParsedWorkflow; relPath: string; line: number; disabled: boolean }> = []
  const mintedSteps = new Set<string>()
  for (const entry of parsed) {
    const { candidate, workflow, text } = entry
    // One export failing to mint is that file's error, never the pass's
    // (ADR-055): what it already wrote stays, and the next export goes on.
    try {
      const owner = ownerFor(graph, candidate, scanPath)
      nodesAdded += owner.nodesAdded
      if (candidate.service === null) rootOwned = true
      const relPath = candidate.relPath

      const file = ensureFileNode(graph, owner.name, owner.nodeId, relPath)
      nodesAdded += file.nodesAdded
      edgesAdded += file.edgesAdded

      const pid = platformId(workflow)
      const uniqueId = pid !== null && idCounts.get(pid) === 1
      const key = uniqueId ? pid : `${owner.name}/${relPath}`
      const wid = workflowId(PLATFORM, key)
      minted.push({ fileNodeId: file.fileNodeId, wid, service: owner.name, relPath })
      declared(graph, 'node', wid)
      const community = [...new Set(workflow.nodes.flatMap((s) => communityPackageOf(s.type) ?? []))].sort()
      const node: WorkflowNode = {
        id: wid,
        type: NodeType.WorkflowNode,
        platform: PLATFORM,
        name:
          workflow.name && workflow.name.length > 0
            ? workflow.name
            : path.posix.basename(relPath),
        key,
        keyKind: uniqueId ? 'platform-id' : 'path',
        service: owner.name,
        file: relPath,
        ...(workflow.active !== undefined ? { active: workflow.active } : {}),
        ...(community.length > 0 ? { communityPackages: community } : {}),
        discoveredVia: 'static',
      }
      nodesAdded += putNode(graph, wid, node, ['active', 'communityPackages'])
      edgesAdded += addEdge(written, graph, file.fileNodeId, wid, EdgeType.CONTAINS, relPath, 1)

      // Steps: one SymbolNode per n8n node, qualified by its name.
      const lines = stepLines(text, workflow)
      const stepIds = new Map<string, string>()
      const disabled = new Set<string>()
      for (const step of workflow.nodes) {
        if (stepIds.has(step.name)) continue // names are unique within a workflow; keep the first
        const sid = symbolId(owner.name, relPath, stepQualname(step.name))
        stepIds.set(step.name, sid)
        if (step.disabled === true) disabled.add(step.name)
        const line = lines.get(step.name) ?? 1
        const trigger = triggerOf(step)
        const crmAccess = crmAccessOf(step)
        const calls = stepHosts(step)
        const outbound = calls && 'unknown' in calls ? { target: 'unknown' as const, reason: calls.unknown } : undefined
        // A sub-workflow call: the export it resolves to is drawn once every export is
        // minted; one that doesn't resolve records why on the step, never the value.
        const ref = subWorkflowRef(step)
        let subWorkflowUnknown: SubWorkflowUnknown | undefined
        if (ref?.kind === 'unknown') subWorkflowUnknown = ref.reason
        else if (ref) {
          const callee = ref.kind === 'self' ? entry : byPlatformId.get(ref.id)
          if (callee) subCalls.push({ from: sid, callee, relPath, line, disabled: step.disabled === true })
          else subWorkflowUnknown = ref.kind === 'id' && (idCounts.get(ref.id) ?? 0) > 1 ? 'ambiguous' : 'not-in-scan'
        }
        declared(graph, 'node', sid)
        const stepNode: SymbolNode = {
          id: sid,
          type: NodeType.SymbolNode,
          kind: 'workflow-step',
          qualname: step.name,
          span: { startLine: line, endLine: line },
          service: owner.name,
          relPath,
          stepType: step.type,
          typeVersion: step.typeVersion,
          ...(step.disabled === true ? { disabled: true } : {}),
          ...(trigger ? { trigger } : {}),
          // `{ type, id }` only: the parse schema already dropped every display name.
          ...(step.credentials ? { credentials: step.credentials.map(({ type, id }) => ({ type, id })) } : {}),
          ...(crmAccess ? { crmAccess } : {}),
          ...(subWorkflowUnknown ? { subWorkflow: { target: 'unknown' as const, reason: subWorkflowUnknown } } : {}),
          ...(outbound ? { outbound } : {}),
          discoveredVia: 'static',
        }
        nodesAdded += putNode(graph, sid, stepNode, ['disabled', 'trigger', 'credentials', 'crmAccess', 'subWorkflow', 'outbound', 'step'])
        mintedSteps.add(sid)
        // A disabled step's edges carry the marker too, the ones it receives
        // included (static-extraction.md "n8n workflow extraction").
        const mark = step.disabled === true ? { disabled: true } : {}
        edgesAdded += addEdge(written, graph, file.fileNodeId, sid, EdgeType.CONTAINS, relPath, line, mark)
        edgesAdded += addEdge(written, graph, wid, sid, EdgeType.CONTAINS, relPath, line, mark)

        if (stepsOnly) continue

        // Where the step calls out: a literal host, or the curated vendor table's, as a
        // FrontierNode. Promotion at the end of the pass rewires one a discovered service
        // answers to that service (frontier-promotion.md).
        if (calls && 'hosts' in calls) {
          for (const host of calls.hosts) {
            const fid = frontierId(host)
            declared(graph, 'node', fid)
            if (!graph.hasNode(fid)) {
              const frontier: FrontierNode = { id: fid, type: NodeType.FrontierNode, name: host, host }
              graph.addNode(fid, frontier)
              nodesAdded++
            }
            edgesAdded += addEdge(written, graph, sid, fid, EdgeType.CALLS, relPath, line, mark)
          }
        }
        // A webhook trigger with a literal path is a route of the owning service that calls it.
        const hook = webhookRoute(step)
        if (hook) {
          const rid = routeId(owner.name, hook.method, hook.template)
          const route: RouteNode = {
            id: rid,
            type: NodeType.RouteNode,
            name: `${hook.method} ${hook.template}`,
            service: owner.name,
            method: hook.method,
            pathTemplate: hook.template,
            line,
            framework: 'n8n',
            discoveredVia: 'static',
          }
          if (upsertRouteNode(graph, route)) nodesAdded++
          edgesAdded += addEdge(written, graph, owner.nodeId, rid, EdgeType.CONTAINS, relPath, line)
          edgesAdded += addEdge(written, graph, rid, sid, EdgeType.CALLS, relPath, line, mark)
        }
      }

      if (stepsOnly) continue

      // What each code step's body defines, under the step. After the steps, so a symbol
      // never takes an id one of them holds.
      const taken = new Set(stepIds.values())
      const coded = new Set<string>()
      for (const step of workflow.nodes) {
        const sid = stepIds.get(step.name)
        if (!sid || coded.has(sid)) continue
        coded.add(sid)
        const line = lines.get(step.name) ?? 1
        const mark = step.disabled === true ? { disabled: true } : {}
        const kept = new Set<string>()
        const body = codeBody(step)
        for (const { def, disambiguator } of body ? disambiguate(codeSymbols(body)) : []) {
          const id = symbolId(owner.name, relPath, `${stepQualname(step.name)}/${stepQualname(def.qualname)}`, disambiguator)
          if (taken.has(id)) continue
          kept.add(id)
          declared(graph, 'node', id)
          const symbol: SymbolNode = {
            id,
            type: NodeType.SymbolNode,
            kind: def.kind,
            qualname: `${step.name}/${def.qualname}`,
            span: { startLine: def.startLine, endLine: def.endLine },
            service: owner.name,
            relPath,
            step: sid,
            discoveredVia: 'static',
          }
          nodesAdded += putNode(graph, id, symbol, [])
          edgesAdded += addEdge(written, graph, sid, id, EdgeType.CONTAINS, relPath, line, mark)
        }
        dropStaleCodeSymbols(graph, sid, kept, extractionSource())
      }

      // Where a call into this workflow lands: the step n8n starts a sub-workflow at, or
      // the workflow itself when it has none.
      const triggerName = subWorkflowTrigger(workflow)
      const trigger = triggerName === null ? null : (stepIds.get(triggerName) ?? null)
      callTargets.set(entry, { wid, trigger, triggerDisabled: triggerName !== null && disabled.has(triggerName) })

      // Connections. A target that names no step in this workflow gets no edge.
      for (const [sourceName, byType] of Object.entries(workflow.connections)) {
        const sourceId = stepIds.get(sourceName)
        if (!sourceId) continue
        for (const [connectionType, outputs] of Object.entries(byType)) {
          if (!outputs) continue
          outputs.forEach((targets, outputIndex) => {
            for (const endpoint of targets ?? []) {
              const targetId = stepIds.get(endpoint.node)
              if (!targetId) continue
              // A step wired back into itself (a retry loop) is a self-loop the graph
              // doesn't allow; the step stands, the loop gets no edge.
              if (targetId === sourceId) continue
              const isDisabled = disabled.has(sourceName) || disabled.has(endpoint.node)
              const line = lines.get(sourceName) ?? 1
              if (connectionType === 'main') {
                edgesAdded += addEdge(written, graph, sourceId, targetId, EdgeType.CALLS, relPath, line, {
                  outputIndex,
                  ...(isDisabled ? { disabled: true } : {}),
                })
              } else if (connectionType.startsWith('ai_')) {
                // An ai_* connection runs from the sub-node to the agent that uses
                // it; the edge is drawn in the direction of use.
                edgesAdded += addEdge(written, graph, targetId, sourceId, EdgeType.CALLS, relPath, line, {
                  connectionType,
                  ...(isDisabled ? { disabled: true } : {}),
                })
              }
            }
          })
        }
      }
    } catch (err) {
      recordExtractionError('n8n workflow', candidate.absPath, err)
    }
  }

  // ── Pass 3: sub-workflow calls, now that every callee is minted. A callee whose export
  // failed to mint gets no edge.
  const drawn = new Set<string>()
  for (const call of subCalls) {
    const target = callTargets.get(call.callee)
    if (!target) continue
    const to = target.trigger ?? target.wid
    if (to === call.from) continue
    const mark = call.disabled || (target.trigger !== null && target.triggerDisabled) ? { disabled: true } : {}
    edgesAdded += addEdge(written, graph, call.from, to, EdgeType.CALLS, call.relPath, call.line, mark)
    drawn.add(extractedEdgeId(call.from, to, EdgeType.CALLS))
  }

  // The pass's source (a repo), when it names one: stale workflow edges are withdrawn
  // only when it is their only declarer (ADR-233, #1729). A sub-workflow edge goes first,
  // so a workflow only a stale edge held is dropped with the key reconcile.
  const source = extractionSource()
  dropStaleSubWorkflowEdges(graph, mintedSteps, drawn, source)
  reconcileWorkflowKeys(graph, minted, source)
  // HubSpot steps to the object nodes a HubSpot read already put in the graph
  // (ADR-304). It mints no node and counts what doesn't resolve.
  if (!stepsOnly) edgesAdded += linkN8nCrmSteps(graph).linked
  return { nodesAdded, edgesAdded, workflows: parsed.length, rootOwned }
}

// A file's workflow can change key between passes: a copy makes two files share an id,
// so both go path-keyed; removing the copy, or changing the id, moves it back (ADR-293
// decision 2). The file still exists, so the missing-file sweep never fires. After
// minting, each export's file keeps CONTAINS only to the workflow it holds now: an older
// workflow loses that edge and its CONTAINS edges to this file's steps, and is dropped
// once nothing else holds it, unless this pass minted it from another file. An edge
// another source also declares is that source's claim and stays (ADR-233).
function reconcileWorkflowKeys(
  graph: NeatGraph,
  minted: ReadonlyArray<{ fileNodeId: string; wid: string; service: string; relPath: string }>,
  source: string | undefined,
): void {
  const current = new Set(minted.map((m) => m.wid))
  const ours = (edgeId: string): boolean => ownedByPass(graph, edgeId, source)
  const stale = new Set<string>()
  for (const m of minted) {
    if (!graph.hasNode(m.fileNodeId)) continue
    for (const edgeId of graph.outboundEdges(m.fileNodeId)) {
      const e = graph.getEdgeAttributes(edgeId) as GraphEdge
      if (e.type !== EdgeType.CONTAINS || e.target === m.wid) continue
      const target = graph.getNodeAttributes(e.target) as { type?: string }
      if (target.type !== NodeType.WorkflowNode || !ours(edgeId)) continue
      graph.dropEdge(edgeId)
      stale.add(e.target)
      // The older workflow's hold on this file's steps goes with it.
      for (const stepEdge of graph.outboundEdges(e.target)) {
        const se = graph.getEdgeAttributes(stepEdge) as GraphEdge
        if (se.type !== EdgeType.CONTAINS || !ours(stepEdge)) continue
        const step = graph.getNodeAttributes(se.target) as Partial<SymbolNode>
        if (step.kind === 'workflow-step' && step.service === m.service && step.relPath === m.relPath) graph.dropEdge(stepEdge)
      }
    }
  }
  for (const wid of stale) {
    if (current.has(wid) || !graph.hasNode(wid)) continue
    if (graph.inboundEdges(wid).length === 0 && graph.outboundEdges(wid).length === 0) graph.dropNode(wid)
  }
}

// An EXTRACTED edge this pass may withdraw: no one declared it, or only this pass's
// source did. An edge another source also declares is that source's claim (ADR-233).
function ownedByPass(graph: NeatGraph, edgeId: string, source: string | undefined): boolean {
  const e = graph.getEdgeAttributes(edgeId) as GraphEdge
  if (e.provenance !== Provenance.EXTRACTED) return false
  const by = e.declaredBy ?? []
  return by.length === 0 || (source !== undefined && by.length === 1 && by[0] === source)
}

// A symbol the step's code no longer defines: the step lets go of it, and it goes once
// nothing else holds it.
function dropStaleCodeSymbols(graph: NeatGraph, stepId: string, kept: ReadonlySet<string>, source: string | undefined): void {
  for (const edgeId of graph.outboundEdges(stepId)) {
    const e = graph.getEdgeAttributes(edgeId) as GraphEdge
    if (e.type !== EdgeType.CONTAINS || kept.has(e.target) || !ownedByPass(graph, edgeId, source)) continue
    if ((graph.getNodeAttributes(e.target) as Partial<SymbolNode>).step !== stepId) continue
    graph.dropEdge(edgeId)
    if (graph.inboundEdges(e.target).length === 0 && graph.outboundEdges(e.target).length === 0) graph.dropNode(e.target)
  }
}

// A sub-workflow edge's evidence is the caller's file, so a callee that changes id, loses
// its trigger or goes away retires nothing by file (static-extraction.md, n8n,
// "Sub-workflow calls"). From each step this pass minted, an EXTRACTED sub-workflow edge
// (no output index or connection type, into a WorkflowNode or an Execute Workflow
// Trigger step) the pass didn't draw again is dropped.
function dropStaleSubWorkflowEdges(
  graph: NeatGraph,
  mintedSteps: ReadonlySet<string>,
  drawn: ReadonlySet<string>,
  source: string | undefined,
): void {
  for (const sid of mintedSteps) {
    if (!graph.hasNode(sid)) continue
    for (const edgeId of graph.outboundEdges(sid)) {
      if (drawn.has(edgeId)) continue
      const e = graph.getEdgeAttributes(edgeId) as GraphEdge
      if (e.type !== EdgeType.CALLS || e.outputIndex !== undefined || e.connectionType !== undefined) continue
      const target = graph.getNodeAttributes(e.target) as { type?: string; kind?: string; stepType?: string }
      const callee =
        target.type === NodeType.WorkflowNode ||
        (target.type === NodeType.SymbolNode && target.kind === 'workflow-step' && target.stepType === EXECUTE_WORKFLOW_TRIGGER)
      if (callee && ownedByPass(graph, edgeId, source)) graph.dropEdge(edgeId)
    }
  }
}

function platformId(workflow: N8nWorkflow): string | null {
  if (workflow.id === undefined) return null
  const id = String(workflow.id)
  return id.length > 0 ? id : null
}

// A symbol id splits qualname from path on the last `#` and reads a trailing
// `~<n>` as an ordinal, so those characters (and `%`, the escape) are
// percent-encoded in a step's qualname. The node keeps the raw name in `qualname`.
export function stepQualname(name: string): string {
  return name.replace(/%/g, '%25').replace(/#/g, '%23').replace(/~/g, '%7E')
}

// The line each step's `"name"` sits on, searched after the `"nodes"` key so the
// workflow's own name can't match. A step whose line can't be found gets line 1.
export function stepLines(text: string, workflow: N8nWorkflow): Map<string, number> {
  const out = new Map<string, number>()
  const nodesAt = text.indexOf('"nodes"')
  const from = nodesAt === -1 ? 0 : nodesAt
  for (const step of workflow.nodes) {
    if (out.has(step.name)) continue
    const literal = JSON.stringify(step.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`"name"\\s*:\\s*${literal}`, 'g')
    re.lastIndex = from
    const m = re.exec(text)
    if (!m) continue
    out.set(step.name, lineAt(text, m.index))
  }
  return out
}

function lineAt(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

interface Owner {
  name: string
  nodeId: string
  nodesAdded: number
}

// The nearest discovered service owns the file; with none, the scan root does,
// as a ServiceNode named by its directory basename (ADR-293 decision 3).
export function ownerFor(graph: NeatGraph, candidate: Pick<WorkflowCandidate, 'service'>, scanPath: string): Owner {
  if (candidate.service) {
    return { name: candidate.service.pkg.name, nodeId: candidate.service.node.id, nodesAdded: 0 }
  }
  const name = path.basename(path.resolve(scanPath))
  const id = serviceId(name)
  declared(graph, 'node', id)
  if (graph.hasNode(id)) return { name, nodeId: id, nodesAdded: 0 }
  const node: ServiceNode = {
    id,
    type: NodeType.ServiceNode,
    name,
    language: 'unknown',
    framework: 'n8n',
    dependencies: {},
    repoPath: '',
    discoveredVia: 'static',
  }
  graph.addNode(id, node)
  return { name, nodeId: id, nodesAdded: 1 }
}

function addEdge(
  // Edge ids this pass already wrote: a repeated (source, target, type) keeps the
  // first connection's attributes, so the pass reads the same whatever ran before.
  written: Set<string>,
  graph: NeatGraph,
  source: string,
  target: string,
  type: typeof EdgeType.CONTAINS | typeof EdgeType.CALLS,
  file: string,
  line: number,
  extra: Partial<Pick<GraphEdge, 'outputIndex' | 'connectionType' | 'disabled'>> = {},
): number {
  const id = extractedEdgeId(source, target, type)
  declared(graph, 'edge', id)
  if (written.has(id)) return 0
  written.add(id)
  const edge: GraphEdge = {
    id,
    source,
    target,
    type,
    provenance: Provenance.EXTRACTED,
    confidence: confidenceForExtracted('structural'),
    evidence: { file, line },
    ...extra,
  }
  if (graph.hasEdge(id)) {
    // An edited export re-minted over the same graph: the attributes this pass
    // computes replace the old ones, so a step that stops being disabled, or a
    // connection that moves output, reads as the file says now.
    const previous = graph.getEdgeAttributes(id) as GraphEdge
    if (previous.provenance !== Provenance.EXTRACTED) return 0
    const next: GraphEdge = { ...previous, ...edge }
    for (const key of ['outputIndex', 'connectionType', 'disabled'] as const) {
      if (!(key in extra)) delete next[key]
    }
    if (!sameAttributes(previous, next)) graph.replaceEdgeAttributes(id, next)
    return 0
  }
  graph.addEdgeWithKey(id, source, target, edge)
  return 1
}

// Write a workflow or step node, or refresh one an earlier pass wrote. Static
// fields override on every pass, as for any other symbol (`addSymbols`);
// `declaredBy` is carried by the declaring handle, and a node OTel has also seen
// stays `merged`. `optional` names the fields this producer sets only sometimes,
// so an export that drops one (a step re-enabled) drops it from the node too.
function putNode<T extends WorkflowNode | SymbolNode>(
  graph: NeatGraph,
  id: string,
  node: T,
  optional: readonly string[],
): number {
  if (!graph.hasNode(id)) {
    graph.addNode(id, node)
    return 1
  }
  const previous = graph.getNodeAttributes(id) as T
  const discoveredVia =
    previous.discoveredVia === 'otel' || previous.discoveredVia === 'merged' ? 'merged' : 'static'
  const next = { ...previous, ...node, discoveredVia } as Record<string, unknown>
  for (const key of optional) if (!(key in node)) delete next[key]
  if (!sameAttributes(previous, next)) graph.replaceNodeAttributes(id, next as T)
  return 0
}

function sameAttributes(a: object, b: object): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
