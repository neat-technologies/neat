/**
 * Python SDK installer (ADR-047).
 *
 * `detect` matches on the canonical Python project markers — requirements.txt,
 * pyproject.toml, setup.py. `plan` produces dependency edits against the
 * primary manifest and entrypoint edits against a Procfile when one exists.
 *
 * MVP scope:
 *  - requirements.txt is the full-fidelity manifest (read / append).
 *  - pyproject.toml dependencies live inside a TOML `dependencies = [...]`
 *    block; we line-insert into that block when found, otherwise hold off
 *    on rewriting until a successor ADR addresses TOML editing properly.
 *  - Procfile lines starting with `python` get prefixed with
 *    `opentelemetry-instrument`.
 *
 * Attachment (the default) writes the start path instead (ADR-322,
 * python-start-path.ts): the Procfile, the final Dockerfile stage's
 * CMD/ENTRYPOINT and a trivial Makefile `run:` target get the
 * `opentelemetry-instrument` prefix, and a project with no requirements.txt
 * gets its pyproject.toml dependency list edited (python-pyproject.ts).
 *
 * Lockfiles (poetry.lock, Pipfile.lock) are never touched. After `--apply`,
 * init's summary tells the user to run `pip install -r requirements.txt`
 * (or `poetry lock && poetry install`) so they own the lockfile commit.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  ApplyResult,
  DependencyEdit,
  EntrypointEdit,
  EnvEdit,
  GeneratedFile,
  Installer,
  InstallPlan,
  PlanOptions,
  PlanUnplaced,
  Wiring,
} from './shared.js'
import {
  applyLineEdits,
  planDockerfileStartPath,
  planMakefileStartPath,
  planProcfileStartPath,
  WRAPPER,
  type PythonStarts,
} from './python-start-path.js'
import { addPyprojectDeps, normaliseName, pyprojectNames, pyprojectTarget } from './python-pyproject.js'
import { appPackages, diffLocks, lockDependencies, lockedPackages, refusedChanges, type LockChange } from './python-lock.js'
import { BOOTSTRAP_DEFAULTS, BOOTSTRAP_LIBRARIES, DRIVER_LIBRARIES, DRIVER_MODULES, ORM_COVERS } from './python-instrumentations.js'
import { scanPythonSources, type SourceScan } from './python-imports.js'
import { satisfies } from './python-version-spec.js'
import { withIndexCheck } from './index-check.js'
import { parse as parseToml } from 'smol-toml'
import {
  findPythonLock,
  lockfileHasPackage,
  PYTHON_LOCK_DISPLAY,
  PYTHON_SYNC_COMMAND,
  pythonLockInvocation,
  runCommand,
  type CommandRunner,
} from './package-manager.js'

// The process runner for lock tools; tests swap it for a fake.
let lockRunner: CommandRunner = runCommand
export function setPythonLockRunner(run: CommandRunner | undefined): void {
  lockRunner = run ?? runCommand
}

const SDK_PACKAGES = [
  { name: 'opentelemetry-distro', version: '>=0.49b0' },
  { name: 'opentelemetry-exporter-otlp', version: '>=1.28.0' },
] as const

// ADR-232 — attachment delivery adds the published neat-otel package (the
// call-site processor + its opentelemetry_post_instrument entry point), loaded
// with no source edit by running the app under `opentelemetry-instrument`. The
// source-edit path (--source-edit) instead inlines the processor as neat_otel.py.
// `>=0.1.0`: PyPI serves neat-otel 0.1.0 and nothing newer yet, because the
// 0.1.1 and 0.1.2 publishes failed. A range no index can satisfy left 0.13.7 to
// 0.13.10 projects with a requirements file that wouldn't install (sdk-install.md,
// "neat-otel's version"). This range still resolves to the newest published
// version on its own, once newer ones are on PyPI.
const NEAT_OTEL_PACKAGE = { name: 'neat-otel', version: '>=0.1.0' } as const
// What 0.13.7 to 0.13.10 wrote, which no index serves. A re-run rewrites exactly
// this, and nothing a person wrote by hand.
const UNSERVED_NEAT_OTEL_RANGE = '>=0.1.1'

// The three shapes those versions wrote the requirement in: a requirements.txt
// line, a PEP 621 `dependencies` string, and a Poetry table key.
const UNSERVED_PIN_PATTERNS: readonly RegExp[] = [
  /^(\s*neat[-_.]otel\s*)>=\s*0\.1\.1(\s*(?:#.*)?)$/gim,
  /(["']neat[-_.]otel\s*)>=\s*0\.1\.1(["'])/gi,
  /^(\s*neat[-_.]otel\s*=\s*["'])>=\s*0\.1\.1(["'])/gim,
]

/** The manifest text with an unserved `neat-otel>=0.1.1` rewritten to the served range, or null when it has none. */
export function repairNeatOtelPin(raw: string): string | null {
  let next = raw
  for (const re of UNSERVED_PIN_PATTERNS) next = next.replace(re, `$1${NEAT_OTEL_PACKAGE.version}$2`)
  return next === raw ? null : next
}

const OTEL_ENV: EnvEdit = {
  file: null,
  key: 'OTEL_EXPORTER_OTLP_ENDPOINT',
  value: 'http://localhost:4318',
}

const NEAT_OTEL_FILENAME = 'neat_otel.py'
const NEAT_OTEL_STAMP = 'neat-otel-init v1'
const NEAT_IMPORT_LINE = 'import neat_otel  # neat: call-site file attribution'

