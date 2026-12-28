// A change's code is compared from where its branch was cut (the merge base), and held to the rules its base branch
// has now (no-regression-gate.md section 1). Without the second half, a branch cut from an old commit would be held
// to that commit's rules. So the base's rule files are laid over both checkouts before anything reads them.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { treeLinksLeftOut } from './copy-links.js'
import { normalizeSpecPath } from './openapi.js'

/** Every file a check reads its rules from, relative to the repository's root. */
export const RULE_FILES = ['policy.json', '.neat/conditions.json', '.neat/recon.yml', '.neat/qa.json', '.neat/stubs.json', '.neat/traffic.json'] as const

/** A file's bytes, `null` when it isn't there, or `odd` when a link or a directory stands in its way. */
type Read = Buffer | null | 'odd'

/**
 * Lay the base's rules (`rulesDir`) over the merge base's checkout and the head's. A file the branch didn't touch
 * since the merge base becomes the base's on both sides. One it edited becomes the base's on the merge base's side,
 * and on the head's keeps the branch's edits: for `policy.json` and the conditions, entry by entry, so an edit to one
 * rule never drops another the base has gained.
 *
 * False, with nothing written, when a rule file is behind a link in any of the three: the caller then compares with
 * the base itself, whose rules need no laying over.
 */
export async function holdToBaseRules(dirs: { rulesDir: string; baseDir: string; headDir: string }): Promise<boolean> {
  const files: string[] = [...RULE_FILES]
  for (const spec of await specsNamed(dirs.rulesDir)) if (!files.includes(spec)) files.push(spec)
  const writes: { dir: string; file: string; content: Buffer | null }[] = []
  for (const file of files) {
    const rules = await readPlain(dirs.rulesDir, file)
    const base = await readPlain(dirs.baseDir, file)
    const head = await readPlain(dirs.headDir, file)
    if (rules === 'odd' || base === 'odd' || head === 'odd') return false
    // A spec is the code's own description, so each side keeps its copy. One the base has gained since is needed by
    // the rule that came with it.
    if (!(RULE_FILES as readonly string[]).includes(file)) {
      if (rules && !base && !head) for (const dir of [dirs.baseDir, dirs.headDir]) writes.push({ dir, file, content: rules })
      continue
    }
    if (!same(rules, base)) writes.push({ dir: dirs.baseDir, file, content: rules })
    const kept = same(head, base) ? rules : withBranchEdits(file, rules, base, head)
    if (!same(kept, head)) writes.push({ dir: dirs.headDir, file, content: kept })
  }
  for (const w of writes) {
    const at = path.join(w.dir, ...w.file.split('/'))
    if (w.content === null) {
      await fs.rm(at, { force: true })
      continue
    }
    await fs.mkdir(path.dirname(at), { recursive: true })
    await fs.writeFile(at, w.content)
  }
  return true
}

function same(a: Buffer | null, b: Buffer | null): boolean {
  return a === null || b === null ? a === b : a.equals(b)
}

/** The branch's version of a file it edited, over the base's. A file that isn't a list of entries stays the branch's. */
function withBranchEdits(file: string, rules: Buffer | null, base: Buffer | null, head: Buffer | null): Buffer | null {
  if (rules === null || same(rules, base)) return head
  if (file === 'policy.json') {
    const byId = (b: Buffer | null) => entriesOf(b === null ? [] : listIn(parse(b), 'policies'), (p) => (p as { id?: unknown } | null)?.id)
    const merged = mergeEntries(byId(rules), byId(base), head === null ? new Map() : byId(head))
    if (!merged) return head
    return json({ ...(parse(rules) as object), policies: merged })
  }
  if (file === '.neat/conditions.json') {
    const byValue = (b: Buffer | null) => entriesOf(b === null ? [] : parse(b), (c) => JSON.stringify(c))
    const merged = mergeEntries(byValue(rules), byValue(base), head === null ? new Map() : byValue(head))
    if (!merged) return head
    return merged.length > 0 ? json(merged) : null
  }
  // Read from both sides, and only the base's side may relax a check (recon-suite.md section 3).
  return head
}

type Entries = Map<string, unknown>

/** The base's entries, with the branch's own additions, edits and removals since the merge base. */
function mergeEntries(rules: Entries | undefined, base: Entries | undefined, head: Entries | undefined): unknown[] | undefined {
  if (!rules || !base || !head) return undefined
  const out: unknown[] = []
  for (const key of new Set([...rules.keys(), ...head.keys()])) {
    const edited = JSON.stringify(head.get(key)) !== JSON.stringify(base.get(key))
    const entry = edited ? head.get(key) : rules.get(key)
    if (entry !== undefined) out.push(entry)
  }
  return out
}

function entriesOf(list: unknown, keyOf: (entry: unknown) => unknown): Entries | undefined {
  if (!Array.isArray(list)) return undefined
  const out: Entries = new Map()
  for (const entry of list) {
    const key = keyOf(entry)
    if (typeof key !== 'string' || (out.has(key) && JSON.stringify(out.get(key)) !== JSON.stringify(entry))) return undefined
    out.set(key, entry)
  }
  return out
}

const listIn = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>)[key] : undefined)
const json = (v: unknown): Buffer => Buffer.from(`${JSON.stringify(v, null, 2)}\n`)

function parse(b: Buffer): unknown {
  try {
    return JSON.parse(b.toString('utf8'))
  } catch {
    return undefined
  }
}

/** The specs the base's `openapi` rules name, those inside the repository. */
async function specsNamed(rulesDir: string): Promise<string[]> {
  const read = await readPlain(rulesDir, 'policy.json')
  const policies = Buffer.isBuffer(read) ? listIn(parse(read), 'policies') : undefined
  if (!Array.isArray(policies)) return []
  return policies.flatMap((p) => {
    const rule = (p as { rule?: { type?: unknown; spec?: unknown } } | null)?.rule
    if (rule?.type !== 'openapi' || typeof rule.spec !== 'string') return []
    const file = normalizeSpecPath(rule.spec)
    return file === '..' || file.startsWith('../') || path.posix.isAbsolute(file) ? [] : [file]
  })
}

async function readPlain(dir: string, file: string): Promise<Read> {
  if (treeLinksLeftOut(dir).some((l) => l === file || file.startsWith(`${l}/`))) return 'odd'
  const parts = file.split('/')
  let at = dir
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part)
    const s = await fs.lstat(at).catch(() => null)
    if (!s) return null
    if (i < parts.length - 1 ? !s.isDirectory() : !s.isFile()) return 'odd'
  }
  return fs.readFile(at)
}
