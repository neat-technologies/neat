/**
 * Installer registry. v0.2.5 step 2 ships the scaffolding; the JavaScript
 * installer (step 3) and Python installer (step 4) populate `INSTALLERS`.
 */

import type { Installer, InstallPlan } from './shared.js'
import { startUnplacedLines } from './shared.js'
import { unservedReason } from './index-check.js'
import { javascriptInstaller } from './javascript.js'
import { pythonInstaller } from './python.js'
import { goInstaller } from './go.js'
import { rubyInstaller } from './ruby.js'
import { phpInstaller } from './php.js'
export { applyReport, isEmptyPlan, planService, planWarnings, startPathReport, startUnplacedLines } from './shared.js'
export { javascriptInstaller } from './javascript.js'
export { pythonInstaller } from './python.js'
export { goInstaller } from './go.js'
export { rubyInstaller } from './ruby.js'
export { phpInstaller } from './php.js'
export type {
  ApplyOutcome,
  ApplyResult,
  DependencyEdit,
  EntrypointEdit,
  EnvEdit,
  GeneratedFile,
  Installer,
  InstallPlan,
  StartPathEdit,
  StartPathPlan,
  StartPathRef,
  UnplacedStart,
  PlanUnplaced,
  PackageIndex,
  UnservedPackage,
  Wiring,
} from './shared.js'
export { checkNeatPackages, checkServed, fetchIndexListing, setIndexLookup, unservedReason } from './index-check.js'
export type { IndexAnswer, IndexListing, IndexLookup } from './index-check.js'

// Lockfile basenames installers must never write to (ADR-047 — "lockfiles
// never touched"). Used by the patch renderer's safety check below.
/**
 * The name a service's spans must carry (ADR-322): the name its id is built
 * from, `pkg.name`. A qualified service (#2318) shows `node.name` as
 * "web (web/)" but its id, and so its runtime service.name, is `web@web`.
 */
export function runtimeServiceName(svc: { pkg?: { name?: string }; node: { name: string } }): string {
  return svc.pkg?.name ?? svc.node.name
}

export const FORBIDDEN_LOCKFILES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'poetry.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'Cargo.lock',
  'go.sum',
  'composer.lock',
])

// Order is priority — first match wins per service. JavaScript leads because
// it's the most common shape in the projects NEAT targets; Python, Go, Ruby,
// and PHP follow. Each keys on a distinct marker (package.json / requirements /
// go.mod / Gemfile / composer.json), so the order only breaks ties on a
// polyglot directory that carries more than one.
export const INSTALLERS: Installer[] = [
  javascriptInstaller,
  pythonInstaller,
  goInstaller,
  rubyInstaller,
  phpInstaller,
]

/**
 * Resolve the first installer that claims a given service directory. Returns
 * `null` if none match.
 *
 * Per language, the first matching installer wins. Order in `INSTALLERS`
 * defines that priority — declarations are explicit, not alphabetical.
 */
export async function pickInstaller(serviceDir: string): Promise<Installer | null> {
  for (const inst of INSTALLERS) {
    if (await inst.detect(serviceDir)) return inst
  }
  return null
}

export interface PatchSection {
  installer: string
  plan: InstallPlan
}

/**
 * Render install plans into a single review-friendly text patch. The format
 * is intentionally human-shaped, not unified-diff: agents and humans both
 * read this. Determinism — same input, byte-identical output — is the
 * load-bearing property (ADR-047 #6).
 */
