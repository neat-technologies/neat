import { MultiDirectedGraph } from 'graphology'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import type { GateRunRecord, NoRegressionGateVerdict, SecurityDiff } from '@neat.is/types'
import { TESTS_LEFT_TO_CI, runGateCommand, sandboxProviders } from '../src/gate-cli.js'
import { advisoryConditionNames, gateFromCheckouts, type GateCheckoutsDeps } from '../src/pr-verdict.js'
import type { EvaluatedCondition } from '../src/gate-providers.js'
import { findingsAdvisoryOf } from '../src/recon-worker.js'

// No test here may wait on the machine's Docker: a busy daemon can take seconds to answer. This one is up,
// answers nothing but its version, and keeps what it was asked.
const docker = vi.hoisted(() => ({ asked: [] as string[] }))
vi.mock('../src/sandbox/docker.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/docker.js')>()),
  spawnExec: async (cmd: string, args: string[]) => {
    docker.asked.push([cmd, args[0]].join(' '))
    return { code: args[0] === 'version' ? 0 : 1, timedOut: false, stdout: '', stderr: '', durationMs: 0 }
  },
}))

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// `neat gate` (docs/contracts/no-regression-gate.md, cli-surface.md): the no-regression
// gate (ADR-277) as one verdict and one exit code, in the ref form people and agents run
// and the checkout form neat-action shells to.

const cleanDiff = (over: Partial<SecurityDiff> = {}): SecurityDiff =>
  ({
    advisories: 'mirror',
    asOf: '2026-11-16T00:00:00Z',
    stale: 0,
    errors: [],
    base: { ref: 'base', inventory: 0 },
    head: { ref: 'head', inventory: 0 },
    introduced: [],
    removed: [],
    stillPresent: [],
    context: { introduced: [], removed: [] },
    ...over,
  }) as SecurityDiff

// An extractor that writes nothing: the scratch graphs stay empty, so the gate's
// graph-derived conditions (blast radius, no-new-divergence) are clean and the test
// drives tests/security through the inputs.
const emptyExtract: GateCheckoutsDeps['extract'] = async () => ({ extractionErrors: 0, skippedFiles: 0 })

