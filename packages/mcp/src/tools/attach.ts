// The attach family (ADR-305, docs/contracts/mcp-attach.md): NEAT's base
// instrumentation by attachment (ADR-232), run from the agent's own session.
// A dry-run that writes nothing, an apply bound to that dry-run's plan id, and
// a rollback. They run in this server's process on this machine, through the
// CLI's own attach code (@neat.is/core/installers/attach); they call no daemon
// and no control plane, and are never registered over HTTP.

import path from 'node:path'
import { z } from 'zod'
import type {
  ApplyAttachOptions,
  AttachPlan,
  AttachTarget,
  RollbackAttachOptions,
} from '@neat.is/core/installers/attach'
import { formatErrorResponse, formatToolResponse, type ToolResponse } from '../format.js'
import { defineTool } from './registry.js'

export interface AttachInput {
  path?: string
}

type AttachCore = typeof import('@neat.is/core/installers/attach')

// Loaded when a tool is called, never at start, and only from an installed
// @neat.is/core: this package depends on no engine (mcp-tools.md, #2110), and the
// attach reads source with native parsers that can't be bundled (tsup.config.ts).
// The `neat.is` package has it, so its `neat-mcp` command runs these tools.
async function loadAttachCore(): Promise<AttachCore | undefined> {
  try {
    return await import('@neat.is/core/installers/attach')
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException
    if ((code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') && message.includes('@neat.is/core')) return undefined
    throw err
  }
}

const NO_ENGINE =
  "NEAT's installers aren't part of @neat.is/mcp on its own, so this server can't attach. Nothing was written. Run `npx neat.is <path>` in a terminal, which makes the same attach (`npx neat.is init <path> --dry-run` shows it first), or start this MCP server as `npx -y -p neat.is neat-mcp`, which has these tools' installers."

// Test seams: a cwd to resolve from, and the package-manager stubs the core takes.
export interface AttachDeps {
  cwd?: string
  load?: () => Promise<AttachCore | undefined>
  apply?: Pick<ApplyAttachOptions, 'runInstall' | 'resolveManager'>
  rollback?: Pick<RollbackAttachOptions, 'runInstall' | 'runLock'>
}

const REMOTE_REFUSAL =
  'The attach tools write the repo on the machine this server runs on, so they only run on a local stdio server. Run `npx @neat.is/mcp` in the project, or `neat <path>` in a terminal.'

interface Ready extends AttachTarget {
  core: AttachCore
}

async function target(input: AttachInput, deps: AttachDeps): Promise<Ready | ToolResponse> {
  const core = await (deps.load ?? loadAttachCore)()
  if (!core) return formatErrorResponse(NO_ENGINE)
  try {
    const found = await core.resolveAttachTarget({ ...(input.path !== undefined ? { path: input.path } : {}), ...(deps.cwd ? { cwd: deps.cwd } : {}) })
    return { ...found, core }
  } catch (err) {
    if (err instanceof core.AttachPathError) return formatErrorResponse(`Cannot attach: ${err.message}. Pass an absolute path to the project directory.`)
    throw err
  }
}

function isResponse(v: Ready | ToolResponse): v is ToolResponse {
  return (v as ToolResponse).content !== undefined
}

const rel = (root: string, p: string): string => path.relative(root, p) || '.'

function cmdLine(cmd: { pm: string; args: string[] }): string {
  return `${cmd.pm} ${cmd.args.join(' ')}`
}

// How spans reach NEAT once the app starts with the attach loaded.
function runNotes(t: AttachTarget, nextSteps: string[]): string[] {
  const notes = [...nextSteps]
  if (t.binding === 'hosted') {
    notes.push(
      "This project is bound to hosted NEAT. For spans to reach it, set OTEL_EXPORTER_OTLP_ENDPOINT to the project's ingest URL and NEAT_OTEL_TOKEN to its OTLP token in the app's environment (from the console or `neat login`); they take precedence over .env.neat. This tool never reads or writes either value.",
    )
  } else {
    notes.push(
      "Spans go to this project's local daemon (`neat up` starts it if it isn't running). Then run the app or its tests, and OBSERVED edges fill in; get_observed_dependencies or graph_trust shows them.",
    )
  }
  return notes
}

function renderPlan(plan: AttachPlan): string {
  const lines: string[] = []
  if (plan.services.length > 0) {
    lines.push('services:')
    for (const s of plan.services) {
      lines.push(`  • ${rel(plan.root, s.serviceDir)} (${s.language}): ${s.status === 'instrument' ? 'attach' : 'skipped'}${s.reason ? `, ${s.reason}` : ''}`)
    }
  }
  if (plan.unchanged.length > 0) {
    lines.push(`no change planned: ${plan.unchanged.map((d) => rel(plan.root, d)).join(', ')} (already attached, or a shape the installer does not plan)`)
  }
  if (plan.files.length > 0) {
    lines.push('files:')
    for (const f of plan.files) lines.push(`  ${f.action === 'create' ? 'create' : 'modify'}  ${rel(plan.root, f.path)}`)
  }
  if (plan.installs.length > 0) {
    lines.push('package manager, run by the apply:')
    for (const c of plan.installs) lines.push(`  ${cmdLine(c)}   (in ${rel(plan.root, c.cwd)})`)
  }
  if (plan.locks.length > 0) {
    lines.push("the project's own lock tool, run by the apply:")
    for (const l of plan.locks) lines.push(`  ${l.argv.join(' ')}   (in ${rel(plan.root, l.cwd)}, updates ${rel(plan.root, l.lockfile)})`)
  }
  if (plan.warnings.length > 0) lines.push('warnings:', ...plan.warnings.map((w) => `  ${w.split('\n').join('\n  ')}`))
  if (plan.instructions.length > 0) {
    lines.push('named for you, never run by the apply:')
    for (const i of plan.instructions) lines.push(`  ${i.command.split('\n').join('\n  ')}   (in ${rel(plan.root, i.dir)})`)
  }
  return lines.join('\n')
}

export async function neatAttachDryRun(input: AttachInput, deps: AttachDeps = {}): Promise<ToolResponse> {
  const ready = await target(input, deps)
  if (isResponse(ready)) return ready
  const { core, ...t } = ready
  try {
    const plan = await core.planAttach(t)
    const toAttach = plan.services.filter((s) => s.status === 'instrument').length
    if (toAttach === 0 || (plan.files.length === 0 && plan.locks.length === 0)) {
      return formatToolResponse({
        summary: `Nothing to attach in ${plan.root} (project ${plan.project}). Nothing was written.`,
        // The plan still says why: each start left alone, each package not served.
        block: plan.services.length > 0 ? `${renderPlan(plan)}\n\n${plan.patch.trimEnd()}` : renderPlan(plan),
      })
    }
    return formatToolResponse({
      summary:
        `Dry run for ${plan.root} (project ${plan.project}): ${toAttach} service${toAttach === 1 ? '' : 's'} to attach, ` +
        `${plan.files.length} file${plan.files.length === 1 ? '' : 's'} to write, ${plan.installs.length} package-manager run${plan.installs.length === 1 ? '' : 's'}. ` +
        `Nothing was written. Attachment changes manifests, start commands and framework hooks, each listed below, and no other source. Show this to the developer; to apply exactly this plan, call neat_attach_apply with planId "${plan.planId}".`,
      block: `${renderPlan(plan)}\n\nplan (as \`neat init --dry-run\` renders it):\n${plan.patch.trimEnd()}`,
    })
  } catch (err) {
    return formatErrorResponse(`The attach dry run failed: ${(err as Error).message}`)
  }
}

export interface AttachApplyInput extends AttachInput {
  planId: string
}

export async function neatAttachApply(input: AttachApplyInput, deps: AttachDeps = {}): Promise<ToolResponse> {
  const ready = await target(input, deps)
  if (isResponse(ready)) return ready
  const { core, ...t } = ready
  const notes: string[] = []
  const log = { info: (m: string) => notes.push(m), warn: (m: string) => notes.push(m), error: (m: string) => notes.push(m) }
  try {
    const result = await core.applyAttach(t, input.planId, { log, ...(deps.apply ?? {}) })
    if (result.status === 'stale') {
      return formatErrorResponse(
        `The plan changed since that dry run (planId "${input.planId}", now "${result.plan.planId}"): a file it touches was edited, or the services changed. Nothing was written. Call neat_attach_dry_run again and show the new plan.`,
      )
    }
    if (result.status === 'nothing') {
      return formatToolResponse({ summary: `Nothing to attach in ${t.root}. Nothing was written.`, block: renderPlan(result.plan) })
    }
    if (result.status === 'refused') {
      return formatErrorResponse(`Refused: ${result.reason}. Nothing was written.`)
    }
    if (result.status === 'failed') {
      return formatErrorResponse(
        `The attach failed and was undone from its record: ${result.error ?? 'unknown error'}. The repo is as it was.${notes.length ? `\n\n${notes.join('\n')}` : ''}`,
      )
    }
    const installs = result.tally?.packageManagerInstalls ?? []
    const failed = installs.filter((i) => i.exitCode !== 0)
    const lines: string[] = ['written:', ...result.written.map((p) => `  ${rel(t.root, p)}`)]
    if (installs.length > 0) {
      lines.push('package manager:')
      for (const i of installs) {
        lines.push(`  ${cmdLine(i)} in ${rel(t.root, i.cwd)}: exit ${i.exitCode}`)
        if (i.exitCode !== 0 && i.stderr) for (const l of i.stderr.split(/\r?\n/).slice(0, 10)) lines.push(`    ${l}`)
      }
    }
    if (result.plan.instructions.length > 0) {
      lines.push('still to run yourself:')
      for (const i of result.plan.instructions) lines.push(`  ${i.command.split('\n').join('\n  ')}   (in ${rel(t.root, i.dir)})`)
    }
    // The installers' own notes, less what the answer already says: the
    // package-manager line and the commands listed above.
    const named = new Set(result.plan.instructions.map((i) => i.command))
    const extra = notes.filter((n) => !named.has(n) && !n.startsWith('running `'))
    if (extra.length > 0) lines.push('notes:', ...extra.map((n) => `  ${n.split('\n').join('\n  ')}`))
    lines.push('next:', ...runNotes(t, result.nextSteps).map((n) => `  ${n}`))
    const toAttach = result.plan.services.filter((s) => s.status === 'instrument').length
    const unattached = result.tally?.failed ?? 0
    const head = failed.length
      ? `Attached in ${t.root}, but ${failed.length} package-manager run${failed.length === 1 ? '' : 's'} failed, so the app may not boot with the attach until it installs. Run it by hand, or undo with neat_attach_rollback.`
      : `Attached ${toAttach - unattached} of ${toAttach} service(s) in ${t.root} by attachment. ${result.written.length} file(s) written, each listed below; no other source was edited.`
    return formatToolResponse({
      summary: `${head} Undo with neat_attach_rollback (apply ${result.applyId}).`,
      block: lines.join('\n'),
    })
  } catch (err) {
    return formatErrorResponse(`The attach failed: ${(err as Error).message}`)
  }
}

export interface AttachRollbackInput extends AttachInput {
  applyId?: string
}

export async function neatAttachRollback(input: AttachRollbackInput, deps: AttachDeps = {}): Promise<ToolResponse> {
  const ready = await target(input, deps)
  if (isResponse(ready)) return ready
  const { core, ...t } = ready
  try {
    const result = await core.rollbackAttach(t.root, { ...(input.applyId ? { applyId: input.applyId } : {}), ...(deps.rollback ?? {}) })
    if (result.status === 'nothing') {
      return formatToolResponse({ summary: `No attach to roll back in ${t.root}${input.applyId ? ` with apply id ${input.applyId}` : ''}. Nothing was changed.` })
    }
    if (result.status === 'refused') {
      return formatErrorResponse(
        `Refused: these files changed after the attach (${result.applyId}), and rolling back would overwrite those changes. Nothing was changed.\n${result.changed.map((p) => `  ${rel(t.root, p)}`).join('\n')}`,
      )
    }
    const lines: string[] = []
    if (result.restored.length) lines.push('restored:', ...result.restored.map((p) => `  ${rel(t.root, p)}`))
    if (result.removed.length) lines.push('removed:', ...result.removed.map((p) => `  ${rel(t.root, p)}`))
    for (const i of result.installs) lines.push(`package manager: ${cmdLine(i)} in ${rel(t.root, i.cwd)}: exit ${i.exitCode}`)
    for (const l of result.locks) {
      lines.push(`lock tool: ${l.argv.join(' ')} in ${rel(t.root, l.cwd)}: exit ${l.exitCode}`)
      if (!l.restored) lines.push(`  ${rel(t.root, l.lockfile)} is not byte-identical to the one before the attach; review it, or restore it from version control.`)
    }
    if (result.lockfilesCreated.length) {
      lines.push(
        'lockfiles the attach install created where there were none (NEAT never removes a lockfile; delete them if you do not want them):',
        ...result.lockfilesCreated.map((p) => `  ${rel(t.root, p)}`),
      )
    }
    const failed = result.installs.filter((i) => i.exitCode !== 0)
    return formatToolResponse({
      summary:
        `Rolled back attach ${result.applyId} in ${t.root}: the files it wrote are back to their bytes before it ran.` +
        (failed.length
          ? ` The package-manager run failed, so the lockfile may still list the attach's packages; run it by hand.`
          : result.installs.length
            ? ' The package manager re-ran, so the lockfile follows the restored manifest. Installed packages outside the repo (node_modules) are as the package manager left them.'
            : ''),
      block: lines.join('\n'),
    })
  } catch (err) {
    return formatErrorResponse(`The rollback failed: ${(err as Error).message}`)
  }
}

const pathField = z
  .string()
  .optional()
  .describe('Absolute path of the project directory. Omit to use the project this server runs in (the nearest .neat/project.json), else its working directory.')

export const attachTools = [
  defineTool({
    name: 'neat_attach_dry_run',
    description:
      "Before instrumenting a repo for NEAT's runtime layer, preview the base attach. Returns every file it would write (the OTel register dependency in the manifest, the start commands or framework hook that load it, .env.neat), the package-manager command it would run, and a planId; writes nothing.",
    schema: { path: pathField },
    build: (ctx) => async (input) => (ctx.remote ? formatErrorResponse(REMOTE_REFUSAL) : neatAttachDryRun(input)),
  }),
  defineTool({
    name: 'neat_attach_apply',
    description:
      'After showing the developer a neat_attach_dry_run, apply exactly that plan. Takes its planId and refuses if anything changed since; adds the dependency, puts it on the start commands the plan listed, runs the package manager, and records what it changed so neat_attach_rollback can undo it.',
    schema: {
      planId: z.string().describe('The planId neat_attach_dry_run returned for this directory'),
      path: pathField,
    },
    build: (ctx) => async (input) => (ctx.remote ? formatErrorResponse(REMOTE_REFUSAL) : neatAttachApply(input)),
  }),
  defineTool({
    name: 'neat_attach_rollback',
    description:
      'If a base attach needs undoing, roll back the latest neat_attach_apply in this directory. Restores the files it wrote to their prior bytes, removes files it created, and re-runs the package manager; refuses if those files were edited since.',
    schema: {
      path: pathField,
      applyId: z.string().optional().describe('A specific apply to undo; omit for the latest one not yet rolled back'),
    },
    build: (ctx) => async (input) => (ctx.remote ? formatErrorResponse(REMOTE_REFUSAL) : neatAttachRollback(input)),
  }),
]
