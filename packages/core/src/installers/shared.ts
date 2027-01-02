/**
 * Shared types for SDK installer modules (ADR-047).
 *
 * Each language has its own installer at `installers/<language>.ts` exporting
 * a `detect / plan / apply` triple. Plans are pure data — no fs side effects
 * during planning — so `init --dry-run` can render a patch without ever
 * touching the project. `apply` runs the codemod in place.
 *
 * Step 2 (this PR) ships the interface and an empty registry. Step 3 (Node
 * installer) and step 4 (Python installer) populate it.
 */

// Field names match ADR-047's documented patch shape exactly: `file`, `kind`,
// `name`, `version`. Patches will be reviewed by humans and matched in tests
// by name; renaming for clarity would have cost more than it bought.

export interface DependencyEdit {
  file: string
  kind: 'add' | 'remove' | 'upgrade'
  name: string
  version: string
  fromVersion?: string
}

export interface EntrypointEdit {
  file: string
  before: string
  after: string
  // ADR-322: the 1-based line this edit rewrites. A Dockerfile can carry the
  // same CMD line in two stages, so a start-path edit names its line; without
  // one the apply replaces the first line equal to `before`.
  line?: number
  // ADR-322: the edit puts the preload on the app's own start command (a
  // Procfile line, a Dockerfile CMD/ENTRYPOINT, a Makefile recipe), as opposed
  // to a source-edit injection. Start-path edits are printed when applied.
  startPath?: boolean
}

// ADR-322: something the Python installer found and left alone (a start
// command, a manifest, a services.json entry), with the reason. Listed in the
// patch and printed on apply; never guessed at. (Node's starts use
// `UnplacedStart` inside `StartPathPlan`.)
export interface PlanUnplaced {
  file: string
  line?: number
  start: string
  reason: string
}

// ADR-322: an edit that puts the preload on the command that launches the app
// process. `before` and `after` are what the patch shows; `jsonPath` and `line`
// say where apply splices, so the file keeps its own layout.
export interface StartPathEdit {
  // framework-hook: a new file (ADR-335), `before` is `(none)`; next-config:
  // `@neat.is/otel-node` added to next.config's serverExternalPackages.
  kind: 'package-script' | 'nx-runtime-args' | 'dockerfile-line' | 'procfile-line' | 'service-map' | 'framework-hook' | 'next-config' | 'hook-insert'
  file: string
  // Human locator: `scripts.start`, `targets.serve.options.runtimeArgs`, `CMD (line 23)`.
  where: string
  before: string
  after: string
  // package-script: the key path to the script; nx-runtime-args: to the target;
  // service-map: [<repo-relative service dir>] in the repo's `.neat/services.json`.
  jsonPath?: string[]
  // dockerfile-line, procfile-line: 1-based line number.
  line?: number
  // next-config: the package names the edit adds to serverExternalPackages, in order.
  packages?: string[]
}

export interface StartPathRef {
  file: string
  where: string
}

// A start NEAT could not put the preload on, with the reason (ADR-322).
export interface UnplacedStart extends StartPathRef {
  command: string
  reason: string
}

export interface StartPathPlan {
  edits: StartPathEdit[]
  // Starts that already carry the preload: no edit.
  carried: StartPathRef[]
  unplaced: UnplacedStart[]
}

export interface EnvEdit {
  // `null` denotes a recommendation only — the user will set the env var in
  // their orchestration layer, NEAT does not write a `.env` file.
  file: string | null
  key: string
  value: string
}

// Files the installer generates from scratch (ADR-069 §1). The generated
// `otel-init.{js,ts}` for the Node installer rides here, along with the
// per-package `.env.neat` (ADR-069 §4). Treated as additive writes — the
// apply phase skips any file already present (ADR-069 §6).
export interface GeneratedFile {
  file: string
  contents: string
  // When true, write only if the file does not already exist. The apply
  // phase logs an `already instrumented` / `already present` notice instead
  // of overwriting (ADR-069 §6).
  skipIfExists?: boolean
}

// #2420: one of NEAT's own packages the plan would have written, which its
// index answered it doesn't serve in the range. The plan then changes nothing.
export type PackageIndex = 'PyPI' | 'npm'
export interface UnservedPackage {
  file: string
  name: string
  range: string
  index: PackageIndex
  // Every version the index does serve.
  served: string[]
}