describe('neat gate is public', () => {
  it('is listed in usage() and is not a query verb', async () => {
    const cli = await fs.readFile(path.join(__dirname, '..', 'src', 'cli.ts'), 'utf8')
    const usageBody = cli.match(/function usage\(\)[\s\S]*?\n\}/)?.[0] ?? ''
    expect(usageBody).toMatch(/console\.log\('\s*gate\b/)
    // Importing cli.ts cold loads the whole CLI. That takes 2-3 s alone and can pass
    // the default 5 s under a full parallel run, so this test gets more room.
    const { QUERY_VERBS } = await import('../src/cli.js')
    expect([...QUERY_VERBS]).not.toContain('gate')
  }, 30_000)

  it('is documented in cli-surface.md', async () => {
    const surface = await fs.readFile(
      path.join(__dirname, '..', '..', '..', 'docs', 'contracts', 'cli-surface.md'),
      'utf8',
    )
    expect(surface).toMatch(/## `neat gate/)
  })
})

describe('runGateCommand usage', () => {
  it('exits 2 when only one side is a checkout directory', async () => {
    expect(await runGateCommand(['--base', '/tmp', '--max-files', '10'], { out: () => undefined, err: () => undefined })).toBe(2)
  })

  it('exits 2 on a non-integer ceiling', async () => {
    expect(
      await runGateCommand(['--base', '/tmp', '--head', '/tmp', '--max-files', 'lots', '--max-services', '10']),
    ).toBe(2)
  })

  it('exits 2 on a ceiling below one', async () => {
    expect(
      await runGateCommand(['--base', '/tmp', '--head', '/tmp', '--max-files', '0', '--max-services', '10']),
    ).toBe(2)
  })

  it('exits 2 on a --tests value other than pass or fail', async () => {
    expect(
      await runGateCommand([
        '--base', '/tmp', '--head', '/tmp', '--max-files', '10', '--max-services', '10', '--tests', 'maybe',
      ]),
    ).toBe(2)
  })

  it('exits 2 when --sandbox is given twice', async () => {
    const base = ['--base', '/tmp', '--head', '/tmp', '--max-files', '10', '--max-services', '10']
    expect(await runGateCommand([...base, '--sandbox', '--sandbox'])).toBe(2)
  })

  it('exits 2 on --steps without --sandbox, or with a file that cannot be read', async () => {
    const base = ['--base', '/tmp', '--head', '/tmp', '--max-files', '10', '--max-services', '10']
    expect(await runGateCommand([...base, '--steps', '/tmp/steps.json'])).toBe(2)
    expect(await runGateCommand([...base, '--sandbox', '--steps', '/nonexistent/steps.json'])).toBe(2)
  })

  it('exits 2 on --findings without --sandbox, or with a file that cannot be read (recon-findings.md section 5)', async () => {
    const base = ['--base', '/tmp', '--head', '/tmp', '--max-files', '10', '--max-services', '10']
    expect(await runGateCommand([...base, '--findings', '/tmp/findings.json'])).toBe(2)
    expect(await runGateCommand([...base, '--sandbox', '--findings', '/nonexistent/findings.json'])).toBe(2)
    expect(await runGateCommand([...base, '--production', '/tmp/production.json'])).toBe(2)
    expect(await runGateCommand([...base, '--sandbox', '--production', '/nonexistent/production.json'])).toBe(2)
    expect(await runGateCommand([...base, '--sandbox', '--private-repository'])).toBe(2)
  })

  it('exits 2 when a checkout is not a directory', async () => {
    expect(
      await runGateCommand([
        '--base', '/nope/does/not/exist', '--head', '/nope/either', '--max-files', '10', '--max-services', '10',
      ]),
    ).toBe(2)
  })
})

describe('gateFromCheckouts (ADR-277, CI path)', () => {
  let baseDir: string
  let headDir: string

  beforeAll(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-cli-test-'))
    baseDir = path.join(root, 'repo-base')
    headDir = path.join(root, 'repo-head')
    await fs.mkdir(baseDir, { recursive: true })
    await fs.mkdir(headDir, { recursive: true })
    // A non-source file: the extraction here is stubbed empty, and a changed source
    // file with no node would make blast radius unknown (#1855).
    await fs.writeFile(path.join(headDir, 'notes.md'), 'added\n')
  })

  afterAll(async () => {
    await fs.rm(path.dirname(baseDir), { recursive: true, force: true })
  })

  it('passes when all four conditions pass, with empty findings and no observed breaks', async () => {
    const verdict = await gateFromCheckouts({
      baseDir,
      headDir,
      gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } },
      deps: { extract: emptyExtract, scanDiff: async () => cleanDiff() },
    })
    expect(verdict.conditions.map((c) => c.name)).toEqual(['blast-radius', 'tests', 'no-new-divergence', 'security'])
    expect(verdict.conditions.every((c) => c.status === 'pass')).toBe(true)
    expect(verdict.findings).toHaveLength(0)
    expect(verdict.passed).toBe(true)
  })

  it('fails closed when the advisory lookup is unavailable (security unknown)', async () => {
    const verdict = await gateFromCheckouts({
      baseDir,
      headDir,
      gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } },
      deps: { extract: emptyExtract, scanDiff: async () => cleanDiff({ asOf: null, advisories: 'disabled' }) },
    })
    expect(verdict.conditions.find((c) => c.name === 'security')!.status).toBe('unknown')
    expect(verdict.passed).toBe(false)
  })

  it('fails closed when the scan throws', async () => {
    const verdict = await gateFromCheckouts({
      baseDir,
      headDir,
      gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } },
      deps: {
        extract: emptyExtract,
        scanDiff: async () => {
          throw new Error('offline')
        },
      },
    })
    expect(verdict.conditions.find((c) => c.name === 'security')!.status).toBe('unknown')
    expect(verdict.passed).toBe(false)
  })

  it('leaves the tests condition unknown when no outcome is supplied, and out when that is asked for (ADR-348)', async () => {
    const verdict = await gateFromCheckouts({
      baseDir,
      headDir,
      gate: { blastRadius: { maxFiles: 50, maxServices: 10 } },
      deps: { extract: emptyExtract, scanDiff: async () => cleanDiff() },
    })
    expect(verdict.conditions.find((c) => c.name === 'tests')!.status).toBe('unknown')
    expect(verdict.passed).toBe(false)
    const left = await gateFromCheckouts({
      baseDir,
      headDir,
      gate: { tests: 'none', blastRadius: { maxFiles: 50, maxServices: 10 } },
      deps: { extract: emptyExtract, scanDiff: async () => cleanDiff() },
    })
    expect(left.conditions.map((c) => c.name)).toEqual(['blast-radius', 'no-new-divergence', 'security'])
    expect(left.passed).toBe(true)
    const red = await gateFromCheckouts({
      baseDir,
      headDir,
      gate: { tests: 'fail', blastRadius: { maxFiles: 50, maxServices: 10 } },
      deps: { extract: emptyExtract, scanDiff: async () => cleanDiff() },
    })
    expect(red.passed).toBe(false)
  })
})

