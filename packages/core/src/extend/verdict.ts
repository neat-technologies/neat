// The answer of `GET /instrumentation` (rest-api.md): is tracking in, and if
// not, the one thing to do.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { detectNonBundledInstrumentations } from '../installers/javascript.js'
import { findHookFiles, startsGeneratedSdk } from '../installers/hook-files.js'
import { listUninstrumented, NoPackageManifestError, type ExtendContext, type LibraryCoverageResult } from './index.js'
import { listServiceWiring, type ServiceWiring } from './wiring.js'

export interface InstrumentationVerdict {
  engaged: boolean | null
  diagnosis?: { reason: string; fixCommand?: string; detail: string }
  services?: ServiceWiring[]
}

interface Gap extends LibraryCoverageResult {
  // The service has a hook neat_apply_extension can edit.
  extendable: boolean
}

// The libraries NEAT doesn't trace yet: not loaded through the service map's
// `instrumentations`, and not named in one of the service's hook files.
async function openGaps(ctx: ExtendContext): Promise<Gap[]> {
  let found: LibraryCoverageResult[]
  try {
    found = await listUninstrumented(ctx)
  } catch (err) {
    if (err instanceof NoPackageManifestError) return []
    throw err
  }
  if (found.length === 0) return []
  const map = await serviceMap(ctx.scanPath)
  const hooks = new Map<string, string[]>()
  const out: Gap[] = []
  for (const lib of found) {
    const dir = ctx.services?.find((s) => s.name === lib.service)?.dir ?? ''
    if (!hooks.has(dir)) hooks.set(dir, await hookTexts(path.resolve(ctx.scanPath, dir)))
    const texts = hooks.get(dir)!
    const pkg = lib.instrumentation_package
    const key = dir.split(path.sep).filter((p) => p !== '' && p !== '.').join('/') || '.'
    if (pkg && (map.get(key)?.some((i) => i.split('#')[0] === pkg) || texts.some((t) => t.includes(pkg)))) continue
    out.push({ ...lib, extendable: texts.some(startsGeneratedSdk) })
  }
  return out
}

const hookTexts = async (dir: string): Promise<string[]> =>
  Promise.all((await findHookFiles(dir, { ownPackage: true })).map((f) => fs.readFile(path.join(dir, f), 'utf8')))

async function serviceMap(scanPath: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  try {
    const doc = JSON.parse(await fs.readFile(path.join(scanPath, '.neat', 'services.json'), 'utf8')) as Record<string, unknown>
    for (const [key, entry] of Object.entries(doc)) {
      const list = (entry as { instrumentations?: unknown } | null)?.instrumentations
      if (Array.isArray(list)) out.set(key, list.filter((i): i is string => typeof i === 'string'))
    }
  } catch {
    // No service map, or not one NEAT wrote.
  }
  return out
}

const listed = (names: string[]): string => {
  const unique = [...new Set(names)]
  return `\`${unique[0]}\`${unique.length > 1 ? ` (and ${unique.length - 1} more)` : ''}`
}

export async function instrumentationVerdict(ctx: ExtendContext): Promise<InstrumentationVerdict> {
  const services = await listServiceWiring(ctx.scanPath, ctx.services ?? [])
  const missing = services.filter((s) => s.wired === false)
  if (missing.length > 0) {
    return {
      engaged: false,
      diagnosis: {
        reason: `Tracking isn't in for ${listed(missing.map((s) => s.service))}.`,
        fixCommand: 'neat init --apply',
        detail: `${missing.map((s) => `${s.service}: ${'reason' in s ? s.reason : ''}`).join('; ')}. Run \`neat init --apply\`, then start your app.`,
      },
      services,
    }
  }

  const engaged = services.length > 0 && services.every((s) => s.wired) ? true : null
  let gaps: Gap[]
  try {
    gaps = await openGaps(ctx)
  } catch {
    // A manifest that can't be read: its service already says so.
    return { engaged, services }
  }
  const names = (list: Gap[]): string[] => list.map((g) => g.library)
  const extendable = gaps.filter((g) => g.extendable)
  if (extendable.length > 0) {
    return {
      engaged: false,
      diagnosis: {
        reason: `${listed(names(extendable))} isn't in the auto-instrumentation set, so spans from it won't reach the graph.`,
        fixCommand: 'neat_apply_extension',
        detail: `Not traced yet: ${names(extendable).join(', ')}. Ask your agent to run neat_apply_extension for each; it applies the instrumentation NEAT's registry lists.`,
      },
      services,
    }
  }
  // Only a wired project has a gap worth naming: until then tracking comes first.
  if (engaged && gaps.length > 0) {
    const byInit = gaps.filter((g) => detectNonBundledInstrumentations({ dependencies: { [g.library]: g.installedVersion ?? '*' } }).length > 0)
    const shown = byInit.length > 0 ? byInit : gaps
    return {
      engaged,
      diagnosis: {
        reason: `Tracking is in, and ${listed(names(shown))} isn't traced yet, so calls through it won't reach the graph.`,
        ...(byInit.length > 0 ? { fixCommand: 'neat init --apply' } : {}),
        detail:
          byInit.length > 0
            ? `Not traced yet: ${names(shown).join(', ')}. Run \`neat init --apply\` again to add it.`
            : `Not traced yet: ${names(shown).join(', ')}. NEAT has nothing to add for it here; the rest of the service is traced.`,
      },
      services,
    }
  }
  return { engaged, services }
}
