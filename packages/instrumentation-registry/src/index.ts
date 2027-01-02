import semver from 'semver'
import { z } from 'zod'
import registryJson from './registry.json' with { type: 'json' }

const VersionEntryBaseSchema = z.object({
  range: z.string(),
  coverage: z.enum(['bundled', 'first-party', 'third-party', 'http-only', 'gap']),
  notes: z.string(),
  // What NEAT can't see yet for this library in a usual setup, as the one sentence neat init prints when an app uses
  // it (#2728). Absent when there is nothing to say.
  unseen: z.string().optional(),
  // The named imports that reach what isn't seen; the sentence shows only where the source uses one. Absent: always.
  unseen_imports: z.array(z.string()).optional(),
})

const VersionEntryInstallSchema = VersionEntryBaseSchema.extend({
  coverage: z.enum(['first-party', 'third-party']),
  instrumentation_package: z.string(),
  package_version: z.string(),
  // The one version an install writes and fetches: a real release inside package_version.
  // An entry without one is listed but never installed.
  package_version_exact: z
    .string()
    .refine((v) => semver.valid(v) === v, 'must be an exact version')
    .optional(),
  registration: z.string(),
})

const VersionEntrySchema = z.discriminatedUnion('coverage', [
  VersionEntryInstallSchema,
  VersionEntryBaseSchema.extend({ coverage: z.enum(['bundled', 'http-only', 'gap']) }),
])

export type Coverage = 'bundled' | 'first-party' | 'third-party' | 'http-only' | 'gap'

export interface RegistryEntry {
  library: string
  coverage: Coverage
  instrumentation_package?: string
  package_version?: string
  package_version_exact?: string
  registration?: string
  notes?: string
  unseen?: string
  unseen_imports?: string[]
}

const RegistrySchema = z.record(z.object({ versions: z.array(VersionEntrySchema) }))

// Validate the seed JSON at module load time — catches malformed entries fast.
const _validated = RegistrySchema.parse(registryJson)

// unseen_imports is the one list-valued field; the rest are strings.
function importsOf(v: Record<string, string>): string[] | undefined {
  return (v as unknown as { unseen_imports?: string[] }).unseen_imports
}

export function resolve(library: string, installedVersion?: string): RegistryEntry | null {
  const entry = (registryJson as unknown as Record<string, { versions: Array<Record<string, string>> }>)[library]
  if (!entry) return null
  for (const v of entry.versions) {
    const coerced = installedVersion ? semver.coerce(installedVersion)?.version : undefined
    const matches = !installedVersion || !coerced || semver.satisfies(coerced, v['range'] as string)
    if (matches) {
      return {
        library,
        coverage: v['coverage'] as Coverage,
        instrumentation_package: v['instrumentation_package'],
        package_version: v['package_version'],
        ...(v['package_version_exact'] ? { package_version_exact: v['package_version_exact'] } : {}),
        registration: v['registration'],
        notes: v['notes'],
        ...(v['unseen'] ? { unseen: v['unseen'] } : {}),
        ...(importsOf(v) ? { unseen_imports: importsOf(v)! } : {}),
      }
    }
  }
  return null
}

export function list(): RegistryEntry[] {
  return Object.entries(
    registryJson as unknown as Record<string, { versions: Array<Record<string, string>> }>,
  ).map(([library, { versions }]) => {
    const first = versions[0]!
    return {
      library,
      coverage: first['coverage'] as Coverage,
      instrumentation_package: first['instrumentation_package'],
      package_version: first['package_version'],
      registration: first['registration'],
      notes: first['notes'],
      ...(first['unseen'] ? { unseen: first['unseen'] } : {}),
      ...(importsOf(first) ? { unseen_imports: importsOf(first)! } : {}),
    }
  })
}
