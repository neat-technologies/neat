import { z } from 'zod'
import { EdgeType, NodeType } from './constants.js'

// The conditions an agent states about its change (ADR-281 target 4,
// formal-proofs.md section 6), as `check_conditions` and `POST /gate/conditions/check`
// take them. The shape is the `--conditions` one. `from`, `to`, each `through` entry and
// an edge pattern's ends name a node by id or by its exact name; the daemon resolves names
// to ids before anything is written. Node and edge types are checked against the schema,
// so a typo is an error rather than a condition that holds vacuously.

export const MAX_STATED_CONDITIONS = 50

const EDGE_TYPES = Object.values(EdgeType) as [string, ...string[]]
const NODE_TYPES = Object.values(NodeType) as [string, ...string[]]

const NodeRef = z.string().min(1).describe('A node id, or a node name that exactly one node has.')
const EdgeTypeName = z.enum(EDGE_TYPES, { errorMap: (_i, ctx) => ({ message: `${String(ctx.data)} is not an edge type` }) })
const NodeTypeName = z.enum(NODE_TYPES, { errorMap: (_i, ctx) => ({ message: `${String(ctx.data)} is not a node type` }) })

export const StatedConditionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('no-path'),
      from: NodeRef,
      to: NodeRef,
      edgeTypes: z.array(EdgeTypeName).min(1).optional().describe('Edge types the path may use. Defaults to ["CALLS"].'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('no-path-avoiding'),
      from: NodeRef,
      to: NodeRef,
      through: z.array(NodeRef).min(1).describe('Nodes every path from `from` to `to` must visit, by id.'),
      edgeTypes: z.array(EdgeTypeName).min(1).optional().describe('Edge types the path may use. Defaults to ["CALLS"].'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('no-new-edge'),
      from: NodeRef.optional(),
      to: NodeRef.optional(),
      edgeType: EdgeTypeName.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('keeps-edge'),
      from: NodeRef,
      to: NodeRef,
      edgeType: EdgeTypeName,
    })
    .strict(),
  z
    .object({
      kind: z.literal('no-new-node-of-type'),
      nodeType: NodeTypeName,
    })
    .strict(),
])
export type StatedConditionInput = z.infer<typeof StatedConditionSchema>

export const ConditionsCheckRequestSchema = z.object({
  // Each entry is validated on its own, so one bad condition is reported by index
  // instead of failing the whole body.
  conditions: z.array(z.unknown()).min(1).max(MAX_STATED_CONDITIONS),
  // The agent's directory, when it wants the file written. The daemon only says
  // whether it lies inside its project; the MCP server does the write.
  dir: z.string().min(1).optional(),
})
export type ConditionsCheckRequest = z.infer<typeof ConditionsCheckRequestSchema>

export const ConditionCandidateSchema = z.object({
  id: z.string(),
  type: z.string(),
  file: z.string().optional(),
})
export type ConditionCandidate = z.infer<typeof ConditionCandidateSchema>

// A condition that didn't parse or didn't resolve: its 0-based index, the field, and
// for a name that matched none or several nodes, up to five candidates.
export const ConditionProblemSchema = z.object({
  index: z.number().int().nonnegative(),
  field: z.string(),
  message: z.string(),
  candidates: z.array(ConditionCandidateSchema).optional(),
})
export type ConditionProblem = z.infer<typeof ConditionProblemSchema>

export const ConditionWitnessEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  edgeType: z.string(),
  file: z.string().optional(),
  line: z.number().optional(),
})
export type ConditionWitnessEdge = z.infer<typeof ConditionWitnessEdgeSchema>

// The preview of one resolved condition over the daemon's current graph, without
// Lean. `holds` and `fails` are for `no-path`, `no-path-avoiding` and `keeps-edge`; the
// base-relative kinds are `gate`, decided only by `neat gate` against the change's base.
export const ConditionPreviewSchema = z.object({
  index: z.number().int().nonnegative(),
  condition: StatedConditionSchema,
  status: z.enum(['holds', 'fails', 'gate']),
  detail: z.string(),
  witness: z
    .union([
      z.object({ kind: z.literal('path'), edges: z.array(ConditionWitnessEdgeSchema) }),
      z.object({ kind: z.literal('missing-edge'), edge: ConditionWitnessEdgeSchema }),
    ])
    .optional(),
  // For a `gate` condition: how many matching edges or nodes the graph has now.
  matchingNow: z.number().int().nonnegative().optional(),
})
export type ConditionPreview = z.infer<typeof ConditionPreviewSchema>

export const ConditionsCheckResponseSchema = z.object({
  project: z.string(),
  // Every condition, resolved to ids, in order. Present only when every one parsed and
  // resolved, which is the only time anything may be written.
  resolved: z.array(StatedConditionSchema).optional(),
  previews: z.array(ConditionPreviewSchema),
  problems: z.array(ConditionProblemSchema),
  // With `dir`: whether it lies inside this daemon's project. Null when the daemon
  // has no project directory to compare against.
  dirInProject: z.boolean().nullable().optional(),
})
export type ConditionsCheckResponse = z.infer<typeof ConditionsCheckResponseSchema>
