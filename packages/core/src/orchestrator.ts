/**
 * One-command orchestrator (ADR-073 §1).
 *
 * Bare `neat <path>` dispatches here when the first positional argument
 * resolves to a directory and doesn't match a registered verb. Six steps,
 * in order:
 *
 *   1. Discovery + extraction (per static-extraction contract).
 *   2. `.gitignore` automation (ADR-073 §6) + project registration.
 *   3. SDK install by attachment (ADR-232) — adds the register dependency and
 *      writes `.env.neat` (with `NODE_OPTIONS` for Node), editing no source.
 *      Default yes; `--no-instrument` opts out; `--source-edit` selects the
 *      legacy injection.
 *   4. Daemon spawn — `neatd start --detach` if no daemon is running.
 *      Polls `/health` up to 15s for readiness.
 *   5. Summary block — value-forward findings + OTel env-vars block.
 *
 * `neat init` retains its patch-by-default contract (ADR-046 §5). The
 * orchestrator instruments unconditionally because the bare-`<path>` shape's
 * intent is "make this work end-to-end" — by attachment (ADR-232), editing no
 * source. Source-edit injection is a strictly-gated `--source-edit` fallback
 * the front-door run can never reach.
 */

import { printPythonEndpointNotes } from './installers/python-otel-note.js'
import { formatGraphSize, graphSize } from './graph-size.js'
import { ensureProjectIdentity, identityReportLine, ProjectIdentityError } from './project-identity.js'
import { assertLocalBinding, HostedBindingError } from './project-resolve.js'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { NodeType, isPageRoute, type GraphNode } from '@neat.is/types'
import { DEFAULT_PROJECT, getGraph, resetGraph } from './graph.js'
import { extractFromDirectory } from './extract.js'
import { discoverServices } from './extract/services.js'
import { ensureNeatOutIgnored } from './gitignore.js'
import { saveGraphToDisk } from './persist.js'
import { pathsForProject } from './projects.js'
import { addProject, ProjectNameCollisionError } from './registry.js'
import { readDaemonRecord, resolveHost, type DaemonPorts } from './daemon.js'
import { printBanner, commandPrefix } from './banner.js'
import * as style from './style.js'
import { NEAT_PORTS } from './ports.js'
import {
  isEmptyPlan,
  startPathReport,
  planService,
  applyReport,
  planWarnings,
  pickInstaller,
  type InstallPlan,
  runtimeServiceName,
} from './installers/index.js'
import { appFrameworkDependencies, uninstrumentedLibraries } from './installers/javascript.js'
import { goAttachMessage } from './installers/go.js'
import { startPathEditLine, startPathNextSteps, type ServiceStartPath } from './installers/node-start-path.js'
import { goStartPathReport } from './installers/go-start-path.js'
import {
  detectPackageManager,
  installFollowUpLines,
  runPackageManagerInstall,
  type PackageManager,
  type PackageManagerCommand,
  type PackageManagerInvocation,
} from './installers/package-manager.js'

export interface OrchestratorOptions {
  scanPath: string
  // Project name resolution mirrors `neat init` — basename of the scan
  // path unless overridden via --project.
  project: string
  projectExplicit: boolean
  // Skip step 3 (SDK install apply).
  noInstrument: boolean
  // ADR-232 — opt into source-edit injection instead of attachment. Never set
  // on the front-door path.
  sourceEdit?: boolean
  // Skip the interactive prompt (CI invocation flag — implied when
  // stdin/stdout aren't a TTY).
  yes: boolean
  // Health-check timeout in ms. Default 15s.
  daemonReadyTimeoutMs?: number
  // Something upstream already introduced the product — the front door prints
  // the wordmark and version — so the banner here would be a second header.
  skipBanner?: boolean
}

export interface OrchestratorResult {
  exitCode: number
  // High-level step-by-step status for the test surface.
  steps: {
    discovery: { services: number; languages: string[] }
    extraction: { nodesAdded: number; edgesAdded: number }
    gitignore: 'added' | 'created' | 'unchanged'
    apply: {
      instrumented: number
      alreadyInstrumented: number
      libOnly: number
      skipped: boolean
      bun?: number
      deno?: number
      cloudflareWorkers?: number
      electron?: number
      // Issue #381 — package-manager invocations the orchestrator ran
      // after apply() mutated package.json. Absent for `--no-instrument`
      // runs and runs where every plan was empty.
      packageManagerInstalls?: PackageManagerInvocation[]
      // ADR-232 — true when services were instrumented by attachment, which
      // only takes effect when the app starts with the preload loaded.
      attached?: boolean
      // ADR-322: per Node service, the start-path edits, the starts already
      // carrying the preload, and the starts left unplaced.
      startPaths?: ServiceStartPath[]
      // #2420: services whose apply failed; the run exits 1 when non-zero.
      failed?: number
    }
    daemon: 'spawned' | 'already-running' | 'timed-out' | 'skipped'
    // ADR-273 — the project's identity: the id in .neat/project.json, and whether
    // this run minted it.
    identity?: { projectId: string; created: boolean }
  }
}

// Shared sub-pipeline `neat sync` re-uses (ADR-074 §1). Discovery + extract
// + snapshot write. Distinct from the first-run-only steps (registry add,
// daemon spawn, browser open, summary block) that the orchestrator owns
// directly.
export interface ExtractAndPersistOptions {
  scanPath: string
  project: string
  projectExplicit: boolean
  // When true, skip persisting to disk — for `neat sync --dry-run`.
  dryRun?: boolean
}

export interface ExtractAndPersistResult {
  graph: ReturnType<typeof getGraph>
  graphKey: string
  services: Awaited<ReturnType<typeof discoverServices>>
  languages: string[]
  nodesAdded: number
  edgesAdded: number
  snapshotPath: string
  errorsPath: string
}

/**
 * Extraction finished; writing the snapshot didn't.
 *
 * Carries what the operator needs to decide what to do — the directory that was
 * scanned and how big the graph got — so the caller can say it plainly instead
 * of surfacing a serializer stack (#1254).
 */
export class SnapshotWriteError extends Error {
  constructor(
    readonly scanPath: string,
    readonly nodeCount: number,
    readonly edgeCount: number,
    override readonly cause: Error,
  ) {
    super(`could not write the snapshot for ${scanPath}: ${cause.message}`)
    this.name = 'SnapshotWriteError'
  }
}

export async function extractAndPersist(
  opts: ExtractAndPersistOptions,
): Promise<ExtractAndPersistResult> {
  const services = await discoverServices(opts.scanPath)
  const languages = [...new Set(services.map((s) => s.node.language))].sort()

  const graphKey = opts.projectExplicit ? opts.project : DEFAULT_PROJECT
  resetGraph(graphKey)
  const graph = getGraph(graphKey)
  const projectPaths = pathsForProject(graphKey, path.join(opts.scanPath, 'neat-out'))
  const extraction = await extractFromDirectory(graph, opts.scanPath, {
    errorsPath: projectPaths.errorsPath,
  })
  if (!opts.dryRun) {
    try {
      await saveGraphToDisk(graph, projectPaths.snapshotPath)
    } catch (err) {
      // Extraction worked and only the write failed. The user has already sat
      // through the scan, so say what happened in their terms — the directory,
      // how big the graph got — instead of handing them the serializer's stack
      // (#1254). The caller turns this into a message and a non-zero exit.
      throw new SnapshotWriteError(opts.scanPath, graph.order, graph.size, err as Error)
    }
  }
  return {
    graph,
    graphKey,
    services,
    languages,
    nodesAdded: extraction.nodesAdded,
    edgesAdded: extraction.edgesAdded,
    snapshotPath: projectPaths.snapshotPath,
    errorsPath: projectPaths.errorsPath,
  }
}

