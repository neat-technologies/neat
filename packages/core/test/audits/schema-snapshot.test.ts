/**
 * Schema-snapshot regression test (ADR-031, contract #4).
 *
 * Introspects every binding schema in @neat.is/types, produces a normalized JSON
 * tree, and compares against packages/core/test/audits/schemas.snapshot.json.
 *
 * If this test fails:
 *   1. The change is GROWTH (new optional field, new enum value, etc.):
 *      run `npm run test -- --update test/audits/schema-snapshot.test.ts`
 *      (or set UPDATE_SNAPSHOT=1) to regenerate the snapshot, commit the
 *      updated JSON in the same PR.
 *   2. The change is SHAPE (rename, type change, removal): open an ADR
 *      explaining why and how persist.ts will migrate old snapshots, then
 *      regenerate the snapshot.
 *
 * The snapshot diff is the audit trail for every schema change.
 */

import { describe, it, expect } from 'vitest'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  BlastRadiusResultSchema,
  DivergenceResultSchema,
  DivergenceSchema,
  EdgeTypeSchema,
  ErrorEventSchema,
  GraphEdgeSchema,
  GraphNodeSchema,
  IncidentCardSchema,
  NodeTypeSchema,
  PolicyFileSchema,
  PolicyViolationSchema,
  ProvenanceSchema,
  RootCauseResultSchema,
  TransitiveDependenciesResultSchema,
} from '@neat.is/types'

const SNAPSHOT_PATH = join(__dirname, 'schemas.snapshot.json')

// Binding schemas — anything consumers depend on lives here. If a schema
// belongs in this list, drift fails CI. If it doesn't, treat the schema as
// internal and out of the snapshot's scope.
const BINDING_SCHEMAS: Record<string, z.ZodTypeAny> = {
  ProvenanceSchema,
  EdgeTypeSchema,
  NodeTypeSchema,
  GraphEdgeSchema,
  GraphNodeSchema,
  ErrorEventSchema,
  RootCauseResultSchema,
  BlastRadiusResultSchema,
  IncidentCardSchema,
  TransitiveDependenciesResultSchema,
  PolicyFileSchema,
  PolicyViolationSchema,
  DivergenceSchema,
  DivergenceResultSchema,
}

// Walk a Zod schema and produce a stable JSON description. Captures field
// presence, optionality, types, enum values, discriminator keys, and
// load-bearing refinements (min/max/integer/positive). Excludes cosmetic
// metadata like `.describe()` text.
function describeSchema(schema: z.ZodTypeAny): unknown {
  if (schema instanceof z.ZodOptional) {
    return { _optional: describeSchema(schema.def.innerType as z.ZodTypeAny) }
  }
  if (schema instanceof z.ZodNullable) {
    return { _nullable: describeSchema(schema.def.innerType as z.ZodTypeAny) }
  }
  if (schema instanceof z.ZodDefault) {
    return { _default: describeSchema(schema.def.innerType as z.ZodTypeAny) }
  }
  // A transform wraps its input in a pipe, and a refinement is a check on the schema itself. Both are
  // written as `_refined` around the inner schema, so its shape stays in the snapshot.
  if (schema instanceof z.ZodPipe) {
    const def = schema.def
    return { _refined: describeSchema((def.out instanceof z.ZodTransform ? def.in : def.out) as z.ZodTypeAny) }
  }
  const described = describeShape(schema)
  return isRefined(schema) ? { _refined: described } : described
}

const checksOf = (schema: z.ZodTypeAny): z.core.$ZodCheckDef[] => (schema.def.checks ?? []).map((c) => c._zod.def)
const isRefined = (schema: z.ZodTypeAny): boolean => checksOf(schema).some((c) => c.check === 'custom')

/** A check by the name the snapshot has always used for it. */
function checkName(def: z.core.$ZodCheckDef): string {
  switch (def.check) {
    case 'greater_than':
    case 'min_length':
      return 'min'
    case 'less_than':
    case 'max_length':
      return 'max'
    case 'number_format':
      return 'int'
    case 'string_format':
      return (def as z.core.$ZodCheckStringFormatDef).format
    default:
      return def.check
  }
}
const checkNames = (schema: z.ZodTypeAny): string[] => checksOf(schema).filter((c) => c.check !== 'custom').map(checkName).sort()

