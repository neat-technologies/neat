/**
 * Prisma emits spans only when its tracing is on. From 4.2.0 tracing was a
 * preview feature the schema's `generator` block had to enable with
 * `previewFeatures = ["tracing"]`; 6.1.0 made it GA, so the flag is no longer
 * needed (https://github.com/prisma/prisma/releases/tag/6.1.0). Below 4.2.0
 * Prisma has no tracing at all.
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

export type PrismaTracingNeed = 'needs-flag' | 'unsupported' | 'ok' | 'unknown'

// What a Prisma version needs for spans. With only a declared range, the
// answer is the one every version the range allows agrees on, else unknown.
export function prismaTracingNeed(version: string | null, declaredRange: string | undefined): PrismaTracingNeed {
  const classify = (v: string): PrismaTracingNeed =>
    semver.lt(v, TRACING_PREVIEW_FROM) ? 'unsupported' : semver.lt(v, TRACING_GA_FROM) ? 'needs-flag' : 'ok'
  if (version && semver.valid(version)) return classify(version)
  if (!declaredRange || !semver.validRange(declaredRange)) return 'unknown'
  if (semver.intersects(declaredRange, `>=${TRACING_GA_FROM}`)) return 'unknown'
  if (semver.intersects(declaredRange, `<${TRACING_PREVIEW_FROM}`)) {
    return semver.intersects(declaredRange, `>=${TRACING_PREVIEW_FROM}`) ? 'unknown' : 'unsupported'
  }
  return 'needs-flag'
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
