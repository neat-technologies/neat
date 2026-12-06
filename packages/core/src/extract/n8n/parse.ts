import { z } from 'zod'

// n8n workflow exports (ADR-293). The schema names only the fields the producer
// reads. zod strips everything else, so a node's `parameters`, `credentials` and
// the workflow's `pinData` never reach the producer, let alone the graph.

const EndpointSchema = z.object({
  node: z.string(),
  type: z.string().optional(),
  index: z.number().optional(),
})

// `connections[source][connectionType]` is one array per output index, each
// listing that output's targets. Real exports leave an unused output as `null`
// or an empty array.
const OutputsSchema = z.array(z.array(EndpointSchema).nullable())

const StepSchema = z.object({
  name: z.string(),
  type: z.string(),
  typeVersion: z.number(),
  disabled: z.boolean().optional(),
})

export const N8nWorkflowSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  name: z.string().optional(),
  active: z.boolean().optional(),
  nodes: z.array(StepSchema),
  connections: z.record(z.record(OutputsSchema.nullable())),
})

export type N8nWorkflow = z.infer<typeof N8nWorkflowSchema>
export type N8nStep = z.infer<typeof StepSchema>

// A node type that names an n8n node package: `n8n-nodes-base.httpRequest`,
// `@n8n/n8n-nodes-langchain.agent`, `n8n-nodes-somepkg.thing`.
export const N8N_NODE_TYPE = /^(@[^/]+\/)?n8n-nodes-[^.]+\./

// Content detection (ADR-293 decision 12): an object with a `nodes` array and a
// `connections` object, every node carrying a string `name` and `type` and a
// numeric `typeVersion`, and at least one type naming an n8n node package.
export function looksLikeN8nWorkflow(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (!Array.isArray(v.nodes)) return false
  if (!v.connections || typeof v.connections !== 'object' || Array.isArray(v.connections))
    return false
  let namesAnN8nType = false
  for (const n of v.nodes) {
    if (!n || typeof n !== 'object') return false
    const node = n as Record<string, unknown>
    if (typeof node.name !== 'string' || typeof node.type !== 'string') return false
    if (typeof node.typeVersion !== 'number') return false
    if (N8N_NODE_TYPE.test(node.type)) namesAnN8nType = true
  }
  return namesAnN8nType
}

export type ParseOutcome =
  | { kind: 'workflow'; workflow: N8nWorkflow }
  | { kind: 'not-a-workflow' }
  | { kind: 'error'; error: Error }

// Parse one file's text. A file that isn't JSON, or is JSON of another shape, is
// `not-a-workflow` unless its text names an `n8n-nodes-` type, in which case a
// failure is an `error` the caller records (ADR-065), so broken unrelated JSON
// stays quiet and a broken workflow is loud.
export function parseN8nWorkflow(text: string): ParseOutcome {
  const namesN8n = text.includes('n8n-nodes-')
  if (!namesN8n) return { kind: 'not-a-workflow' }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (err) {
    return { kind: 'error', error: err instanceof Error ? err : new Error(String(err)) }
  }
  if (!looksLikeN8nWorkflow(value)) return { kind: 'not-a-workflow' }
  const parsed = N8nWorkflowSchema.safeParse(value)
  if (!parsed.success) {
    return {
      kind: 'error',
      error: new Error(`n8n workflow shape: ${parsed.error.issues[0]?.message ?? 'invalid'}`),
    }
  }
  return { kind: 'workflow', workflow: parsed.data }
}
