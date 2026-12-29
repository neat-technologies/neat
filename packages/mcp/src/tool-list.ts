import { z } from 'zod'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { ToolDef } from './tools/registry.js'

// What `tools/list` answers. The MCP SDK would build it with whichever zod it resolves, and beside an app's own
// zod 3 that is not the one these schemas were made with: argument descriptions and bounds, held in a registry the
// two copies don't share, drop out of the answer without an error. So each tool's JSON Schema is made here.

/** One argument as JSON Schema draft 7. Objects are closed and unions are `anyOf`, which clients read most widely. */
function argumentSchema(schema: z.ZodType): object {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    override: ({ jsonSchema }) => {
      if (jsonSchema.type === 'object' && jsonSchema.properties) jsonSchema.additionalProperties ??= false
      if (jsonSchema.oneOf) {
        jsonSchema.anyOf = jsonSchema.oneOf
        delete jsonSchema.oneOf
      }
    },
  })
  return json
}

function inputSchemaOf(shape: z.ZodRawShape): Tool['inputSchema'] {
  const args = Object.entries(shape) as Array<[string, z.ZodType]>
  const required = args.filter(([, schema]) => !schema.safeParse(undefined).success).map(([name]) => name)
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    properties: Object.fromEntries(args.map(([name, schema]) => [name, argumentSchema(schema)])),
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}

export function listedTools(defs: readonly ToolDef[]): Tool[] {
  return defs.map(({ name, description, schema }) => ({
    name,
    description,
    inputSchema: inputSchemaOf(schema),
    execution: { taskSupport: 'forbidden' },
  }))
}
