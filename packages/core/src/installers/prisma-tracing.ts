/**
 * Prisma emits spans only when its tracing is on. From 4.2.0 tracing was a
 * preview feature the schema's `generator` block had to enable with
 * `previewFeatures = ["tracing"]`; 6.1.0 made it GA, so the flag is no longer
 * needed (https://github.com/prisma/prisma/releases/tag/6.1.0). Below 4.2.0
 * Prisma has no tracing at all.
 *
 * From 5.0.0 up to 6.1.0 no Prisma instrumentation works with NEAT's OpenTelemetry (#2752, measured): with the flag
 * on, the app stops at its first query. There NEAT adds none and never suggests the flag; the warning says the
 * queries won't be seen and names the upgrade.
 *
 * The installer never edits a Prisma schema (sdk-install.md, allowed write
 * paths) and never regenerates the client. When the flag is missing on a
 * version that needs it, the plan carries a warning naming the one-line fix.
 */

import semver from 'semver'
import {
  installedPrismaClientVersion,
  locatePrismaSchema,
  schemaEnablesTracingPreview,
} from '../extract/databases/prisma-schema.js'

const TRACING_PREVIEW_FROM = '4.2.0'
const TRACING_GA_FROM = '6.1.0'

// The Prisma releases below 6.1.0 whose own @prisma/instrumentation was measured to work with NEAT's OpenTelemetry,
// flag on: the app answered every request after init and sent Prisma spans (#2752). Every other release from 4.2.0
// up to 6.1.0 counts as not working: 4.9.0, 4.10.0, 4.12.0, 4.14.0, 5.22.0 and 6.0.1 stopped at their first query
// (Node 26, SQLite, and Postgres for 4.16.2 and 5.22.0). A release is added here only after a measured run.
export const PRISMA_TRACING_MEASURED_WORKING: ReadonlySet<string> = new Set(['4.15.0', '4.16.0', '4.16.2'])

// Whether NEAT may add Prisma's instrumentation for this client release: 6.1.0 and later, or one measured above.
export function prismaTracingWorks(version: string): boolean {
  const v = semver.valid(version)
  if (!v) return false
  if (semver.gte(semver.coerce(v)!.version, TRACING_GA_FROM)) return true
  return PRISMA_TRACING_MEASURED_WORKING.has(v)
}

export type PrismaTracingNeed = 'needs-flag' | 'unsupported' | 'no-working-instrumentation' | 'ok' | 'unknown'

// What a Prisma version needs for spans. With only a declared range, the
// answer is the one every version the range allows agrees on, else unknown.
export function prismaTracingNeed(version: string | null, declaredRange: string | undefined): PrismaTracingNeed {
  const classify = (v: string): PrismaTracingNeed => {
    const base = semver.coerce(v)!.version
    if (semver.lt(base, TRACING_PREVIEW_FROM)) return 'unsupported'
    if (semver.gte(base, TRACING_GA_FROM)) return 'ok'
    return prismaTracingWorks(v) ? 'needs-flag' : 'no-working-instrumentation'
  }
  if (version && semver.valid(version)) return classify(version)
  if (!declaredRange) return 'unknown'
  if (semver.valid(declaredRange)) return classify(declaredRange)
  if (!semver.validRange(declaredRange)) return 'unknown'
  // Only a declared range: the answer every version it allows agrees on, else unknown. Below 6.1.0 nothing is
  // measured as a range, so a range held there reads as not working.
  const bands: Array<[string, PrismaTracingNeed]> = [
    [`<${TRACING_PREVIEW_FROM}`, 'unsupported'],
    [`>=${TRACING_PREVIEW_FROM} <${TRACING_GA_FROM}-0`, 'no-working-instrumentation'],
    [`>=${TRACING_GA_FROM}`, 'ok'],
  ]
  const hit = bands.filter(([band]) => semver.intersects(declaredRange, band))
  return hit.length === 1 ? hit[0]![1] : 'unknown'
}

/**
 * The warning for a Prisma service whose runtime spans won't appear, or null.
 * `declaredRange` is the `@prisma/client` range from package.json.
 */
export async function prismaTracingWarning(
  serviceDir: string,
  declaredRange: string | undefined,
): Promise<string | null> {
  const version = await installedPrismaClientVersion(serviceDir)
  const need = prismaTracingNeed(version, declaredRange)
  if (need === 'ok' || need === 'unknown') return null
  const shown = version ?? `${declaredRange} (declared)`
  if (need === 'no-working-instrumentation') {
    return `${serviceDir} keeps running as before. NEAT can't see its Prisma queries on Prisma ${shown}: Prisma's tracing for that release doesn't work with NEAT's OpenTelemetry and stops the app once tracing is on (#2752), so NEAT adds no Prisma instrumentation, and turning on the tracing preview flag for NEAT won't help. If you want its queries seen, upgrade @prisma/client to ${TRACING_GA_FROM} or later, where tracing works and needs no flag, then re-run \`neat init --apply\`.`
  }
  if (need === 'unsupported') {
    return `Prisma ${shown} in ${serviceDir} has no tracing (it arrived in ${TRACING_PREVIEW_FROM}), so its queries will not appear at runtime and NEAT adds no Prisma instrumentation for it. Upgrade @prisma/client to ${TRACING_GA_FROM} or later.`
  }
  const located = await locatePrismaSchema(serviceDir)
  if (located && 'unresolved' in located) {
    return `Prisma ${shown} only emits spans with the tracing preview flag, and NEAT could not check it: ${located.unresolved}. Make sure the generator block lists previewFeatures = ["tracing"], then run prisma generate (or upgrade @prisma/client to ${TRACING_GA_FROM} or later).`
  }
  const schema = located
  if (schema && schemaEnablesTracingPreview(schema.files)) return null
  const generatorFile = schema?.files.find((f) => /generator\s+\w+\s*\{/.test(f.content)) ?? schema?.files[0]
  const where = generatorFile ? generatorFile.path : 'the Prisma schema'
  return `Prisma ${shown} only emits spans with the tracing preview flag, which ${where} does not set, so its queries will not appear at runtime. Add previewFeatures = ["tracing"] to the generator block, then run prisma generate (or upgrade @prisma/client to ${TRACING_GA_FROM} or later, where tracing needs no flag).`
}