// The generated Python call-site span processor (ADR-151, file-awareness.md §4)
// — Python's analog of the Node processor in installers/templates.ts. It stamps
// the stable OpenTelemetry code attributes (`code.file.path` / `code.line.number`
// / `code.function.name`, semconv ≥1.33 — the names ingest reads, ADR-152) on
// CLIENT/PRODUCER/SERVER spans by walking the stack to the first application
// frame, so NEAT fuses a runtime span onto the source file that issued it.
// Verified against a live FastAPI + SQLAlchemy app: DB and HTTP-client spans
// resolve to the caller's file:line even across an `await`; a SERVER span is
// created before the handler runs, so it stays route/service-grained, honestly.
// Registration is import-time — under `opentelemetry-instrument` the SDK provider
// is configured before the app module imports, so `add_span_processor` lands on
// the real provider. If OpenTelemetry is absent the module degrades to a no-op
// rather than breaking the host app (the ADR-144 discipline).
export function neatOtelPy(): string {
  return `# ${NEAT_OTEL_STAMP}: generated by NEAT. Safe to re-generate; do not edit.
# Call-site file attribution (docs/contracts/file-awareness.md section 4). Stamps
# code.file.path / code.line.number / code.function.name on spans so NEAT fuses
# runtime spans onto your source files. Import it once at your entry point.
import os
import sys

try:
    from opentelemetry import trace as _neat_trace
    from opentelemetry.sdk.trace import SpanProcessor as _NeatSpanProcessor
    from opentelemetry.trace import SpanKind as _NeatSpanKind

    _NEAT_OTEL = True
except Exception:
    _NEAT_OTEL = False

if _NEAT_OTEL:
    _NEAT_SELF = os.path.abspath(__file__)
    _NEAT_PREFIXES = tuple(
        os.path.abspath(p) + os.sep
        for p in {sys.prefix, sys.base_prefix, sys.exec_prefix, sys.base_exec_prefix}
    )
    _NEAT_KINDS = {_NeatSpanKind.CLIENT, _NeatSpanKind.PRODUCER, _NeatSpanKind.SERVER}

    def _neat_is_user_frame(filename):
        if not filename:
            return False
        if filename.startswith("<") and filename.endswith(">"):
            return False
        abs_name = os.path.abspath(filename)
        if abs_name == _NEAT_SELF:
            return False
        parts = abs_name.split(os.sep)
        if "opentelemetry" in parts or "site-packages" in parts:
            return False
        for pref in _NEAT_PREFIXES:
            if abs_name.startswith(pref):
                return False
        return True

    class NeatCallSiteSpanProcessor(_NeatSpanProcessor):
        def on_start(self, span, parent_context=None):
            try:
                if span.kind not in _NEAT_KINDS:
                    return
                frame = sys._getframe(1)
                while frame is not None:
                    if _neat_is_user_frame(frame.f_code.co_filename):
                        span.set_attribute("code.file.path", os.path.abspath(frame.f_code.co_filename))
                        span.set_attribute("code.line.number", frame.f_lineno)
                        span.set_attribute("code.function.name", frame.f_code.co_name)
                        return
                    frame = frame.f_back
            except Exception:
                pass  # never break the host application

        def on_end(self, span):
            pass

        def shutdown(self):
            pass

        def force_flush(self, timeout_millis=30000):
            return True

    def _neat_register():
        try:
            provider = _neat_trace.get_tracer_provider()
            add = getattr(provider, "add_span_processor", None)
            if callable(add):
                add(NeatCallSiteSpanProcessor())
        except Exception:
            pass

    if os.environ.get("NEAT_CALLSITE_DISABLED", "") != "1":
        _neat_register()
`
}

async function writeFileAtomic(file: string, contents: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, contents, 'utf8')
  await fs.rename(tmp, file)
}

// Resolve the Python entry-point file to inject the neat_otel import into. Reads
// the Procfile run command (`uvicorn app:app`, `gunicorn app:app`, `python
// main.py`, `fastapi run app.py`) and resolves the module to a file; falls back
// to the conventional entry-point names.
async function resolvePyEntrypoint(serviceDir: string): Promise<string | null> {
  const procfile = path.join(serviceDir, 'Procfile')
  if (await exists(procfile)) {
    const raw = await fs.readFile(procfile, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^[a-zA-Z0-9_-]+:\s*(.+)$/)
      if (!m) continue
      const cmd = m[1]!
      const asgi = cmd.match(/\b(?:uvicorn|gunicorn|hypercorn|daphne)\s+([\w.]+):/)
      if (asgi) {
        const modPath = asgi[1]!.replace(/\./g, '/')
        const asFile = path.join(serviceDir, `${modPath}.py`)
        if (await exists(asFile)) return asFile
        const asPkg = path.join(serviceDir, modPath, '__init__.py')
        if (await exists(asPkg)) return asPkg
      }
      const runFile = cmd.match(/\b(?:python3?|fastapi\s+(?:run|dev))\s+([\w./-]+\.py)\b/)
      if (runFile) {
        const p = path.join(serviceDir, runFile[1]!)
        if (await exists(p)) return p
      }
    }
  }
  for (const name of ['main.py', 'app.py', 'asgi.py', 'wsgi.py', 'manage.py', 'server.py']) {
    const p = path.join(serviceDir, name)
    if (await exists(p)) return p
  }
  return null
}

// Insert `import neat_otel` at the top of an entry-point's source, after a
// shebang and any `from __future__` imports (which must stay first, or Python
// raises a SyntaxError). Idempotent: returns null when the import is already
// present. A leading module docstring is demoted, which is harmless.
export function injectNeatImport(source: string): string | null {
  if (/^\s*import\s+neat_otel\b/m.test(source)) return null
  const lines = source.split('\n')
  let insertAt = lines[0]?.startsWith('#!') ? 1 : 0
  for (let i = 0; i < Math.min(lines.length, 15); i++) {
    if (/^\s*from\s+__future__\s+import\b/.test(lines[i] ?? '')) insertAt = i + 1
  }
  lines.splice(insertAt, 0, NEAT_IMPORT_LINE)
  return lines.join('\n')
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

async function detect(serviceDir: string): Promise<boolean> {
  const markers = ['requirements.txt', 'pyproject.toml', 'setup.py']
  for (const m of markers) {
    if (await exists(path.join(serviceDir, m))) return true
  }
  return false
}

// Strip a requirements.txt line down to its lower-cased package name.
// `flask==3.0.0` → `flask`, `Flask>=2 ; python_version>"3.6"` → `flask`.
function reqPackageName(line: string): string {
  const stripped = line.split('#')[0]?.trim() ?? ''
  const head = stripped.split(/[\s;]/)[0] ?? ''
  return head.replace(/[<>=!~].*$/, '').toLowerCase()
}

async function planRequirementsTxtEdits(
  serviceDir: string,
  packages: readonly { name: string; version: string }[] = SDK_PACKAGES,
): Promise<{ manifest: string; missing: { name: string; version: string }[] } | null> {
  const file = path.join(serviceDir, 'requirements.txt')
  if (!(await exists(file))) return null
  const raw = await fs.readFile(file, 'utf8')
  const presentNames = new Set(
    raw
      .split(/\r?\n/)
      .map(reqPackageName)
      .filter((n) => n.length > 0),
  )
  const missing = packages.filter((p) => !presentNames.has(p.name.toLowerCase()))
  return { manifest: file, missing: [...missing] }
}

// Under source-edit the import carries non-`python` launchers, so only
// `python` lines are prefixed. Attachment writes the start path instead
// (python-start-path.ts).
const PY_LAUNCHER_PYTHON = /^python3?\b/

async function planProcfileEdits(serviceDir: string): Promise<EntrypointEdit[]> {
  const procfile = path.join(serviceDir, 'Procfile')
  if (!(await exists(procfile))) return []
  const raw = await fs.readFile(procfile, 'utf8')
  const launcher = PY_LAUNCHER_PYTHON
  const edits: EntrypointEdit[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0) continue
    // Procfile lines look like `<process>: <cmd>`. Prefix the cmd when it
    // starts with a recognised launcher and isn't already wrapped.
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/)
    if (!m) continue
    const cmd = m[2]!
    if (!launcher.test(cmd)) continue
    if (cmd.startsWith('opentelemetry-instrument ')) continue
    const after = `${m[1]}: opentelemetry-instrument ${cmd}`
    edits.push({ file: procfile, before: line, after })
  }
  return edits
}

