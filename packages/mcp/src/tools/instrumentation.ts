// Instrumentation family: the six /neat extend tools (ADR-081, ADR-086) for
// filling instrumentation gaps. Three diagnose (read-only), three operate
// (file-scope-restricted, idempotent, reversible). NEAT never calls an LLM and
// never auto-applies; the agent reasons over their output.

import { HttpError, type HttpClient } from '../client.js'
import {
  formatEmptyResponse,
  formatErrorResponse,
  formatToolResponse,
  type ToolResponse,
} from '../format.js'
import { postJson, projectPath } from './shared.js'
import { z } from 'zod'
import { defineTool, projectField } from './registry.js'

export interface ListUninstrumentedInput {
  project?: string
}

interface LibraryCoverageResult {
  library: string
  coverage: string
  installedVersion?: string
  instrumentation_package?: string
  package_version?: string
  registration?: string
  notes?: string
  service?: string
}

export async function neatListUninstrumented(
  client: HttpClient,
  input: ListUninstrumentedInput,
): Promise<ToolResponse> {
  try {
    const result = await client.get<{ libraries: LibraryCoverageResult[] }>(
      projectPath(input.project, '/extend/list-uninstrumented'),
    )
    const libs = result.libraries
    if (libs.length === 0) {
      return formatEmptyResponse(
        'All detected libraries are covered by the auto-instrumentations bundle or the HTTP fallback. No extension needed.',
      )
    }
    const blockLines = libs.map((l) => {
      const pkgBit = l.instrumentation_package
        ? ` → ${l.instrumentation_package}@${l.package_version ?? '*'}`
        : ' → no registry entry'
      const where = l.service ? ` (${l.service})` : ''
      return `  • ${l.library}${where} [${l.coverage}]${pkgBit}${l.notes ? `: ${l.notes}` : ''}`
    })
    return formatToolResponse({
      summary: `${libs.length} librar${libs.length === 1 ? 'y needs' : 'ies need'} instrumentation beyond the auto-instrumentations bundle.`,
      block: blockLines.join('\n'),
    })
  } catch (err) {
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
}

export interface LookupInstrumentationInput {
  library: string
  installedVersion?: string
  project?: string
}

export async function neatLookupInstrumentation(
  client: HttpClient,
  input: LookupInstrumentationInput,
): Promise<ToolResponse> {
  const qs = input.installedVersion
    ? `?library=${encodeURIComponent(input.library)}&version=${encodeURIComponent(input.installedVersion)}`
    : `?library=${encodeURIComponent(input.library)}`
  try {
    const result = await client.get<LibraryCoverageResult>(
      projectPath(input.project, `/extend/lookup${qs}`),
    )
    const lines = [
      `  coverage: ${result.coverage}`,
      ...(result.instrumentation_package
        ? [
            `  instrumentation_package: ${result.instrumentation_package}@${result.package_version ?? '*'}`,
          ]
        : []),
      ...(result.registration ? [`  registration: ${result.registration}`] : []),
      ...(result.notes ? [`  notes: ${result.notes}`] : []),
    ]
    return formatToolResponse({
      summary: `Registry entry for ${input.library}: coverage is ${result.coverage}.`,
      block: lines.join('\n'),
    })
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) {
      return formatEmptyResponse(`${input.library} is not in the instrumentation registry.`)
    }
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
}

export interface DescribeProjectInstrumentationInput {
  project?: string
}

interface ProjectInstrumentationState {
  hookFiles: string[]
  envNeat: boolean
  installedDeps: Record<string, string>
  byService?: Record<string, Record<string, string>>
  // Absent from a core older than this package.
  services?: { service: string; wired: boolean | null; reason?: string }[]
}

export async function neatDescribeProjectInstrumentation(
  client: HttpClient,
  input: DescribeProjectInstrumentationInput,
): Promise<ToolResponse> {
  try {
    const state = await client.get<ProjectInstrumentationState>(
      projectPath(input.project, '/extend/describe'),
    )
    const lines: string[] = [
      `  hook files:     ${state.hookFiles.length > 0 ? state.hookFiles.join(', ') : '(none)'}`,
      `  .env.neat:      ${state.envNeat ? 'present' : 'absent'}`,
    ]
    const depEntries = Object.entries(state.installedDeps)
    if (depEntries.length > 0) {
      lines.push('  installed OTel deps:')
      for (const [pkg, ver] of depEntries) {
        lines.push(`    ${pkg}@${ver}`)
      }
    } else {
      lines.push('  installed OTel deps: (none)')
    }
    const services = Object.entries(state.byService ?? {})
    if (services.length > 1) {
      lines.push('  by service:')
      for (const [service, deps] of services) {
        const names = Object.entries(deps).map(([pkg, ver]) => `${pkg}@${ver}`)
        lines.push(`    ${service}: ${names.length > 0 ? names.join(', ') : '(no OTel deps)'}`)
      }
    }
    const wiring = state.services ?? []
    if (wiring.length > 0) {
      lines.push('  tracking:')
      for (const s of wiring) {
        const word = s.wired === true ? 'in' : s.wired === false ? 'not in' : "can't tell"
        lines.push(`    ${s.service}: ${word}${s.reason ? ` (${s.reason})` : ''}`)
      }
    }
    const missing = wiring.filter((s) => s.wired === false).map((s) => s.service)
    const unknown = wiring.filter((s) => s.wired === null).map((s) => s.service)
    const hooks = state.hookFiles.length
    let summary: string
    if (missing.length > 0) {
      // Before anything about hook files: one service's hook says nothing about another's (#2663).
      summary = `Tracking isn't in for ${missing.join(', ')}. Run neat init --apply.`
    } else if (wiring.length === 0 && hooks === 0) {
      summary = 'Project has no instrumentation hook files. Run neat init --apply before extending.'
    } else {
      const hook =
        hooks > 0
          ? `Project has ${hooks} instrumentation hook file${hooks === 1 ? '' : 's'} and is ready for neat_apply_extension.`
          : 'There is no hook file, so neat_apply_extension has nothing to edit.'
      const tracking =
        unknown.length > 0
          ? `Whether tracking is in for ${unknown.join(', ')} can't be told from the files. `
          : wiring.length > 0
            ? 'Tracking is in for every service. '
            : ''
      const next = wiring.length > 0 ? " If NEAT hasn't seen it run yet, start the app and use it, then check with graph_trust." : ''
      summary = `${tracking}${hook}${next}`
    }
    return formatToolResponse({
      summary,
      block: lines.join('\n'),
    })
  } catch (err) {
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
}

export interface ApplyExtensionInput {
  library: string
  instrumentation_package: string
  version: string
  registration_snippet: string
  project?: string
}

interface ExtensionApplyResult {
  library: string
  filesTouched: string[]
  depsAdded: string[]
  installOutput: string
  alreadyApplied: boolean
}

export async function neatApplyExtension(
  client: HttpClient,
  input: ApplyExtensionInput,
): Promise<ToolResponse> {
  try {
    const result = await postJson<ExtensionApplyResult>(
      client,
      projectPath(input.project, '/extend/apply'),
      {
        library: input.library,
        instrumentation_package: input.instrumentation_package,
        version: input.version,
        registration_snippet: input.registration_snippet,
      },
    )
    if (result.alreadyApplied) {
      return formatEmptyResponse(
        `${input.library} instrumentation is already applied — no changes made.`,
      )
    }
    const lines = [
      `  files touched: ${result.filesTouched.join(', ') || '(none)'}`,
      `  deps added:    ${result.depsAdded.join(', ') || '(none)'}`,
      `  install:       ${result.installOutput}`,
    ]
    return formatToolResponse({
      summary: `Applied ${input.instrumentation_package} for ${input.library}. ${result.filesTouched.length} file${result.filesTouched.length === 1 ? '' : 's'} touched, logged to ~/.neat/extend-log.ndjson.`,
      block: lines.join('\n'),
    })
  } catch (err) {
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
}

export interface DryRunExtensionInput {
  library: string
  instrumentation_package: string
  version: string
  registration_snippet: string
  project?: string
}

interface ExtensionDiff {
  library: string
  filesTouched: string[]
  depsToAdd: string[]
  packageJsonPatch: object
  templatePatch: string
}

export async function neatDryRunExtension(
  client: HttpClient,
  input: DryRunExtensionInput,
): Promise<ToolResponse> {
  try {
    const result = await postJson<ExtensionDiff>(
      client,
      projectPath(input.project, '/extend/dry-run'),
      {
        library: input.library,
        instrumentation_package: input.instrumentation_package,
        version: input.version,
        registration_snippet: input.registration_snippet,
      },
    )
    const lines = [
      `  files that would be touched: ${result.filesTouched.join(', ') || '(none)'}`,
      `  deps to add:                 ${result.depsToAdd.join(', ') || '(none)'}`,
      `  hook file patch:             ${result.templatePatch}`,
    ]
    return formatToolResponse({
      summary: `Dry run for ${input.library}: ${result.filesTouched.length} file${result.filesTouched.length === 1 ? '' : 's'} would be touched. No changes made.`,
      block: lines.join('\n'),
    })
  } catch (err) {
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
}

export interface RollbackExtensionInput {
  library: string
  project?: string
}

export async function neatRollbackExtension(
  client: HttpClient,
  input: RollbackExtensionInput,
): Promise<ToolResponse> {
  try {
    const result = await postJson<{ undone: boolean; message: string }>(
      client,
      projectPath(input.project, '/extend/rollback'),
      { library: input.library },
    )
    if (!result.undone) {
      return formatEmptyResponse(
        `No prior apply found for ${input.library} — nothing to roll back.`,
      )
    }
    return formatToolResponse({
      summary: `Rolled back instrumentation for ${input.library}. ${result.message}. Run your package manager install to sync the lockfile.`,
      block: `  result: ${result.message}`,
    })
  } catch (err) {
    return formatErrorResponse(`Error talking to neat-core: ${(err as Error).message}`)
  }
}

const REMOTE_NOTE = 'This NEAT is reached over HTTP, so nothing was written on its machine. Make these changes in your own checkout and install the packages it lists.'
const REMOTE_ROLLBACK =
  "This NEAT is reached over HTTP, so it changes no files on its machine. Remove the package from package.json and its line from the OTel hook in your own checkout, then run your package manager."

// The apply tool over HTTP: the dry run's diff, said plainly to be unapplied.
export async function diffInsteadOfApply(client: HttpClient, input: DryRunExtensionInput): Promise<ToolResponse> {
  const preview = await neatDryRunExtension(client, input)
  if (preview.isError) return preview
  return { ...preview, content: [{ type: 'text', text: REMOTE_NOTE }, ...preview.content] }
}

export const instrumentationTools = [
  defineTool({
    name: 'neat_list_uninstrumented',
    description:
      'When the graph lacks expected runtime evidence, list project libraries outside automatic instrumentation coverage. Returns first-party, third-party, and gap libraries that may need an explicit instrumentation package. In a monorepo it reads each service\'s package.json and names the service per library; with no package.json anywhere it answers 404 naming the paths checked.',
    schema: { project: projectField },
    build: (ctx) => async (input) => neatListUninstrumented(ctx.client, { project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'neat_lookup_instrumentation',
    description:
      'When a library is an instrumentation gap, look up its supported registry recipe. Returns the instrumentation package, matching version range, and registration snippet when one exists.',
    schema: {
      library: z.string().describe('npm package name, e.g. "@prisma/client"'),
      installedVersion: z.string().optional().describe('Installed version for range matching'),
      project: projectField,
    },
    build: (ctx) => async (input) => neatLookupInstrumentation(ctx.client, { ...input, project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'neat_describe_project_instrumentation',
    description:
      "When OBSERVED evidence is missing, inspect this project's instrumentation wiring. Returns whether tracking is in for each service (in, not in, or can't tell, with the reason), hook-file presence, .env.neat presence, and installed OTel dependencies, per service in a monorepo (byService), before you change code. With no package.json anywhere it answers 404 naming the paths checked.",
    schema: { project: projectField },
    build: (ctx) => async (input) => neatDescribeProjectInstrumentation(ctx.client, { project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'neat_apply_extension',
    description:
      'After reviewing an instrumentation gap and preferably previewing it, apply the chosen library extension. Installs the package and updates the OTel hook, package.json, and lockfile; repeating the same extension is a no-op.',
    schema: {
      library: z.string().describe('The library being instrumented, e.g. "@prisma/client"'),
      instrumentation_package: z
        .string()
        .describe('The instrumentation npm package, e.g. "@prisma/instrumentation"'),
      version: z.string().describe('Semver range for the instrumentation package, e.g. "^6.0.0"'),
      registration_snippet: z
        .string()
        .describe(
          'The JS/TS snippet to splice into the instrumentations array, e.g. "instrumentations.push(new PrismaInstrumentation())"',
        ),
      project: projectField,
    },
    // Over HTTP the project's files are on the server, not the caller's machine: return the diff instead.
    build: (ctx) => async (input) =>
      ctx.remote
        ? diffInsteadOfApply(ctx.client, { ...input, project: ctx.projectFor(input) })
        : neatApplyExtension(ctx.client, { ...input, project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'neat_dry_run_extension',
    description:
      'Before filling an instrumentation gap, preview the extension. Returns the exact file diff, dependencies, and install command without changing the project.',
    schema: {
      library: z.string().describe('The library being instrumented, e.g. "@prisma/client"'),
      instrumentation_package: z
        .string()
        .describe('The instrumentation npm package, e.g. "@prisma/instrumentation"'),
      version: z.string().describe('Semver range for the instrumentation package, e.g. "^6.0.0"'),
      registration_snippet: z
        .string()
        .describe('The JS/TS snippet to splice into the instrumentations array'),
      project: projectField,
    },
    build: (ctx) => async (input) => neatDryRunExtension(ctx.client, { ...input, project: ctx.projectFor(input) }),
  }),
  defineTool({
    name: 'neat_rollback_extension',
    description:
      'If a library extension needs reversing, remove its package.json dependency and hook registration. Returns the rollback result; run the package manager afterward because this tool does not refresh the lockfile.',
    schema: {
      library: z.string().describe('The library whose instrumentation should be rolled back'),
      project: projectField,
    },
    build: (ctx) => async (input) =>
      ctx.remote ? formatErrorResponse(REMOTE_ROLLBACK) : neatRollbackExtension(ctx.client, { ...input, project: ctx.projectFor(input) }),
  }),
]