export interface InstallPlan {
  // Free-form language tag matching the service node's language: `'javascript'`,
  // `'python'`, …
  language: string
  // Service directory the plan targets. Absolute path.
  serviceDir: string
  dependencyEdits: DependencyEdit[]
  entrypointEdits: EntrypointEdit[]
  envEdits: EnvEdit[]
  // ADR-069 §1, §4 — generated files (otel-init, .env.neat). Optional so
  // installers that don't generate files (the Python installer at MVP) can
  // omit it.
  generatedFiles?: GeneratedFile[]
  // ADR-069 §2 — flagged when entry-point resolution found nothing.
  // The apply phase records this in the summary and skips all file writes
  // for the package.
  libOnly?: boolean
  // ADR-069 §2 — resolved entry-point path (absolute). Present when the
  // installer is going to inject the require/import. Absent for libOnly
  // packages and for the Python installer.
  entryFile?: string
  // ADR-073 §1 + ADR-074 §3 — when a framework owns its own boot, the
  // installer skips `pkg.main` injection and emits framework-native
  // instrumentation files instead. Five values today: Next.js from v0.3.8,
  // then Remix / SvelteKit / Nuxt / Astro from v0.3.9.
  framework?: 'next' | 'remix' | 'sveltekit' | 'nuxt' | 'astro'
  // v0.4.4 / issue #370 — when a JavaScript package isn't a Node service
  // (browser bundle, React Native), the installer records the runtime here
  // and writes nothing. Absent → vanilla Node default (the existing apply
  // path). Browser-side OTel support (`@opentelemetry/sdk-trace-web`) lands
  // in a future release.
  runtimeKind?: 'browser-bundle' | 'react-native' | 'bun' | 'deno' | 'cloudflare-workers' | 'electron'
  // ADR-290: a Go service attached at runtime by eBPF. The plan writes only its
  // `.env.neat`, and the orchestrator names the `neat attach go` command that attaches.
  attach?: 'go-ebpf'
  // The directories `neat attach go --service` takes, one per binary the module runs as.
  attachDirs?: string[]
  // ADR-322: the start-path edits, starts already carrying the preload, and
  // starts left unplaced. Absent for installers that don't write a start path.
  startPath?: StartPathPlan
  // Things the operator must hear about that the plan will not fix itself —
  // e.g. an existing `.env.neat` from before attachment, which the apply phase
  // never overwrites (#1964). Printed loudly by `neat init` and `neat <path>`.
  warnings?: string[]
  // ADR-322: start commands the installer found and left alone, each with why.
  unplaced?: PlanUnplaced[]
  // ADR-322: a `.neat/services.json` entry to add (service directory relative
  // to the project root, `.` for the root, mapped to the extracted service
  // name). Read by the preload when the start path carries no name.
  serviceNameEntry?: { file: string; key: string; name: string }
  // ADR-322: the project's own lock tool, run by the apply after the manifest
  // edit (`uv lock`, `poetry lock`) so an image that installs from the
  // lockfile gets the new packages. NEAT never writes the lockfile itself.
  lockCommand?: { cwd: string; argv: string[]; lockfile: string; tool: 'uv' | 'poetry' | 'pdm' }
  // #2373: by attachment, no start of this package carries the preload, so the
  // plan adds no dependency and writes no `.env.neat`; the packages listed are
  // what the NODE_OPTIONS fallback would need declared first. Apply counts the
  // package as `start-unplaced` and writes nothing.
  startUnplaced?: { packages: string[] }
  // #2420: NEAT packages the index doesn't serve in the planned range. Set only
  // on a plan that changes nothing; its apply is `failed`.
  unserved?: UnservedPackage[]
  // ADR-073 §1 — Next.js' `next.config.{js,ts,mjs}` may need the
  // `experimental.instrumentationHook: true` flag set when the major
  // version is < 15. The apply phase mutates the file in place when this
  // field is set. Absent → no config mutation planned.
  nextConfigEdit?: {
    file: string
    // Reason this edit is queued — surfaces in the dry-run patch and the
    // apply summary so the operator knows why their next.config moved.
    reason: string
  }
}