export function renderPatch(sections: PatchSection[]): string {
  if (sections.length === 0) {
    return [
      '# neat install plan',
      '',
      'No SDK installers matched the discovered services. Two reasons this',
      'normally happens:',
      '  - the project uses a language NEAT does not yet instrument',
      '    (Java / .NET / Rust are out of scope per ADR-047);',
      '  - the SDK is already installed, so the installer returned an empty',
      '    plan.',
      '',
      'You can re-run `neat init --apply` later to pick up new services.',
      '',
    ].join('\n')
  }

  const lines: string[] = ['# neat install plan', '']
  for (const section of sections) {
    const { installer, plan } = section
    lines.push(`## ${installer} (${plan.language}): ${plan.serviceDir}`)
    lines.push('')

    if (plan.libOnly) {
      lines.push('### skipped: no resolvable entry point (lib-only)')
      lines.push('')
      continue
    }

    if (plan.entryFile) {
      lines.push(`entry: ${plan.entryFile}`)
      lines.push('')
    }

    if (plan.dependencyEdits.length > 0) {
      lines.push('### dependencies')
      // Group by manifest file so each section names the path the apply phase
      // will write, satisfying the dry-run/apply path-parity contract
      // (ADR-069 §8).
      const byFile = new Map<string, typeof plan.dependencyEdits>()
      for (const dep of plan.dependencyEdits) {
        // Hard-fail rather than render a patch that could mislead the user
        // into thinking NEAT touches lockfiles.
        const base = dep.file.split(/[\\/]/).pop() ?? dep.file
        if (FORBIDDEN_LOCKFILES.has(base)) {
          throw new Error(
            `installer "${installer}" produced a dependency edit against a lockfile (${dep.file}); ` +
              `lockfiles must never be touched (ADR-047).`,
          )
        }
        const existing = byFile.get(dep.file) ?? []
        existing.push(dep)
        byFile.set(dep.file, existing)
      }
      for (const [file, deps] of byFile) {
        lines.push(`--- ${file}`)
        for (const dep of deps) {
          lines.push(`+ "${dep.name}": "${dep.version}"`)
        }
      }
      lines.push('')
    }

    if (plan.generatedFiles && plan.generatedFiles.length > 0) {
      lines.push('### generated files')
      for (const gen of plan.generatedFiles) {
        lines.push(`--- (new file) ${gen.file}`)
        for (const ln of gen.contents.split(/\r?\n/)) {
          lines.push(`+ ${ln}`)
        }
      }
      lines.push('')
    }

    const injections = plan.entrypointEdits.filter((e) => !e.startPath)
    if (injections.length > 0) {
      lines.push('### entry-point injection')
      for (const e of injections) {
        lines.push(`--- ${e.file}`)
        lines.push(`+ ${e.after}`)
        lines.push(`  ${e.before}`)
      }
      lines.push('')
    }

    // ADR-322: each start-path edit with its file, line, before and after, and
    // each start left alone with the reason.
    const starts = plan.entrypointEdits.filter((e) => e.startPath)
    if (starts.length > 0) {
      lines.push('### start path')
      for (const e of starts) {
        lines.push(`--- ${e.file}${e.line ? `:${e.line}` : ''}`)
        lines.push(`- ${e.before}`)
        lines.push(`+ ${e.after}`)
      }
      lines.push('')
    }
    if (plan.lockCommand) {
      lines.push('### lock (the project\'s own tool, run by the apply)')
      lines.push(`$ cd ${plan.lockCommand.cwd} && ${plan.lockCommand.argv.join(' ')}`)
      lines.push(`  updates ${plan.lockCommand.lockfile}`)
      const adds = plan.dependencyEdits.map((e) => e.name)
      if (adds.length > 0) lines.push(`  adds ${adds.join(', ')} and what they need`)
      lines.push('  every existing pin must hold; an OpenTelemetry package may move one minor version forward')
      lines.push('  the apply lists each change, and restores the lockfile and manifest if any other change appears')
      lines.push('')
    }
    if (plan.serviceNameEntry) {
      lines.push('### service name')
      lines.push(`--- ${plan.serviceNameEntry.file}`)
      lines.push(`+ ${JSON.stringify(plan.serviceNameEntry.key)}: ${JSON.stringify(plan.serviceNameEntry.name)}`)
      lines.push('')
    }
    // #2420: a NEAT package its index doesn't serve; nothing else is planned.
    if (plan.unserved && plan.unserved.length > 0) {
      lines.push('### unplaced: NEAT package not served by its index')
      for (const u of plan.unserved) {
        lines.push(`--- ${u.file}`)
        lines.push(`  ${u.index === 'npm' ? `${u.name}@${u.range}` : `${u.name}${u.range}`}`)
        lines.push(`  reason: ${unservedReason(u)}`)
      }
      lines.push('')
    }
    if (plan.unplaced && plan.unplaced.length > 0) {
      lines.push('### start path: unplaced')
      for (const u of plan.unplaced) {
        lines.push(`--- ${u.file}${u.line ? `:${u.line}` : ''}`)
        lines.push(`  ${u.start}`)
        lines.push(`  reason: ${u.reason}`)
      }
      lines.push('')
    }

    if (plan.envEdits.length > 0) {
      lines.push('### env (written to <package-dir>/.env.neat)')
      for (const env of plan.envEdits) {
        lines.push(`- ${env.key}=${env.value}`)
      }
      lines.push('')
    }

    // ADR-322: each start-path edit with its file, location, before and
    // after; each start that already carries the preload; each unplaced start
    // with its reason.
    if (plan.startPath && (plan.startPath.edits.length + plan.startPath.carried.length + plan.startPath.unplaced.length) > 0) {
      const oneLine = (t: string): string => t.replace(/\s*\r?\n\s*/g, ' ')
      lines.push('### start path (ADR-322)')
      for (const e of plan.startPath.edits) {
        lines.push(`--- ${e.file} ${e.where}`)
        for (const l of e.before.split(/\r?\n/)) lines.push(`- ${l}`)
        for (const l of e.after.split(/\r?\n/)) lines.push(`+ ${l}`)
      }
      for (const c of plan.startPath.carried) {
        lines.push(`already carries the preload: ${c.file} ${c.where}`)
      }
      for (const u of plan.startPath.unplaced) {
        lines.push(`unplaced: ${u.file} ${u.where}: ${u.reason}`)
        if (u.command.length > 0) lines.push(`  command: ${oneLine(u.command)}`)
      }
      lines.push(...startUnplacedLines(plan))
      lines.push('')
    }

    // ADR-073 §1 — surface the next.config edit in the dry-run patch so the
    // operator can review the framework-flag change before it lands.
    if (plan.nextConfigEdit) {
      lines.push('### next.config (framework flag)')
      lines.push(`--- ${plan.nextConfigEdit.file}`)
      lines.push(`+ experimental: { instrumentationHook: true }, // ${plan.nextConfigEdit.reason}`)
      lines.push('')
    }
  }
  return lines.join('\n')
}
