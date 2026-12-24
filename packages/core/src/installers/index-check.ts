/**
 * NEAT's own packages resolve before they are written (sdk-install.md, #2420).
 *
 * An installer that writes `neat-otel` or an `@neat.is/*` package into a
 * project asks the index first whether a version in the range is served. Three
 * answers: served (the plan stands), not served (the index answered and nothing
 * satisfies the range: the service is left untouched and its apply fails), and
 * not checked (offline, a timeout, or a private index NEAT can't query: the plan
 * stands and says the version wasn't verified). Only "not served" blocks.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import semver from 'semver'
import { satisfies as pep440Satisfies } from './python-version-spec.js'
import type { ApplyResult, DependencyEdit, InstallPlan, Installer, PackageIndex, PlanOptions, UnservedPackage } from './shared.js'

export type { PackageIndex, UnservedPackage } from './shared.js'

// What the index said about a package: the versions it serves, or why it
// couldn't be asked. A package the index doesn't know is `{ versions: [] }`.
export type IndexListing = { versions: string[] } | { unreachable: string }

export type IndexLookup = (index: PackageIndex, name: string) => Promise<IndexListing>

export type IndexAnswer =
  | { status: 'served'; version: string }
  | { status: 'not-served'; served: string[] }
  | { status: 'not-checked'; why: string }

const TIMEOUT_MS = 5_000
const PYPI = 'https://pypi.org'

const NEAT_PYPI_PACKAGES: ReadonlySet<string> = new Set(['neat-otel'])

function indexFor(edit: DependencyEdit): PackageIndex | null {
  const base = path.basename(edit.file)
  if (base === 'package.json') return edit.name.startsWith('@neat.is/') ? 'npm' : null
  if (base === 'requirements.txt' || base === 'pyproject.toml') {
    return NEAT_PYPI_PACKAGES.has(edit.name.toLowerCase()) ? 'PyPI' : null
  }
  return null
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body?: unknown }> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined)
    return { status: res.status }
  }
  return { status: 200, body: await res.json() }
}

function npmRegistry(): string {
  const configured = process.env.npm_config_registry
  const base = configured && /^https?:\/\//.test(configured) ? configured : 'https://registry.npmjs.org/'
  return base.endsWith('/') ? base : `${base}/`
}

// The real lookup: PyPI's JSON API, the npm registry's package document.
export const fetchIndexListing: IndexLookup = async (index, name) => {
  try {
    if (index === 'PyPI') {
      const r = await getJson(`${PYPI}/pypi/${encodeURIComponent(name)}/json`)
      if (r.status === 404) return { versions: [] }
      if (r.status !== 200) return { unreachable: `PyPI answered HTTP ${r.status}` }
      const releases = (r.body as { releases?: Record<string, Array<{ yanked?: boolean }>> }).releases
      if (!releases || typeof releases !== 'object') return { unreachable: 'PyPI sent no release list' }
      // A release counts when it has files and they are not all yanked.
      const versions = Object.entries(releases)
        .filter(([, files]) => Array.isArray(files) && files.some((f) => !f.yanked))
        .map(([v]) => v)
      return { versions }
    }
    const registry = npmRegistry()
    const r = await getJson(`${registry}${name.replace('/', '%2f')}`, {
      accept: 'application/vnd.npm.install-v1+json',
    })
    if (r.status === 404) return { versions: [] }
    if (r.status !== 200) return { unreachable: `the npm registry ${registry} answered HTTP ${r.status}` }
    const versions = (r.body as { versions?: Record<string, unknown> }).versions
    if (!versions || typeof versions !== 'object') return { unreachable: 'the npm registry sent no version list' }
    return { versions: Object.keys(versions) }
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } }
    const why = e.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000}s` : (e.cause?.code ?? e.message)
    return { unreachable: `${index === 'PyPI' ? 'PyPI' : 'the npm registry'} could not be reached (${why})` }
  }
}

let lookup: IndexLookup = fetchIndexListing
// One question per package per run, however many services write it.
const cache = new Map<string, Promise<IndexListing>>()

// Tests swap the lookup for a fake; undefined restores the real one.
export function setIndexLookup(fn: IndexLookup | undefined): void {
  lookup = fn ?? fetchIndexListing
  cache.clear()
}

function listing(index: PackageIndex, name: string): Promise<IndexListing> {
  const key = `${index}:${name}`
  let p = cache.get(key)
  if (!p) {
    p = lookup(index, name)
    cache.set(key, p)
  }
  return p
}

export async function checkServed(index: PackageIndex, name: string, range: string): Promise<IndexAnswer> {
  const l = await listing(index, name)
  if ('unreachable' in l) return { status: 'not-checked', why: l.unreachable }
  let unreadable = false
  const ok: string[] = []
  for (const v of l.versions) {
    if (index === 'npm') {
      if (range === 'latest' || semver.satisfies(v, range)) ok.push(v)
      continue
    }
    const r = pep440Satisfies(v, range)
    if (r === undefined) unreadable = true
    else if (r) ok.push(v)
  }
  if (ok.length > 0) {
    const best = index === 'npm' ? (semver.rsort([...ok])[0] ?? ok[0]!) : ok[ok.length - 1]!
    return { status: 'served', version: best }
  }
  // A version the range can't be judged against is not a positive "no".
  if (unreadable) return { status: 'not-checked', why: `${index} serves versions NEAT could not compare with ${range}` }
  return { status: 'not-served', served: l.versions }
}

// The private or mirror index a Python project installs from, when it names
// one: NEAT can't ask it, so the answer is "not checked".
const PY_INDEX_ENV = ['PIP_INDEX_URL', 'PIP_EXTRA_INDEX_URL', 'UV_INDEX_URL', 'UV_DEFAULT_INDEX', 'UV_EXTRA_INDEX_URL']

function isPypi(url: string): boolean {
  try {
    const host = new URL(url).hostname
    return host === 'pypi.org' || host === 'pypi.python.org' || host === 'files.pythonhosted.org'
  } catch {
    return false
  }
}

export async function privatePythonIndex(manifest: string): Promise<string | null> {
  for (const key of PY_INDEX_ENV) {
    const val = process.env[key]
    if (!val) continue
    const other = val.split(/\s+/).filter(Boolean).find((u) => !isPypi(u))
    if (other) return `${key} names ${other}`
  }
  const raw = await fs.readFile(manifest, 'utf8').catch(() => '')
  if (path.basename(manifest) === 'requirements.txt') {
    const line = raw.split(/\r?\n/).find((l) => /^\s*(-i\b|--index-url\b|--extra-index-url\b)/.test(l))
    if (line) return `${path.basename(manifest)} sets ${line.trim().split(/\s|=/)[0]}`
  } else {
    if (/^\s*\[\[tool\.uv\.index\]\]/m.test(raw)) return 'pyproject.toml declares [[tool.uv.index]]'
    if (/^\s*\[\[tool\.poetry\.source\]\]/m.test(raw)) return 'pyproject.toml declares [[tool.poetry.source]]'
    const uv = raw.match(/^\s*\[tool\.uv\]([\s\S]*?)(?=^\s*\[|$(?![\s\S]))/m)
    if (uv && /^\s*(index-url|extra-index-url)\s*=/m.test(uv[1] ?? '')) return 'pyproject.toml sets an index under [tool.uv]'
  }
  return null
}

function describeServed(index: PackageIndex, served: string[]): string {
  if (served.length === 0) return `${index} has no release of it`
  const shown = served.length > 5 ? [...served.slice(0, 2), '...', ...served.slice(-2)] : served
  return `${index} serves ${shown.join(', ')}`
}

export function unservedReason(u: UnservedPackage): string {
  const spec = u.index === 'npm' ? `${u.name}@${u.range}` : `${u.name}${u.range}`
  const tool = u.index === 'npm' ? 'the install' : 'pip, uv and poetry'
  return (
    `${spec} is not on ${u.index} (${describeServed(u.index, u.served)}), so ${tool} could not resolve it. ` +
    `NEAT changed nothing in this service. Run the latest NEAT (\`npx neat.is@latest\`) and re-run \`neat init --apply\`; ` +
    `if this is the latest NEAT, report it at https://github.com/NEAT-Technologies/neat/issues.`
  )
}

/**
 * Check every NEAT package a plan writes. Not served: the plan is replaced by
 * one that changes nothing and lists the package as unplaced. Not checked: the
 * plan stands, with a warning that the version wasn't verified.
 */