// ADR-069 §9 — apply outcome per service. The CLI surfaces these counts
// at the end of `neat init --apply`. v0.4.4 / issue #370 — two new buckets
// for non-Node JavaScript runtimes: `browser-bundle` (Vite, esbuild-shipped
// SPAs) and `react-native` (Expo / RN bare). The Node SDK can't run in
// either; both buckets skip every write and surface the package in the
// summary so the operator knows the frontend wasn't instrumented.
export type ApplyOutcome =
  | 'instrumented'
  | 'already-instrumented'
  | 'lib-only'
  | 'failed'
  | 'browser-bundle'
  | 'react-native'
  | 'bun'
  | 'deno'
  | 'cloudflare-workers'
  | 'electron'
  // ADR-290: a Go service ready for `neat attach go`; nothing in its source changed.
  | 'go-attach'
  // #2373: a Node package none of whose starts carries the preload; nothing written.
  | 'start-unplaced'

export interface ApplyResult {
  serviceDir: string
  outcome: ApplyOutcome
  // ADR-322: every package the lock step changed (package, old -> new, or
  // added), and the starts an apply left unwrapped after refusing a lock.
  lockChanges?: Array<{ name: string; from?: string; to?: string }>
  unplaced?: PlanUnplaced[]
  // Free-form reason string for `lib-only` / `failed` outcomes. Surfaced
  // in the CLI summary so the user knows why a package was skipped.
  reason?: string
  // Absolute paths the apply phase actually wrote to. Used by the contract
  // test that asserts the allowed-path-set restriction (ADR-069 §7).
  writtenFiles: string[]
  // Native dependency-install command the operator must run to resolve the
  // manifest edits this apply staged — `bundle install` (Ruby), `composer
  // install` (PHP), `go mod download` (Go). NEAT does not drive those
  // ecosystems' package managers, so it instructs rather than spawns; the
  // orchestrator surfaces this in the apply summary instead of running the JS
  // package manager. Unset for JavaScript, whose package manager the
  // orchestrator runs itself off a `package.json` edit (ADR-186).
  followUpInstall?: string
}

// Plan-time inputs the orchestrator threads through (v0.4.1 — refs #339).
// `project` is the registered project name — the routing key the daemon
// owns. When present the installer writes it as `OTEL_SERVICE_NAME` so the
// OTLP wire and the registry agree end-to-end. Absent → installers fall
// back to a package-local default for ad-hoc / test usage.
export interface PlanOptions {
  project?: string
  // ADR-232 — delivery mode. Default (false/undefined) is runtime attachment:
  // the installer adds a dependency + `NODE_OPTIONS`/env and edits no source.
  // `true` selects the legacy source-edit injection (generated otel-init +
  // entry-point require/import), reached only via an explicit `--source-edit`,
  // never automatically and never from the front-door run. Per-installer
  // branches on this flag land the behaviour; the flag is threaded here first.
  sourceEdit?: boolean
  // The name static extraction gives this service (its ServiceNode name). The
  // runtime service.name must equal it or the graph splits (#1707). Absent
  // (ad-hoc / test usage), installers fall back to the manifest's own name.
  serviceName?: string
  // Every discovered service's directory (absolute) and extracted name, so a
  // start that reaches another service's code (an Nx project) can name it.
  serviceNames?: Record<string, string>
  // ADR-322: the repository root, where `.neat/project.json` lives and the
  // shared `.neat/services.json` goes. The caller's scan path.
  repoRoot?: string
  // ADR-322: the ServiceNode static extraction minted for this directory: its
  // id name (the same as serviceName) and its directory relative to the
  // project root. The Python start path carries the name, and keys the shared
  // `.neat/services.json` entry on the directory.
  service?: { name: string; repoPath: string }
}

// Whether tracking is in for one service, read from its files (sdk-install.md,
// What counts as wired). `null` is can't tell; anything but wired says why.
export type Wiring = { wired: true } | { wired: false | null; reason: string }

export interface Installer {
  // Free-form module name. Used for the patch header and for diagnostics.
  name: string
  // Returns true if the installer thinks `serviceDir` is shaped like a project
  // it can instrument. Cheap; no fs writes.
  detect(serviceDir: string): boolean | Promise<boolean>
  // Builds an `InstallPlan` describing the edits the installer would make.
  // Pure data; no fs writes. An empty plan (every edits array empty) means
  // the SDK is already installed and there is nothing to do.
  plan(serviceDir: string, opts?: PlanOptions): InstallPlan | Promise<InstallPlan>
  // Whether the service is already wired, by the same readers `plan` uses, or
  // undefined when it has nothing to wire (a library). Reads files only: no
  // network, no process, no write.
  wiring(serviceDir: string): Promise<Wiring | undefined>
  // Apply a previously-produced plan. Mutates files in place. On failure,
  // produces `<serviceDir>/neat-rollback.patch` per ADR-047 #7. Returns a
  // structured outcome so the CLI can surface coverage (ADR-069 §9).
  apply(plan: InstallPlan): Promise<ApplyResult>
}

