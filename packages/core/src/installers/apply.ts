/**
 * The SDK-install apply over a discovered service list (ADR-047, ADR-232,
 * ADR-186): plan each service with its installer, apply it, then run the
 * JavaScript package manager once per lockfile root and name the native
 * install for the other ecosystems.
 *
 * The orchestrator (`neat <path>`) and `neat sync` call it, and so do the MCP
 * attach tools through `installers/attach.ts` (ADR-305). It lives in the
 * tooling layer so a surface can import it without importing an entry point.
 */

import path from 'node:path'
import type { DiscoveredService } from '../extract/shared.js'
import {
  applyReport,
  isEmptyPlan,
  pickInstaller,
  planService,
  planWarnings,
  runtimeServiceName,
  startPathReport,
} from './index.js'
import type { InstallPlan, PlanOptions } from './shared.js'
import { appFrameworkDependencies, uninstrumentedLibraries } from './javascript.js'
import { goAttachMessage } from './go.js'
import { goStartPathReport } from './go-start-path.js'
import { startPathEditLine, type ServiceStartPath } from './node-start-path.js'
import { printPythonEndpointNotes } from './python-otel-note.js'
import {
  detectPackageManager,
  installFollowUpLines,
  runPackageManagerInstall,
  type PackageManager,
  type PackageManagerCommand,
  type PackageManagerInvocation,
} from './package-manager.js'

export interface ApplyLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

// Resolved at call time, so a test that spies on console sees the calls.
const consoleLogger: ApplyLogger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
}

// SDK-install apply over a discovered service list. Returns the same shape
// the orchestrator's result.steps.apply uses so callers (orchestrator + sync)
// share the rollup logic. v0.4.1 / refs #339: `project` is threaded through
// to the installer so the per-package `.env.neat` carries
// `OTEL_SERVICE_NAME=<project>`, matching the daemon's routing key.
export interface ApplyInstallersTally {
  instrumented: number
  alreadyInstrumented: number
  libOnly: number
  browserBundle: number
  reactNative: number
  // Issues #389 #390: BYO-OTel out-of-scope runtime counters.
  bun: number
  deno: number
  cloudflareWorkers: number
  electron: number
  // ADR-290: Go services ready for `neat attach go`.
  goAttach: number
  // #2373: Node packages left untouched because no start carries the preload.
  startUnplaced: number
  // Issue #381: package-manager invocations the orchestrator ran after
  // apply() mutated package.json. One entry per distinct lockfile-owning
  // directory (monorepos share a single install run regardless of how
  // many sub-packages got instrumented). Empty when nothing was added to
  // any package.json.
  packageManagerInstalls: PackageManagerInvocation[]
  // ADR-186: native dependency-install commands the operator must run for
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
  // ADR-232: pass through to each installer's plan; `true` selects source-edit
  // injection, default is attachment.
  sourceEdit?: boolean
  // ADR-322: the repository root (the registered project path), where the
  // shared `.neat/services.json` goes.
  repoRoot?: string
  // Where the run's messages go; the console when absent. The MCP attach tools
  // collect them, because stdout carries the protocol there (ADR-305).
  log?: ApplyLogger
  // How a plan's own warnings read. The CLI colours them; plain when absent.
  formatWarning?: (message: string) => string
  // The local daemon's OTLP port, for the Python endpoint note. Read once the
  // applies are done, and only by a caller that can read the daemon's record.
  otlpPort?: () => Promise<number | undefined>
}

/**
 * The options each service's installer plans with. The apply below and the
 * attach's dry-run (installers/attach.ts) both plan through this, so what a
 * dry-run shows is what the apply writes.
 */
export function planOptionsOver(
  services: readonly DiscoveredService[],
  project: string,
  options: Pick<ApplyInstallersOptions, 'sourceEdit' | 'repoRoot'> = {},
): (svc: DiscoveredService) => PlanOptions {
  const serviceNames = Object.fromEntries(services.map((s) => [s.dir, runtimeServiceName(s)]))
  return (svc) => ({
    project,
    sourceEdit: options.sourceEdit,
    serviceName: runtimeServiceName(svc),
    serviceNames,
    repoRoot: options.repoRoot,
    service: planService(svc),
  })
}

