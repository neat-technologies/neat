import { promises as fs, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { GITHUB_WORKFLOWS_DIR, insideCheckout, isPart, pathsReach, readGithubActions, suiteGroup, testsOf, type ReadOptions } from './github-actions.js'
import type { CiFiles, CiJobPlan, CiRead } from './plan.js'
import { limitedTo } from './shell.js'
import { CI_FILE_MAX_BYTES } from './yaml.js'

// Reading a checkout's CI (sandbox-qa.md section 3, ADR-326): the files off disk, through the
// reader for whichever CI wrote them. A second CI system is one more entry in SYSTEMS.

const MAX_FILES = 250
const MAX_TOTAL_BYTES = 4 * 1024 * 1024

interface System {
  /** The folder its files sit in, and which of them are its own. */
  dir: string
  file: RegExp
  read(files: CiFiles, opts: ReadOptions): CiRead
}

const SYSTEMS: readonly System[] = [{ dir: GITHUB_WORKFLOWS_DIR, file: /\.ya?ml$/, read: readGithubActions }]

/** A regular file inside the checkout, up to the size limit. A link that leaves the checkout isn't followed. */
function readInside(root: string, rel: string): { text: string } | { why: 'file-too-large' | 'unreadable-file' } {
  try {
    const at = realpathSync(path.join(root, rel))
    if (!at.startsWith(realpathSync(root) + path.sep)) return { why: 'unreadable-file' }
    const st = statSync(at)
    if (!st.isFile()) return { why: 'unreadable-file' }
    if (st.size > CI_FILE_MAX_BYTES) return { why: 'file-too-large' }
    return { text: readFileSync(at, 'utf8') }
  } catch {
    return { why: 'unreadable-file' }
  }
}

/** What the checkout at `dir` says in its CI files. A checkout with none is `found: false`. */
export async function readCi(dir: string, opts: ReadOptions = {}): Promise<CiRead> {
  for (const system of SYSTEMS) {
    const names = (await fs.readdir(path.join(dir, system.dir)).catch(() => [] as string[])).filter((n) => system.file.test(n)).sort()
    if (names.length === 0) continue
    let bytes = 0
    let taken = 0
    const workflows: CiFiles['workflows'] = []
    for (const name of names.slice(0, MAX_FILES)) {
      const rel = `${system.dir}/${name}`
      const got = readInside(dir, rel)
      if ('text' in got && (bytes += got.text.length) > MAX_TOTAL_BYTES) break
      taken++
      workflows.push('text' in got ? { path: rel, text: got.text } : { path: rel, text: null, why: got.why })
    }
    return system.read(
      {
        workflows,
        truncated: taken < names.length,
        read: (rel) => {
          const inside = insideCheckout('.', rel)
          const got = inside === null ? null : readInside(dir, inside)
          return got && 'text' in got ? got.text : null
        },
      },
      opts,
    )
  }
  return { found: false, jobs: [], unread: [] }
}

/** The folder a job's tests are limited to, '.' for the whole repo, null when nothing here says where a named package sits. */
export function testFolder(job: CiJobPlan, packages: ReadonlyMap<string, string> = new Map()): string | null {
  if (!isPart(job)) return '.'
  const step = job.steps.find((s) => s.kind === 'test')!
  const to = limitedTo(step.script)
  if (to === null) return step.cwd
  if ('dir' in to) return insideCheckout(step.cwd, to.dir)
  const name = to.name.replace(/^\.\.\.|\.\.\.$/g, '')
  return packages.get(name) ?? (name.startsWith('./') ? insideCheckout('.', name) : null)
}

const under = (dir: string | null, file: string): boolean => dir === '.' || (dir !== null && file.startsWith(`${dir}/`))

export interface CiChoice {
  job: CiJobPlan
  /** Follow it before today's rules. Otherwise it is only for a repo those have no test command for. */
  first: boolean
  /** Whether the change touches the folder its tests are limited to. */
  touched: boolean
}

/**
 * The one job a run follows (sandbox-qa.md section 3, ADR-326), or null when CI's jobs aren't a
 * fair stand-in for the repo's tests: the repo's own unit tests are in a job NEAT couldn't read,
 * the ones it could read test something beside the app, they need services beside them that
 * nothing starts, or CI runs them in an image of its own. Of the rest, one CI would start for this change comes first, then one whose
 * folder the change touches.
 */
export function chooseCiJob(read: CiRead, changedPaths: readonly string[] = [], packages: ReadonlyMap<string, string> = new Map()): CiChoice | null {
  const needsMore = (j: CiJobPlan): boolean => j.unread.some((u) => u.why === 'own-container') || suiteGroup(j.suite) > 0 && (j.services.length > 0 || j.unread.some((u) => u.why === 'needs-docker' || u.why === 'background-process'))
  const usable = read.jobs.filter((j) => !j.beside && !needsMore(j))
  const best = usable[0]
  if (!best) return null
  const lost = [...read.unread, ...read.jobs.flatMap((j) => j.unread)].some((u) => u.tests)
  const peers = usable.filter((j) => suiteGroup(j.suite) === suiteGroup(best.suite))
  const touches = (j: CiJobPlan): boolean => changedPaths.some((p) => under(testFolder(j, packages), p))
  const started = peers.filter((j) => pathsReach(j.paths, changedPaths))
  const placed = started.find((j) => testFolder(j, packages) !== '.' && changedPaths.length > 0 && changedPaths.every((p) => under(testFolder(j, packages), p)))
  const job = placed ?? started.find((j) => testFolder(j, packages) === '.') ?? started.find(touches) ?? started[0] ?? best
  const folder = testFolder(job, packages)
  const whole = folder === '.' || (changedPaths.length > 0 && changedPaths.every((p) => under(folder, p)))
  // A job limited to one folder that holds the whole change is that change's tests, whatever else went unread.
  if (lost && !(whole && folder !== '.')) return null
  // Before today's rules only when the job is all of the repo's unit tests, or all of the change's:
  // one of several test jobs, or one part of a split suite, covers less than they do.
  const others = peers.some((j) => j !== job && JSON.stringify(testsOf(j)) !== JSON.stringify(testsOf(job)))
  // Nor when CI starts services beside it: its tests likely need them, and nothing starts them here.
  const first = suiteGroup(job.suite) === 0 && job.services.length === 0 && whole && (job === placed || !others) && (job.matrix?.same ?? true)
  return { job, first, touched: folder === '.' || touches(job) }
}