function describeShape(schema: z.ZodTypeAny): unknown {
  if (schema instanceof z.ZodObject) {
    const shape = (schema as z.ZodObject<z.ZodRawShape>).shape
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(shape).sort()) {
      out[key] = describeSchema(shape[key] as z.ZodTypeAny)
    }
    return { _object: out }
  }
  if (schema instanceof z.ZodEnum) {
    return { _enum: [...schema.options].sort() }
  }
  if (schema instanceof z.ZodLiteral) {
    return { _literal: schema.value }
  }
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const def = schema.def
    const options: Record<string, unknown> = {}
    for (const opt of def.options as readonly z.ZodTypeAny[]) {
      const shape = (opt as z.ZodObject<z.ZodRawShape>).shape
      const disc = shape[def.discriminator] as z.ZodLiteral<string> | undefined
      const key = disc instanceof z.ZodLiteral ? String(disc.value) : '_unknown'
      options[key] = describeSchema(opt)
    }
    return { _discriminated: { discriminator: def.discriminator, options } }
  }
  if (schema instanceof z.ZodUnion) {
    const def = schema.def
    return { _union: (def.options as readonly z.ZodTypeAny[]).map(describeSchema) }
  }
  if (schema instanceof z.ZodArray) {
    return { _array: describeSchema(schema.def.element as z.ZodTypeAny) }
  }
  if (schema instanceof z.ZodRecord) {
    return { _record: describeSchema(schema.def.valueType as z.ZodTypeAny) }
  }
  if (schema instanceof z.ZodString) {
    const refinements = checkNames(schema)
    return refinements.length ? { _string: refinements } : '_string'
  }
  if (schema instanceof z.ZodNumber) {
    const refinements = checkNames(schema)
    return refinements.length ? { _number: refinements } : '_number'
  }
  if (schema instanceof z.ZodBoolean) {
    return '_boolean'
  }
  if (schema instanceof z.ZodAny) {
    return '_any'
  }
  if (schema instanceof z.ZodUnknown) {
    return '_unknown'
  }
  return { _other: schema.constructor.name }
}

function buildCurrentSnapshot(): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {}
  for (const name of Object.keys(BINDING_SCHEMAS).sort()) {
    snapshot[name] = describeSchema(BINDING_SCHEMAS[name]!)
  }
  return snapshot
}

describe('Schema snapshot (ADR-031)', () => {
  it('matches the committed snapshot at packages/core/test/audits/schemas.snapshot.json', () => {
    const current = buildCurrentSnapshot()
    const currentJson = JSON.stringify(current, null, 2) + '\n'

    if (process.env.UPDATE_SNAPSHOT === '1' || !existsSync(SNAPSHOT_PATH)) {
      writeFileSync(SNAPSHOT_PATH, currentJson, 'utf8')
      console.log(`Schema snapshot written to ${SNAPSHOT_PATH}`)
      return
    }

    const committed = readFileSync(SNAPSHOT_PATH, 'utf8')
    if (committed === currentJson) return

    // Drift. Surface the diff in the failure message so the developer can
    // tell at a glance whether it's growth (new field/enum value) or shape
    // (rename, removal, type change).
    expect.fail(
      [
        'Schema drift detected — the @neat.is/types schemas have changed since the snapshot was taken.',
        '',
        'If the change is GROWTH (new optional field, new enum value, additive only):',
        '  Re-run with UPDATE_SNAPSHOT=1 to regenerate, commit the updated snapshot.',
        '',
        'If the change is SHAPE (rename, removal, type change):',
        '  Open an ADR documenting why and how persist.ts will migrate old snapshots,',
        '  then regenerate.',
        '',
        'See ADR-031 / docs/contracts/schema.md.',
        '',
        '--- COMMITTED ---',
        committed,
        '--- CURRENT ---',
        currentJson,
      ].join('\n'),
    )
  })
})
