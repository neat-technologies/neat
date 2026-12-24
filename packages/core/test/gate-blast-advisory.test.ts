import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { GateInput, NoRegressionGateVerdict, SecurityDiff } from '@neat.is/types'
import { runGateCommand } from '../src/gate-cli.js'
import { gateFromCheckouts } from '../src/pr-verdict.js'

// ADR-325 (Deniz, 2026-12-24, neat#2445): blast radius over the default limit only warns, unless
// the repo set its own. These run `neat gate` itself, over real extraction, so the flags, the
// verdict, the stored run and the exit code are checked where a caller reads them.

const cleanDiff = (): SecurityDiff =>
  ({
    advisories: 'mirror',
    asOf: '2026-12-24T00:00:00Z',
    stale: 0,
    errors: [],
    base: { ref: 'base', inventory: 0 },
    head: { ref: 'head', inventory: 0 },
    introduced: [],
    removed: [],
    stillPresent: [],
    context: { introduced: [], removed: [] },
  }) as SecurityDiff

describe('neat gate, checkout form: over the default limit warns (ADR-325)', () => {
  let root: string
  let baseDir: string
  let headDir: string

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-blast-'))
    baseDir = path.join(root, 'base', 'app')
    headDir = path.join(root, 'head', 'app')
    for (const d of [baseDir, headDir]) {
      await fs.mkdir(path.join(d, 'src'), { recursive: true })
      await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }))
      await fs.writeFile(path.join(d, 'src', 'index.ts'), 'export const start = 1\n')
    }
    // 60 changed source files on head: over the default 50, with nothing else wrong.
    for (let i = 0; i < 60; i++) {
      await fs.writeFile(path.join(baseDir, 'src', `m${i}.ts`), `export const v${i} = ${i}\n`)
      await fs.writeFile(path.join(headDir, 'src', `m${i}.ts`), `export const v${i} = ${i + 1}\n`)
    }
  })

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  const run = async (flags: string[]) => {
    const out: string[] = []
    const inputs: (GateInput | undefined)[] = []
    const code = await runGateCommand(['--base', baseDir, '--head', headDir, '--tests', 'pass', ...flags], {
      out: (s) => out.push(s),
      err: () => undefined,
      // The real gate over real extraction; only the advisory lookup (the one network step) is fixed.
      gate: (input) => {
        inputs.push(input.gate)
        return gateFromCheckouts({ ...input, providers: [], deps: { scanDiff: async () => cleanDiff() } })
      },
    })
    const verdict = JSON.parse(out.join('')) as NoRegressionGateVerdict
    return { code, verdict, gate: inputs[0], blast: verdict.conditions.find((c) => c.name === 'blast-radius')! }
  }

  it('with no limit set, passes (exit 0), shows the count, and lists blast-radius in advisory', async () => {
    const r = await run([])
    expect(r.gate?.blastRadius).toBeUndefined()
    expect(r.blast.status).toBe('fail')
    expect(r.blast.detail).toMatch(/^6\d file\(s\) .*\(ceiling 50\/10\)$/)
    expect(r.verdict.advisory).toEqual(['blast-radius'])
    expect(r.verdict.passed).toBe(true)
    expect(r.code).toBe(0)
  })

  it('the same change with --max-files 50 set fails (exit 1)', async () => {
    const r = await run(['--max-files', '50'])
    expect(r.gate?.blastRadius).toEqual({ maxFiles: 50 })
    expect(r.blast.status).toBe('fail')
    expect(r.verdict.advisory).toBeUndefined()
    expect(r.verdict.passed).toBe(false)
    expect(r.code).toBe(1)
  })

  it('setting only --max-services blocks on services alone: over the default file count still warns', async () => {
    const r = await run(['--max-services', '10'])
    expect(r.gate?.blastRadius).toEqual({ maxServices: 10 })
    expect(r.blast.status).toBe('fail')
    expect(r.verdict.advisory).toEqual(['blast-radius'])
    expect(r.code).toBe(0)
  })

  it('another condition failing still fails beside it', async () => {
    const out: string[] = []
    const code = await runGateCommand(['--base', baseDir, '--head', headDir, '--tests', 'fail'], {
      out: (s) => out.push(s),
      err: () => undefined,
      gate: (input) => gateFromCheckouts({ ...input, providers: [], deps: { scanDiff: async () => cleanDiff() } }),
    })
    const v = JSON.parse(out.join('')) as NoRegressionGateVerdict
    expect(v.advisory).toEqual(['blast-radius'])
    expect(v.passed).toBe(false)
    expect(code).toBe(1)
  })
})

describe('neat gate, ref form: the stored run and the summary say it warns (ADR-325)', () => {
  let repo: string
  let tmpRoot: string
  const sh = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString().trim()
  const warned = (): NoRegressionGateVerdict => ({
    conditions: [
      { name: 'blast-radius', status: 'fail', detail: '63 file(s) (41 changed, 22 depend on them), 4 service(s) (ceiling 50/10)' },
      { name: 'tests', status: 'pass', detail: 'ok' },
    ],
    findings: [],
    passed: true,
    advisory: ['blast-radius'],
  })

  beforeAll(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-blast-ref-'))
    repo = path.join(root, 'app')
    tmpRoot = path.join(root, 'scratch')
    await fs.mkdir(repo)
    await fs.mkdir(tmpRoot)
    sh(['init', '-q', '-b', 'main'])
    sh(['config', 'user.email', 't@example.com'])
    sh(['config', 'user.name', 't'])
    await fs.writeFile(path.join(repo, 'a.ts'), 'export const a = 1\n')
    sh(['add', 'a.ts'])
    sh(['commit', '-q', '-m', 'base'])
    sh(['checkout', '-q', '-b', 'feature'])
    await fs.writeFile(path.join(repo, 'b.ts'), 'export const b = 2\n')
    sh(['add', 'b.ts'])
    sh(['commit', '-q', '-m', 'feature'])
  })

  afterAll(async () => {
    await fs.rm(path.dirname(repo), { recursive: true, force: true })
  })

  it('a --sandbox run records the verdict\'s advisory list, blast-radius included, and exits 0', async () => {
    const out: string[] = []
    const inputs: (GateInput | undefined)[] = []
    const code = await runGateCommand(['--json', '--sandbox'], {
      cwd: repo,
      tmpRoot,
      out: (s) => out.push(s),
      err: () => undefined,
      gate: async (input) => {
        inputs.push(input.gate)
        return warned()
      },
    })
    expect(code).toBe(0)
    expect(inputs[0]?.blastRadius).toBeUndefined()
    const run = JSON.parse(out.join(''))
    expect(run.advisory).toEqual(['blast-radius'])
    expect(run.verdict.advisory).toEqual(['blast-radius'])
  })

  it('the summary says it only warns, and counts it as passing', async () => {
    const out: string[] = []
    await runGateCommand([], { cwd: repo, tmpRoot, out: (s) => out.push(s), err: () => undefined, gate: async () => warned() })
    const text = out.join('').replace(/\x1b\[[0-9;]*m/g, '')
    expect(text).toContain("Over NEAT's default limit, which only warns. Set your own limit to make it block.")
    expect(text).toContain('passed.')
  })
})
