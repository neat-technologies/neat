import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parseYaml, readingFile } from '../safe-parse.js'
import type { ServiceNode } from '@neat.is/types'

export interface PackageJson {
  name: string
  version?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  engines?: { node?: string }
}

export interface DiscoveredService {
  pkg: PackageJson
  dir: string
  node: ServiceNode
  // ADR-200 — nearest-service-wins file ownership. Absolute directories of OTHER
  // discovered services nested strictly under `dir`. A source file belongs to the
  // deepest discovered service that contains it, so an ancestor's file walk skips
  // these subtrees rather than re-minting a nested service's symbols/routes/ORM
  // nodes under itself. Populated by `discoverServices` for every service (empty
  // when nothing is nested — a single-service or leaf service walks its whole
  // tree exactly as before). ADR-255 also lists individual files here: a Go binary
  // that shares its module root with its siblings excludes the files it doesn't own,
  // so every walker skips an entry whether it names a directory or a file.
  excludeDirs?: string[]
  // #1557: the manifest declared no name, so `node.name` is the directory basename.
  // A service that declares its name wins that name over a fallback one.
  nameFromDir?: boolean
}

// C++ (ADR-202) contributes only the unambiguous extensions — `.cpp`/`.cc`/`.cxx`/
// `.c++` impl, `.hpp`/`.hh`/`.hxx`/`.h++` C++-only headers. `.h`/`.c` are omitted:
// shared with C, they'd pull pure-C source into the C++ symbol walker (see
// SYMBOL_GRAMMAR_BY_EXT in symbols.ts).
export const SERVICE_FILE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.go', '.rb', '.php', '.cs', '.java', '.kt', '.rs', '.cpp', '.cc', '.cxx', '.c++', '.hpp', '.hh', '.hxx', '.h++'])
export const CONFIG_FILE_EXTENSIONS = new Set(['.yaml', '.yml'])

// A curated allowlist of JSON build/app-config files that get a ConfigNode by
// exact basename (ADR-185). `.json` is deliberately NOT recognized wholesale —
// that would pull in `tsconfig.json`, `package-lock.json`, and every JSON
// fixture as "config" and churn every project's graph. These three name real
// build configuration a failure can point at: Expo's `app.json` / `app.config.json`
// and EAS's `eas.json`. Like every ConfigNode they record file existence only,
// never contents (ADR-016, CLAUDE.md § Don't do). `package.json` is intentionally
// absent — it already materializes as a ServiceNode, so recognizing it here too
// would twin that and churn every repo; a dependency-phase EAS incident anchors
// to the ServiceNode instead (ADR-185).
export const JSON_CONFIG_FILENAMES = new Set(['app.json', 'app.config.json', 'eas.json'])
export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.turbo',
  'dist',
  'build',
  '.next',
  // `_next` is the *emitted* half of the pair above — `next build`'s output as
  // it is served or exported. `.next` was listed and `_next` wasn't, so an
  // exported bundle walked in as first-party source: minified chunks, one file
  // per line, hundreds of KB each (#1254).
  '_next',
  // Agent scratch space. `.claude/worktrees/` holds a full checkout per agent
  // session, so walking it re-extracts the whole repo once per worktree — and
  // pulls in whatever build output those checkouts happen to carry. It is
  // gitignored in practice, but the file walk doesn't read .gitignore, so the
  // name has to be listed here.
  '.claude',
  // Python virtualenv shapes (issue #344). Walking into a venv pulls in the
  // entire CPython stdlib + every installed package as if it were first-party
  // service code — 20k+ files, none of which the user wrote. The shape names
  // cover the three common venv tools (`venv` / `python -m venv`,
  // `virtualenv`) and the tox + PEP 582 conventions.
  '.venv',
  'venv',
  '__pypackages__',
  '.tox',
  // `site-packages` shows up nested inside venvs that don't carry one of the
  // outer names (system Python on macOS, in-place pyenv layouts). Listing it
  // here means we stop the walk at the boundary even when the wrapper dir
  // wasn't recognisable.
  'site-packages',
  // Checked-in third-party code: Go's `vendor/` (golang/dep and `go mod vendor`),
  // PHP Composer's `vendor/`, Ruby's `vendor/bundle`. Never first-party, never a
  // service (ADR-256): a Dockerfile under `vendor/golang.org/x/net/http2/` minted
  // a phantom `http2` service.
  'vendor',
])

// Marker file `python -m venv` and `virtualenv` both drop at the venv root.
// Used by the walkers to recognise venvs whose top-level directory doesn't
// happen to match one of the canonical `IGNORED_DIRS` names (issue #344).
// Cached per process to keep the recursion hot path off the fs after the
// first walk; venv contents don't change inside one extract pass.
const PYVENV_MARKER_CACHE = new Map<string, boolean>()