// SDK-install apply over a discovered service list. Returns the same shape
// the orchestrator's result.steps.apply uses so callers (orchestrator + sync)
// share the rollup logic. v0.4.1 / refs #339 — `project` is threaded through
// to the installer so the per-package `.env.neat` carries
// `OTEL_SERVICE_NAME=<project>`, matching the daemon's routing key.
export interface ApplyInstallersTally {
  instrumented: number
  alreadyInstrumented: number
  libOnly: number
  browserBundle: number
  reactNative: number
  // Issues #389 #390 — BYO-OTel out-of-scope runtime counters.
  bun: number
  deno: number
  cloudflareWorkers: number
  electron: number
  // ADR-290: Go services ready for `neat attach go`.
  goAttach: number
  // #2373: Node packages left untouched because no start carries the preload.
  startUnplaced: number
  // Issue #381 — package-manager invocations the orchestrator ran after
  // apply() mutated package.json. One entry per distinct lockfile-owning
  // directory (monorepos share a single install run regardless of how
  // many sub-packages got instrumented). Empty when nothing was added to
  // any package.json.
  packageManagerInstalls: PackageManagerInvocation[]
  // ADR-186 — native dependency-install commands the operator must run for
  // non-JS services (Ruby → `bundle install`, PHP → `composer install`,
  // Go → `go mod download`). One entry per service dir whose manifest edits
  // NEAT staged but does not resolve itself: the JS package manager only runs
  // for a `package.json` edit, so a Gemfile / composer.json / go.mod edit
  // surfaces the native command here instead of spawning npm. Empty on a
  // JS-only run.
  dependencyInstructions: Array<{ dir: string; command: string }>
  // ADR-322: per Node service, what the start path placed, found already
  // carried, and left unplaced. Empty when no plan carried a start path.
  startPaths: ServiceStartPath[]
  // #2420: services whose apply failed (a refused lock, a NEAT package its
  // index doesn't serve, a write error). The bare run exits 1 when non-zero.
  failed: number
}

// Knobs the test surface uses to swap the real spawn for a no-op. Default
// uses the real installer; the contract suite passes a stub so the wiring
// can be asserted without spawning npm against an unreliable registry.
export interface ApplyInstallersOptions {
  runInstall?: (cmd: { pm: PackageManager; cwd: string; args: string[] }) => Promise<PackageManagerInvocation>
  resolveManager?: (serviceDir: string) => Promise<PackageManagerCommand>
  // ADR-232 — pass through to each installer's plan; `true` selects source-edit
  // injection, default is attachment.
  sourceEdit?: boolean
  // ADR-322: the repository root (the registered project path), where the
  // shared `.neat/services.json` goes.
  repoRoot?: string
}

export async function applyInstallersOver(
  services: Awaited<ReturnType<typeof discoverServices>>,
  project: string,
  options: ApplyInstallersOptions = {},
): Promise<ApplyInstallersTally> {
  const resolveManager = options.resolveManager ?? detectPackageManager
  const runInstall = options.runInstall ?? runPackageManagerInstall
  let instrumented = 0
  let already = 0
  let libOnly = 0
  let browserBundle = 0
  let reactNative = 0
  let bun = 0
  let deno = 0
  let cloudflareWorkers = 0
  let electron = 0
  let goAttach = 0
  let startUnplaced = 0
  let failed = 0
  const goAttachPrinted = new Set<string>()
  // Distinct install commands keyed by `<pm>:<cwd>` so a monorepo with
  // multiple instrumented sub-packages still runs install exactly once at
  // its workspace root. The first plan that landed a dep edit for a given
  // root wins; later sub-packages skip the re-run.
  const installPlans = new Map<string, PackageManagerCommand>()
  // ADR-186 — native install commands to surface for non-JS services, keyed by
  // service dir so a re-detected service doesn't print twice.
  const dependencyInstructions = new Map<string, string>()
  const startPaths: ServiceStartPath[] = []
  // Python services instrumented through neat-otel, for the endpoint note (sdk-install.md, "neat-otel's version").
  const pythonAttached: Array<{ dir: string; name: string }> = []
  const serviceNames = Object.fromEntries(services.map((s) => [s.dir, runtimeServiceName(s)]))
  for (const svc of services) {
    const installer = await pickInstaller(svc.dir)
    if (!installer) continue
    const plan: InstallPlan = await installer.plan(svc.dir, {
      project,
      sourceEdit: options.sourceEdit,
      serviceName: runtimeServiceName(svc),
      serviceNames,
      repoRoot: options.repoRoot,
      service: planService(svc),
    })
    // An older .env.neat the plan won't overwrite (#1964): say so loudly.
    for (const w of planWarnings([plan])) console.warn(style.warn(w))
    if (plan.startPath) {
      startPaths.push({
        serviceDir: svc.dir,
        ...plan.startPath,
        ...(plan.startUnplaced ? { notAttached: plan.startUnplaced.packages } : {}),
      })
    }
    if (isEmptyPlan(plan) && !plan.libOnly && plan.runtimeKind === undefined && plan.attach === undefined) {
      already++
      if (plan.language === 'python' && !options.sourceEdit) pythonAttached.push({ dir: svc.dir, name: runtimeServiceName(svc) })
      continue
    }
    const outcome = await installer.apply(plan)
    if (plan.language === 'python' && !options.sourceEdit && (outcome.outcome === 'instrumented' || outcome.outcome === 'already-instrumented')) {
      pythonAttached.push({ dir: svc.dir, name: plan.serviceNameEntry?.name ?? runtimeServiceName(svc) })
    }
    // ADR-322: each start-path edit, and each start left alone with why.
    for (const line of startPathReport(plan)) console.log(line)
    for (const line of applyReport(outcome)) console.log(line)
    // Go's start path (otelc) reports its own edits; only for a Go plan.
    if (plan.language === 'go') {
      for (const line of goStartPathReport(plan.entrypointEdits, outcome.writtenFiles)) console.log(line)
    }
    if (outcome.outcome === 'failed') {
      failed++
      console.error(`neat: ${svc.dir}: ${outcome.reason ?? 'apply failed'}`)
    }
    if (outcome.outcome === 'instrumented') {
      instrumented++
      for (const e of plan.startPath?.edits ?? []) console.log(startPathEditLine(e))
      // Schedule an install whenever apply() actually added deps. The
      // generated otel-init file lives under the service dir but the
      // packages the user must resolve at runtime (`@opentelemetry/sdk-node`,
      // `@prisma/instrumentation`) live in package.json — without the
      // install, the next `npm run dev` throws `Cannot find module ...`
      // before any of NEAT's code even loads.
      if (plan.dependencyEdits.length > 0) {
        // Language-aware dispatch (ADR-186). Only a package.json edit gets the
        // JS package manager. A Gemfile / composer.json / go.mod edit belongs to
        // an ecosystem NEAT doesn't drive — running npm there would install the
        // wrong deps (npm walks up to any ancestor package.json) and leave the
        // real Gemfile/composer/go deps unresolved. Surface the native command
        // the installer reported instead of spawning anything.
        const manifest = path.basename(plan.dependencyEdits[0]!.file)
        if (manifest === 'package.json') {
          const cmd = await resolveManager(svc.dir)
          const key = `${cmd.pm}:${cmd.cwd}`
          if (!installPlans.has(key)) installPlans.set(key, cmd)
        } else if (outcome.followUpInstall) {
          dependencyInstructions.set(svc.dir, outcome.followUpInstall)
        }
      }
    } else if (outcome.outcome === 'already-instrumented') already++
    else if (outcome.outcome === 'start-unplaced') startUnplaced++
    else if (outcome.outcome === 'lib-only') {
      libOnly++
      // Issue #545 / #570 — a lib-only package that carries a web-framework or
      // background-worker dependency is almost certainly a runnable app whose
      // entry the installer couldn't find, not a true library. Left in the
      // `lib-only N` tally it's silent; the runtime layer never engages and the
      // user has no idea why. Name the dependency we found and the recovery path
      // loudly. A genuine library with no app signal stays quiet — there's
      // nothing for its runtime layer to engage.
      const appDeps = svc.pkg ? appFrameworkDependencies(svc.pkg) : []
      if (appDeps.length > 0) {
        const svcName = path.basename(svc.dir)
        const list = appDeps.join(', ')
        console.warn(
          `neat: runtime layer won't engage for ${svcName}: no entry point found.\n` +
            `  ${svc.dir} depends on ${list} — a runnable app — but neat couldn't resolve an entry to instrument.\n` +
            `  Add a "start" script to package.json, or point neat at the entry file directly.`,
        )
      }
    }
    else if (outcome.outcome === 'browser-bundle') {
      browserBundle++
      console.log(`skipping ${svc.dir}: browser bundle; browser-OTel support lands in a future release.`)
    } else if (outcome.outcome === 'react-native') {
      reactNative++
      const svcName = path.basename(svc.dir)
      console.log(
        `neat: ${svc.dir} detected as React Native / Expo\n` +
          `  The installer doesn't cover this runtime deterministically.\n` +
          `  Configure your OTel binding to send spans to:\n` +
          `    http://localhost:4318/projects/${project}/v1/traces\n` +
          `  Set OTEL_SERVICE_NAME=${svcName}\n` +
          `  See docs/installer-scope.md → "Manual setup for out-of-scope runtimes"`,
      )
    } else if (outcome.outcome === 'bun') {
      bun++
      const svcName = path.basename(svc.dir)
      console.log(
        `neat: ${svc.dir} detected as Bun\n` +
          `  The installer doesn't cover this runtime deterministically.\n` +
          `  Configure your OTel binding to send spans to:\n` +
          `    http://localhost:4318/projects/${project}/v1/traces\n` +
          `  Set OTEL_SERVICE_NAME=${svcName}\n` +
          `  See docs/installer-scope.md → "Manual setup for out-of-scope runtimes"`,
      )
    } else if (outcome.outcome === 'deno') {
      deno++
      const svcName = path.basename(svc.dir)
      console.log(
        `neat: ${svc.dir} detected as Deno\n` +
          `  The installer doesn't cover this runtime deterministically.\n` +
          `  Configure your OTel binding to send spans to:\n` +
          `    http://localhost:4318/projects/${project}/v1/traces\n` +
          `  Set OTEL_SERVICE_NAME=${svcName}\n` +
          `  See docs/installer-scope.md → "Manual setup for out-of-scope runtimes"`,
      )
    } else if (outcome.outcome === 'cloudflare-workers') {
      cloudflareWorkers++
      const svcName = path.basename(svc.dir)
      console.log(
        `neat: ${svc.dir} detected as Cloudflare Workers\n` +
          `  The installer doesn't cover this runtime deterministically.\n` +
          `  Configure your OTel binding to send spans to:\n` +
          `    http://localhost:4318/projects/${project}/v1/traces\n` +
          `  Set OTEL_SERVICE_NAME=${svcName}\n` +
          `  See docs/installer-scope.md → "Manual setup for out-of-scope runtimes"`,
      )
    } else if (outcome.outcome === 'electron') {
      electron++
      const svcName = path.basename(svc.dir)
      console.log(
        `neat: ${svc.dir} detected as Electron\n` +
          `  The installer doesn't cover this runtime deterministically.\n` +
          `  Configure your OTel binding to send spans to:\n` +
          `    http://localhost:4318/projects/${project}/v1/traces\n` +
          `  Set OTEL_SERVICE_NAME=${svcName}\n` +
          `  See docs/installer-scope.md → "Manual setup for out-of-scope runtimes"`,
      )
    } else if (outcome.outcome === 'go-attach') {
      goAttach++
      // ADR-290: the Go default is eBPF attach, which edits no source and needs root
      // on Linux. Every binary service of one module shares its directory, so the
      // command is printed once per module, one line per binary it runs as.
      if (!goAttachPrinted.has(svc.dir)) {
        goAttachPrinted.add(svc.dir)
        console.log(goAttachMessage(svc.dir, plan.attachDirs ?? [svc.dir]))
      }
    }

    // Issue #546 — a service can be fully instrumented and still produce an
    // empty OBSERVED layer when it leans on a library the default
    // auto-instrumentation set doesn't cover (sqlite3 is the motivating case:
    // an in-process driver whose calls never cross an instrumented wire). The
    // differentiator goes silently empty. Name the libraries and point at the
    // extend path so the user knows why and what to do. Skip the lib-only and
    // out-of-scope buckets — there's no OBSERVED layer for them to be missing
    // from yet.
    if (svc.pkg && (outcome.outcome === 'instrumented' || outcome.outcome === 'already-instrumented')) {
      const gaps = uninstrumentedLibraries(svc.pkg)
      if (gaps.length > 0) {
        const svcName = path.basename(svc.dir)
        const list = gaps.join(', ')
        const subject = gaps.length === 1 ? 'this library' : 'these libraries'
        const aux = gaps.length === 1 ? "isn't" : "aren't"
        console.warn(
          `neat: calls to ${list} won't be observed by default in ${svcName}.\n` +
            `  ${subject} ${aux} in the default instrumentation set, so they produce no OBSERVED edges.\n` +
            `  Run \`neat list-uninstrumented\` to review them, then \`neat extend\` to capture them.`,
        )
      }
    }
  }

  // Run each distinct install command serially. Parallelism would race the
  // lockfile in the rare monorepo-of-monorepos case and most package
  // managers serialise themselves internally anyway — the time saving is
  // tiny next to the operator-trust cost of a corrupted lockfile.
  const packageManagerInstalls: PackageManagerInvocation[] = []
  for (const cmd of installPlans.values()) {
    console.log(`running \`${cmd.pm} ${cmd.args.join(' ')}\` in ${cmd.cwd}`)
    const result = await runInstall(cmd)
    packageManagerInstalls.push(result)
    if (result.exitCode !== 0) {
      console.error(
        `neat: ${cmd.pm} install failed in ${cmd.cwd} (exit ${result.exitCode}); run it manually to surface the error.`,
      )
      if (result.stderr.length > 0) {
        for (const line of result.stderr.split(/\r?\n/).slice(0, 20)) {
          console.error(`  ${line}`)
        }
      }
      for (const line of installFollowUpLines(cmd, { ok: false })) console.error(line)
    } else {
      for (const line of installFollowUpLines(cmd, { ok: true })) console.log(line)
    }
  }

  // Surface the native install command for each non-JS service. NEAT stages the
  // manifest edit but does not run bundler / composer / the Go toolchain — it
  // can't guarantee they're on PATH, and running the wrong package manager is
  // worse than instructing the operator (ADR-186).
  for (const [dir, command] of dependencyInstructions) {
    console.log(
      `neat: dependencies staged in ${dir}; run \`${command}\` to install them — NEAT does not run it for you.`,
    )
  }

  const daemon = options.repoRoot ? await readDaemonRecord(options.repoRoot) : null
  await printPythonEndpointNotes(pythonAttached, { project, ...(daemon ? { otlpPort: daemon.ports.otlp } : {}) })

  return {
    instrumented,
    alreadyInstrumented: already,
    libOnly,
    browserBundle,
    reactNative,
    bun,
    deno,
    cloudflareWorkers,
    electron,
    goAttach,
    startUnplaced,
    packageManagerInstalls,
    dependencyInstructions: [...dependencyInstructions].map(([dir, command]) => ({ dir, command })),
    startPaths,
    failed,
  }
}

