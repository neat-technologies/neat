import zlib from 'node:zlib'
import { Buffer } from 'node:buffer'
import semver from 'semver'
import {
  changedBetween,
  fixDiffPair,
  isPackageSource,
  nameInAdvisory,
  parseCommitPatch,
  releaseSymbols,
  scopeToFixCommits,
  type FixDiff,
  type ReleaseSymbols,
  type UnnamedChange,
} from './fixdiff.js'
import type { Advisory, AffectedPackage } from './normalize.js'
import { comparePep440, parsePep440 } from './pep440.js'
import { readFixPreconditions } from './option-guards.js'

// Fetching a package's releases and populating `advisory.fixDiff` (advisory-cache.md
// §4). This is the I/O boundary for the fix-diff, the sibling of source.ts: the
// pure compute lives in fixdiff.ts (computeFixDiff, fixDiffPair, packageSymbols),
// and this module does the registry fetch and archive reading around it.
//
// Registry metadata and archives are untrusted input. Every request goes to an
// allowlisted registry host over https and never follows a redirect, so a
// crafted tarball/file URL in the metadata can't turn a fetch into an SSRF
// against an internal address. Everything is read in memory and never written to
// disk (no path from an archive entry reaches the filesystem, so an archive
// can't escape a directory), every read is byte-capped as it streams so a large
// response or a compression bomb raises rather than exhausting memory, requests
// are time-bounded, and every failure falls open: a package that can't be
// fetched or read gets no fixDiff, and the security card degrades to package
// grain.

const NPM_REGISTRY = 'https://registry.npmjs.org'
const PYPI = 'https://pypi.org/pypi'
const GO_PROXY = 'https://proxy.golang.org'

// The only hosts a fix-diff fetch ever talks to. The package's own public
// registry is where the dependency came from, so this is no new disclosure
// (advisory-cache.md §2). Tarball and file URLs that arrive in registry metadata
// are checked against this before any request, and redirects are refused, so
// neither can send a request anywhere else.
const ALLOWED_HOSTS = new Set(['registry.npmjs.org', 'files.pythonhosted.org', 'pypi.org', 'proxy.golang.org'])

// One narrow allowance beyond the registries: a fix commit's patch on github.com,
// `https://github.com/<owner>/<repo>/commit/<sha>.patch`, and nothing else on that
// host. The URL comes from the advisory's own references, the commit is public,
// and GitHub serves the patch without a redirect, so the same no-redirect rule and
// byte cap hold (advisory-cache.md §4).
const COMMIT_PATCH_PATH = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/commit\/[0-9a-f]{7,40}\.patch$/
const MAX_PATCH = 4 * 1024 * 1024
// At most this many fix commits are read per advisory.
const MAX_FIX_COMMITS = 5

const FETCH_TIMEOUT_MS = 30_000
const MAX_DOWNLOAD = 32 * 1024 * 1024 // archive bytes off the wire
const MAX_METADATA = 16 * 1024 * 1024 // registry JSON (abbreviated for npm)
const MAX_UNPACKED = 64 * 1024 * 1024 // total decompressed bytes per archive
const MAX_FILE = 4 * 1024 * 1024 // per-file source cap; a larger file is skipped
const MAX_ENTRIES = 20_000

function pep440Cmp(a: string, b: string): number | null {
  const [x, y] = [parsePep440(a), parsePep440(b)]
  return x && y ? comparePep440(x, y) : null
}
function semverCmp(a: string, b: string): number | null {
  const [x, y] = [semver.parse(a.replace(/^v/, '')), semver.parse(b.replace(/^v/, ''))]
  return x && y ? semver.compare(x, y) : null
}
const cmpFor = (ecosystem: string) => (ecosystem === 'PyPI' ? pep440Cmp : semverCmp)