const ATTACHMENT_PACKAGES = [NEAT_OTEL_PACKAGE, ...SDK_PACKAGES] as const

// `name==1.0` -> { name, version: '==1.0' }; a bare name has version ''.
function splitRequirement(spec: string): { name: string; version: string } {
  const m = spec.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(.*)$/)
  return m ? { name: m[1]!, version: m[2]!.replace(/\s+/g, '') } : { name: spec.trim(), version: '' }
}

// ADR-322: `opentelemetry-instrument` activates only the instrumentation
// packages that are installed, so the manifest has to carry one for each
// library the service uses. The table is `opentelemetry-bootstrap`'s, vendored
// (python-instrumentations.ts): each library the service declares or locks
// maps to its package, plus the packages bootstrap always installs. Sorted,
// deduplicated, and without those already declared or locked.
//
// `libraries` maps each library to its known versions (locked, or an exact pin;
// empty when unknown). Like bootstrap, a library whose every known version is
// outside the row's range is skipped, with a line in `skipped`.
export function instrumentationPackages(
  libraries: ReadonlySet<string> | ReadonlyMap<string, readonly string[]>,
  present: ReadonlySet<string>,
  skipped: string[] = [],
  // What the service's own code does with its drivers: the driver modules it
  // imports (`file:line`), and its first raw DBAPI connection use.
  scan: ReadonlyMap<string, string> | SourceScan = new Map(),
): { name: string; version: string }[] {
  const imports = scan instanceof Map ? scan : (scan as SourceScan).imports
  const raw = scan instanceof Map ? undefined : (scan as SourceScan).raw
  // Packages added with no known version to check the range against.
  const unchecked = new Map<string, string>()
  const known = (lib: string): readonly string[] | undefined =>
    libraries instanceof Map ? libraries.get(lib) : (libraries as ReadonlySet<string>).has(lib) ? [] : undefined
  const out = new Map<string, string>()
  const add = (spec: string) => {
    const { name, version } = splitRequirement(spec)
    if (!present.has(normaliseName(name)) && !out.has(name)) out.set(name, version)
  }
  for (const { library, instrumentation } of BOOTSTRAP_LIBRARIES) {
    const lib = splitRequirement(library)
    const versions = known(normaliseName(lib.name))
    if (versions === undefined) continue
    const range = library.trim().slice(lib.name.length).trim()
    const verdicts = versions.map((v) => satisfies(v, range))
    if (versions.length > 0 && range && verdicts.every((r) => r === false)) {
      const pkg = splitRequirement(instrumentation).name
      if (!present.has(normaliseName(pkg))) {
        skipped.push(`${lib.name} ${versions.join(', ')} is outside ${pkg}'s supported range ${range}`)
      }
      continue
    }
    const pkg = splitRequirement(instrumentation).name
    if (versions.length === 0 && range && !unchecked.has(pkg)) {
      unchecked.set(pkg, `${lib.name} version unknown: ${pkg} added without a check against its range ${range}`)
    }
    add(instrumentation)
  }
  for (const spec of BOOTSTRAP_DEFAULTS) add(spec)
  // An ORM instrumentation added (or already declared) covers its drivers',
  // unless the service's own code imports the driver.
  for (const [orm, drivers] of Object.entries(ORM_COVERS)) {
    if (!out.has(orm) && !present.has(normaliseName(orm))) continue
    // A raw DBAPI connection runs on whichever driver the service uses; with
    // none of the networked ones, that's sqlite3.
    const usesDriver = (d: string) => (DRIVER_LIBRARIES[d] ?? []).some((l) => known(normaliseName(l)) !== undefined)
    const anyNetworked = drivers.some((d) => (DRIVER_LIBRARIES[d] ?? []).length > 0 && usesDriver(d))
    for (const driver of drivers) {
      if (!out.has(driver)) continue
      const mod = DRIVER_MODULES[driver]
      const where = mod ? imports.get(mod) : undefined
      const rawHere = raw && ((DRIVER_LIBRARIES[driver] ?? []).length > 0 ? usesDriver(driver) : !anyNetworked)
      if (!where && rawHere) {
        skipped.push(`${driver} kept beside ${orm}: ${raw!.where} calls ${raw!.call}, which bypasses SQLAlchemy's events`)
      } else if (where) {
        skipped.push(
          `${driver} kept beside ${orm}: ${where} imports ${mod} directly, so those queries need the driver's spans (a query through SQLAlchemy is then traced twice)`,
        )
      } else {
        out.delete(driver)
        skipped.push(`${driver} left out: ${orm} already traces these queries, and the service's code doesn't import ${mod ?? driver}`)
      }
    }
  }
  for (const [pkg, note] of unchecked) if (out.has(pkg)) skipped.push(note)
  return [...out].map(([name, version]) => ({ name, version })).sort((a, b) => (a.name < b.name ? -1 : 1))
}

