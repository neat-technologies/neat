import { z } from 'zod'

// n8n workflow exports (ADR-293). The schema names only the fields the producer
// reads. zod strips everything else, so a node's `parameters`, `credentials` and
// the workflow's `pinData` never reach the producer, let alone the graph.

const N8nEndpointSchema = z.object({
  node: z.string(),
  type: z.string().optional(),
  index: z.number().optional(),
})

// `connections[source][connectionType]` is one array per output index, each
// listing that output's targets. Real exports leave an unused output as `null`
// or an empty array.
const N8nOutputsSchema = z.array(z.array(N8nEndpointSchema).nullable())

export const N8nStepSchema = z.object({
  name: z.string(),
  type: z.string(),
  typeVersion: z.number(),
  disabled: z.boolean().optional(),
})

export const N8nWorkflowSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  name: z.string().optional(),
  active: z.boolean().optional(),
  nodes: z.array(N8nStepSchema),
  connections: z.record(z.record(N8nOutputsSchema.nullable())),
})

export type N8nWorkflow = z.infer<typeof N8nWorkflowSchema>
export type N8nStep = z.infer<typeof N8nStepSchema>
