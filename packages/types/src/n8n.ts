import { z } from 'zod'

// n8n workflow exports (ADR-293). The schema names only the fields the producer
// reads. zod strips everything else, so a credential's display name, every
// parameter outside the allowlist below and the workflow's `pinData` never reach
// the producer, let alone the graph.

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
// the step types it names. A sub-workflow step's `source` and `workflowId`
// are read too (see below).
const literal = z.string().optional().catch(undefined)
// A schedule trigger's rule (static-extraction.md, n8n "Schedule rules"): a
// `scheduleTrigger`'s `rule`, a legacy `cron`'s `triggerTimes`, a legacy
// `interval`'s `interval` and `unit`. Kept as they are, whatever their shape, so the
// producer can tell a rule the export leaves out (n8n's default) from one it can't
// read. The producer reads them for those three types alone and never copies one whole.
const scheduleRule = z.unknown().optional()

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
    rule: scheduleRule,
    triggerTimes: scheduleRule,
    interval: scheduleRule,
    unit: scheduleRule,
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
    // Where a sub-workflow step loads its callee from. A value that isn't a string
    // reads as the empty string, never as absent: absent means n8n's default,
    // `database`, and a malformed source must not be read as that.
    source: z.string().optional().catch(''),
    workflowId: N8nWorkflowReferenceSchema,
  })
  .optional()
  .catch(undefined)

// A step's credential references (static-extraction.md, n8n credential references):
// `{ <credentialType>: { id, name } }`, or, in older exports, `{ <credentialType>:
// "<name>" }`. Only the key and the `id` are read. The transform builds a fresh
// `{ type, id }` per entry, so the display name, a plain string's value and any
// other field of a reference are gone from the parsed step. A reference with no
// usable id is `id: 'unknown'`. The list is sorted by type, then id, and a step
// with no reference parses to no list at all.
const N8N_UNKNOWN_CREDENTIAL_ID = 'unknown'
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const credentialRefId = (ref: unknown): string => {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return N8N_UNKNOWN_CREDENTIAL_ID
  const id = (ref as { id?: unknown }).id
  if (typeof id === 'string' && id.length > 0) return id
  if (typeof id === 'number' && Number.isFinite(id)) return String(id)
  return N8N_UNKNOWN_CREDENTIAL_ID
}
const N8nCredentialsSchema = z
  .record(z.string(), z.unknown())
  .optional()
  .catch(undefined)
  .transform((refs): Array<{ type: string; id: string }> | undefined => {
    if (!refs) return undefined
    // One entry per key, so no two entries share a type and the list has no duplicates.
    const out: Array<{ type: string; id: string }> = []
    for (const [type, ref] of Object.entries(refs)) {
      if (type.length > 0) out.push({ type, id: credentialRefId(ref) })
    }
    if (out.length === 0) return undefined
    return out.sort((a, b) => (a.type === b.type ? cmp(a.id, b.id) : cmp(a.type, b.type)))
  })

export const N8nStepSchema = z.object({
  name: z.string(),
  type: z.string(),
  typeVersion: z.number(),
  disabled: z.boolean().optional(),
  credentials: N8nCredentialsSchema,
  parameters: N8nStepParametersSchema,
})

export const N8nWorkflowSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  name: z.string().optional(),
  active: z.boolean().optional(),
  nodes: z.array(N8nStepSchema),
  connections: z.record(z.string(), z.record(z.string(), N8nOutputsSchema.nullable())),
})

export type N8nWorkflow = z.infer<typeof N8nWorkflowSchema>
export type N8nStep = z.infer<typeof N8nStepSchema>