// Exact pins a manifest declares: `name==1.2` in a requirement line or a PEP 621
// list, and a plain version (or `==`) in a Poetry table.
function exactPins(raw: string, kind: 'requirements' | 'pyproject'): Map<string, string> {
  const out = new Map<string, string>()
  const fromRequirement = (line: string) => {
    const m = line.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*===?\s*([0-9][^\s;,#]*)\s*(?:[;#].*)?$/)
    if (m) out.set(normaliseName(m[1]!), m[2]!)
  }
  if (kind === 'requirements') {
    for (const line of raw.split(/\r?\n/)) fromRequirement(line)
    return out
  }
  let doc: Record<string, unknown>
  try {
    doc = parseToml(raw) as Record<string, unknown>
  } catch {
    return out
  }
  const project = doc.project as { dependencies?: unknown } | undefined
  if (Array.isArray(project?.dependencies)) {
    for (const d of project!.dependencies) if (typeof d === 'string') fromRequirement(d)
  }
  const poetry = ((doc.tool as Record<string, unknown> | undefined)?.poetry as { dependencies?: unknown } | undefined)?.dependencies
  if (poetry && typeof poetry === 'object') {
    for (const [name, value] of Object.entries(poetry as Record<string, unknown>)) {
      const v = typeof value === 'string' ? value : (value as { version?: unknown } | null)?.version
      if (typeof v !== 'string') continue
      const m = v.trim().match(/^(?:==)?\s*([0-9][0-9A-Za-z.]*)$/)
      if (m) out.set(normaliseName(name), m[1]!)
    }
  }
  return out
}

// Library -> known versions: the manifest's exact pins, then the lockfile's.
function librariesWithVersions(
  names: Iterable<string>,
  pins: ReadonlyMap<string, string>,
  locked: ReadonlyMap<string, ReadonlySet<string>> | null,
): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const n of names) {
    const lockedVersions = [...(locked?.get(n) ?? [])].filter(Boolean)
    const pin = pins.get(n)
    out.set(n, lockedVersions.length > 0 ? lockedVersions : pin ? [pin] : [])
  }
  return out
}

// ADR-322: `<project root>/.neat/services.json`, `{ "<service dir>": { "name": "<name>" } }`,
// shared with the other installers, which add their own fields.
const SERVICE_NAMES_FILE = 'services.json'

const NO_MANIFEST_REASON =
  'no requirements.txt or pyproject.toml dependency list NEAT can add opentelemetry-distro to, so `opentelemetry-instrument` would not be installed'

// The manifest attachment adds neat-otel and the OTel packages to:
// requirements.txt when there is one (as before), else pyproject.toml.
// `ready` means the manifest will carry them after the apply.
interface AttachmentDeps {
  // Libraries left without an instrumentation because their version is
  // outside its range; listed with the plan.
  skipped?: string[]
  edits: DependencyEdit[]
  unplaced: PlanUnplaced[]
  // The image or launcher will carry the packages after the apply.
  ready: boolean
  // Why the starts can't be wrapped yet, when not ready.
  blockReason?: string
  lock?: NonNullable<InstallPlan['lockCommand']>
}

const HASHED_REASON =
  'the requirements are installed with hashes, and an entry without a hash would fail the whole install; add neat-otel, opentelemetry-distro and opentelemetry-exporter-otlp where the file is compiled from (pip-compile --generate-hashes, uv pip compile --generate-hashes) and re-run neat'

// The rewrite of an unserved `neat-otel>=0.1.1` a past run left in `file`, as an upgrade edit.
function repairEdit(file: string, raw: string): DependencyEdit[] {
  if (repairNeatOtelPin(raw) === null) return []
  return [{ file, kind: 'upgrade', name: NEAT_OTEL_PACKAGE.name, version: NEAT_OTEL_PACKAGE.version, fromVersion: UNSERVED_NEAT_OTEL_RANGE }]
}