describe('runGateCommand, the ref form', () => {
  let repo: string
  let tmpRoot: string
  const sh = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString().trim()
  const greenVerdict = (): NoRegressionGateVerdict => ({
    conditions: [{ name: 'tests', status: 'pass', detail: 'ok' }],
    findings: [],
    passed: true,
  })

  beforeAll(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-ref-test-'))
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
    // Made here, so that no test moves the checkout the others share.
    sh(['checkout', '-q', '-b', 'big', 'main'])
    await fs.writeFile(path.join(repo, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 0x61))
    sh(['add', 'big.bin'])
    sh(['commit', '-q', '-m', 'big'])
    sh(['checkout', '-q', '-b', 'big-head'])
    await fs.writeFile(path.join(repo, 'c.ts'), 'export const c = 3\n')
    sh(['add', 'c.ts'])
    sh(['commit', '-q', '-m', 'head'])
    sh(['checkout', '-q', 'feature'])
  })

  afterAll(async () => {
    await fs.rm(path.dirname(repo), { recursive: true, force: true })
  })

  it('compares the working tree against the fork point with the default branch by default', async () => {
    const seen: { baseDir: string; headDir: string }[] = []
    const out: string[] = []
    const code = await runGateCommand(['--json'], {
      cwd: repo,
      tmpRoot,
      now: () => new Date('2026-11-29T00:00:00Z'),
      out: (s) => out.push(s),
      err: () => undefined,
      gate: async (input) => {
        seen.push(input)
        expect(await fs.readFile(path.join(input.baseDir, 'a.ts'), 'utf8')).toContain('a = 1')
        await expect(fs.stat(path.join(input.baseDir, 'b.ts'))).rejects.toThrow()
        return greenVerdict()
      },
    })
    expect(code).toBe(0)
    expect(seen[0]!.headDir).toBe(repo)
    expect(path.basename(seen[0]!.baseDir)).toBe('app')
    const run = JSON.parse(out.join(''))
    expect(run.baseSha).toBe(sh(['rev-parse', 'main']))
    expect(run.headSha).toBeUndefined()
    expect(run.computedAt).toBe('2026-11-29T00:00:00.000Z')
    expect(run.testsSource).toBeUndefined()
    expect(run.verdict.passed).toBe(true)
    // The scratch checkout is gone afterwards.
    expect(await fs.readdir(tmpRoot)).toEqual([])
  })

  it('says that only the code was checked when nothing was run, and not when something was (ADR-348)', async () => {
    const said = async (args: string[], evaluated: EvaluatedCondition[] = []) => {
      const out: string[] = []
      await runGateCommand(args, { cwd: repo, tmpRoot, out: (s) => out.push(s), err: () => undefined, gate: async (input) => { input.onEvaluated?.(evaluated); return { conditions: [{ name: 'security', status: 'pass', detail: 'ok' }], findings: [], passed: true } } })
      return out.join('').includes('Only the code was checked. No app was run.')
    }
    const ran: EvaluatedCondition = { condition: { name: 'routes', status: 'pass', detail: 'x' }, required: true, section: 'sandbox', evidence: { called: 1 } }
    expect(await said([])).toBe(true)
    expect(await said(['--tests', 'none'])).toBe(true)
    expect(await said(['--tests', 'pass'])).toBe(false)
    expect(await said(['--sandbox'], [ran])).toBe(false)
    expect(await said(['--sandbox', '--tests', 'pass'], [ran])).toBe(false)
  })

  it('asks for no tests condition only with --tests none or --sandbox (ADR-348)', async () => {
    const asked = async (args: string[]) => {
      let tests: string | undefined
      await runGateCommand(args, { cwd: repo, tmpRoot, out: () => undefined, err: () => undefined, gate: async (input) => { tests = input.gate?.tests; return greenVerdict() } })
      return tests
    }
    // An older neat-action hands in nothing for a cancelled test job, and runs this engine.
    expect(await asked([])).toBeUndefined()
    expect(await asked(['--tests', 'none'])).toBe('none')
    expect(await asked(['--sandbox'])).toBe('none')
    expect(await asked(['--sandbox', '--tests', 'fail'])).toBe('fail')
  })

  it('gives a sandboxed run the whole tree on base and head alike, and makes every condition capacity past the cap (neat#2375)', async () => {
    const sizes: number[] = []
    await runGateCommand(['--json', '--sandbox', '--base', 'big', '--head', 'big-head'], {
      cwd: repo,
      tmpRoot,
      out: () => undefined,
      err: () => undefined,
      gate: async (input) => {
        for (const d of [input.baseDir, input.headDir]) sizes.push((await fs.stat(path.join(d, 'big.bin'))).size)
        return greenVerdict()
      },
    })
    expect(sizes).toEqual([3 * 1024 * 1024, 3 * 1024 * 1024])

    const results: Array<{ status: string; reason?: string }> = []
    await runGateCommand(['--json', '--sandbox', '--base', 'big', '--head', 'big-head'], {
      cwd: repo,
      tmpRoot,
      fullCopyMaxBytes: 1024,
      out: () => undefined,
      err: () => undefined,
      gate: async (input) => {
        for (const p of input.providers ?? []) results.push(await p.run({ baseDir: input.baseDir, headDir: input.headDir } as never))
        expect(input.providers?.filter((p) => p.last)).toEqual([])
        return greenVerdict()
      },
    })
    expect(results.length).toBeGreaterThan(0)
    for (const r of results) expect(r).toMatchObject({ status: 'unknown', reason: 'capacity' })
  })

  it('records a sandbox run on the working tree with its Recon subject, as full, and the run id the daemon handed it', async () => {
    const subject = { owner: 'acme', name: 'shop', commit: 'a'.repeat(40), clean: false, pushed: false, subjectDigest: 'd'.repeat(64) }
    const run = async (env: NodeJS.ProcessEnv, args: string[]) => {
      const out: string[] = []
      await runGateCommand(['--json', '--sandbox', ...args], {
        cwd: repo,
        tmpRoot,
        out: (s) => out.push(s),
        err: () => undefined,
        env,
        readSubject: async () => subject,
        gate: async () => greenVerdict(),
      })
      return JSON.parse(out.join(''))
    }
    const started = await run({ NEAT_RECON_RUN_ID: '0123456789abcdef' }, [])
    expect(started.reconRunId).toBe('0123456789abcdef')
    expect(started.subject).toEqual({ owner: 'acme', name: 'shop', commit: 'a'.repeat(40), subjectDigest: 'd'.repeat(64), scope: 'full' })
    // An id that isn't the daemon's shape is ignored; a ref head isn't the working tree, so it has no subject.
    const odd = await run({ NEAT_RECON_RUN_ID: '../../etc' }, [])
    expect(odd.reconRunId).toBeUndefined()
    const ref = await run({}, ['--head', 'feature'])
    expect(ref.subject).toBeUndefined()
  })

  it('records no subject when the working tree moved during the run', async () => {
    const before = { owner: 'acme', name: 'shop', commit: 'a'.repeat(40), clean: false, pushed: false, subjectDigest: 'd'.repeat(64) }
    let reads = 0
    const out: string[] = []
    const errs: string[] = []
    await runGateCommand(['--json', '--sandbox'], {
      cwd: repo,
      tmpRoot,
      out: (s) => out.push(s),
      err: (s) => errs.push(s),
      env: { NEAT_RECON_RUN_ID: '0123456789abcdef' },
      readSubject: async () => (reads++ === 0 ? before : { ...before, subjectDigest: 'e'.repeat(64) }),
      gate: async () => greenVerdict(),
    })
    const run = JSON.parse(out.join(''))
    expect(run.subject).toBeUndefined()
    expect(run.reconRunId).toBe('0123456789abcdef')
    expect(errs.join('')).toContain('working tree changed during the run')
  })

  it('materializes an explicit --head ref and records its sha', async () => {
    const out: string[] = []
    const code = await runGateCommand(['--base', 'main', '--head', 'feature', '--tests', 'pass', '--json'], {
      cwd: repo,
      tmpRoot,
      out: (s) => out.push(s),
      err: () => undefined,
      gate: async (input) => {
        expect(input.headDir).not.toBe(repo)
        expect(path.basename(input.headDir)).toBe('app')
        expect(await fs.readFile(path.join(input.headDir, 'b.ts'), 'utf8')).toContain('b = 2')
        return greenVerdict()
      },
    })
    expect(code).toBe(0)
    const run = JSON.parse(out.join(''))
    expect(run.headSha).toBe(sh(['rev-parse', 'feature']))
    // A --tests outcome is the caller's claim, and the run says so.
    expect(run.testsSource).toBe('attested')
  })

  it('says what nothing tested first, and never a bare "passed." (ADR-347)', async () => {
    const out: string[] = []
    const code = await runGateCommand(['--base', 'main'], {
      cwd: repo,
      tmpRoot,
      out: (s) => out.push(s),
      err: () => undefined,
      gate: async () => ({ conditions: [{ name: 'routes', status: 'pass', detail: 'x', coverage: { note: 'y', untested: "1 write wasn't tested: POST /loans" } }], findings: [], passed: true }),
    })
    expect(code).toBe(0)
    const lines = out.join('').split('\n').filter((l) => l.trim() !== '')
    expect(lines[1]).toContain("1 write wasn't tested: POST /loans")
    expect(lines.at(-1)).toContain("passed what NEAT tested. 1 write wasn't tested: POST /loans.")
  })

  it('exits 1 with a human summary when the verdict does not pass', async () => {
    const out: string[] = []
    const code = await runGateCommand(['--base', 'main'], {
      cwd: repo,
      tmpRoot,
      out: (s) => out.push(s),
      err: () => undefined,
      gate: async () => ({ conditions: [{ name: 'tests', status: 'unknown', detail: 'no test outcome provided' }], findings: [], passed: false }),
    })
    expect(code).toBe(1)
    expect(out.join('')).toMatch(/did not pass: 1 condition/)
  })

  // ADR-291: the wire name stays `security`; the human summary says what it measures,
  // and the ref form hands the gate the daemon lookup for runtime findings.
  it('labels security as dependency advisories only and passes the daemon lookup through', async () => {
    const out: string[] = []
    let lookup: ((ids: string[]) => Promise<unknown>) | undefined
    const code = await runGateCommand(['--base', 'main'], {
      cwd: repo,
      tmpRoot,
      out: (s) => out.push(s),
      err: () => undefined,
      observed: async (ids) => ids.map((id) => ({ id: `e:${id}`, node: id })),
      gate: async (input) => {
        lookup = input.observedInto
        return { conditions: [{ name: 'security', status: 'pass', detail: 'd' }], findings: [], passed: true }
      },
    })
    expect(code).toBe(0)
    expect(out.join('')).toContain('security (dependency advisories only)')
    expect(await lookup!(['file:app:a.ts'])).toEqual([{ id: 'e:file:app:a.ts', node: 'file:app:a.ts' }])
  })

  it('fails closed (exit 1) when the verdict cannot be built', async () => {
    const err: string[] = []
    const code = await runGateCommand(['--base', 'main'], {
      cwd: repo,
      tmpRoot,
      out: () => undefined,
      err: (s) => err.push(s),
      gate: async () => {
        throw new Error('extract blew up at /secret/path.ts')
      },
    })
    expect(code).toBe(1)
    expect(err.join('')).not.toContain('secret')
  })

  it('exits 2 on a ref that does not resolve', async () => {
    expect(await runGateCommand(['--base', 'no-such-ref'], { cwd: repo, tmpRoot, out: () => undefined, err: () => undefined })).toBe(2)
  })

  it('exits 2 outside a git repository', async () => {
    expect(await runGateCommand([], { cwd: tmpRoot, out: () => undefined, err: () => undefined })).toBe(2)
  })

  it('exits 2 when a checkout directory is mixed with a ref', async () => {
    expect(
      await runGateCommand(['--base', repo, '--head', 'main', '--max-files', '5', '--max-services', '5'], {
        cwd: repo,
        out: () => undefined,
        err: () => undefined,
      }),
    ).toBe(2)
  })

  it('prints help and exits 0', async () => {
    const out: string[] = []
    expect(await runGateCommand(['--help'], { out: (s) => out.push(s) })).toBe(0)
    expect(out.join('')).toMatch(/usage: neat gate/)
  })
})