// PyPI compares names PEP 503-normalized; npm and Go are case-sensitive.
const pep503 = (s: string) => s.replace(/[-_.]+/g, '-').toLowerCase()
function sameName(ecosystem: string, a: string, b: string): boolean {
  return ecosystem === 'PyPI' ? pep503(a) === pep503(b) : a === b
}
const ensureV = (v: string) => (/^v/.test(v) ? v : `v${v}`)
// Go module proxy path encoding: an uppercase letter becomes `!` + its lowercase.
const goEscape = (s: string) => s.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`)

// Every (introduced, fixed) pair an affected package lists, walking each range's
// events in order so a `fixed` is paired with the `introduced` that opened it.
function fixEvents(pkg: AffectedPackage): Array<{ introduced: string; fixed: string }> {
  const out: Array<{ introduced: string; fixed: string }> = []
  for (const r of pkg.ranges) {
    let introduced = '0'
    for (const e of r.events) {
      if (e.introduced !== undefined) introduced = e.introduced
      else if (e.fixed !== undefined) out.push({ introduced, fixed: e.fixed })
    }
  }
  return out
}

// The earliest fix across every affected entry for the package: `to` is the
// first fixed version (advisory-cache.md §4), so a re-affected range doesn't move
// the diff off the fix that landed first. Several entries are unioned the way the
// matcher unions `fixedIn`, since folding can leave one package in more than one.
function earliestFix(pkgs: AffectedPackage[], ecosystem: string): { introduced: string; fixed: string } | null {
  const cmp = cmpFor(ecosystem)
  const evs = pkgs.flatMap(fixEvents)
  if (evs.length === 0) return null
  evs.sort((a, b) => cmp(a.fixed, b.fixed) ?? a.fixed.localeCompare(b.fixed))
  return evs[0]!
}

// An https URL on an allowlisted host. Anything else (another host, http, a
// non-URL) is refused before a request is made, which is what keeps a
// metadata-supplied tarball or file URL from reaching an internal address.
function allowedUrl(url: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
  if (ALLOWED_HOSTS.has(u.hostname)) return true
  return u.hostname === 'github.com' && !u.search && COMMIT_PATCH_PATH.test(u.pathname)
}

// Fetch an allowlisted URL with redirects refused (an allowlisted host can't
// bounce a request to a host that isn't), and read the body with a hard byte cap
// applied as it streams, so an oversized response raises before it is buffered.
// A failure the next attempt may not hit: the network, a timeout, a rate limit or
// a server error. A fix-diff that failed this way is not cached as final, so the
// next read builds it again (advisory-cache.md §4).
export class TransientFetchError extends Error {}

async function fetchCapped(fetchImpl: typeof fetch, url: string, accept: string, max: number): Promise<Uint8Array> {
  if (!allowedUrl(url)) throw new Error(`disallowed fetch url: ${url}`)
  let res: Response
  try {
    res = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: 'error',
      headers: { accept },
    })
  } catch (err) {
    throw new TransientFetchError(`fetch failed: ${(err as Error).message}`)
  }
  if (!res.ok) {
    const msg = `fetch failed: ${res.status}`
    throw res.status === 429 || res.status >= 500 ? new TransientFetchError(msg) : new Error(msg)
  }
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > max) throw new Error('response too large')
  const body = res.body
  if (!body) {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > max) throw new Error('response too large')
    return buf
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      throw new Error('response too large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

const fetchBytes = (fetchImpl: typeof fetch, url: string) => fetchCapped(fetchImpl, url, '*/*', MAX_DOWNLOAD)

async function fetchJson(fetchImpl: typeof fetch, url: string, accept = 'application/json'): Promise<unknown> {
  return JSON.parse(Buffer.from(await fetchCapped(fetchImpl, url, accept, MAX_METADATA)).toString('utf8'))
}

// A tar (already decompressed), read block by block. Regular files only; ustar
// `prefix` and a PAX `path=` override are honored so long names aren't truncated.
// Returns raw bytes per entry; the caller strips prefixes and filters to source.
function readTar(tar: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>()
  const str = (start: number, len: number) => {
    const slice = tar.subarray(start, start + len)
    const nul = slice.indexOf(0)
    return Buffer.from(nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8')
  }
  let off = 0
  let paxPath: string | null = null
  while (off + 512 <= tar.length) {
    // Two consecutive zero blocks end the archive.
    if (tar.subarray(off, off + 512).every((b) => b === 0)) break
    const sizeOctal = str(off + 124, 12).trim()
    const size = parseInt(sizeOctal, 8)
    if (!Number.isFinite(size) || size < 0) break
    const typeflag = String.fromCharCode(tar[off + 156] ?? 0)
    const dataStart = off + 512
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) break
    if (typeflag === 'x' || typeflag === 'g') {
      // PAX header: records are "<len> key=value\n". Only `path` is taken, and a
      // global ('g') header is ignored for naming (treated like a per-file one is
      // never wrong here because we only read `path`).
      const body = Buffer.from(tar.subarray(dataStart, dataEnd)).toString('utf8')
      const m = body.match(/\d+ path=([^\n]*)\n/)
      if (m && typeflag === 'x') paxPath = m[1] ?? null
    } else if (typeflag === '0' || typeflag === '\0' || typeflag === '') {
      const prefix = str(off + 345, 155)
      const name = str(off, 100)
      const full = paxPath ?? (prefix ? `${prefix}/${name}` : name)
      paxPath = null
      out.set(full, tar.subarray(dataStart, dataEnd))
      if (out.size > MAX_ENTRIES) break
    } else {
      paxPath = null
    }
    off = dataStart + Math.ceil(size / 512) * 512
  }
  return out
}

function gunzip(buf: Uint8Array): Uint8Array {
  return zlib.gunzipSync(buf, { maxOutputLength: MAX_UNPACKED })
}

// A zip, read from its central directory (the authority on each entry's name,
// method and compressed size). Entries are inflated in memory with a hard output
// cap, so a crafted entry raises rather than exhausting memory. zip64 and
// encrypted entries are not handled: such an archive raises and falls open.
function readZip(zip: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>()
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  // End of central directory: scan back for its signature.
  let eocd = -1
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 0x10000; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('zip: no end-of-central-directory')
  const count = dv.getUint16(eocd + 10, true)
  let p = dv.getUint32(eocd + 16, true) // central directory offset
  if (count === 0xffff || p === 0xffffffff) throw new Error('zip: zip64 unsupported')
  let total = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > zip.length || dv.getUint32(p, true) !== 0x02014b50) throw new Error('zip: bad central record')
    const method = dv.getUint16(p + 10, true)
    const compSize = dv.getUint32(p + 20, true)
    const nameLen = dv.getUint16(p + 28, true)
    const extraLen = dv.getUint16(p + 30, true)
    const commentLen = dv.getUint16(p + 32, true)
    const localOff = dv.getUint32(p + 42, true)
    const name = Buffer.from(zip.subarray(p + 46, p + 46 + nameLen)).toString('utf8')
    p += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/')) continue // directory entry
    if (dv.getUint32(localOff, true) !== 0x04034b50) throw new Error('zip: bad local header')
    const lNameLen = dv.getUint16(localOff + 26, true)
    const lExtraLen = dv.getUint16(localOff + 28, true)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const comp = zip.subarray(dataStart, dataStart + compSize)
    let data: Uint8Array
    if (method === 0) data = comp
    else if (method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: MAX_UNPACKED - total })
    else throw new Error(`zip: unsupported method ${method}`)
    total += data.byteLength
    if (total > MAX_UNPACKED) throw new Error('zip: unpacked too large')
    out.set(name, data)
    if (out.size > MAX_ENTRIES) throw new Error('zip: too many entries')
  }
  return out
}

// Decode entries to source, after stripping an archive's path prefix to the
// package-relative paths the graph uses (dependency-symbols extract.ts). `strip`
// returns the package-relative path, or null to drop the entry.
function toSource(raw: Map<string, Uint8Array>, strip: (p: string) => string | null): Map<string, string> {
  const out = new Map<string, string>()
  for (const [rawPath, bytes] of raw) {
    const rel = strip(rawPath.replace(/\\/g, '/'))
    // A `..` segment or an absolute path never names a package's own source;
    // drop it rather than let it become a key (these are map keys, never written,
    // but a traversal-shaped path has no business in the diff).
    if (rel === null || rel === '' || rel.startsWith('/') || rel.split('/').includes('..')) continue
    if (!isPackageSource(rel)) continue
    if (bytes.byteLength > MAX_FILE) continue
    out.set(rel, Buffer.from(bytes).toString('utf8'))
  }
  return out
}

// npm tarballs root every entry at `package/`.
const npmStrip = (p: string) => (p.startsWith('package/') ? p.slice('package/'.length) : p)
// A wheel is already import-rooted (`jinja2/filters.py`); its `.dist-info` and
// `.data` entries carry no source extension, so isPackageSource drops them.
const wheelStrip = (p: string) => p
// An sdist roots at `<name>-<version>/`, often over a `src/` layout. Strip the
// single top directory, then a leading `src/`, to reach the import root.
const sdistStrip = (p: string): string | null => {
  const i = p.indexOf('/')
  if (i < 0) return null
  const rest = p.slice(i + 1)
  return rest.startsWith('src/') ? rest.slice(4) : rest
}
// A Go module zip roots at `<module>@<version>/`; the module path holds slashes,
// so strip everything up to and including the first `@<version>/`.
const goStrip = (version: string) => (p: string): string | null => {
  const marker = `@${version}/`
  const idx = p.indexOf(marker)
  return idx < 0 ? null : p.slice(idx + marker.length)
}

interface ReleaseSource {
  versions: string[]
  // Package-relative source files for one version; throws on any fetch or read
  // failure, which buildFixDiff turns into a fail-open (no fixDiff).
  fetchSource: (version: string) => Promise<Map<string, string>>
}

async function npmSource(name: string, fetchImpl: typeof fetch): Promise<ReleaseSource> {
  // Abbreviated metadata: a fraction of a full packument (which runs to tens of
  // MB for a big package) and it still carries each version's dist.tarball.
  const doc = (await fetchJson(
    fetchImpl,
    `${NPM_REGISTRY}/${name.replace(/\//g, '%2f')}`,
    'application/vnd.npm.install-v1+json',
  )) as {
    versions?: Record<string, { dist?: { tarball?: string } }>
  }
  const versions = Object.keys(doc.versions ?? {})
  return {
    versions,
    fetchSource: async (version) => {
      const tarball = doc.versions?.[version]?.dist?.tarball
      if (!tarball) throw new Error(`npm: no tarball for ${name}@${version}`)
      return toSource(readTar(gunzip(await fetchBytes(fetchImpl, tarball))), npmStrip)
    },
  }
}

