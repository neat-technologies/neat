import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  budgetSpent,
  configureScanGuard,
  displayPath,
  contentHash,
  coverageNote,
  scanCoverage,
} from '../src/extract/scan-guard.js'
import { loadSourceFiles } from '../src/extract/calls/shared.js'
import { runGateCommand } from '../src/gate-cli.js'
import type { NoRegressionGateVerdict } from '@neat.is/types'
import { runSupervised, scanBudgetMs, DEFAULT_SCAN_BUDGET_SECONDS } from '../src/scan-supervisor.js'

// The scan guard and supervisor (#1821, #1822): a native parser crash costs one file,
// and a time budget turns an unbounded run into partial coverage, both reported in
// `coverage` (coverage.ts).

const here = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.resolve(here, '../dist/cli.cjs')

const dirs: string[] = []
async function tmp(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(d)
  return d
}
afterEach(async () => {
  configureScanGuard({})
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

describe('the scan guard in loadSourceFiles', () => {
  let svc: string
  beforeEach(async () => {
    svc = await tmp('neat-guard-')
    await fs.writeFile(path.join(svc, 'a.ts'), 'export const a = 1\n')
    await fs.writeFile(path.join(svc, 'b.ts'), 'export const b = 2\n')
  })

  it('leaves out a file whose content a restart named, and reports it', async () => {
    configureScanGuard({ skipHashes: [contentHash('export const b = 2\n')] })
    const files = await loadSourceFiles(svc)
    expect(files.map((f) => path.basename(f.path))).toEqual(['a.ts'])
    const cov = scanCoverage()!
    expect(cov.complete).toBe(false)
    expect(cov.skippedFiles).toHaveLength(1)
    expect(cov.skippedFiles![0]!.reason).toBe('native-abort')
    expect(cov.skippedFiles![0]!.path.endsWith('b.ts')).toBe(true)
  })

  it('records each file in hand before its content is used, under a supervisor', async () => {
    const progress = path.join(await tmp('neat-guard-progress-'), 'p.log')
    configureScanGuard({ progressFile: progress })
    const files = await loadSourceFiles(svc)
    expect(await fs.readFile(progress, 'utf8').catch(() => '')).toBe('')
    void files[1]!.content
    const line = (await fs.readFile(progress, 'utf8')).trim()
    expect(line).toBe(`${contentHash(files[1]!.content)}\t${files[1]!.path}`)
  })

  it('reads no more files once the budget is spent, and names the phase it cut', async () => {
    configureScanGuard({ deadline: Date.now() - 1, limitMs: 1000 })
    async function addExamplePhase() {
      return loadSourceFiles(svc)
    }
    expect(await addExamplePhase()).toEqual([])
    expect(scanCoverage()).toEqual({ complete: false, budget: { limitMs: 1000, stoppedInPhase: 'addExamplePhase' } })
    expect(coverageNote(scanCoverage())).toBe('coverage incomplete: the 1s budget ran out in addExamplePhase')
  })

  it('keeps a skipped file in the report when the budget stops the walk before it', async () => {
    const b = path.join(svc, 'b.ts')
    configureScanGuard({ skipHashes: [{ hash: contentHash('export const b = 2\n'), path: b }], deadline: Date.now() - 1, limitMs: 1000 })
    expect(await loadSourceFiles(svc)).toEqual([])
    expect(scanCoverage()!.skippedFiles).toEqual([{ path: displayPath(b), reason: 'native-abort' }])
  })

  it('reports complete coverage when nothing was cut, and nothing at all when no guard was set up', async () => {
    configureScanGuard({ deadline: Date.now() + 60_000, limitMs: 60_000 })
    expect(budgetSpent()).toBe(false)
    await loadSourceFiles(svc)
    expect(scanCoverage()).toEqual({ complete: true })
  })
})

describe('displayPath', () => {
  it('is relative to the repository the file sits in, not the cwd', async () => {
    const repo = await fs.mkdtemp(path.join(here, '.tmp-display-'))
    dirs.push(repo)
    await fs.mkdir(path.join(repo, '.git'))
    await fs.mkdir(path.join(repo, 'src'))
    expect(displayPath(path.join(repo, 'src', 'a.ts'))).toBe('src/a.ts')
  })
})

describe('the gate under a budget (ADR-282 decision 3, ruled 2026-12-01)', () => {
  const passing: NoRegressionGateVerdict = {
    conditions: [
      { name: 'blast-radius', status: 'pass', detail: '1 file(s)' },
      { name: 'tests', status: 'pass', detail: 'attested' },
      { name: 'no-new-divergence', status: 'pass', detail: 'none' },
      { name: 'security', status: 'pass', detail: 'no known vulnerability introduced' },
    ],
    findings: [],
    passed: true,
  }
  async function runGate(cut: string, extra: string[] = []) {
    const base = await tmp('neat-gate-base-')
    const head = await tmp('neat-gate-head-')
    configureScanGuard({ deadline: Date.now() - 1, limitMs: 2000 })
    const out: string[] = []
    const phase = { [cut]: async () => loadSourceFiles(base) }[cut]!
    const code = await runGateCommand(['--base', base, '--head', head, '--max-files', '5', '--max-services', '2', ...extra], {
      gate: async () => {
        await phase()
        return passing
      },
      out: (s) => out.push(s),
      err: () => undefined,
    })
    return { code, verdict: JSON.parse(out.join('')) as NoRegressionGateVerdict }
  }

  // Any budget cut makes a passing security unknown (ADR-282, ruled 2026-12-01),
  // whichever phase it cut first; the other conditions keep deciding on what was read.
  it('reports security unknown, and fails, whichever phase the budget cut', async () => {
    for (const phase of ['addDependencyImports', 'addRoutes', 'addFirestoreRules']) {
      const { code, verdict } = await runGate(phase)
      expect(verdict.conditions.find((c) => c.name === 'security')!.status, phase).toBe('unknown')
      expect(verdict.conditions.filter((c) => c.name !== 'security').every((c) => c.status === 'pass'), phase).toBe(true)
      expect(verdict.passed, phase).toBe(false)
      expect(code, phase).toBe(1)
      expect(verdict.coverage?.budget?.stoppedInPhase, phase).toBe(phase)
    }
  })

  it('leaves security passing when the budget did not run out', async () => {
    configureScanGuard({ deadline: Date.now() + 60_000, limitMs: 60_000 })
    const out: string[] = []
    const code = await runGateCommand(['--base', await tmp('neat-gate-base-'), '--head', await tmp('neat-gate-head-'), '--max-files', '5', '--max-services', '2'], {
      gate: async () => passing,
      out: (s) => out.push(s),
      err: () => undefined,
    })
    const verdict = JSON.parse(out.join('')) as NoRegressionGateVerdict
    expect(code).toBe(0)
    expect(verdict.conditions.find((c) => c.name === 'security')!.status).toBe('pass')
  })

  it('accepts --budget=N', async () => {
    const { code } = await runGate('addRoutes', ['--budget=5'])
    expect(code).toBe(1)
  })
})

describe('scanBudgetMs', () => {
  it('reads --budget, then the env, then the default, with 0 for none', () => {
    expect(scanBudgetMs(['security', 'scan', '--budget', '30'], {})).toBe(30_000)
    expect(scanBudgetMs(['gate', '--budget=0'], {})).toBeNull()
    expect(scanBudgetMs([], { NEAT_SCAN_BUDGET_SECONDS: '12' })).toBe(12_000)
    expect(scanBudgetMs([], {})).toBe(DEFAULT_SCAN_BUDGET_SECONDS * 1000)
    expect(() => scanBudgetMs(['--budget', 'soon'], {})).toThrow(/whole seconds/)
  })

  it('treats a --budget with no value as a usage error', () => {
    expect(() => scanBudgetMs(['security', 'scan', '--budget'], {})).toThrow(/needs a value/)
    expect(() => scanBudgetMs(['gate', '--budget', '--json'], {})).toThrow(/needs a value/)
    expect(() => scanBudgetMs(['gate', '--budget='], {})).toThrow(/needs a value/)
  })
})

describe('runSupervised', () => {
  // A stand-in worker: it "crashes" (aborts) on the file whose hash is CRASH_HASH unless
  // the supervisor has put that hash in NEAT_SCAN_SKIP, the way a real worker would
  // after recording the file in hand.
  const WORKER = `
const fs = require('fs')
const skip = JSON.parse(process.env.NEAT_SCAN_SKIP || '[]')
const hashes = (process.env.CRASH_HASHES || '').split(',').filter(Boolean)
if (process.env.DUMP_TMP) { process.stdout.write(JSON.stringify({ TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, os: require('os').tmpdir() })); process.exit(0) }
if (process.env.MARK) {
  const f = require('path').join(require('os').tmpdir(), 'neat-gate-leftover')
  fs.writeFileSync(f, 'x')
  fs.appendFileSync(process.env.MARK, f + '\\n')
}
if (process.env.SELF_KILL) { process.stdout.write('partial'); process.kill(process.pid, 'SIGKILL') }
for (const h of hashes) {
  if (skip.some((s) => (s.hash || s) === h)) continue
  fs.appendFileSync(process.env.NEAT_SCAN_PROGRESS, h + '\\t/repo/' + h.slice(0, 6) + '.rb\\n')
  process.chdir(require('os').tmpdir())
  process.abort()
}
process.stdout.write(JSON.stringify({ ok: true, skipped: skip.length, deadline: process.env.NEAT_SCAN_DEADLINE || null }))
`
  async function worker(): Promise<string> {
    const d = await tmp('neat-sup-')
    const f = path.join(d, 'worker.cjs')
    await fs.writeFile(f, WORKER)
    return f
  }
  const h = (c: string) => c.repeat(64)

  it('restarts past each crashing file and passes the clean output through', async () => {
    const out: string[] = []
    const err: string[] = []
    const code = await runSupervised([], {
      scriptPath: await worker(),
      env: { ...process.env, CRASH_HASHES: `${h('a')},${h('b')}` },
      deadline: 123,
      limitMs: 1000,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    })
    expect(code).toBe(0)
    expect(JSON.parse(out.join(''))).toEqual({ ok: true, skipped: 2, deadline: '123' })
    expect(err.join('')).toMatch(/crashed on \/repo\/aaaaaa\.rb.*retrying[\s\S]*crashed on \/repo\/bbbbbb\.rb/)
  })

  // Node's os.tmpdir() reads TMPDIR on POSIX and TEMP, then TMP, on Windows.
  it('points every temp variable the worker could read at the swept directory', async () => {
    const out: string[] = []
    const code = await runSupervised([], { scriptPath: await worker(), env: { ...process.env, DUMP_TMP: '1' }, out: (s) => out.push(s), err: () => undefined })
    expect(code).toBe(0)
    const seen = JSON.parse(out.join('')) as Record<string, string>
    expect(seen.TMPDIR).toMatch(/neat-scan-progress-[^/\\]+[/\\]tmp$/)
    expect(seen.TEMP).toBe(seen.TMPDIR)
    expect(seen.TMP).toBe(seen.TMPDIR)
    expect(seen.os).toBe(seen.TMPDIR)
  })

  it('sweeps the temp checkouts a crashed attempt left behind', async () => {
    const mark = path.join(await tmp('neat-sup-mark-'), 'm.log')
    const code = await runSupervised([], {
      scriptPath: await worker(),
      env: { ...process.env, CRASH_HASHES: h('a'), MARK: mark },
      out: () => undefined,
      err: () => undefined,
    })
    expect(code).toBe(0)
    const left = (await fs.readFile(mark, 'utf8')).trim().split('\n')
    expect(left).toHaveLength(2)
    for (const f of left) expect(existsSync(f)).toBe(false)
  })

  it('passes no output through from a worker killed by a signal that is not a crash', async () => {
    const out: string[] = []
    const err: string[] = []
    const code = await runSupervised([], {
      scriptPath: await worker(),
      env: { ...process.env, SELF_KILL: '1' },
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    })
    expect(code).toBe(1)
    expect(out.join('')).toBe('')
    expect(err.join('')).toMatch(/stopped by SIGKILL/)
  })

  it('fails closed when the worker keeps crashing past the restart limit', async () => {
    const hashes = Array.from({ length: 7 }, (_, i) => h(String.fromCharCode(97 + i))).join(',')
    const err: string[] = []
    const out: string[] = []
    const code = await runSupervised([], {
      scriptPath: await worker(),
      env: { ...process.env, CRASH_HASHES: hashes },
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    })
    expect(code).toBe(1)
    expect(out.join('')).toBe('')
    expect(err.join('')).toMatch(/giving up/)
  })
})

describe('end to end through the built CLI', () => {
  // A real Ruby file that aborts tree-sitter-ruby's native scanner: a heredoc word over
  // 255 characters wraps the one-byte length the scanner serializes, and deserialize
  // asserts. try/catch can't catch it; only the supervisor survives it.
  async function crashRepo(): Promise<string> {
    const root = await tmp('neat-crash-repo-')
    await fs.mkdir(path.join(root, 'app', 'lib'), { recursive: true })
    await fs.writeFile(path.join(root, 'app', 'Gemfile'), 'source "https://rubygems.org"\ngem "rack", "2.0.0"\n')
    const word = 'A'.repeat(300)
    await fs.writeFile(path.join(root, 'app', 'lib', 'boom.rb'), `def boom\n  x = <<${word}\nbody\n${word}\nend\n`)
    await fs.writeFile(path.join(root, 'app', 'lib', 'fine.rb'), 'def fine\n  1\nend\n')
    return root
  }
  const env = (root: string, extra: Record<string, string> = {}) => ({
    ...process.env,
    NEAT_HOME: path.join(root, '.home'),
    NEAT_ADVISORIES: 'off',
    ...extra,
  })

  it.skipIf(!existsSync(CLI))('neat security scan survives a native abort, skips the file and says so in coverage', async () => {
    const root = await crashRepo()
    const unsupervised = spawnSync(process.execPath, [CLI, 'security', 'scan', 'app', '--json'], {
      cwd: root,
      env: env(root, { NEAT_SCAN_SUPERVISE: '0' }),
      encoding: 'utf8',
    })
    expect(unsupervised.signal === 'SIGABRT' || unsupervised.status === 134).toBe(true)
    const res = spawnSync(process.execPath, [CLI, 'security', 'scan', 'app', '--json'], { cwd: root, env: env(root), encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect(JSON.parse(res.stdout).coverage).toEqual({
      complete: false,
      skippedFiles: [{ path: 'app/lib/boom.rb', reason: 'native-abort' }],
    })
    expect(res.stderr).toContain('coverage incomplete')
  }, 120_000)

  it.skipIf(!existsSync(CLI))('neat gate reports the skip on the verdict without failing it for that', async () => {
    const root = await crashRepo()
    const sh = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
    sh(['init', '-q', '-b', 'main'])
    sh(['config', 'user.email', 't@example.com'])
    sh(['config', 'user.name', 't'])
    sh(['add', '.'])
    sh(['commit', '-q', '-m', 'base'])
    const res = spawnSync(process.execPath, [CLI, 'gate', '--base', 'HEAD', '--tests', 'pass', '--json'], {
      cwd: path.join(root, 'app'),
      env: env(root),
      encoding: 'utf8',
    })
    const run = JSON.parse(res.stdout)
    expect(run.verdict.coverage).toEqual({
      complete: false,
      // Repo-relative on both sides: the base checkout and the working tree name it alike.
      skippedFiles: [{ path: 'app/lib/boom.rb', reason: 'native-abort' }],
    })
    // Coverage is a note: the verdict's conditions decide `passed` as they always did.
    expect(run.verdict.conditions.map((c: { name: string }) => c.name)).toContain('blast-radius')
  }, 120_000)
})