describe('neat gate --conditions / --proof (ADR-281)', () => {
  let dir: string
  let baseDir: string
  let headDir: string
  let conditions: string
  let proof: string
  const verdict = (): NoRegressionGateVerdict => ({ conditions: [], findings: [], passed: true })
  const quiet = { out: () => undefined, err: () => undefined }
  const checkout = (extra: string[], head = headDir) => ['--base', baseDir, '--head', head, '--max-files', '5', '--max-services', '5', ...extra]

  // A head of the test's own with this policy.json, so the shared one never has a policy.
  const headWith = async (policies: unknown[]) => {
    const head = await fs.mkdtemp(path.join(dir, 'head-'))
    await fs.writeFile(path.join(head, 'policy.json'), JSON.stringify({ version: 1, policies }))
    return head
  }

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gate-proof-flags-'))
    baseDir = path.join(dir, 'base')
    headDir = path.join(dir, 'head')
    await fs.mkdir(baseDir)
    await fs.mkdir(headDir)
    conditions = path.join(dir, 'conditions.json')
    proof = path.join(dir, 'proof.json')
    await fs.writeFile(conditions, '[]')
    await fs.writeFile(proof, '{}')
  })

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('runs no proof provider without --conditions or a policy.json', async () => {
    const names: string[][] = []
    const code = await runGateCommand(checkout([]), {
      ...quiet,
      gate: async (input) => {
        names.push((input.providers ?? []).map((p) => p.name))
        return verdict()
      },
    })
    expect(code).toBe(0)
    expect(names).toEqual([[]])
  })

  it('registers stated-conditions, required, with --conditions and --proof', async () => {
    const seen: Array<{ name: string; required: boolean }[]> = []
    await runGateCommand(checkout(['--conditions', conditions, '--proof', proof]), {
      ...quiet,
      gate: async (input) => {
        seen.push((input.providers ?? []).map((p) => ({ name: p.name, required: p.required })))
        return verdict()
      },
    })
    expect(seen).toEqual([[{ name: 'stated-conditions', required: true }]])
  })

  it('runs the sandbox providers, then the proof providers, with --sandbox and --conditions', async () => {
    const seen: string[][] = []
    const code = await runGateCommand(checkout(['--sandbox', '--conditions', conditions]), {
      ...quiet,
      gate: async (input) => {
        seen.push((input.providers ?? []).map((p) => p.name))
        return verdict()
      },
    })
    expect(code).toBe(0)
    // The oracles, ui and visual are always registered; each decides whether it applies
    // (recon-oracles.md section 3: only with traffic to send; recon-ui.md).
    // ui-replay (ADR-320) is registered too, and applies only when a side holds a recorded UI flow.
    expect(seen).toEqual([['routes', 'ui', 'visual', 'ui-replay', 'n8n-workflows', 'recon-errors', 'recon-divergences', 'recon-observed-breaks', 'stated-conditions']])
  })

  it('adds the openapi check before the traffic checks with --sandbox when a head openapi rule covers violated, required for a block rule', async () => {
    const policy = (onViolation: string, checks?: string[]) =>
      headWith([{ id: 'spec', name: 'spec', severity: 'info', onViolation, rule: { type: 'openapi', spec: 'openapi.yaml', ...(checks ? { checks } : {}) } }])
    const seen: Array<Array<{ name: string; required: boolean }>> = []
    const gate = async (input: { providers?: Array<{ name: string; required: boolean }> }) => {
      seen.push((input.providers ?? []).map((p) => ({ name: p.name, required: p.required })))
      return verdict()
    }
    await runGateCommand(checkout(['--sandbox'], await policy('block')), { ...quiet, gate })
    await runGateCommand(checkout(['--sandbox'], await policy('log', ['violated'])), { ...quiet, gate })
    await runGateCommand(checkout(['--sandbox'], await policy('block', ['unimplemented', 'undeclared'])), { ...quiet, gate })
    await runGateCommand(checkout([], await policy('block')), { ...quiet, gate })
    const openapi = seen.map((list) => list.find((p) => p.name === 'openapi'))
    expect(openapi).toEqual([{ name: 'openapi', required: true }, { name: 'openapi', required: false }, undefined, undefined])
    const names = seen[0]!.map((p) => p.name)
    expect(names.indexOf('openapi')).toBe(names.indexOf('n8n-workflows') - 1)
    expect(names.at(-1)).toBe('proven-policies')
  })

  // decision 5 end to end: proven-policies reads whether the run's providers include the check.
  ;(process.env.NEAT_LEAN_ELAN_HOME ? it : it.skip)('holds a block violated rule with the openapi check in a --sandbox run, and fails it closed without --sandbox', async () => {
    const head = await headWith([{ id: 'spec', name: 'spec', severity: 'critical', rule: { type: 'openapi', spec: 'openapi.yaml', checks: ['violated'] } }])
    const results: Array<{ status: string; failClosed: string[]; sandbox: string[] }> = []
    const gate = async (input: { providers?: Array<{ name: string; run: (ctx: never) => Promise<{ status: string; evidence?: unknown }> }> }) => {
      const proof = input.providers!.find((p) => p.name === 'proven-policies')!
      const { makeGraph } = await import('../src/graph.js')
      const r = await proof.run({ baseDir, headDir: head, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] } as never)
      const e = r.evidence as { failClosed: string[]; sandbox: string[] }
      results.push({ status: r.status, failClosed: e.failClosed, sandbox: e.sandbox })
      return verdict()
    }
    await runGateCommand(checkout(['--sandbox'], head), { ...quiet, gate: gate as never })
    await runGateCommand(checkout([], head), { ...quiet, gate: gate as never })
    expect(results).toEqual([
      { status: 'pass', failClosed: [], sandbox: ['spec (openapi: violated)'] },
      { status: 'unknown', failClosed: ['spec (openapi: violated)'], sandbox: [] },
    ])
  }, 120_000)

  it('registers proven-policies when the head has a policy.json', async () => {
    const names: string[][] = []
    await runGateCommand(checkout([], await headWith([])), {
      ...quiet,
      gate: async (input) => {
        names.push((input.providers ?? []).map((p) => p.name))
        return verdict()
      },
    })
    expect(names).toEqual([['proven-policies']])
  })

  it('exits 2 for --proof without --conditions', async () => {
    expect(await runGateCommand(checkout(['--proof', proof]), { ...quiet, gate: async () => verdict() })).toBe(2)
  })

  it('exits 2 when the conditions file is missing', async () => {
    const err: string[] = []
    const code = await runGateCommand(checkout(['--conditions', path.join(dir, 'nope.json')]), {
      out: () => undefined,
      err: (s) => err.push(s),
      gate: async () => verdict(),
    })
    expect(code).toBe(2)
    expect(err.join('')).toContain('--conditions')
  })
})