export async function applyInstallersOver(
  services: DiscoveredService[],
  project: string,
  options: ApplyInstallersOptions = {},
): Promise<ApplyInstallersTally> {
  const log = options.log ?? consoleLogger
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
  // ADR-186: native install commands to surface for non-JS services, keyed by
  // service dir so a re-detected service doesn't print twice.
  const dependencyInstructions = new Map<string, string>()
  const startPaths: ServiceStartPath[] = []
  // Python services instrumented through neat-otel, for the endpoint note (sdk-install.md, "neat-otel's version").
  const pythonAttached: Array<{ dir: string; name: string }> = []
  const planOptions = planOptionsOver(services, project, options)
  for (const svc of services) {
    const installer = await pickInstaller(svc.dir)
    if (!installer) continue
    const plan: InstallPlan = await installer.plan(svc.dir, planOptions(svc))
    // An older .env.neat the plan won't overwrite (#1964): say so loudly.
    for (const w of planWarnings([plan])) log.warn(options.formatWarning ? options.formatWarning(w) : w)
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
    for (const line of startPathReport(plan)) log.info(line)
    for (const line of applyReport(outcome)) log.info(line)
    // Go's start path (otelc) reports its own edits; only for a Go plan.
    if (plan.language === 'go') {
      for (const line of goStartPathReport(plan.entrypointEdits, outcome.writtenFiles)) log.info(line)
    }
    if (outcome.outcome === 'failed') {
      failed++
      log.error(`neat: ${svc.dir}: ${outcome.reason ?? 'apply failed'}`)
    }
    if (outcome.outcome === 'instrumented') {
      instrumented++
      for (const e of plan.startPath?.edits ?? []) log.info(startPathEditLine(e))
      // Schedule an install whenever apply() actually added deps. The
      // generated otel-init file lives under the service dir but the
      // packages the user must resolve at runtime (`@opentelemetry/sdk-node`,
      // `@prisma/instrumentation`) live in package.json: without the
      // install, the next `npm run dev` throws `Cannot find module ...`
      // before any of NEAT's code even loads.
      if (plan.dependencyEdits.length > 0) {
        // Language-aware dispatch (ADR-186). Only a package.json edit gets the
        // JS package manager. A Gemfile / composer.json / go.mod edit belongs to
        // an ecosystem NEAT doesn't drive: running npm there would install the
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
      // Issue #545 / #570: a lib-only package that carries a web-framework or
      // background-worker dependency is almost certainly a runnable app whose
      // entry the installer couldn't find, not a true library. Left in the
      // `lib-only N` tally it's silent; the runtime layer never engages and the
      // user has no idea why. Name the dependency we found and the recovery path
      // loudly. A genuine library with no app signal stays quiet: there's
      // nothing for its runtime layer to engage.
      const appDeps = svc.pkg ? appFrameworkDependencies(svc.pkg) : []
      if (appDeps.length > 0) {
        const svcName = path.basename(svc.dir)
        const list = appDeps.join(', ')
        log.warn(
          `neat: runtime layer won't engage for ${svcName}: no entry point found.\n` +
            `  ${svc.dir} depends on ${list}: a runnable app: but neat couldn't resolve an entry to instrument.\n` +
            `  Add a "start" script to package.json, or point neat at the entry file directly.`,
        )
      }
    }
    else if (outcome.outcome === 'browser-bundle') {
      browserBundle++
      log.info(`skipping ${svc.dir}: browser bundle; browser-OTel support lands in a future release.`)
    } else if (outcome.outcome === 'react-native') {
      reactNative++
      const svcName = path.basename(svc.dir)
      log.info(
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
      log.info(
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
      log.info(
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
      log.info(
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
      log.info(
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
        log.info(goAttachMessage(svc.dir, plan.attachDirs ?? [svc.dir]))
      }
    }

    // Issue #546: a service can be fully instrumented and still produce an
    // empty OBSERVED layer when it leans on a library the default
    // auto-instrumentation set doesn't cover (sqlite3 is the motivating case:
    // an in-process driver whose calls never cross an instrumented wire). The
    // differentiator goes silently empty. Name the libraries and point at the
    // extend path so the user knows why and what to do. Skip the lib-only and
    // out-of-scope buckets: there's no OBSERVED layer for them to be missing
    // from yet.
    if (svc.pkg && (outcome.outcome === 'instrumented' || outcome.outcome === 'already-instrumented')) {
      const gaps = uninstrumentedLibraries(svc.pkg)
      if (gaps.length > 0) {
        const svcName = path.basename(svc.dir)
        const list = gaps.join(', ')
        const subject = gaps.length === 1 ? 'this library' : 'these libraries'
        const aux = gaps.length === 1 ? "isn't" : "aren't"
        log.warn(
          `neat: calls to ${list} won't be observed by default in ${svcName}.\n` +
            `  ${subject} ${aux} in the default instrumentation set, so they produce no OBSERVED edges.\n` +
            `  Run \`neat list-uninstrumented\` to review them, then \`neat extend\` to capture them.`,
        )
      }
    }
  }

  // Run each distinct install command serially. Parallelism would race the
  // lockfile in the rare monorepo-of-monorepos case and most package
  // managers serialise themselves internally anyway: the time saving is
  // tiny next to the operator-trust cost of a corrupted lockfile.
  const packageManagerInstalls: PackageManagerInvocation[] = []
  for (const cmd of installPlans.values()) {
    log.info(`running \`${cmd.pm} ${cmd.args.join(' ')}\` in ${cmd.cwd}`)
    const result = await runInstall(cmd)
    packageManagerInstalls.push(result)
    if (result.exitCode !== 0) {
      log.error(
        `neat: ${cmd.pm} install failed in ${cmd.cwd} (exit ${result.exitCode}); run it manually to surface the error.`,
      )
      if (result.stderr.length > 0) {
        for (const line of result.stderr.split(/\r?\n/).slice(0, 20)) {
          log.error(`  ${line}`)
        }
      }
      for (const line of installFollowUpLines(cmd, { ok: false })) log.error(line)
    } else {
      for (const line of installFollowUpLines(cmd, { ok: true })) log.info(line)
    }
  }

  // Surface the native install command for each non-JS service. NEAT stages the
  // manifest edit but does not run bundler / composer / the Go toolchain: it
  // can't guarantee they're on PATH, and running the wrong package manager is
  // worse than instructing the operator (ADR-186).
  for (const [dir, command] of dependencyInstructions) {
    log.info(
      `neat: dependencies staged in ${dir}; run \`${command}\` to install them: NEAT does not run it for you.`,
    )
  }

  const otlpPort = await options.otlpPort?.()
  await printPythonEndpointNotes(pythonAttached, { project, ...(otlpPort !== undefined ? { otlpPort } : {}) }, (line) => log.info(line))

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