async function planAttachmentDependencies(serviceDir: string): Promise<AttachmentDeps> {
  const toEdits = (file: string, missing: readonly { name: string; version: string }[]): DependencyEdit[] =>
    missing.map((p) => ({ file, kind: 'add' as const, name: p.name, version: p.version }))
  const reqsFile = path.join(serviceDir, 'requirements.txt')
  const reqsRaw = (await exists(reqsFile)) ? await fs.readFile(reqsFile, 'utf8') : ''
  const declared = new Set(
    reqsRaw
      .split(/\r?\n/)
      .map(reqPackageName)
      .filter((n) => n.length > 0)
      .map(normaliseName),
  )
  const reqSkipped: string[] = []
  const reqs = await planRequirementsTxtEdits(serviceDir, [
    ...ATTACHMENT_PACKAGES,
    ...instrumentationPackages(
      librariesWithVersions(declared, exactPins(reqsRaw, 'requirements'), null),
      declared,
      reqSkipped,
      await scanPythonSources(serviceDir, Object.values(DRIVER_MODULES)),
    ),
  ])
  if (reqs) {
    // A hashed file, or one a Dockerfile installs with --require-hashes,
    // can't take an entry without a hash.
    const raw = await fs.readFile(reqs.manifest, 'utf8')
    let hashed = /--hash[=\s]/.test(raw)
    for (const file of await dockerfilesIn(serviceDir)) {
      if (/--require-hashes/.test(await fs.readFile(file, 'utf8'))) hashed = true
    }
    if (hashed && reqs.missing.length > 0) {
      return {
        edits: [],
        unplaced: [{ file: reqs.manifest, start: 'requirements', reason: HASHED_REASON }],
        ready: false,
        blockReason: `its dependencies install from the hashed ${path.basename(reqs.manifest)}, which doesn't have the OTel packages yet`,
      }
    }
    return { edits: [...repairEdit(reqs.manifest, raw), ...toEdits(reqs.manifest, reqs.missing)], unplaced: [], ready: true, skipped: reqSkipped }
  }
  // A requirements.txt with nothing missing may still carry the unserved range a past run wrote.
  if (reqsRaw && repairNeatOtelPin(reqsRaw) !== null) {
    return { edits: repairEdit(reqsFile, reqsRaw), unplaced: [], ready: true, skipped: reqSkipped }
  }
  const pyproject = path.join(serviceDir, 'pyproject.toml')
  if (await exists(pyproject)) {
    const raw = await fs.readFile(pyproject, 'utf8')
    const target = pyprojectTarget(raw)
    if ('reason' in target) {
      return { edits: [], unplaced: [{ file: pyproject, start: 'dependencies', reason: target.reason }], ready: false }
    }
    const present = pyprojectNames(raw)
    // The libraries the service uses: what it declares, and what its lockfile
    // resolved them to (sqlmodel brings sqlalchemy), as bootstrap would find
    // installed.
    // Only the app's side of the lock counts: the walk from its declared
    // dependencies never goes through NEAT's own packages, so a second run
    // over the new lock doesn't read grpcio or asgiref as the app's.
    const lockForLibs = await findPythonLock(serviceDir)
    const lockRaw = lockForLibs ? await fs.readFile(lockForLibs.lockfile, 'utf8').catch(() => '') : ''
    const locked = lockForLibs ? lockedPackages(lockRaw) : null
    const graph = lockForLibs ? lockDependencies(lockRaw) : null
    const lockedNames = new Set(locked ? [...locked.keys()] : [])
    // A name the graph reaches that isn't itself a locked package (a dependency
    // excluded by a marker, or behind an extra nobody asked for) won't be
    // installed, so it isn't a library the app uses.
    const reached = graph ? [...appPackages(graph, present)].filter((n) => lockedNames.has(n)) : []
    const libraries = new Set([...present, ...reached])
    const skipped: string[] = []
    const missing = [
      ...ATTACHMENT_PACKAGES.filter((p) => !present.has(normaliseName(p.name))),
      ...instrumentationPackages(
        librariesWithVersions(libraries, exactPins(raw, 'pyproject'), locked),
        new Set([...present, ...lockedNames]),
        skipped,
        await scanPythonSources(serviceDir, Object.values(DRIVER_MODULES)),
      ),
    ]
    const trial = addPyprojectDeps(raw, missing)
    if ('reason' in trial) {
      return { edits: [], unplaced: [{ file: pyproject, start: 'dependencies', reason: trial.reason }], ready: false }
    }
    const edits = [...repairEdit(pyproject, raw), ...toEdits(pyproject, missing)]
    // A locked project installs from its lockfile (`uv sync --frozen`,
    // `poetry install`), so the packages reach the image only after its own
    // lock tool runs. Without the tool, nothing is wrapped yet.
    const lock = await findPythonLock(serviceDir)
    if (lock && (missing.length > 0 || !(await lockfileHasPackage(lock.lockfile, NEAT_OTEL_PACKAGE.name)))) {
      const inv = await pythonLockInvocation(lock, lockRunner)
      if ('missing' in inv) {
        return {
          edits,
          unplaced: [],
          ready: false,
          blockReason: `its dependencies install from ${lock.lockfile}, which doesn't have the OTel packages yet: run \`${PYTHON_LOCK_DISPLAY[lock.tool]}\` in ${lock.dir} and re-run neat (${inv.missing})`,
          skipped,
        }
      }
      return { edits, unplaced: [], ready: true, skipped, lock: { cwd: lock.dir, argv: inv.argv, lockfile: lock.lockfile, tool: lock.tool } }
    }
    return { edits, unplaced: [], ready: true, skipped }
  }
  const setupPy = path.join(serviceDir, 'setup.py')
  if (await exists(setupPy)) {
    return {
      edits: [],
      unplaced: [
        {
          file: setupPy,
          start: 'install_requires',
          reason:
            'setup.py is Python code, which NEAT does not rewrite; add neat-otel, opentelemetry-distro and opentelemetry-exporter-otlp to install_requires by hand',
        },
      ],
      ready: false,
    }
  }
  return { edits: [], unplaced: [], ready: false }
}

// Dockerfiles in the service directory: `Dockerfile`, `Dockerfile.<x>`, `<x>.Dockerfile`.
async function dockerfilesIn(serviceDir: string): Promise<string[]> {
  const names = await fs.readdir(serviceDir).catch(() => [] as string[])
  return names
    .filter((n) => /^Dockerfile(\..+)?$/.test(n) || /\.Dockerfile$/.test(n))
    .sort()
    .map((n) => path.join(serviceDir, n))
}

// ADR-322: every start command the service declares, in a fixed order
// (Procfile, Dockerfiles by name, Makefile), so the same repo gives the same patch.
async function planStartPaths(
  serviceDir: string,
  serviceName?: string,
): Promise<PythonStarts> {
  const edits: EntrypointEdit[] = []
  const unplaced: PlanUnplaced[] = []
  let carried = 0
  const take = (r: PythonStarts) => {
    edits.push(...r.edits)
    unplaced.push(...r.unplaced)
    carried += r.carried
  }
  const procfile = path.join(serviceDir, 'Procfile')
  if (await exists(procfile)) take(planProcfileStartPath(procfile, await fs.readFile(procfile, 'utf8'), serviceName))
  for (const file of await dockerfilesIn(serviceDir)) {
    take(planDockerfileStartPath(file, await fs.readFile(file, 'utf8'), serviceName))
  }
  const makefile = path.join(serviceDir, 'Makefile')
  if (await exists(makefile)) take(planMakefileStartPath(makefile, await fs.readFile(makefile, 'utf8'), serviceName))
  return { edits, unplaced, carried }
}

// ADR-322: the `.neat/services.json` entry for this service, when the file
// lacks it. The project root is the service directory with its repo-relative
// path taken off. An existing key is never changed.
async function planServiceNameEntry(
  serviceDir: string,
  service: { name: string; repoPath: string },
): Promise<{ entry?: { file: string; key: string; name: string }; unplaced?: PlanUnplaced }> {
  const rel = service.repoPath.split(path.sep).filter((p) => p !== '' && p !== '.')
  const root = rel.length > 0 ? path.resolve(serviceDir, ...rel.map(() => '..')) : serviceDir
  const file = path.join(root, '.neat', SERVICE_NAMES_FILE)
  const key = rel.length > 0 ? rel.join('/') : '.'
  let current: unknown = {}
  try {
    current = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { unplaced: { file, start: key, reason: `${SERVICE_NAMES_FILE} is not valid JSON, and NEAT will not rewrite it` } }
    }
  }
  if (typeof current !== 'object' || current === null || Array.isArray(current)) {
    return { unplaced: { file, start: key, reason: `${SERVICE_NAMES_FILE} is not a JSON object, and NEAT will not rewrite it` } }
  }
  if (hasName((current as Record<string, unknown>)[key])) return {}
  return { entry: { file, key, name: service.name } }
}