export async function isPythonVenvDir(dir: string): Promise<boolean> {
  const cached = PYVENV_MARKER_CACHE.get(dir)
  if (cached !== undefined) return cached
  try {
    const stat = await fs.stat(path.join(dir, 'pyvenv.cfg'))
    const ok = stat.isFile()
    PYVENV_MARKER_CACHE.set(dir, ok)
    return ok
  } catch {
    PYVENV_MARKER_CACHE.set(dir, false)
    return false
  }
}

export function isConfigFile(name: string): { match: boolean; fileType: string } {
  const ext = path.extname(name)
  if (CONFIG_FILE_EXTENSIONS.has(ext)) return { match: true, fileType: ext.slice(1) }
  // Curated JSON build-config files (ADR-185) — exact basename only, never all
  // `.json`. fileType 'json' so a consumer can tell them from yaml/env config.
  if (JSON_CONFIG_FILENAMES.has(name)) return { match: true, fileType: 'json' }
  // .env, .env.local, .env.production. Bare filename or any dotted-suffix
  // variant; folder names get filtered upstream by walking files only.
  // ADR-065 #4 filters .env.template / .env.example / .env.sample (and the
  // dotted-suffix variants) at the producer level — those are documentation,
  // not runtime config.
  if (name === '.env' || name.startsWith('.env.')) {
    if (isEnvTemplateFile(name)) return { match: false, fileType: '' }
    // NEAT writes `.env.neat` itself during `--apply` (ADR-069 §4). Ingesting
    // it would record our own instrumentation env as if it were the user's
    // declared config — self-pollution. Skip it the same way the template
    // filter skips onboarding docs.
    if (isNeatAuthoredEnvFile(name)) return { match: false, fileType: '' }
    return { match: true, fileType: 'env' }
  }
  return { match: false, fileType: '' }
}

// NEAT-authored artifacts the installer drops into the user's tree during
// `--apply` (ADR-069). Extraction skips them: they're our own runtime hooks,
// not first-party config or source. Ingesting them pollutes the graph with
// NEAT's instrumentation as though the user had written it.
//
//   `.env.neat`         — per-package env carrying `OTEL_SERVICE_NAME`.
//   `otel-init.{ext}`   — generated SDK bootstrap (js/cjs/mjs/ts), including
//                         the framework variants (`src/otel-init.*`,
//                         `server/plugins/otel-init.*`) — basename is stable.
export function isNeatAuthoredEnvFile(name: string): boolean {
  return name === '.env.neat'
}

export function isNeatAuthoredSourceFile(name: string): boolean {
  return /^otel-init\.(?:js|cjs|mjs|ts|tsx)$/i.test(name) || name === 'neat_otel.go'
}

// ─────────────────────────────────────────────────────────────────────────
// ADR-065 precision-filter helpers. Pre-emit gates inside the producer pass.
// Filtered candidates are never written to the graph (idempotency intact).
// ─────────────────────────────────────────────────────────────────────────

// ADR-065 #1 — test-scope exclusion. Returns true when the file path matches
// any test-scope pattern. Path is normalised to forward slashes before
// matching so callers can pass either form.
//
// Patterns:
//   - any segment named __tests__, __fixtures__, or integration-tests
//   - basename matches *.spec.{ts,tsx,js,jsx,mjs,cjs,py}
//   - basename matches *.test.{ts,tsx,js,jsx,mjs,cjs,py}
export function isTestPath(filePath: string): boolean {
  const normalised = filePath.replace(/\\/g, '/')
  const segments = normalised.split('/')
  for (const seg of segments) {
    if (
      seg === '__tests__' ||
      seg === '__fixtures__' ||
      seg === 'integration-tests' ||
      // Cypress end-to-end specs (ADR-242): `cypress/e2e/*.cy.ts` drives the app
      // from outside, so a flag key it names is not a reader of that flag.
      seg === 'cypress'
    ) {
      return true
    }
  }
  const base = segments[segments.length - 1] ?? ''
  if (base.endsWith('_test.go')) return true
  return /\.(spec|test|cy)\.(?:tsx?|jsx?|mjs|cjs|py)$/i.test(base)
}

/** Directories whose contents are test material, by name, anywhere under the owner's directory. */
const FIXTURE_DIRS = new Set(['test', 'tests', 'fixtures', '__fixtures__'])

/**
 * Whether a file is test material (static-extraction.md, neat#2220): a test path (`isTestPath`), or a
 * file under a `test`, `tests`, `fixtures` or `__fixtures__` directory. `relPath` is relative to the
 * file's owner (the service's directory, or the scan root), so a scan rooted inside such a directory
 * still reads what it holds. Route, `.proto`, service and n8n workflow discovery all skip it.
 */