async function promptYesNo(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  return new Promise((resolve) => {
    rl.question(`${question} [Y/n] `, (answer) => {
      rl.close()
      const trimmed = answer.trim().toLowerCase()
      resolve(trimmed === '' || trimmed === 'y' || trimmed === 'yes')
    })
  })
}

// 60s covers boot + per-project graph load across a registry with several
// sibling projects. Issue #340 — `app.listen()` now returns the moment the
// socket binds, so the steady-state happy path lands well inside the first
// second; the longer ceiling is the cold-clone window where multi-project
// bootstraps run in the background after listen.
export const DEFAULT_DAEMON_READY_TIMEOUT_MS = 60_000

// 500ms poll cadence — responsive enough that the operator sees a fresh
// status line on every transition without spamming the daemon.
const PROBE_INTERVAL_MS = 500

interface DaemonHealthResponse {
  ok?: boolean
  uptimeMs?: number
  projects?: Array<{
    name: string
    status?: 'bootstrapping' | 'active' | 'broken'
    elapsedMs?: number
  }>
}

async function fetchDaemonHealth(restPort: number): Promise<DaemonHealthResponse | null> {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${restPort}/health`, (res) => {
      const ok = res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300
      if (!ok) {
        res.resume()
        resolve(null)
        return
      }
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { body += chunk })
      res.on('end', () => {
        try {
          resolve(JSON.parse(body) as DaemonHealthResponse)
        } catch {
          resolve({ ok: true })
        }
      })
    })
    req.on('error', () => resolve(null))
    req.setTimeout(1000, () => {
      req.destroy()
      resolve(null)
    })
  })
}


async function probeProjectHealth(
  restPort: number,
  name: string,
): Promise<'bootstrapping' | 'active' | 'broken'> {
  return new Promise((resolve) => {
    const req = http.get(
      `http://127.0.0.1:${restPort}/projects/${encodeURIComponent(name)}/health`,
      (res) => {
        const code = res.statusCode ?? 0
        res.resume()
        if (code >= 200 && code < 300) resolve('active')
        else resolve('bootstrapping')
      },
    )
    req.on('error', () => resolve('bootstrapping'))
    req.setTimeout(1000, () => {
      req.destroy()
      resolve('bootstrapping')
    })
  })
}