export async function checkNeatPackages(plan: InstallPlan): Promise<InstallPlan> {
  if (process.env.NEAT_INDEX_CHECK === 'off') return plan
  const unserved: UnservedPackage[] = []
  const warnings: string[] = []
  for (const edit of plan.dependencyEdits) {
    if (edit.kind === 'remove') continue
    const index = indexFor(edit)
    if (!index) continue
    const spec = index === 'npm' ? `${edit.name}@${edit.version}` : `${edit.name}${edit.version}`
    const priv = index === 'PyPI' ? await privatePythonIndex(edit.file) : null
    const answer: IndexAnswer = priv
      ? { status: 'not-checked', why: `the project installs from an index NEAT can't query (${priv})` }
      : await checkServed(index, edit.name, edit.version)
    if (answer.status === 'not-served') {
      unserved.push({ file: edit.file, name: edit.name, range: edit.version, index, served: answer.served })
    } else if (answer.status === 'not-checked') {
      warnings.push(
        `neat: ${plan.serviceDir}: ${spec} not verified: ${answer.why}. Writing it as planned; if the install can't find it, run the latest NEAT and re-run \`neat init --apply\`.`,
      )
    }
  }
  if (unserved.length > 0) {
    return {
      language: plan.language,
      serviceDir: plan.serviceDir,
      dependencyEdits: [],
      entrypointEdits: [],
      envEdits: [],
      unserved,
      warnings: unserved.map((u) => `neat: ${plan.serviceDir}: ${unservedReason(u)}`),
    }
  }
  if (warnings.length === 0) return plan
  return { ...plan, warnings: [...(plan.warnings ?? []), ...warnings] }
}

// The apply of a plan whose NEAT package isn't served: nothing written, failed.
export function unservedResult(plan: InstallPlan): ApplyResult | null {
  if (!plan.unserved || plan.unserved.length === 0) return null
  return {
    serviceDir: plan.serviceDir,
    outcome: 'failed',
    reason: plan.unserved
      .map((u) => `${u.index === 'npm' ? `${u.name}@${u.range}` : `${u.name}${u.range}`} is not on ${u.index}`)
      .join('; ') + '; NEAT changed nothing in this service',
    writtenFiles: [],
  }
}

// An installer whose plan checks the NEAT packages it writes, and whose apply
// refuses a plan that carries one not served.
export function withIndexCheck(installer: Installer): Installer {
  return {
    ...installer,
    plan: async (serviceDir: string, opts?: PlanOptions) => checkNeatPackages(await installer.plan(serviceDir, opts)),
    apply: async (plan: InstallPlan) => unservedResult(plan) ?? installer.apply(plan),
  }
}