// A directory's entry already names its service: `{ "name": "..." }`, or the
// bare string an earlier draft of the file used.
function hasName(entry: unknown): boolean {
  if (typeof entry === 'string') return entry.length > 0
  return typeof entry === 'object' && entry !== null && typeof (entry as { name?: unknown }).name === 'string'
}

// Sets `name` on the directory's entry (creating the file or the entry), keys
// sorted, every other field another installer wrote kept, a name never replaced.
function withServiceName(raw: string | undefined, key: string, name: string): string {
  const current = raw === undefined ? {} : (JSON.parse(raw) as Record<string, unknown>)
  if (hasName(current[key])) return raw!
  const prior = current[key]
  // `name` first, as the Node installer orders the shared entry, then every
  // field another installer wrote, as it was.
  const entry = typeof prior === 'object' && prior !== null && !Array.isArray(prior) ? { name, ...Object.fromEntries(Object.entries(prior as object).filter(([k]) => k !== 'name')) }
      : { name }
  const next: Record<string, unknown> = {}
  for (const k of [...new Set([...Object.keys(current), key])].sort()) next[k] = k === key ? entry : current[k]
  return `${JSON.stringify(next, null, 2)}\n`
}

// The command that resolves the staged manifest edit; NEAT does not run it (ADR-186).
async function followUpInstallFor(installPlan: InstallPlan): Promise<string | undefined> {
  const manifest = installPlan.dependencyEdits[0]?.file
  if (!manifest) return undefined
  if (installPlan.lockCommand) return PYTHON_SYNC_COMMAND[installPlan.lockCommand.tool]
  if (!manifest) return undefined
  if (path.basename(manifest) === 'requirements.txt') return 'pip install -r requirements.txt'
  return 'pip install -e .'
}