async function pypiSource(name: string, fetchImpl: typeof fetch): Promise<ReleaseSource> {
  const doc = (await fetchJson(fetchImpl, `${PYPI}/${encodeURIComponent(name)}/json`)) as {
    releases?: Record<string, Array<{ filename?: string; url?: string; packagetype?: string; yanked?: boolean }>>
  }
  const releases = doc.releases ?? {}
  return {
    versions: Object.keys(releases),
    fetchSource: async (version) => {
      const files = (releases[version] ?? []).filter((f) => f.url && !f.yanked)
      const wheel = files.find((f) => f.packagetype === 'bdist_wheel' || f.filename?.endsWith('.whl'))
      if (wheel?.url) return toSource(readZip(await fetchBytes(fetchImpl, wheel.url)), wheelStrip)
      const sdist = files.find((f) => f.packagetype === 'sdist' || /\.(tar\.gz|tgz|zip)$/.test(f.filename ?? ''))
      if (!sdist?.url) throw new Error(`pypi: no distribution for ${name} ${version}`)
      const bytes = await fetchBytes(fetchImpl, sdist.url)
      if (sdist.filename?.endsWith('.zip')) return toSource(readZip(bytes), sdistStrip)
      return toSource(readTar(gunzip(bytes)), sdistStrip)
    },
  }
}