// Every warning across a run's plans, one blank line after them when any.
export function planWarnings(plans: readonly InstallPlan[]): string[] {
  const out = plans.flatMap((p) => p.warnings ?? [])
  return out.length > 0 ? [...out, ''] : out
}

// ADR-322: one line per start-path edit and per unplaced start, for the apply
// output. Empty when the plan touches no start path.
export function startPathReport(plan: InstallPlan): string[] {
  const out: string[] = []
  for (const e of plan.entrypointEdits) {
    if (!e.startPath) continue
    out.push(`start path: ${e.file}${e.line ? `:${e.line}` : ''}`)
    out.push(`  - ${e.before.trim()}`)
    // An inserted line (a Dockerfile ENV) rides on the line before it.
    for (const line of e.after.split('\n')) out.push(`  + ${line.trim()}`)
  }
  if (plan.lockCommand) {
    out.push(`lock: \`${plan.lockCommand.argv.join(' ')}\` in ${plan.lockCommand.cwd} (${plan.lockCommand.lockfile})`)
  }
  if (plan.serviceNameEntry) {
    const { file, key, name } = plan.serviceNameEntry
    out.push(`service name: ${file}: ${JSON.stringify(key)} -> ${JSON.stringify(name)}`)
  }
  for (const u of plan.unplaced ?? []) {
    out.push(`start path unplaced: ${u.file}${u.line ? `:${u.line}` : ''}: ${u.start} (${u.reason})`)
  }
  out.push(...startUnplacedLines(plan))
  return out
}

// ADR-322: the service a plan writes onto the start path. Spans join their
// ServiceNode by the name inside its id, which is `pkg.name`: for a service
// discovery qualified by its directory that is `web@web`, while `node.name` is
// the display form `web (web/)`. So the id's name is the one written.
export function planService(svc: {
  pkg?: { name?: string }
  node?: { name: string; repoPath?: string }
}): { name: string; repoPath: string } | undefined {
  const name = svc.pkg?.name || svc.node?.name
  return name ? { name, repoPath: svc.node?.repoPath ?? '' } : undefined
}

// ADR-322: what an apply did beyond the plan: each lock change, and each
// start it left unwrapped because it refused the lock.
export function applyReport(result: ApplyResult): string[] {
  const out: string[] = []
  for (const c of result.lockChanges ?? []) {
    if (c.from === undefined) out.push(`lock change: ${c.name} added ${c.to}`)
    else if (c.to === undefined) out.push(`lock change: ${c.name} ${c.from} removed`)
    else out.push(`lock change: ${c.name} ${c.from} -> ${c.to}`)
  }
  for (const u of result.unplaced ?? []) {
    out.push(`start path unplaced: ${u.file}${u.line ? `:${u.line}` : ''}: ${u.start} (${u.reason})`)
  }
  return out
}

// #2373: what a plan with no start carrying the preload says about the
// dependency it left out. Empty for any other plan.
export function startUnplacedLines(plan: InstallPlan): string[] {
  if (!plan.startUnplaced) return []
  if (plan.framework === 'next') {
    return [`not attached: ${plan.serviceDir}: NEAT wrote no Next.js hook (see the unplaced lines), so it added no dependency and changed no file.`]
  }
  const pkgs = plan.startUnplaced.packages
  return [
    `not attached: ${plan.serviceDir}: no start command carries the preload, so NEAT added no dependency to its package.json and wrote no .env.neat.`,
    ...(pkgs.length > 0
      ? [`  To use the NODE_OPTIONS fallback there, add ${pkgs.join(', ')} to its dependencies, install, then re-run \`neat init --apply\`.`]
      : []),
  ]
}

export function isEmptyPlan(plan: InstallPlan): boolean {
  return (
    plan.dependencyEdits.length === 0 &&
    plan.entrypointEdits.length === 0 &&
    plan.envEdits.length === 0 &&
    (plan.generatedFiles?.length ?? 0) === 0 &&
    (plan.unplaced?.length ?? 0) === 0 &&
    plan.serviceNameEntry === undefined &&
    plan.lockCommand === undefined &&
    plan.startUnplaced === undefined &&
    (plan.unserved?.length ?? 0) === 0 &&
    (plan.startPath?.edits.length ?? 0) === 0 &&
    plan.nextConfigEdit === undefined
  )
}
