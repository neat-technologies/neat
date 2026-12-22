import { z } from 'zod'

// n8n workflow exports (ADR-293). The schema names only the fields the producer
// reads. zod strips everything else, so a node's `credentials`, every parameter
// outside the allowlist below and the workflow's `pinData` never reach the
// producer, let alone the graph.

const N8nEndpointSchema = z.object({
  node: z.string(),
  type: z.string().optional(),
  index: z.number().optional(),
})

// `connections[source][connectionType]` is one array per output index, each
// listing that output's targets. Real exports leave an unused output as `null`
// or an empty array.
const N8nOutputsSchema = z.array(z.array(N8nEndpointSchema).nullable())

// The only parameters read (static-extraction.md, n8n allowlist): an HTTP Request
// step's `url` and method (`method`, `requestMethod` before v3), a webhook trigger's
// `path` and `httpMethod`, and (ADR-304) a HubSpot step's `resource` and `operation`
// and a HubSpot trigger's event names, and a code step's `language` and body
// (`jsCode`, `pythonCode`, or `functionCode` on the legacy types), which is parsed for
// what it defines and imports and never stored. Each is kept only when it is a string and is
// dropped otherwise, so another node's parameter of the same name, whatever its
// shape, never fails the parse. The producer reads each only on
// the step types it names.
const literal = z.string().optional().catch(undefined)
const N8nStepParametersSchema = z
  .object({
    url: literal,
    method: literal,
    requestMethod: literal,
    path: literal,
    httpMethod: literal,
    resource: literal,
    operation: literal,
    language: literal,
    jsCode: literal,
    pythonCode: literal,
    functionCode: literal,
    eventsUi: z
      .object({
        eventValues: z
          .array(z.object({ name: literal }).catch({ name: undefined }))
          .optional()
          .catch(undefined),
      })
      .optional()
      .catch(undefined),
  })
  .optional()
  .catch(undefined)

export const N8nStepSchema = z.object({
  name: z.string(),
  type: z.string(),
  typeVersion: z.number(),
  disabled: z.boolean().optional(),
  parameters: N8nStepParametersSchema,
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