// Resolve the status of the one project this run just started — and only that
// project (ADR-096: the orchestrator spawns a daemon scoped to a single
// project, so readiness is a single-project question). A broken or stale
// sibling sitting in the machine registry must never gate this run; it
// belongs to a different daemon and would otherwise poison an otherwise-healthy
// start. Prefers the daemon-wide /health entry for the project when one is
// carried (the legacy multi-project shape); otherwise probes that project's
// per-project /health directly. The registry is not consulted — siblings are
// out of scope by construction.
async function snapshotProjectStatus(
  restPort: number,
  project: string,
  body: DaemonHealthResponse,
): Promise<Array<{ name: string; status: 'bootstrapping' | 'active' | 'broken' }>> {
  if (body.projects && body.projects.length > 0) {
    const mine = body.projects.filter((p) => p.name === project)
    if (mine.length > 0) {
      return mine.map((p) => ({ name: p.name, status: p.status ?? 'active' }))
    }
  }
  return [{ name: project, status: await probeProjectHealth(restPort, project) }]
}

interface DaemonReadyResult {
  ready: boolean
  brokenProjects: string[]
  stillBootstrapping: string[]
}

// What is happening while a project's daemon comes up. `starting` fires once,
// when the process is spawned; `waiting` fires every STILL_WAITING_INTERVAL_MS
// after that for as long as it hasn't answered ready.
export type DaemonProgress = { kind: 'starting' } | { kind: 'waiting'; elapsedMs: number }

// A daemon usually answers inside a second or two, so the first reminder that
// it hasn't is held back long enough not to appear on an ordinary start.
const STILL_WAITING_INTERVAL_MS = 10_000

// The words for a progress event, without a prefix — the bare run says them as
// `neat: …` and `neat up` as `neat up: …`, so the two paths read alike (#1273).
export function daemonProgressLine(project: string, event: DaemonProgress): string {
  if (event.kind === 'starting') return `starting the daemon for ${project}…`
  return `still waiting for ${project}'s daemon (${Math.round(event.elapsedMs / 1000)}s)`
}

async function waitForDaemonReady(
  restPort: number,
  project: string,
  timeoutMs: number,
  onProgress?: (event: DaemonProgress) => void,
  reminderIntervalMs: number = STILL_WAITING_INTERVAL_MS,
): Promise<DaemonReadyResult> {
  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs
  let nextReminderAt = startedAt + reminderIntervalMs
  while (Date.now() < deadline) {
    const body = await fetchDaemonHealth(restPort)
    if (body !== null) {
      const projects = await snapshotProjectStatus(restPort, project, body)
      const bootstrapping = projects
        .filter((p) => p.status === 'bootstrapping')
        .map((p) => p.name)
      const broken = projects.filter((p) => p.status === 'broken').map((p) => p.name)
      if (bootstrapping.length === 0) {
        return { ready: true, brokenProjects: broken, stillBootstrapping: [] }
      }
    }
    // Not up yet — whether it hasn't bound its port or is still loading the
    // graph, the person is waiting on the same thing, so it is said one way.
    if (Date.now() >= nextReminderAt) {
      onProgress?.({ kind: 'waiting', elapsedMs: Date.now() - startedAt })
      nextReminderAt += reminderIntervalMs
    }
    await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS))
  }
  const final = await fetchDaemonHealth(restPort)
  const projects = final ? await snapshotProjectStatus(restPort, project, final) : []
  return {
    ready: false,
    brokenProjects: projects.filter((p) => p.status === 'broken').map((p) => p.name),
    stillBootstrapping: projects
      .filter((p) => p.status === 'bootstrapping')
      .map((p) => p.name),
  }
}

// Port-availability probe (#377 / ADR-079 §2).
//
// The orchestrator's daemon-spawn step assumes `:8080` (REST) and `:4318` (OTLP
// HTTP) are free. When a sibling daemon from another
// terminal session — or any unrelated listener — is holding one of them, the
// spawn exits 1 with no actionable message. The probe runs before
// `spawnDaemonDetached()` and surfaces the named port plus recovery commands
// on collision, exiting with code 3 (environmental) per the CLI exit-code
// surface.
export { NEAT_PORTS } from './ports.js'

// Probe `host` so the availability answer reflects the interface the daemon
// will actually bind. The daemon binds 0.0.0.0 on the authenticated path
// (resolveHost) and 127.0.0.1 otherwise; probing loopback while the daemon
// binds the wildcard reads a wildcard-held port as free, hands it to the
// spawn, and the daemon dies on EADDRINUSE before it can write daemon.json —
// the silent "daemon.json timeout" (#574). Check host must equal bind host.
//
// #580 — and the answer must span both IP families. A daemon binds one host,
// but clients reach it through `localhost`, which resolves `::1` ahead of
// `127.0.0.1` on macOS and other dual-stack systems. A foreign listener on the
// IPv6 side of a port we bind only on IPv4 swallows every `localhost` query
// while a pure-IPv4 probe still reads the port as free, so allocation hands
// over a port that's already shadowed. We probe the bind host's family AND its
// cross-family loopback/wildcard sibling, and call the port taken if a holder
// sits on either. A family the machine genuinely lacks (no IPv6 stack →
// EADDRNOTAVAIL / EAFNOSUPPORT on the sibling) is not a holder and doesn't
// block allocation; only an EADDRINUSE on the sibling does.
type ProbeOutcome = 'free' | 'in-use' | 'unavailable'

function probeBind(port: number, host: string): Promise<ProbeOutcome> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', (err) => {
      resolve((err as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'in-use' : 'unavailable')
    })
    server.once('listening', () => server.close(() => resolve('free')))
    server.listen(port, host)
  })
}

// The cross-family sibling to also probe for a shadowing holder. Loopback and
// wildcard are the only hosts that have a meaningful sibling; a specific IP is
// probed on its own.
function crossFamilyHost(host: string): string | null {
  switch (host) {
    case '127.0.0.1':
    case 'localhost':
      return '::1'
    case '::1':
      return '127.0.0.1'
    case '0.0.0.0':
      return '::'
    case '::':
      return '0.0.0.0'
    default:
      return null
  }
}

export async function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  // Primary interface: any failure (in-use or otherwise) means we can't bind
  // it, so the port isn't usable — preserve the pre-#580 "any error → false".
  if ((await probeBind(port, host)) !== 'free') return false
  // Cross-family sibling: only a live holder (EADDRINUSE) counts. A missing
  // family answers 'unavailable' and is not a shadow.
  const sibling = crossFamilyHost(host)
  if (sibling && (await probeBind(port, sibling)) === 'in-use') return false
  return true
}

export async function probePortsFree(): Promise<
  { free: true } | { free: false; held: number }
> {
  for (const port of NEAT_PORTS) {
    if (!(await isPortFree(port))) return { free: false, held: port }
  }
  return { free: true }
}

export function formatPortCollisionMessage(port: number): string[] {
  return [
    `neat: port ${port} is in use; the NEAT daemon needs it.`,
    `      run \`neatd stop\` to release the previous daemon, or`,
    `      \`lsof -i :${port}\` to find the holding process.`,
  ]
}

// ── Per-project port allocation (ADR-096 §3 / project-daemon contract) ──────
//
// One daemon per project means a second project's daemon must coexist with the
// first rather than fight for one binding. The canonical pair
// (8080/4318) stays the first choice; when any of it is taken, allocation
// steps to the next free pair. Each project's ports are persisted (in its
// daemon.json, written by the daemon) and reused across restarts, so the
// instrumented app's endpoint stays constant — critical, because the generated
// otel-init reads `ports.otlp` back and a drifting port would silently dark the
// OBSERVED layer (§1).

// How far to step before giving up. 8 pairs (8080→8101 etc.) is far more
// concurrent projects than a laptop ever runs; past it the environment is
// genuinely saturated and the operator wants the collision message, not an
// ever-climbing search.
const PORT_ALLOCATION_ATTEMPTS = 8
// Stride between candidate port pairs. Keeping rest/otlp on the same offset
// keeps each project's ports visually grouped (8080/4318 → 8081/4319 …) so
// `neat ps` output reads cleanly.
const PORT_STRIDE = 1

export interface AllocatedPorts extends DaemonPorts {}