async function plan(serviceDir: string, opts?: PlanOptions): Promise<InstallPlan> {
  const empty: InstallPlan = {
    language: 'python',
    serviceDir,
    dependencyEdits: [],
    entrypointEdits: [],
    envEdits: [],
  }

  // ADR-232 — attachment is the default: add the published neat-otel package
  // (its post_instrument hook loads under opentelemetry-instrument), edit no
  // source, generate no neat_otel.py. Source-edit (--source-edit) inlines the
  // processor and injects the import instead. The `opentelemetry-instrument`
  // prefix on the start path is the attachment turn-on (ADR-322); the
  // source-edit path keeps the narrow python-only Procfile match (the import
  // carries the rest).
  if (!opts?.sourceEdit) {
    const deps = await planAttachmentDependencies(serviceDir)
    const serviceName = opts?.service?.name
    const starts = await planStartPaths(serviceDir, serviceName)
    const nameEntry = opts?.service ? await planServiceNameEntry(serviceDir, opts.service) : {}
    const unplaced: PlanUnplaced[] = [...deps.unplaced, ...starts.unplaced]
    // ADR-322: a start path is rewritten only when the manifest will carry
    // opentelemetry-distro (which installs `opentelemetry-instrument`); a
    // prefixed command the image can't find would stop the app from starting.
    let entrypointEdits: EntrypointEdit[] = starts.edits
    if (!deps.ready) {
      for (const e of entrypointEdits) {
        unplaced.push({ file: e.file, line: e.line, start: e.before.trim(), reason: deps.blockReason ?? NO_MANIFEST_REASON })
      }
      entrypointEdits = []
    }
    if (nameEntry.unplaced) unplaced.push(nameEntry.unplaced)
    const serviceNameEntry = deps.ready ? nameEntry.entry : undefined
    // Libraries whose version is outside their instrumentation's range.
    const warnings = deps.skipped ?? []
    if (deps.edits.length === 0 && entrypointEdits.length === 0 && unplaced.length === 0 && !serviceNameEntry && !deps.lock) {
      return warnings.length > 0 ? { ...empty, warnings } : empty
    }
    return {
      language: 'python',
      serviceDir,
      dependencyEdits: deps.edits,
      entrypointEdits,
      envEdits: [OTEL_ENV],
      ...(unplaced.length > 0 ? { unplaced } : {}),
      ...(serviceNameEntry ? { serviceNameEntry } : {}),
      ...(deps.lock ? { lockCommand: deps.lock } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  // ── Source-edit delivery (--source-edit) — the pre-ADR-232 path. ──
  const entrypointEdits = await planProcfileEdits(serviceDir)
  const dependencyEdits: DependencyEdit[] = []
  const reqs = await planRequirementsTxtEdits(serviceDir)
  if (reqs) {
    for (const sdk of reqs.missing) {
      dependencyEdits.push({
        file: reqs.manifest,
        kind: 'add',
        name: sdk.name,
        version: sdk.version,
      })
    }
  }
  // pyproject.toml / setup.py without requirements.txt: deferred to a
  // successor ADR. The patch will note it; apply is a no-op for those
  // manifests in the MVP.

  // The call-site processor gives Python file-grain OBSERVED (ADR-151): a
  // generated neat_otel.py plus an `import neat_otel` at the resolved entry
  // point. Only planned when an entry point resolves — a processor module the
  // app never imports would be dead weight, not instrumentation.
  const entryFile = await resolvePyEntrypoint(serviceDir)
  const generatedFiles: GeneratedFile[] = entryFile
    ? [{ file: path.join(serviceDir, NEAT_OTEL_FILENAME), contents: neatOtelPy() }]
    : []

  if (dependencyEdits.length === 0 && entrypointEdits.length === 0 && !entryFile) {
    return empty
  }
  return {
    language: 'python',
    serviceDir,
    dependencyEdits,
    entrypointEdits,
    envEdits: [OTEL_ENV],
    ...(generatedFiles.length > 0 ? { generatedFiles } : {}),
    ...(entryFile ? { entryFile } : {}),
  }
}

async function applyRequirementsTxt(
  manifest: string,
  edits: DependencyEdit[],
  original: string,
): Promise<void> {
  // Rewrite an unserved neat-otel range a past run wrote, then append missing
  // packages on their own lines. Preserve a trailing newline.
  const base = edits.some((e) => e.kind === 'upgrade') ? (repairNeatOtelPin(original) ?? original) : original
  const newlines = edits
    .filter((e) => e.kind === 'add')
    .map((e) => `${e.name}${e.version}`)
  const trailing = base.endsWith('\n') ? '' : '\n'
  const next = newlines.length > 0 ? `${base}${trailing}${newlines.join('\n')}\n` : base
  const tmp = `${manifest}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, next, 'utf8')
  await fs.rename(tmp, manifest)
}

async function apply(installPlan: InstallPlan): Promise<ApplyResult> {
  const { serviceDir, entryFile } = installPlan
  const generatedFiles = installPlan.generatedFiles ?? []
  const touched = new Set<string>()
  for (const e of installPlan.dependencyEdits) touched.add(e.file)
  for (const e of installPlan.entrypointEdits) touched.add(e.file)
  if (entryFile) touched.add(entryFile)
  const nameEntry = installPlan.serviceNameEntry
  const lock = installPlan.lockCommand
  let lockChanges: LockChange[] | undefined
  if (touched.size === 0 && generatedFiles.length === 0 && !nameEntry && !lock) {
    return { serviceDir, outcome: 'already-instrumented', writtenFiles: [] }
  }

  const originals = new Map<string, string>()
  for (const file of touched) {
    try {
      originals.set(file, await fs.readFile(file, 'utf8'))
    } catch {
      // Mutation will fail loudly below; rollback covers what did land.
    }
  }

  const writtenFiles: string[] = []
  const createdFiles: string[] = []
  try {
    // Generated files first (neat_otel.py). Idempotent: an identical file is
    // left untouched; a new one is tracked so rollback can delete it.
    for (const gf of generatedFiles) {
      const already = await exists(gf.file)
      if (already) {
        const cur = await fs.readFile(gf.file, 'utf8').catch(() => null)
        if (cur === gf.contents) continue
      }
      await writeFileAtomic(gf.file, gf.contents)
      writtenFiles.push(gf.file)
      if (!already) createdFiles.push(gf.file)
    }

    // Every start-path line is checked before anything is written or locked,
    // so a moved line can't leave a lockfile updated for nothing.
    for (const file of touched) {
      const edits = installPlan.entrypointEdits.filter((e) => e.file === file)
      if (edits.length > 0 && file !== entryFile) applyLineEdits(originals.get(file) ?? '', edits)
    }
    // Manifests first, then the lock tool, then the starts: a start is wrapped
    // only once the packages it needs will be installed.
    const isManifest = (f: string) => installPlan.dependencyEdits.some((e) => e.file === f)
    const ordered = [...touched].sort((a, b) => Number(isManifest(b)) - Number(isManifest(a)))
    let locked = !lock
    for (const file of ordered) {
      if (!locked && !isManifest(file)) {
        lockChanges = await runLock(lock!)
        locked = true
      }
      const raw = originals.get(file)
      if (raw === undefined) {
        throw new Error(`python installer: cannot read ${file} during apply`)
      }
      const base = path.basename(file)
      if (base === 'requirements.txt') {
        const edits = installPlan.dependencyEdits.filter((e) => e.file === file)
        if (edits.length > 0) {
          await applyRequirementsTxt(file, edits, raw)
          writtenFiles.push(file)
        }
      } else if (base === 'pyproject.toml' && installPlan.dependencyEdits.some((e) => e.file === file)) {
        const repaired = installPlan.dependencyEdits.some((e) => e.file === file && e.kind === 'upgrade') ? (repairNeatOtelPin(raw) ?? raw) : raw
        const added = addPyprojectDeps(
          repaired,
          installPlan.dependencyEdits.filter((e) => e.file === file && e.kind === 'add'),
        )
        if ('reason' in added) throw new Error(`python installer: ${file}: ${added.reason}`)
        if (added.text !== raw) {
          await writeFileAtomic(file, added.text)
          writtenFiles.push(file)
        }
      } else if (file !== entryFile) {
        // Procfile, Dockerfile, Makefile: each edit names its line (ADR-322).
        const edits = installPlan.entrypointEdits.filter((e) => e.file === file)
        if (edits.length > 0) {
          await writeFileAtomic(file, applyLineEdits(raw, edits))
          writtenFiles.push(file)
        }
      } else {
        // Inject `import neat_otel` so the call-site processor registers at
        // startup. Idempotent — a re-run leaves an already-injected entry alone.
        const injected = injectNeatImport(raw)
        if (injected !== null) {
          await writeFileAtomic(file, injected)
          writtenFiles.push(file)
        }
      }
      // pyproject.toml / setup.py: MVP no-op as planned above.
    }
    if (!locked) lockChanges = await runLock(lock!)
    // Last, so a failure above never leaves it behind: the service-name map.
    if (nameEntry) {
      let raw: string | undefined
      try {
        raw = await fs.readFile(nameEntry.file, 'utf8')
        originals.set(nameEntry.file, raw)
      } catch {
        raw = undefined
      }
      const next = withServiceName(raw, nameEntry.key, nameEntry.name)
      if (next !== raw) {
        await fs.mkdir(path.dirname(nameEntry.file), { recursive: true })
        await writeFileAtomic(nameEntry.file, next)
        writtenFiles.push(nameEntry.file)
        if (raw === undefined) createdFiles.push(nameEntry.file)
      }
    }
  } catch (err) {
    await rollback(installPlan, originals, createdFiles)
    if (err instanceof LockFailed) {
      // Every start stays as it was, listed with what to run by hand.
      const command = manualLockCommand(installPlan, lock!)
      const unplaced: PlanUnplaced[] = installPlan.entrypointEdits
        .filter((e) => e.startPath)
        .map((e) => ({
          file: e.file,
          ...(e.line ? { line: e.line } : {}),
          start: e.before.trim(),
          reason: `${err.refused.length > 0 ? `the lock was refused (${err.refused.join('; ')})` : 'the lock failed'}; run \`${command}\`, review the lockfile change, and re-run neat`,
        }))
      return { serviceDir, outcome: 'failed', reason: err.message, writtenFiles: [], ...(unplaced.length > 0 ? { unplaced } : {}) }
    }
    throw err
  }

  const outcome = writtenFiles.length > 0 || lock ? 'instrumented' : 'already-instrumented'
  const followUpInstall = outcome === 'instrumented' ? await followUpInstallFor(installPlan) : undefined
  return {
    serviceDir,
    outcome,
    writtenFiles,
    ...(followUpInstall ? { followUpInstall } : {}),
    ...(lockChanges ? { lockChanges } : {}),
  }
}