export function isTestOrFixturePath(relPath: string): boolean {
  if (isTestPath(relPath)) return true
  const dirs = relPath.replace(/\\/g, '/').split('/').slice(0, -1)
  return dirs.some((d) => FIXTURE_DIRS.has(d.toLowerCase()))
}

/** Whether a directory, relative to the scan root, is test material or under it: service discovery skips it. */
export function isTestOrFixtureDir(relDir: string): boolean {
  if (relDir === '' || relDir === '.') return false
  return isTestOrFixturePath(`${relDir.replace(/\\/g, '/').replace(/\/+$/, '')}/_`)
}

// ADR-065 #4 — `.env.template` exclusion. Matches:
//   .env.template / .env.example / .env.sample
//   .env.*.template / .env.*.example / .env.*.sample
// These are docs/onboarding artifacts, not runtime config. ConfigNodes are
// bound to runtime existence (ADR-016); templates fail that test.
export function isEnvTemplateFile(name: string): boolean {
  if (
    name === '.env.template' ||
    name === '.env.example' ||
    name === '.env.sample'
  ) {
    return true
  }
  // `.env.*.template` / `.env.*.example` / `.env.*.sample`
  return /^\.env\.[^.]+\.(?:template|example|sample)$/i.test(name)
}

// ADR-065 #2 — comment-body exclusion. Replaces every JS/TS comment span in
// the source with an equal-length run of spaces, preserving line/column for
// downstream line-mapping. Strings that contain `//` sequences (URLs) are
// preserved by tracking the string context as we scan.
//
// Not a full parser — good enough for the medusa-shape failures. The HTTP
// extractor's AST walk already gets comment-awareness for free; this helper
// is for the regex-based extractors (redis, kafka, aws, grpc).
export function maskCommentsInSource(src: string): string {
  const len = src.length
  const out: string[] = new Array(len)
  let i = 0
  // String context: ' " ` (template) — open-quote char, 0 when not in a string.
  let inString: string | 0 = 0
  let escaped = false
  while (i < len) {
    const c = src[i]!
    if (inString !== 0) {
      out[i] = c
      if (escaped) {
        escaped = false
      } else if (c === '\\') {
        escaped = true
      } else if (c === inString) {
        inString = 0
      }
      i++
      continue
    }
    if (c === '/' && i + 1 < len) {
      const next = src[i + 1]!
      if (next === '/') {
        out[i] = ' '
        out[i + 1] = ' '
        let j = i + 2
        while (j < len && src[j] !== '\n') {
          out[j] = ' '
          j++
        }
        i = j
        continue
      }
      if (next === '*') {
        out[i] = ' '
        out[i + 1] = ' '
        let j = i + 2
        while (j < len) {
          if (src[j] === '\n') {
            out[j] = '\n'
            j++
            continue
          }
          if (src[j] === '*' && j + 1 < len && src[j + 1] === '/') {
            out[j] = ' '
            out[j + 1] = ' '
            j += 2
            break
          }
          out[j] = ' '
          j++
        }
        i = j
        continue
      }
    }
    out[i] = c
    if (c === "'" || c === '"' || c === '`') inString = c
    i++
  }
  return out.join('')
}

// ADR-065 #5 — exact hostname match for cross-service URL inference. Returns
// true if `urlString` looks like an actual URL — has an explicit `scheme://`
// or starts with a scheme-relative `//` — and its hostname matches `host`
// exactly (case-insensitive). No `.includes()` containment, and no bare-string
// matching: a literal like `'admin-bundler'` would otherwise parse as
// `http://admin-bundler` and match the basename of every service directory,
// which is how the v0.3.3 medusa pre-check produced 279 false positives.
//
// Accepts a `host` that may include a port (`api.example.com:8080`); in that
// case the URL's hostname AND port must both match.
const URL_LIKE = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i

export function urlMatchesHost(urlString: string, host: string): boolean {
  if (typeof urlString !== 'string' || urlString.length === 0) return false
  // Require the literal to look like a URL — scheme + `://` or scheme-relative
  // `//host`. Bare hostnames are rejected; they're the load-bearing source of
  // false positives.
  if (!URL_LIKE.test(urlString)) return false
  const [wantedHost, wantedPort] = host.split(':')
  let parsed: URL
  try {
    // For scheme-relative `//host/path`, prepend `http:` so URL accepts it.
    const candidate = urlString.startsWith('//') ? `http:${urlString}` : urlString
    parsed = new URL(candidate)
  } catch {
    return false
  }
  if (parsed.hostname.toLowerCase() !== (wantedHost ?? '').toLowerCase()) return false
  if (wantedPort && parsed.port !== wantedPort) return false
  return true
}

// Strip semver range prefixes (^, ~, >=, etc.) and bare "v" so the extracted
// version is usable for compat checks. We don't try to resolve ranges to actual
// installed versions — that's a published-lockfile concern, not extraction's job.
export function cleanVersion(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  return raw.replace(/^[\^~><=v\s]+/, '').trim() || undefined
}