// True when both ports of a candidate pair are free on `host` — the interface
// the daemon will bind (see isPortFree).
async function portsFree(ports: AllocatedPorts, host = '127.0.0.1'): Promise<boolean> {
  for (const p of [ports.rest, ports.otlp]) {
    if (!(await isPortFree(p, host))) return false
  }
  return true
}

// Allocate a free port pair, canonical 8080/4318 first, stepping by
// PORT_STRIDE to the next free pair when the canonical set is taken (a
// sibling project's daemon already holds it). Returns null when nothing in the
// search window is free — a genuinely saturated environment. Reuse of a
// project's persisted ports is the caller's decision (it has the /health
// identity result); this only finds fresh free ports.
export async function allocatePorts(host = '127.0.0.1'): Promise<AllocatedPorts | null> {
  const [baseRest, baseOtlp] = NEAT_PORTS
  for (let i = 0; i < PORT_ALLOCATION_ATTEMPTS; i++) {
    const candidate: AllocatedPorts = {
      rest: baseRest + i * PORT_STRIDE,
      otlp: baseOtlp + i * PORT_STRIDE,
    }
    if (await portsFree(candidate, host)) return candidate
  }
  return null
}

// Read this project's persisted ports from its daemon.json, if any. Returns
// null when the project has never run a daemon (fresh install) or the record
// is malformed — the caller falls back to fresh allocation.
export async function persistedPortsFor(scanPath: string): Promise<AllocatedPorts | null> {
  const record = await readDaemonRecord(scanPath)
  if (!record) return null
  return { rest: record.ports.rest, otlp: record.ports.otlp }
}

// Project-local concurrent-spawn guard (contract §1 "exactly one daemon").
// Two `neat init` on the same project in the same instant would each find no
// healthy daemon, allocate the same canonical pair, and the second daemon's
// bind would crash on the conflict. A best-effort lockfile under the project's
// own neat-out/ serialises them: the loser waits for the winner's daemon to
// answer /health rather than racing it to the bind. It's project-local — no
// machine-wide lock — so two DIFFERENT projects never contend here.
async function acquireSpawnLock(scanPath: string): Promise<(() => Promise<void>) | null> {
  const lockPath = path.join(scanPath, 'neat-out', 'daemon.spawn.lock')
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  const STALE_LOCK_MS = 60_000
  try {
    const fd = await fs.open(lockPath, 'wx')
    await fd.writeFile(`${process.pid}\n`, 'utf8')
    await fd.close()
    return async () => {
      await fs.unlink(lockPath).catch(() => {})
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null
    // A lock exists. If it's stale (a crashed prior spawn), reclaim it.
    try {
      const stat = await fs.stat(lockPath)
      if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
        await fs.unlink(lockPath).catch(() => {})
        return acquireSpawnLock(scanPath)
      }
    } catch {
      // stat raced with the holder's unlink — treat as not-held and retry once.
      return acquireSpawnLock(scanPath)
    }
    return null
  }
}

// Wait (briefly) for another concurrent spawn to bring up a daemon that answers
// /health for this project. Used by the loser of the spawn-lock race so it
// reuses the winner's daemon instead of erroring.
async function waitForPeerDaemon(
  restPort: number,
  project: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await healthIsForProject(restPort, project)) return true
    await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS))
  }
  return healthIsForProject(restPort, project)
}

// The spawn-vs-reuse identity check (contract §7). A daemon found answering
// /health on a candidate REST port is reused only when it reports THIS project;
// a different project's daemon on a reused port answers with its own name and
// is correctly treated as not-mine. Returns true only on a confirmed match.
async function healthIsForProject(restPort: number, project: string): Promise<boolean> {
  const body = await fetchDaemonHealth(restPort)
  if (body === null) return false
  // Single-project daemons stamp a top-level `project`; be tolerant of the
  // legacy daemon-wide shape that lists projects in an array, so a transitional
  // daemon still matches by name.
  const named = (body as { project?: string }).project
  if (typeof named === 'string') return named === project
  if (Array.isArray(body.projects)) {
    return body.projects.some((p) => p.name === project)
  }
  return false
}

// Test seam for the spawn-reuse identity check (project-daemon contract §7).
// Production callers go through the spawn flow; the integration suite asserts
// the matching-vs-not-mine decision directly.
export function healthIsForProjectForTest(restPort: number, project: string): Promise<boolean> {
  return healthIsForProject(restPort, project)
}

// Test seam for the readiness wait (one-command-cli contract §1 / ADR-096).
// The integration suite drives a fake single-project daemon against this to
// prove the gate scopes to the just-started project and never blocks on a
// broken sibling sitting in the registry.
export function waitForDaemonReadyForTest(
  restPort: number,
  project: string,
  timeoutMs: number,
  onProgress?: (event: DaemonProgress) => void,
  reminderIntervalMs?: number,
): Promise<DaemonReadyResult> {
  return waitForDaemonReady(restPort, project, timeoutMs, onProgress, reminderIntervalMs)
}

// Where a project's daemon writes its stdout/stderr. Lives beside the
// snapshot under the project's own `neat-out/` so the operator finds it next
// to everything else NEAT wrote for that project.
export function daemonLogPath(projectPath: string): string {
  return path.join(projectPath, 'neat-out', 'daemon.log')
}

// How much of the log to show when the daemon never came up. Enough for a
// multi-line diagnostic — the web-standalone-missing message runs to three —
// without pasting a whole boot sequence into the terminal.
const DAEMON_LOG_TAIL_LINES = 12

/**
 * The last few meaningful lines of a project's `daemon.log`.
 *
 * The daemon writes the real reason it couldn't start, in plain English, to a
 * file a first-timer has no reason to know exists (#1238). Sixty seconds of
 * silence and then a timeout with no cause in it is the worst version of that,
 * so the caller prints this under the timeout.
 *
 * Returns an empty array rather than throwing when the log is missing, empty or
 * unreadable: this runs on a path that has already failed, and it must not turn
 * a bad message into a crash.
 */
export async function readDaemonLogTail(
  projectPath: string,
  maxLines: number = DAEMON_LOG_TAIL_LINES,
): Promise<string[]> {
  try {
    const raw = await fs.readFile(daemonLogPath(projectPath), 'utf8')
    const lines = raw
      .split(/\r?\n/)
      .map((l: string) => l.trimEnd())
      .filter((l: string) => l.trim().length > 0)
    return lines.slice(-maxLines)
  } catch {
    return []
  }
}

// Spawn the daemon as a fully detached background process and hand the terminal
// back. `detached: true` puts it in its own session and `unref()` lets the
// orchestrator exit cleanly the moment its own work is done — the one-command
// flow prints its summary and returns the prompt (#639/#529). The daemon's
// stdout and stderr go to `<project>/neat-out/daemon.log`, never the caller's
// fds: an inherited stderr keeps the shell attached and streams the daemon's
// ongoing logs into the operator's terminal indefinitely. Startup faults (a
// `BindAuthorityError`, a bind collision) land in that log; the caller's
// `/health` readiness poll is what tells the operator a start failed, and
// points them at the log for the detail.
//
// ADR-096 — when `spec` is given the daemon is spawned scoped to that one
// project on the allocated ports (passed through the env neatd + startDaemon
// read). The legacy no-arg form spawns the multi-project daemon on the
// canonical ports; it stays so callers we haven't migrated keep working.
export interface DaemonSpawnSpec {
  project: string
  projectPath: string
  ports: AllocatedPorts
}