async function goSource(name: string, fetchImpl: typeof fetch): Promise<ReleaseSource> {
  const esc = goEscape(name)
  // Capped like the archives: the list is text, not a decompress path, but it's
  // still untrusted, so no unbounded read anywhere in this module.
  const listBytes = await fetchBytes(fetchImpl, `${GO_PROXY}/${esc}/@v/list`)
  const versions = Buffer.from(listBytes).toString('utf8').split('\n').map((v) => v.trim()).filter(Boolean)
  return {
    versions,
    fetchSource: async (version) => {
      const bytes = await fetchBytes(fetchImpl, `${GO_PROXY}/${esc}/@v/${goEscape(version)}.zip`)
      return toSource(readZip(bytes), goStrip(version))
    },
  }
}

function releaseSource(ecosystem: string, name: string, fetchImpl: typeof fetch): Promise<ReleaseSource> | null {
  if (ecosystem === 'npm') return npmSource(name, fetchImpl)
  if (ecosystem === 'PyPI') return pypiSource(name, fetchImpl)
  if (ecosystem === 'Go') return goSource(name, fetchImpl)
  return null
}

/**
 * The fix-diff for one advisory on one package: the symbols its first fixed
 * release changed (advisory-cache.md §4), computed with NEAT's own extraction
 * (releaseSymbols + changedBetween) over the release before the fix and the fix
 * itself. Pass a FixDiffSession to share fetches and extraction across one
 * package's advisories. Returns
 * undefined, never throws, when there's no fixed version, no release pair to
 * diff, an unsupported ecosystem, or any fetch or archive failure. The caller
 * then leaves the advisory without a fixDiff and the card falls back to package
 * grain.
 */
