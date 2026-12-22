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
// and a HubSpot trigger's event names. Each is kept only when it is a string and is
// dropped otherwise, so another node's parameter of the same name, whatever its
// shape, never fails the parse. The producer reads them for HubSpot steps alone.
// A sub-workflow step's `source` and `workflowId` are read too (see below).
const literal = z.string().optional().catch(undefined)

// A sub-workflow reference (static-extraction.md, "Sub-workflow calls"): an Execute
// Workflow or Call n8n Workflow Tool step's `workflowId`, a plain string on early
// versions and a resource locator `{ __rl, value, mode }` on later ones. Only the
// locator's `value` and `mode` are kept, each when it is a string: its
// `cachedResultName` and `cachedResultUrl` are stripped here and never reach the
// producer. Any other shape is dropped.
const N8nWorkflowReferenceSchema = z
  .union([
    z.string(),
    z.object({ value: literal, mode: literal }),
  ])
  .optional()
  .catch(undefined)
const N8nStepParametersSchema = z
  .object({
    url: literal,
    method: literal,
    requestMethod: literal,
    path: literal,
    httpMethod: literal,
    resource: literal,
    operation: literal,
    eventsUi: z
      .object({
        eventValues: z
          .array(z.object({ name: literal }).catch({ name: undefined }))
          .optional()
          .catch(undefined),
      })
      .optional()
      .catch(undefined),
    // Where a sub-workflow step loads its callee from. A value that isn't a string
    // reads as the empty string, never as absent: absent means n8n's default,
    // `database`, and a malformed source must not be read as that.
    source: z.string().optional().catch(''),
    workflowId: N8nWorkflowReferenceSchema,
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