function spawnDaemonDetached(
  spec?: DaemonSpawnSpec,
): import('node:child_process').ChildProcess {
  // Resolve the neatd entry inside the @neat.is/core dist next to this
  // file. `import.meta.url` is post-bundling — at runtime, this resolves
  // to `<core>/dist/neatd.{js,cjs}`. We pick the .cjs because tsup ships
  // it in both forms and node tolerates either. `fileURLToPath` (not
  // `URL().pathname`) so the Windows drive-letter path resolves to
  // `C:\…\neatd.cjs`, not the invalid `/C:/…` a raw URL pathname yields.
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.join(here, 'neatd.cjs'),
    path.join(here, 'neatd.js'),
  ]
  let entry: string | null = null
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fsSync = require('node:fs') as typeof import('node:fs')
  for (const c of candidates) {
    try {
      fsSync.accessSync(c)
      entry = c
      break
    } catch {
      // try next
    }
  }
  if (!entry) {
    throw new Error(`orchestrator: cannot locate neatd entry in ${here}`)
  }

  // ADR-073 §3 + issue #341 — first-touch path is loopback-only. When the
  // operator hasn't set `NEAT_AUTH_TOKEN` the orchestrator hard-pins
  // HOST=127.0.0.1 in the child env so `assertBindAuthority` lets the bind
  // through. Public-bind is opt-in via the token (and an explicit
  // `HOST=0.0.0.0` if the operator wants the literal). The parent's HOST is
  // preserved untouched when the token is set — that's the deploy path,
  // where the platform owns the bind decision.
  const env = { ...process.env }
  const hasToken = typeof env.NEAT_AUTH_TOKEN === 'string' && env.NEAT_AUTH_TOKEN.length > 0
  if (!hasToken && (!env.HOST || env.HOST.length === 0)) {
    env.HOST = '127.0.0.1'
  }

  // ADR-096 — scope the spawned daemon to one project on the allocated ports.
  // neatd reads NEAT_PROJECT/NEAT_PROJECT_PATH and PORT/OTEL_PORT and threads
  // them into startDaemon, which serves only this project and writes its
  // daemon.json self-description with these ports.
  if (spec) {
    env.NEAT_PROJECT = spec.project
    env.NEAT_PROJECT_PATH = spec.projectPath
    env.PORT = String(spec.ports.rest)
    env.OTEL_PORT = String(spec.ports.otlp)
  }

  // Redirect the daemon's output to a log file rather than inheriting the
  // caller's fds (#639/#529). Inherited stderr keeps the shell attached — the
  // prompt never returns and the daemon's ongoing warnings spill into the
  // operator's terminal. A per-project `neat-out/daemon.log` keeps the output
  // reachable without holding the terminal. We open once and hand the same fd
  // to stdout and stderr; the OS dups it into the child at spawn, so the parent
  // closes its copy right after. With no spec (legacy multi-project form) there
  // is no project dir to write into, so output is discarded.
  let logFd: number | null = null
  if (spec) {
    const logPath = daemonLogPath(spec.projectPath)
    fsSync.mkdirSync(path.dirname(logPath), { recursive: true })
    logFd = fsSync.openSync(logPath, 'a')
  }
  const child = spawn(process.execPath, [entry, 'start'], {
    detached: true,
    stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
    env,
  })
  child.unref()
  if (logFd !== null) fsSync.closeSync(logFd)
  return child
}

// What bringing a project's daemon up came to. Shared by the bare run, which starts
// one as its fourth step, and `neat up`, which does only this.
export type EnsureDaemonOutcome =
  | { status: 'already-running'; ports: AllocatedPorts }
  | { status: 'spawned'; ports: AllocatedPorts; brokenProjects: string[] }
  | { status: 'timed-out'; ports: AllocatedPorts; stillBootstrapping: string[]; brokenProjects: string[] }
  | { status: 'no-ports' }
  | { status: 'peer-timeout' }
  | { status: 'spawn-failed'; message: string }

export interface EnsureDaemonOptions {
  project: string
  projectPath: string
  timeoutMs?: number
  // Told when a daemon is spawned and, if it is slow, that it is still coming
  // up. Not called when a live daemon is simply reused.
  onProgress?: (event: DaemonProgress) => void
}

// Make sure this project has a live daemon (ADR-096 per-project daemon).
//
// One daemon per project: this project either has a live daemon to reuse,
// or we allocate ports and spawn one scoped to it. The spawn-vs-reuse
// decision turns on the /health identity check — a daemon answering on a
// port must report THIS project to count as ours (a sibling project's
// daemon on a port we'd otherwise reuse is correctly seen as not-mine).
//
// Prints nothing; the caller owns the words, and hears about a slow start
// through `onProgress`.
export async function ensureProjectDaemon(opts: EnsureDaemonOptions): Promise<EnsureDaemonOutcome> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_DAEMON_READY_TIMEOUT_MS
  // The interface the spawned daemon will bind — 0.0.0.0 on the authenticated
  // path, 127.0.0.1 otherwise. resolveHost is the single source of that
  // decision (the daemon calls it too), so the free-port probe below checks the
  // exact interface the bind will use; a wildcard-held port must read as taken
  // on the token path or the spawn collides on EADDRINUSE (#574).
  const bindHost = resolveHost(
    {},
    typeof process.env.NEAT_AUTH_TOKEN === 'string' && process.env.NEAT_AUTH_TOKEN.length > 0,
  )
  // Ports the project used last time (its daemon.json), if any — reuse keeps
  // the instrumented app's exporter endpoint stable across restarts (§3).
  const persistedPorts = await persistedPortsFor(opts.projectPath)

  // Already running? A daemon answering /health on the persisted REST port and
  // reporting this project is reused outright.
  if (persistedPorts && (await healthIsForProject(persistedPorts.rest, opts.project))) {
    return { status: 'already-running', ports: persistedPorts }
  }

  // Decide the ports to bind. Reuse the persisted pair when its REST port
  // is free (the prior daemon is gone, so we take its ports back and the
  // app's endpoint stays put); otherwise allocate a fresh free pair,
  // stepping past the canonical set when a sibling project holds it.
  let allocated: AllocatedPorts | null
  if (
    persistedPorts &&
    (await isPortFree(persistedPorts.rest, bindHost)) &&
    (await portsFree(persistedPorts, bindHost))
  ) {
    allocated = persistedPorts
  } else {
    allocated = await allocatePorts(bindHost)
  }
  if (!allocated) return { status: 'no-ports' }

  // Concurrent-spawn guard (§1). The winner spawns; a loser that couldn't
  // take the lock waits for the winner's daemon to answer /health and reuses
  // it rather than racing it into a bind conflict.
  const release = await acquireSpawnLock(opts.projectPath)
  if (!release) {
    const reused = await waitForPeerDaemon(allocated.rest, opts.project, timeoutMs)
    return reused ? { status: 'already-running', ports: allocated } : { status: 'peer-timeout' }
  }
  try {
    // Re-check under the lock: a daemon the winner brought up between our
    // first probe and acquiring the lock is reused instead of double-spawned.
    if (await healthIsForProject(allocated.rest, opts.project)) {
      return { status: 'already-running', ports: allocated }
    }
    spawnDaemonDetached({
      project: opts.project,
      projectPath: opts.projectPath,
      ports: allocated,
    })
    opts.onProgress?.({ kind: 'starting' })
    const ready = await waitForDaemonReady(allocated.rest, opts.project, timeoutMs, opts.onProgress)
    if (!ready.ready) {
      return {
        status: 'timed-out',
        ports: allocated,
        stillBootstrapping: ready.stillBootstrapping,
        brokenProjects: ready.brokenProjects,
      }
    }
    return { status: 'spawned', ports: allocated, brokenProjects: ready.brokenProjects }
  } catch (err) {
    return { status: 'spawn-failed', message: (err as Error).message }
  } finally {
    await release()
  }
}

// The lines that explain a daemon that never came up, cause included.
export async function describeDaemonTimeout(
  outcome: Extract<EnsureDaemonOutcome, { status: 'timed-out' }>,
  projectPath: string,
  timeoutMs: number,
): Promise<string[]> {
  const lines = [`neat: daemon did not become ready within ${timeoutMs}ms`]
  if (outcome.stillBootstrapping.length > 0) {
    lines.push(`neat: still bootstrapping: ${outcome.stillBootstrapping.join(', ')}`)
  }
  if (outcome.brokenProjects.length > 0) {
    lines.push(`neat: broken projects: ${outcome.brokenProjects.join(', ')}`)
  }
  // The daemon already wrote why, in plain English, to a file the
  // user has no reason to know about (#1238). Show it rather than
  // making sixty seconds of silence end in a sentence with no cause.
  const logPath = daemonLogPath(projectPath)
  const tail = await readDaemonLogTail(projectPath)
  if (tail.length > 0) {
    lines.push('')
    lines.push(`neat: the daemon's last words (${path.relative(projectPath, logPath)}):`)
    for (const line of tail) lines.push(`  ${line}`)
  } else {
    // Nothing readable — name the file anyway, so there is somewhere
    // to look. This is the minimum the issue asks for.
    lines.push(`neat: see ${logPath}`)
  }
  return lines
}