export async function buildFixDiff(
  advisory: Advisory,
  pkg: { ecosystem: string; name: string },
  opts: { fetchImpl?: typeof fetch; session?: FixDiffSession } = {},
): Promise<FixDiff | undefined> {
  return (await buildFixDiffOutcome(advisory, pkg, opts)).diff
}

/**
 * buildFixDiff, saying also whether a missing fix-diff was a transient failure
 * (network, timeout, rate limit, server error) rather than a final answer, so the
 * cache doesn't keep the miss for a day (advisory-cache.md §4). The fix-commit
 * step can never cost the fix-diff: if anything in it fails, the release-scoped
 * diff is returned (security-card.md §2c).
 */
export async function buildFixDiffOutcome(
  advisory: Advisory,
  pkg: { ecosystem: string; name: string },
  opts: { fetchImpl?: typeof fetch; session?: FixDiffSession } = {},
): Promise<{ diff?: FixDiff; transient: boolean }> {
  const session =
    opts.session && opts.session.ecosystem === pkg.ecosystem && opts.session.name === pkg.name
      ? opts.session
      : new FixDiffSession(pkg.ecosystem, pkg.name, opts.fetchImpl ?? fetch)
  // The Go standard library is not a module on the proxy, and its source is never
  // loaded (ADR-290 decision 6): there is no release to diff, and that is final.
  if (pkg.ecosystem === 'Go' && pkg.name === 'stdlib') return { transient: false }
  try {
    const diff = await releaseFixDiff(advisory, pkg, session)
    if (!diff) return { transient: false }
    return { diff: await scopeDiff(advisory, diff, session), transient: false }
  } catch (err) {
    return { transient: err instanceof TransientFetchError }
  }
}

// Narrow to the advisory's own fix commits where it names any (advisory-cache.md
// §4). A commit that can't be read is skipped; none read, or any failure here,
// leaves the release scope.
async function scopeDiff(advisory: Advisory, diff: FixDiff, session: FixDiffSession): Promise<FixDiff> {
  try {
    const patches: Array<{ url: string; patch: string }> = []
    for (const url of (advisory.fixCommits ?? []).slice(0, MAX_FIX_COMMITS)) {
      const patch = await session.commitPatch(url)
      if (patch !== null) patches.push({ url, patch })
    }
    // Both releases' files let a commit's changed lines be placed in the symbols they
    // change; without them the name rule decides (advisory-cache.md §4).
    const releases =
      patches.length > 0
        ? await Promise.all([session.releaseFiles(diff.from), session.releaseFiles(diff.to)])
            .then(([vulnerable, fixed]) => ({ vulnerable, fixed }))
            .catch(() => undefined)
        : undefined
    const scoped = scopeToFixCommits(diff, patches, releases)
    return await withPreconditions(scoped, patches, session)
  } catch {
    return { ...diff, fixScope: 'release' }
  }
}

// The option guards the advisory's own fix sits under (option-guards.ts, ADR-292),
// read only when the fix commit matched: release-wide changes say nothing about one
// advisory's precondition. JS/TS packages only, for now. Any failure here leaves the
// diff without preconditions, which reads as "not checked", never as "not met".
async function withPreconditions(
  diff: FixDiff,
  patches: Array<{ url: string; patch: string }>,
  session: FixDiffSession,
): Promise<FixDiff> {
  if (diff.fixScope !== 'fix-commit' || session.ecosystem !== 'npm') return diff
  try {
    const [vulnerable, fixed] = await Promise.all([session.releaseFiles(diff.from), session.releaseFiles(diff.to)])
    const parsed = patches.flatMap((p) => parseCommitPatch(p.patch))
    const preconditions = readFixPreconditions(vulnerable, fixed, parsed, isPackageSource)
    return preconditions ? { ...diff, preconditions } : diff
  } catch {
    return diff
  }
}