export async function readJson<T>(filePath: string): Promise<T> {
  const raw = await fs.readFile(filePath, 'utf8')
  return JSON.parse(raw) as T
}

export async function readYaml<T>(filePath: string): Promise<T> {
  const raw = await fs.readFile(filePath, 'utf8')
  return readingFile(filePath, () => parseYaml(raw)) as T
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

// The Compose spec's default file names, in the order `docker compose` looks for
// them (#2016). Compose v2 writes `compose.yaml`; the docker-compose names are the
// older ones it still reads.
export const COMPOSE_FILENAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'] as const

/** The compose file `docker compose` would pick in `dir`, or null when there is none. */
export async function findComposeFile(dir: string): Promise<string | null> {
  for (const name of COMPOSE_FILENAMES) {
    const abs = path.join(dir, name)
    if (await exists(abs)) return abs
  }
  return null
}

// One compose service, as every compose reader sees it: extraction's topology,
// alias and database passes, and Recon's boot after them (#2016). One type and
// one parse, so the readers can't drift apart. Only the keys some reader uses.
export interface ComposeService {
  image?: string
  build?: string | { context?: string; dockerfile?: string; target?: string }
  depends_on?: string[] | Record<string, unknown>
  ports?: (string | number)[]
  environment?: Record<string, string> | string[]
  container_name?: string
  hostname?: string
  networks?: string[] | Record<string, unknown>
  // Recon's boot (sandbox-qa.md section 7) reads these too.
  command?: string | string[]
  entrypoint?: string | string[]
  expose?: (string | number)[]
  profiles?: string[]
}

/**
 * A compose file's services, parsed. Pair it with `findComposeFile`. Null when the
 * file declares no services. Throws when it isn't valid YAML, so each caller records
 * the error with the file's path under its own producer name.
 */
export async function readComposeServices(file: string): Promise<Record<string, ComposeService> | null> {
  const raw = await readYaml<{ services?: Record<string, ComposeService> } | null>(file)
  return raw?.services ?? null
}

/** A service's `depends_on` as names, for both the list and the long (map) form. */
export function composeDependsOn(svc: ComposeService): string[] {
  const value = svc.depends_on
  if (!value) return []
  return Array.isArray(value) ? value : Object.keys(value)
}

// A compose file or an override of one, by lowercased base name: `compose.yaml`,
// `docker-compose.yml`, `docker-compose.prod.yml`, `compose.override.yaml`.
export function isComposeFileName(base: string): boolean {
  return /^(?:docker-)?compose(?:[.-][^/]*)?\.ya?ml$/.test(base)
}

// A Dockerfile by lowercased base name: `dockerfile`, `dockerfile.prod`, `n8n.dockerfile`.
export function isDockerfileName(base: string): boolean {
  return base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile')
}

/** Whether a file holds container configuration, where a version is an image tag or an install line. */
export function isContainerFile(file: string): boolean {
  const base = path.posix.basename(file).toLowerCase()
  return isDockerfileName(base) || isComposeFileName(base)
}

// Thin re-export so existing callers (calls/, configs.ts, databases/, infra/)
// keep their import path. Wire format lives in @neat.is/types/identity.ts per
// ADR-029.
export { extractedEdgeId as makeEdgeId } from '@neat.is/types'

// Config and migrations written in a source language. Extraction classifies config by
// extension and a curated JSON list (isConfigFile), and has no list for these, so they are
// named here: a `*.config.*` file (next.config.js, vite.config.ts) and anything under a
// migrations directory (Rails db/migrate, Django, Prisma, Knex, Laravel). A shared-table
// migration can break another service's flows, so either runs the full suite.
const SOURCE_LANGUAGE_CONFIG = /\.config\.[a-z]+$/i
const MIGRATION_DIRS = new Set(['migrations', 'migrate'])

/**
 * A changed path that isn't source NEAT maps (recon-selection.md section 2): configuration,
 * a lockfile, a Dockerfile, compose, a migration, policy, .neat/, CI, documentation. Any of
 * them runs the full suite, the safe direction. `alsoSource` adds extensions NEAT doesn't extract.
 */
export function isNonSourcePath(p: string, alsoSource: ReadonlySet<string> = new Set()): boolean {
  const base = path.basename(p)
  const ext = path.extname(p).toLowerCase()
  if (!SERVICE_FILE_EXTENSIONS.has(ext) && !alsoSource.has(ext)) return true
  if (isConfigFile(base).match || SOURCE_LANGUAGE_CONFIG.test(base)) return true
  return p.split('/').slice(0, -1).some((seg) => MIGRATION_DIRS.has(seg.toLowerCase()))
}