export async function runOrchestrator(opts: OrchestratorOptions): Promise<OrchestratorResult> {
  const result: OrchestratorResult = {
    exitCode: 0,
    steps: {
      discovery: { services: 0, languages: [] },
      extraction: { nodesAdded: 0, edgesAdded: 0 },
      gitignore: 'unchanged',
      apply: { instrumented: 0, alreadyInstrumented: 0, libOnly: 0, skipped: false },
      daemon: 'skipped',
    },
  }

  // ── Path validation ───────────────────────────────────────────────────
  const stat = await fs.stat(opts.scanPath).catch(() => null)
  if (!stat || !stat.isDirectory()) {
    console.error(`neat: ${opts.scanPath} is not a directory`)
    result.exitCode = 2
    return result
  }

  // ADR-273 §5 — the bare run builds and starts things on this machine. A project
  // bound to hosted is not this machine's to run: say so and stop before writing.
  try {
    assertLocalBinding(opts.scanPath)
  } catch (err) {
    if (!(err instanceof HostedBindingError)) throw err
    console.error(`neat: ${err.message}`)
    result.exitCode = 2
    return result
  }

  // ASCII banner up front — this is the one-command zero-to-graph path's
  // first impression (issue #483). Same artwork `neat init` prints, shared
  // through banner.ts so it's never duplicated. Skipped when the front door
  // has already put a header on this run (#1242).
  if (!opts.skipBanner) printBanner()
  console.log(`neat: ${opts.scanPath}`)
  console.log('')

  // ── Step 1: discovery, Step 2: extraction + snapshot ─────────────────
  // Shared with `neat sync` (ADR-074 §1) via extractAndPersist.
  let persisted: ExtractAndPersistResult
  try {
    persisted = await extractAndPersist({
      scanPath: opts.scanPath,
      project: opts.project,
      projectExplicit: opts.projectExplicit,
    })
  } catch (err) {
    if (!(err instanceof SnapshotWriteError)) throw err
    // The scan worked and the write didn't, which on a very large tree means
    // the snapshot outgrew what can be held as a single string. Say what was
    // scanned, how big it got, and the one thing that actually helps — a
    // narrower root — rather than printing the serializer's stack (#1254).
    console.error(`neat: extracted ${opts.scanPath}, but could not write the snapshot.`)
    console.error(`neat: the graph came to ${err.nodeCount} nodes and ${err.edgeCount} edges — too large to save.`)
    console.error(`neat: point neat at one project instead of a tree that holds many:`)
    console.error(`neat:   npx neat.is <path-to-one-project>`)
    console.error(`neat: cause: ${err.cause.message}`)
    result.exitCode = 1
    return result
  }
  const { graph, services, languages } = persisted
  result.steps.discovery = { services: services.length, languages }
  console.log(`discovered ${services.length} service(s) across ${languages.length} language(s)`)

  // No services means nothing to instrument and no graph worth spawning a
  // daemon for. Bail with a clear pointer instead of standing up an empty
  // daemon (issue #483) — most often the operator ran from outside their
  // project root.
  if (services.length === 0) {
    console.error(
      `neat: no services found in ${opts.scanPath} — run from inside your project root, or \`npx neat.is <path>\``,
    )
    result.exitCode = 2
    return result
  }

  // ── Confirmation prompt (default yes; --no-instrument or no-TTY skip)
  let runApply = !opts.noInstrument
  if (runApply && !opts.yes && process.stdout.isTTY && process.stdin.isTTY) {
    runApply = await promptYesNo('instrument your services?')
  }

  result.steps.extraction = {
    nodesAdded: persisted.nodesAdded,
    edgesAdded: persisted.edgesAdded,
  }

  const gi = await ensureNeatOutIgnored(opts.scanPath)
  result.steps.gitignore = gi.action
  if (gi.action !== 'unchanged') {
    console.log(`${gi.action} .gitignore (neat-out/)`)
  }

  // ADR-273 — give the project its identity, or keep the one it has, before it is
  // registered: .neat/project.json (committed) and a local .neat/binding.json.
  // A malformed identity file is reported, never overwritten.
  try {
    const id = await ensureProjectIdentity(opts.scanPath, { name: opts.project, rename: opts.projectExplicit })
    result.steps.identity = { projectId: id.identity.projectId, created: id.createdIdentity }
    console.log(identityReportLine(id))
  } catch (err) {
    if (!(err instanceof ProjectIdentityError)) throw err
    console.error(`neat: ${err.message}`)
    console.error('neat: fix or remove that file, then re-run; NEAT will not overwrite a project identity it cannot read.')
    result.exitCode = 1
    return result
  }

  let currentProjectName = opts.project
  try {
    const entry = await addProject({
      name: opts.project,
      path: opts.scanPath,
      languages,
      status: 'active',
    })
    currentProjectName = entry.name
  } catch (err) {
    if (!(err instanceof ProjectNameCollisionError)) throw err
    // Same path, same name → re-init. Different path → bail with a clear
    // message so the operator can pass --project <other-name>.
    // Non-interactive: there is nobody to ask, so this stays an error — but it has to
    // name a command that can actually be run. The old text said "pass --project" to
    // someone who may have reached this from a bare `neat` with no argv to add it to.
    console.error(`neat: ${err.message}`)
    console.error(`neat: run \`neat <path> --project <other-name>\` to register it under a different name,`)
    console.error(`neat: or \`neat uninstall ${opts.project}\` if the old registration is stale.`)
    result.exitCode = 1
    return result
  }

  // Registering this project leaves every other project as it was (ADR-231).
  // Each project has its own daemon on its own ports, so a second one starts
  // beside the first rather than in place of it.

  // ── Step 3: SDK install apply (default yes; --no-instrument skips) ───
  if (!runApply) {
    result.steps.apply.skipped = true
    console.log('skipped instrumentation (--no-instrument)')
  } else {
    const tally = await applyInstallersOver(services, opts.project, { sourceEdit: opts.sourceEdit, repoRoot: opts.scanPath })
    result.steps.apply = {
      ...tally,
      skipped: false,
      ...(!opts.sourceEdit && tally.instrumented > 0 ? { attached: true } : {}),
    }
    console.log(
      `instrumented ${tally.instrumented}, already ${tally.alreadyInstrumented}, lib-only ${tally.libOnly}` +
        (tally.startUnplaced > 0 ? `, start-unplaced ${tally.startUnplaced}` : '') +
        (tally.failed > 0 ? `, failed ${tally.failed}` : ''),
    )
    const failedInstalls = tally.packageManagerInstalls.filter((i) => i.exitCode !== 0)
    // #2420: a failed apply exits 1 too; the daemon still starts on the graph.
    if (failedInstalls.length > 0 || tally.failed > 0) {
      result.exitCode = 1
    }
  }

  // ── Step 4: daemon spawn + health poll (ADR-096 per-project daemon) ──
  const timeoutMs = opts.daemonReadyTimeoutMs ?? DEFAULT_DAEMON_READY_TIMEOUT_MS
  const outcome = await ensureProjectDaemon({
    project: currentProjectName,
    projectPath: opts.scanPath,
    timeoutMs,
    onProgress: (event) => console.log(`neat: ${daemonProgressLine(currentProjectName, event)}`),
  })
  switch (outcome.status) {
    case 'already-running':
      result.steps.daemon = 'already-running'
      break
    case 'spawned':
      result.steps.daemon = 'spawned'
      if (outcome.brokenProjects.length > 0) {
        console.warn(
          `neat: ${outcome.brokenProjects.length} project(s) reported broken: ${outcome.brokenProjects.join(', ')}`,
        )
      }
      break
    case 'no-ports':
      // The search window is saturated — surface the canonical REST port as the
      // representative collision so the operator gets the recovery hints.
      for (const line of formatPortCollisionMessage(NEAT_PORTS[0])) {
        console.error(line)
      }
      result.exitCode = 3
      return result
    case 'timed-out':
      result.steps.daemon = 'timed-out'
      for (const line of await describeDaemonTimeout(outcome, opts.scanPath, timeoutMs)) {
        console.error(line)
      }
      result.exitCode = 1
      return result
    case 'peer-timeout':
      console.error('neat: another `neat` is spawning this project but its daemon did not come up in time')
      result.exitCode = 1
      return result
    case 'spawn-failed':
      console.error(`neat: daemon spawn failed — ${outcome.message}`)
      result.exitCode = 1
      return result
  }

  // ── Step 5: summary + onboarding signpost ────────────────────────────
  // The daemon runs in the background writing to its own log; point the
  // operator at it and at the honest next step (run their own app/tests).
  const daemonRunning =
    result.steps.daemon === 'spawned' || result.steps.daemon === 'already-running'
  // Show the log path relative to the project root — the summary already
  // printed the project path up top, so `neat-out/daemon.log` reads cleanly
  // and matches what the operator sees on disk.
  const daemonLog = daemonRunning
    ? path.relative(opts.scanPath, daemonLogPath(opts.scanPath))
    : null
  printSummary(result, graph, daemonLog)

  return result
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** What the run found, in words: "found 1 service, 20 routes, 40 source files and 731 packages; no database yet". */
export function foundLine(byNode: ReadonlyMap<string, number>): string {
  const count = (t: string): number => byNode.get(t) ?? 0
  const parts = [
    plural(count(NodeType.ServiceNode), 'service', 'services'),
    ...(count(NodeType.RouteNode) > 0 ? [plural(count(NodeType.RouteNode), 'route', 'routes')] : []),
    plural(count(NodeType.FileNode), 'source file', 'source files'),
    ...(count(NodeType.DependencyNode) > 0 ? [plural(count(NodeType.DependencyNode), 'package', 'packages')] : []),
  ]
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]!
  const dbs = count(NodeType.DatabaseNode)
  return `found ${list}; ${dbs > 0 ? plural(dbs, 'database', 'databases') : 'no database yet'}`
}