// The release-scoped fix-diff, or undefined when there's nothing to diff. Throws
// on a fetch or archive failure.
async function releaseFixDiff(
  advisory: Advisory,
  pkg: { ecosystem: string; name: string },
  session: FixDiffSession,
): Promise<FixDiff | undefined> {
  const affected = advisory.affected.filter((p) => p.ecosystem === pkg.ecosystem && sameName(pkg.ecosystem, p.name, pkg.name))
  if (affected.length === 0) return undefined
  const fix = earliestFix(affected, pkg.ecosystem)
  if (!fix) return undefined
  const source = await session.source()
  if (!source) return undefined
  const fixed = pkg.ecosystem === 'Go' ? ensureV(fix.fixed) : fix.fixed
  const pair = fixDiffPair(pkg.ecosystem, source.versions, fixed, fix.introduced)
  if (!pair) return undefined
  const changed = await session.changed(pair.from, pair.to)
  if (!changed) return undefined
  return nameInAdvisory({ from: pair.from, to: pair.to, changed }, `${advisory.summary}\n${advisory.details}`)
}

/**
 * The fix-diff work for one package within one refresh. A package with many
 * advisories (django, node-forge) has many fix releases, and neighbouring
 * advisories share releases, so the registry metadata is fetched once, each
 * release is fetched and extracted once, and each (from, to) changed set is
 * computed once (advisory-cache.md §4). Every memo holds a promise, so concurrent
 * callers share the work, and a failure is remembered for the session: a release
 * that can't be read gives no fixDiff to any advisory that needs it, the same
 * fall-open as before. Drop the session when the package is done, so the
 * extracted releases don't outlive it.
 */
export class FixDiffSession {
  private sourceP: Promise<ReleaseSource | null> | undefined
  private readonly releases = new Map<string, Promise<{ symbols: ReleaseSymbols; files: number; contents: Map<string, string> }>>()
  private readonly diffs = new Map<string, Promise<UnnamedChange[] | null>>()
  private readonly patches = new Map<string, Promise<string | null>>()

  constructor(
    readonly ecosystem: string,
    readonly name: string,
    private readonly fetchImpl: typeof fetch,
  ) {}

  source(): Promise<ReleaseSource | null> {
    this.sourceP ??= releaseSource(this.ecosystem, this.name, this.fetchImpl) ?? Promise.resolve(null)
    return this.sourceP
  }

  private release(version: string): Promise<{ symbols: ReleaseSymbols; files: number; contents: Map<string, string> }> {
    let p = this.releases.get(version)
    if (!p) {
      p = this.source().then(async (source) => {
        if (!source) throw new Error(`no release source for ${this.ecosystem}/${this.name}`)
        const files = await source.fetchSource(version)
        // The contents stay for the session: the precondition reader (option-guards.ts)
        // reads the fix commit's hunks against them. The session is dropped per package.
        return { symbols: releaseSymbols(files), files: files.size, contents: files }
      })
      this.releases.set(version, p)
    }
    return p
  }

  /**
   * A fix commit's patch text, or null when it can't be fetched. Several advisories
   * often reference one commit, so it's read once per session. Never rejects.
   */
  commitPatch(commitUrl: string): Promise<string | null> {
    let p = this.patches.get(commitUrl)
    if (!p) {
      p = fetchCapped(this.fetchImpl, `${commitUrl}.patch`, 'text/plain', MAX_PATCH)
        .then((b) => Buffer.from(b).toString('utf8'))
        .catch(() => null)
      this.patches.set(commitUrl, p)
    }
    return p
  }

  /** A release's source files, package-relative. Rejects on a fetch or read failure. */
  async releaseFiles(version: string): Promise<Map<string, string>> {
    return (await this.release(version)).contents
  }

  /** The changed set between two releases, or null when neither has source. Rejects on a fetch or read failure. */
  changed(from: string, to: string): Promise<UnnamedChange[] | null> {
    const key = `${from}\u0000${to}`
    let p = this.diffs.get(key)
    if (!p) {
      p = Promise.all([this.release(from), this.release(to)]).then(([a, b]) =>
        a.files === 0 && b.files === 0 ? null : changedBetween(a.symbols, b.symbols),
      )
      this.diffs.set(key, p)
    }
    return p
  }
}