class LockFailed extends Error {
  constructor(
    message: string,
    readonly refused: string[] = [],
  ) {
    super(message)
  }
}

// Runs the project's lock tool, then checks its work: the lockfile is parsed
// before and after, and anything beyond added packages and a one-minor step
// for an OTel package is refused. A refused or failed lock puts the lockfile
// back byte for byte (the only lockfile bytes NEAT ever writes are the ones
// that were there before) and stops the apply before any start is wrapped.
async function runLock(lock: NonNullable<InstallPlan['lockCommand']>): Promise<LockChange[]> {
  const before = await fs.readFile(lock.lockfile)
  const restore = () => fs.writeFile(lock.lockfile, before)
  const r = await lockRunner(lock.argv, lock.cwd)
  if (r.exitCode !== 0) {
    await restore()
    const detail = r.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')
    throw new LockFailed(
      `\`${lock.argv.join(' ')}\` failed in ${lock.cwd} (exit ${r.exitCode})${detail ? `: ${detail}` : ''}; nothing was changed`,
    )
  }
  const after = await fs.readFile(lock.lockfile)
  const oldPkgs = lockedPackages(before.toString('utf8'))
  const newPkgs = lockedPackages(after.toString('utf8'))
  if (!oldPkgs || !newPkgs) {
    await restore()
    throw new LockFailed(`${lock.lockfile} could not be parsed to check the lock, so it was put back; nothing was changed`)
  }
  const changes = diffLocks(oldPkgs, newPkgs)
  const refused = refusedChanges(changes)
  if (refused.length > 0) {
    await restore()
    throw new LockFailed(
      `\`${lock.argv.join(' ')}\` changed packages NEAT may not change (${refused.join('; ')}), so the lockfile and manifest were put back`,
      refused,
    )
  }
  return changes
}

// The command a person runs instead, when NEAT refused the lock.
function manualLockCommand(installPlan: InstallPlan, lock: NonNullable<InstallPlan['lockCommand']>): string {
  const pkgs = (installPlan.dependencyEdits.length > 0 ? installPlan.dependencyEdits : [...ATTACHMENT_PACKAGES]).map(
    (p) => `'${p.name}${p.version}'`,
  )
  const tool = lock.tool === 'poetry' ? 'poetry add' : 'uv add'
  return `cd ${installPlan.serviceDir} && ${tool} ${pkgs.join(' ')}`
}

async function rollback(
  installPlan: InstallPlan,
  originals: Map<string, string>,
  createdFiles: string[] = [],
): Promise<void> {
  const restored: string[] = []
  for (const [file, raw] of originals.entries()) {
    try {
      await fs.writeFile(file, raw, 'utf8')
      restored.push(file)
    } catch {
      // Best-effort.
    }
  }
  const removed: string[] = []
  for (const file of createdFiles) {
    try {
      await fs.rm(file, { force: true })
      removed.push(file)
    } catch {
      // Best-effort.
    }
  }
  const lines = [
    '# neat-rollback.patch',
    '',
    `# Generated after a partial apply failure in the ${installPlan.language} installer.`,
    '# Files listed below were restored to their pre-apply contents.',
    '',
    ...restored.map((f) => `restored: ${f}`),
    ...removed.map((f) => `removed: ${f}`),
    '',
  ]
  const rollbackPath = path.join(installPlan.serviceDir, 'neat-rollback.patch')
  await fs.writeFile(rollbackPath, lines.join('\n'), 'utf8')
}

// neat-otel in the manifest the installer writes it to, or in setup.py.
async function declaresNeatOtel(serviceDir: string): Promise<boolean> {
  const read = (name: string) => fs.readFile(path.join(serviceDir, name), 'utf8').catch(() => '')
  const requirements = (await read('requirements.txt')).split(/\r?\n/).map((l) => normaliseName(reqPackageName(l)))
  if (requirements.includes(NEAT_OTEL_PACKAGE.name)) return true
  if (pyprojectNames(await read('pyproject.toml')).has(NEAT_OTEL_PACKAGE.name)) return true
  return new RegExp(`['"]${NEAT_OTEL_PACKAGE.name}\\b`).test(await read('setup.py'))
}

async function wiring(serviceDir: string): Promise<Wiring | undefined> {
  const entry = await resolvePyEntrypoint(serviceDir)
  if (
    entry &&
    (await exists(path.join(serviceDir, NEAT_OTEL_FILENAME))) &&
    (await fs.readFile(entry, 'utf8')).includes(NEAT_IMPORT_LINE)
  ) {
    return { wired: true }
  }
  const declared = await declaresNeatOtel(serviceDir)
  // With no service name, an edit is only ever the wrapper.
  const { edits, unplaced, carried } = await planStartPaths(serviceDir)
  const at = (r: { file: string; line?: number }): string => `${path.relative(serviceDir, r.file)}${r.line ? `:${r.line}` : ''}`
  if (edits[0]) return { wired: false, reason: `${at(edits[0])} doesn't start under ${WRAPPER}` }
  if (unplaced[0]) return { wired: null, reason: `${at(unplaced[0])}: ${unplaced[0].reason}` }
  if (carried === 0) return declared ? { wired: null, reason: `${NEAT_OTEL_PACKAGE.name} is declared, and NEAT found no start command` } : undefined
  return declared ? { wired: true } : { wired: null, reason: `it starts under ${WRAPPER}, and ${NEAT_OTEL_PACKAGE.name} isn't declared` }
}

// #2420: the plan checks that PyPI serves the neat-otel it writes.
export const pythonInstaller: Installer = withIndexCheck({
  name: 'python',
  detect,
  plan,
  wiring,
  apply,
})