/** The files this run changed in the project, by name, so nothing it wrote is a surprise later (#2271). */
export function changedInRepo(result: OrchestratorResult): string[] {
  const out: string[] = []
  const apply = result.steps.apply
  if (!apply.skipped && apply.instrumented > 0) out.push('package.json')
  for (const i of apply.packageManagerInstalls ?? []) {
    if (i.exitCode === 0) {
      out.push(`the lockfile (${i.pm} install)`)
      break
    }
  }
  if (apply.attached === true) out.push('.env.neat')
  if (result.steps.gitignore !== 'unchanged') out.push('.gitignore (neat-out/)')
  if (result.steps.identity?.created) out.push('.neat/project.json')
  return out
}

/**
 * A string as one shell word in single quotes, so a route template's `$id` or a backtick
 * is copied as written, never expanded: `it's` → `'it'\''s'`.
 */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * A first question about this project: a route that changes something (POST, PUT,
 * PATCH, DELETE) when there is one, else any route, else a service. Deterministic,
 * so the same project always shows the same example.
 */
export function exampleQuestion(nodes: readonly GraphNode[]): string {
  const routes = nodes
    .filter((n) => n.type === NodeType.RouteNode && !isPageRoute(n))
    .map((n) => n as GraphNode & { method?: string; pathTemplate?: string })
    .filter((n) => typeof n.method === 'string' && typeof n.pathTemplate === 'string' && n.pathTemplate !== '/')
    .sort((a, b) => a.id.localeCompare(b.id))
  // POST first: a first question about creating something reads better than one about deleting it.
  const rank = ['POST', 'PUT', 'PATCH', 'DELETE']
  const writes = routes.filter((r) => rank.includes(r.method!)).sort((a, b) => rank.indexOf(a.method!) - rank.indexOf(b.method!))
  const route = writes[0] ?? routes[0]
  if (route) return `what does ${route.method} ${route.pathTemplate} depend on?`
  const service = nodes.filter((n) => n.type === NodeType.ServiceNode).sort((a, b) => a.id.localeCompare(b.id))[0]
  if (service) return `what does ${(service as GraphNode & { name?: string }).name ?? service.id} depend on?`
  return 'what does this project depend on?'
}

export function printSummary(
  result: OrchestratorResult,
  graph: ReturnType<typeof getGraph>,
  daemonLog: string | null,
): void {
  const nodes: GraphNode[] = []
  graph.forEachNode((_id, attrs) => nodes.push(attrs))
  const byNode = new Map<string, number>()
  for (const n of nodes) byNode.set(n.type, (byNode.get(n.type) ?? 0) + 1)

  console.log('')
  console.log('=== summary ===')
  // What NEAT found, in words, then the graph's size; the per-type node and edge
  // counts were jargon on a first run (#2271).
  console.log(foundLine(byNode))
  // The shared breakdown (#2327). The daemon reads dependency code in the background
  // after this run, so that part is still to come here, and the summary says so.
  console.log(`graph: ${formatGraphSize(graphSize(graph, { dependencyCodeReading: true }))}; ${graph.size} edges`)
  const changed = changedInRepo(result)
  if (changed.length > 0) console.log(`changed in your repo: ${changed.join(', ')}`)
  console.log('')
  // The graph is the product, and the way to read it is from your coding agent
  // over MCP — or from this CLI. That is the primary next step, so it leads the
  // closing guidance: put the graph in front of the agent that will use it.
  const neat = commandPrefix()
  console.log('query the graph from your coding agent — NEAT runs as an MCP server, so')
  console.log('Claude Code, Cursor, and the rest read it directly:')
  console.log(`      ${neat} skill --apply    put NEAT in front of Claude Code`)
  console.log(`      (\`${neat} --help\` lists Cursor, Codex, Gemini, and the other clients)`)
  console.log('or ask it straight from this terminal:')
  // The example names something in this project, so the first question a user
  // copies answers about their code (#2271).
  console.log(`      ${neat} ask ${shellQuote(exampleQuestion(nodes))}`)
  // doctor is the preflight a user wants when something looks off (#2271).
  console.log(`if something looks off, \`${neat} doctor\` names what is missing (Node, project setup, daemon) and how to fix it`)

  // Local NEAT is CLI-first. The visual dashboard is the hosted experience, so
  // GUI-seekers get a single pointer there rather than a local web URL.
  console.log('')
  console.log(`want a visual dashboard? log in to hosted NEAT — \`${neat} login\``)

  // Be honest about the auth posture (issue #483). The bare first-touch path
  // pins the daemon to loopback with no token (see spawnDaemonDetached), so
  // there's nothing to log in with. When the operator has set NEAT_AUTH_TOKEN,
  // the daemon enforces it and the user needs it to reach the daemon — the CLI
  // and the MCP server both query it — and to route OTel, so we print the real
  // value rather than fabricating one the daemon wouldn't accept.
  const token = process.env.NEAT_AUTH_TOKEN
  console.log('')
  if (typeof token === 'string' && token.length > 0) {
    console.log(`auth token (needed to reach the daemon and route OTel): ${token}`)
  } else {
    console.log('running locally — no auth token needed')
  }

  // Onboarding signpost — the one-command flow returns here, so the last thing
  // the operator reads has to tell them the daemon is up (and where its log is)
  // and what to do next. The honest next step is to run their own app or test
  // suite: the graph fills its OBSERVED layer as their code executes, and
  // divergences surface where code and runtime disagree. Never suggest
  // synthetic traffic — the point is what their real system does.
  //
  // Issue #831 — but only when the dependency install actually completed. If a
  // `<pm> install` exited non-zero the OTel SDK never landed, so the manifests
  // are patched but instrumentation is inert: telling the operator to "run your
  // app, OBSERVED edges fill in" would be a lie, because nothing would fill in.
  // In that case we say so plainly and hand back the exact install command to
  // finish, and we withhold the clean next-step line until deps are in place.
  const failedInstalls = (result.steps.apply.packageManagerInstalls ?? []).filter(
    (i) => i.exitCode !== 0,
  )

  if (daemonLog !== null) {
    console.log('')
    console.log(`daemon running in the background (logs: ${daemonLog})`)
  }

  if (failedInstalls.length > 0) {
    if (daemonLog === null) console.log('')
    console.log(
      'instrumentation is wired into your manifests, but it is NOT yet active:',
    )
    console.log(
      'the dependency install did not complete, so the OTel SDK never landed and',
    )
    console.log('OBSERVED edges will stay empty until you finish the install. Fix it:')
    for (const i of failedInstalls) {
      console.log(`      run \`${i.pm} install\` in ${i.cwd}`)
    }
  } else if (daemonLog !== null && result.steps.apply.attached === true) {
    // ADR-232 — attachment edits no source, so a plain start command runs
    // uninstrumented. The next step has to name how to start with it.
    console.log('next: start your app with NEAT attached — OBSERVED edges fill in as it runs,')
    console.log('      and divergences surface where code and runtime disagree.')
    for (const line of startPathNextSteps(result.steps.apply.startPaths ?? [])) console.log(line)
    console.log('      Python: run your start command under `opentelemetry-instrument`.')
  } else if (daemonLog !== null) {
    console.log(
      'next: run your app or your test suite — OBSERVED edges fill in as it executes,',
    )
    console.log('      and divergences surface where code and runtime disagree.')
  }
}