describe("recon.yml's checks reach every sandbox condition (recon-suite.md section 3, neat#2199)", () => {
  let root: string
  beforeAll(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-suite-checks-')) })
  afterAll(async () => { await fs.rm(root, { recursive: true, force: true }) })
  const side = async (name: string, yml?: string) => {
    const dir = path.join(root, name)
    await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
    if (yml) await fs.writeFile(path.join(dir, '.neat', 'recon.yml'), yml)
    await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ steps: [{ name: 'a', request: { path: '/' } }], cases: [{ name: 'c', request: { path: '/' } }] }))
    return dir
  }
  const required = async (base: string, head: string) =>
    Object.fromEntries((await sandboxProviders(base, head, undefined, undefined)).map((p) => [p.name, p.required]))
  // NEAT_GATE_SUITE_FROM holds only while `start` is called, which is when a run reads it. It is put back before
  // anything is awaited, so a test that is cut short leaves the next one nothing.
  const suiteFrom = <T>(value: string | undefined, start: () => Promise<T>): Promise<T> => {
    const before = process.env.NEAT_GATE_SUITE_FROM
    const set = (v: string | undefined) => {
      if (v === undefined) delete process.env.NEAT_GATE_SUITE_FROM
      else process.env.NEAT_GATE_SUITE_FROM = v
    }
    set(value)
    try {
      return start()
    } finally {
      set(before)
    }
  }

  it('runs the agent findings replay after every other sandbox check (recon-worker.md rule 12)', async () => {
    const none = await side('order')
    const names = (await sandboxProviders(none, none, undefined, { findings: [] })).map((p) => p.name)
    expect(names.slice(-2)).toEqual(['recon-agent', 'recon-repro'])
  })

  it('runs the replay after the proof checks too, so it never takes their time', async () => {
    const base = await side('order-base')
    const head = await side('order-head')
    await fs.writeFile(path.join(head, 'policy.json'), JSON.stringify({ version: 1, policies: [] }))
    const file = path.join(head, 'pass.json')
    await fs.writeFile(file, JSON.stringify({ findings: [] }))
    let names: string[] = []
    const gate = (async (input: { providers?: Array<{ name: string }> }) => {
      names = (input.providers ?? []).map((p) => p.name)
      throw new Error('order only')
    }) as unknown as typeof gateFromCheckouts
    await runGateCommand(['--base', base, '--head', head, '--sandbox', '--findings', file], { out: () => undefined, err: () => undefined, gate })
    expect(names.slice(-3)).toEqual(['proven-policies', 'recon-agent', 'recon-repro'])
  })

  it('--production changes one check and no other, a repository can set it to warn, and a bad file is a usage error (production-comparison.md)', async () => {
    const plain = await side('production')
    const warns = await side('production-warn', 'checks:\n  recon-observed-breaks: warn\n')
    const file = path.join(plain, 'production.json')
    const gateOf = async (dir: string, flags: string[]) => {
      let seen: Array<{ name: string; required: boolean; applies?: unknown; note?: unknown }> = []
      const gate = (async (input: { providers?: typeof seen }) => {
        seen = input.providers ?? []
        throw new Error('providers only')
      }) as unknown as typeof gateFromCheckouts
      const code = await runGateCommand(['--base', dir, '--head', dir, '--sandbox', ...flags], { out: () => undefined, err: () => undefined, gate })
      return { code, names: seen.map((p) => p.name), mine: seen.find((p) => p.name === 'recon-observed-breaks') }
    }
    await fs.writeFile(file, JSON.stringify({ state: 'none', reason: 'quiet', readAt: '2027-01-02T12:00:00.000Z' }))
    const [off, on] = [await gateOf(plain, []), await gateOf(plain, ['--production', file])]
    expect([...on.names].sort()).toEqual([...off.names].sort())
    expect(on.names.indexOf('recon-observed-breaks')).toBeGreaterThan(on.names.indexOf('routes'))
    expect(on.mine).toMatchObject({ required: true })
    expect(await (on.mine!.applies as () => unknown)()).toBe(false)
    expect((await gateOf(warns, ['--production', file])).mine).toMatchObject({ required: false })
    await fs.writeFile(file, JSON.stringify({ state: 'routes', routes: [] }))
    expect((await gateOf(plain, ['--production', file])).code).toBe(2)
  })

  it('with no file every one of them blocks', async () => {
    const none = await side('none')
    expect(await required(none, none)).toMatchObject({ routes: true, steps: true, cases: true, 'n8n-workflows': true, 'recon-errors': true })
  })

  it('a warn on base makes the named ones non-required and leaves the rest', async () => {
    const warned = await side('warned', 'version: 1\nchecks: { routes: warn, cases: warn, recon-errors: warn }\n')
    expect(await required(warned, warned)).toMatchObject({ routes: false, steps: true, cases: false, 'recon-errors': false })
  })

  it('takes a relaxation only from a known base (neat#2477)', async () => {
    const relaxed = await side('relaxed', 'version: 1\nchecks: { routes: warn, cases: warn }\nflows: { deny: [orders] }\n')
    const plain = await side('plain-known')
    expect(await suiteFrom('base', () => required(relaxed, plain))).toMatchObject({ routes: false, cases: false })
    expect(await suiteFrom('none', () => required(relaxed, plain))).toMatchObject({ routes: true, cases: true })
    // Head still can't add one, and can still tighten.
    expect(await suiteFrom('none', () => required(plain, relaxed))).toMatchObject({ routes: true, cases: true })
    expect(await suiteFrom('unexpected', () => required(relaxed, plain))).toMatchObject({ routes: true, cases: true })
    expect(await suiteFrom(undefined, () => required(relaxed, plain))).toMatchObject({ routes: false, cases: false })
  })

  it('keeps what such a base tightens or leaves out, and earns no pass from it (neat#2477)', async () => {
    const base = await side('strict-base', 'version: 1\nplatforms: [kiosk]\nflows: { deny: [archive] }\n')
    const head = await side('strict-head')
    const qa = JSON.stringify({ routes: { methods: ['HEAD'] }, steps: [{ name: 'a', request: { path: '/archive' } }] })
    for (const dir of [base, head]) await fs.writeFile(path.join(dir, '.neat', 'qa.json'), qa)
    const graph = new MultiDirectedGraph()
    graph.addNode('r', { type: 'RouteNode', method: 'GET', pathTemplate: '/orders' })
    const ctx = { baseDir: base, headDir: head, baseGraph: graph, headGraph: graph, changedPaths: [] } as never
    const run = async (mode: string) => {
      const by = new Map((await suiteFrom(mode, () => sandboxProviders(base, head, undefined))).map((p) => [p.name, p]))
      const steps = await by.get('steps')!.run(ctx)
      const routes = await by.get('routes')!.run(ctx)
      return { ui: await by.get('ui')!.applies!(ctx), steps: steps.status, sent: (steps.evidence as { outcome: string }).outcome, routes: (routes.evidence as { outcome: string }).outcome }
    }
    docker.asked.length = 0
    expect(await run('base')).toEqual({ ui: true, steps: 'pass', sent: 'all-denied', routes: 'none-callable' })
    expect(docker.asked).toEqual([])
    // The routes check plans its calls whatever such a base lists: here it gets as far as Docker, and stops at an app with no way to start,
    // on head and then on base, which says whether the change is why.
    expect(await run('none')).toEqual({ ui: true, steps: 'unknown', sent: 'all-denied', routes: 'no-start-command' })
    expect(docker.asked).toEqual(['docker version', 'docker info', 'docker version', 'docker info'])
  })

  it("only base's recon-repro: warn reaches a hosted callback as findingsAdvisory (recon-worker.md rule 12, neat#2475)", async () => {
    // The real chain: the suite resolved from both checkouts, the gate's advisory list, then the worker's field.
    const advisoryFor = async (base: string, head: string) => {
      const providers = await sandboxProviders(base, head, undefined, { findings: [] })
      const evaluated = providers.map((p) => ({ condition: { name: p.name, status: 'fail', detail: 'x' }, required: p.required })) as unknown as EvaluatedCondition[]
      return findingsAdvisoryOf({ advisory: advisoryConditionNames(evaluated) } as unknown as GateRunRecord)
    }
    const plain = await side('repro-plain')
    const warned = await side('repro-warn', 'version: 1\nchecks: { recon-repro: warn }\n')
    expect(await advisoryFor(warned, warned)).toEqual({ findingsAdvisory: true })
    // A head that adds the warn, or a base that has it while head puts it back to block, gets nothing.
    expect(await advisoryFor(plain, warned)).toEqual({})
    const block = await side('repro-block', 'version: 1\nchecks: { recon-repro: block }\n')
    expect(await advisoryFor(warned, block)).toEqual({})
    // A malformed base suite loosens nothing.
    const bad = await side('repro-bad', 'version: 1\nchecks: { security: warn, recon-repro: warn }\n')
    expect(await advisoryFor(bad, bad)).toEqual({})
    expect(await advisoryFor(plain, plain)).toEqual({})
  })

  it("a change can't warn a check for itself, and can put one back to block", async () => {
    const none = await side('plain')
    const warned = await side('change', 'version: 1\nchecks: { routes: warn }\n')
    const block = await side('block', 'version: 1\nchecks: { routes: block }\n')
    expect((await required(none, warned)).routes).toBe(true)
    expect((await required(warned, block)).routes).toBe(true)
  })

  it("a warn on a built-in makes the file malformed, so nothing in it loosens the run", async () => {
    const bad = await side('bad', 'version: 1\nchecks: { security: warn, routes: warn }\n')
    expect(await required(bad, bad)).toMatchObject({ routes: true, ui: true })
  })

  it("a suite that still names tests is valid, runs none of them, and is told once (ADR-348)", async () => {
    const ctx = (base: string, head: string) => ({ baseDir: base, headDir: head, baseGraph: new MultiDirectedGraph(), headGraph: new MultiDirectedGraph(), changedPaths: [] }) as never
    const plain = await side('no-tests-setting')
    for (const level of ['block', 'warn']) {
      const named = await side(`tests-${level}`, `version: 1\nchecks: { tests: ${level}, cases: warn }\n`)
      for (const [base, head] of [[named, named], [named, plain], [plain, named]] as const) {
        const providers = await sandboxProviders(base, head, undefined)
        expect(providers.map((p) => p.name)).not.toContain('tests')
        const said = await Promise.all(providers.filter((p) => ['routes', 'ui-replay'].includes(p.name)).map(async (p) => [p.name, (await p.run(ctx(base, head))).detail.includes(TESTS_LEFT_TO_CI)]))
        expect(said).toEqual([['routes', true], ['ui-replay', false]])
      }
      // The rest of the file still counts.
      expect((await required(named, named)).cases).toBe(false)
    }
    const routes = (await sandboxProviders(plain, plain, undefined)).find((p) => p.name === 'routes')!
    expect((await routes.run(ctx(plain, plain))).detail).not.toContain(TESTS_LEFT_TO_CI)
  })
})
