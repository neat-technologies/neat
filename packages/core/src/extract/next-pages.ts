import { promises as fs } from 'node:fs'
import path from 'node:path'
import { toPosix, walkSourceFiles } from './calls/shared.js'
import { canonicalizeTemplate } from '../identity/route.js'
import { isTestOrFixturePath } from './shared.js'
import { budgetSpent } from './scan-guard.js'

// The pages a Next.js app declares (static-extraction.md, "Next.js pages", neat#2452). A page is a
// file, so nothing is parsed: its path under `app/` or `pages/` is its URL. The segment mapping is
// the one the `route.*` reader uses; what differs for pages is said beside each rule.

const PAGE_EXTENSION = /\.(?:js|jsx|ts|tsx|mdx)$/
const APP_PAGE = /^page\.(?:js|jsx|ts|tsx|mdx)$/
const NEXT_CONFIG = /^next\.config\.(?:js|mjs|cjs|ts|mts)$/
// Files under `pages/` that Next never serves at their own path.
const PAGES_SPECIAL = new Set(['_app', '_document', '_error', '_middleware', '404', '500'])
// `(.)photo`, `(..)photo`, `(..)(..)photo`, `(...)photo`: shown in place of another page's URL.
const INTERCEPTING = /^\(\.{1,3}\)/

// Convert one Next path segment to its template form: route groups `(group)`
// drop out, `[...slug]` / `[[...slug]]` catch-alls and `[id]` dynamics become
// `:name`, everything else stays literal.
export function nextSegment(seg: string): string | null {
  if (seg.startsWith('(') && seg.endsWith(')')) return null // route group: not in the URL
  const catchAll = seg.match(/^\[\[?\.\.\.(.+?)\]?\]$/)
  if (catchAll) return ':' + catchAll[1]
  const dynamic = seg.match(/^\[(.+?)\]$/)
  if (dynamic) return ':' + dynamic[1]
  return seg
}

export interface NextPage {
  pathTemplate: string
  /** The page file, relative to the service, forward slashes. */
  file: string
  line: number
  snippet: string
}

/** An App Router page's template from the segments between `app/` and `page.*`, or null when it has no URL of its own. */
function appTemplate(segments: readonly string[]): { template: string; slot: boolean } | null {
  const parts: string[] = []
  let slot = false
  for (const seg of segments) {
    if (seg.startsWith('_') || INTERCEPTING.test(seg)) return null
    if (seg.startsWith('@')) {
      slot = true
      continue
    }
    const mapped = nextSegment(seg.replace(/^%5F/i, '_'))
    if (mapped !== null) parts.push(mapped)
  }
  return { template: canonicalizeTemplate('/' + parts.join('/')), slot }
}

/** A pages-router file's template from its segments under `pages/`, or null when it isn't a page. */
function pagesTemplate(segments: readonly string[]): string | null {
  if (segments[0] === 'api' || segments[0]?.replace(PAGE_EXTENSION, '') === 'api') return null
  const last = segments[segments.length - 1]!
  if (last.endsWith('.d.ts')) return null
  const name = last.replace(PAGE_EXTENSION, '')
  if (PAGES_SPECIAL.has(name) && (segments.length === 1 || name.startsWith('_'))) return null
  // A route group is an App Router idea: in `pages/` a parenthesised name is a literal segment.
  const parts = [...segments.slice(0, -1), ...(name === 'index' ? [] : [name])].map((s) => nextSegment(s) ?? s)
  return canonicalizeTemplate('/' + parts.join('/'))
}

/**
 * The page templates among a service's files (relative, forward slashes), one per URL. `files` holds
 * every candidate page file and every `next.config.*`, which says where a Next app nested in the
 * service starts. Sorted by file, a page outside any slot before one inside.
 */
export function nextPageFiles(files: readonly string[]): Array<{ pathTemplate: string; file: string }> {
  const roots = new Set<string>([''])
  for (const f of files) if (NEXT_CONFIG.test(path.posix.basename(f))) roots.add(path.posix.dirname(f) === '.' ? '' : `${path.posix.dirname(f)}/`)
  const found: Array<{ pathTemplate: string; file: string; slot: boolean }> = []
  for (const root of [...roots].sort()) {
    for (const kind of ['app', 'pages'] as const) {
      // Next reads `src/app` only when there is no `app` beside it, and the same for `pages`.
      const dir = [`${root}${kind}/`, `${root}src/${kind}/`].find((d) => files.some((f) => f.startsWith(d)))
      if (dir === undefined) continue
      for (const file of files) {
        if (!file.startsWith(dir) || !PAGE_EXTENSION.test(file)) continue
        const segments = file.slice(dir.length).split('/')
        if (kind === 'app') {
          if (!APP_PAGE.test(segments[segments.length - 1]!)) continue
          const t = appTemplate(segments.slice(0, -1))
          if (t) found.push({ pathTemplate: t.template, file, slot: t.slot })
        } else {
          const template = pagesTemplate(segments)
          if (template !== null) found.push({ pathTemplate: template, file, slot: false })
        }
      }
    }
  }
  found.sort((a, b) => Number(a.slot) - Number(b.slot) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  const seen = new Set<string>()
  return found.filter((p) => !seen.has(p.pathTemplate) && seen.add(p.pathTemplate)).map(({ pathTemplate, file }) => ({ pathTemplate, file }))
}

/** The pages of one service, read from disk with the same walk, ignore rules and test-scope exclusion its routes get. */
export async function readNextPages(dir: string, excludeDirs: string[] = []): Promise<NextPage[]> {
  if (budgetSpent()) return []
  const files = (await walkSourceFiles(dir, excludeDirs, (name) => PAGE_EXTENSION.test(name) || NEXT_CONFIG.test(name)))
    .map((f) => toPosix(path.relative(dir, f)))
    .filter((f) => !isTestOrFixturePath(f))
  const out: NextPage[] = []
  for (const { pathTemplate, file } of nextPageFiles(files)) {
    const lines = (await fs.readFile(path.join(dir, file), 'utf8').catch(() => '')).split('\n')
    // The default export is the page. A re-export or an .mdx page has none to point at: line 1.
    const at = Math.max(0, lines.findIndex((l) => /^\s*export\s+default\b/.test(l)))
    out.push({ pathTemplate, file, line: at + 1, snippet: (lines[at] ?? '').trim().slice(0, 200) })
  }
  return out
}
