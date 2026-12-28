import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { commandsNotFound } from '../src/sandbox/missing-command.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// Real output of each runner whose tests call `jq` where there is none, stdout then stderr as the
// provider joins them (pytest's rules are shortened).
const fixture = (name: string): Promise<string> => fs.readFile(path.join(__dirname, 'fixtures', 'missing-command', `${name}.txt`), 'utf8')
const NOTE = "NEAT's sandbox has no `jq`, which may be why"

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})
type Files = Record<string, string>
async function repo(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-missing-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  return dir
}

describe('the commands a failed run says were not found (neat#2483)', () => {
  it.each(['node22', 'node26', 'vitest', 'jest', 'mocha', 'pytest', 'unittest', 'npm'])('reads them from %s', async (runner) => {
    expect(commandsNotFound(await fixture(runner))).toEqual(['jq'])
  })

  it('reads no path, no file Python could not open, and no plain "not found"', () => {
    const out = ["Error: spawnSync ./bin/jq ENOENT", 'sh: 1: ./bin/jq: not found', "FileNotFoundError: [Errno 2] No such file or directory: 'jq'", 'Error: file: not found', 'Error: ENOENT: no such file or directory']
    expect(commandsNotFound(out.join('\n'))).toEqual([])
  })

  it('reads only plain names', () => {
    const odd = ['`x`', '@someone', '<b>', 'a|b', '[l](http://x)', '-rf', '$(id)', 'a\u202eb', 'x'.repeat(41)]
    expect(commandsNotFound(odd.map((n) => `Error: spawn ${n} ENOENT`).join('\n'))).toEqual([])
  })
})

describe('the tests check on a missing command (neat#2483)', () => {
  const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1000, ...over })
  const pkg = (over = {}): Files => ({ 'package.json': JSON.stringify({ name: 'x', version: '1.0.0', scripts: { test: 'node --test' }, ...over }), 'a.test.js': '' })

  // Head's run, base's, then head's again. The probe answers for the image.
  async function judge(o: { out: string; base?: Partial<ExecResult>; again?: number; image?: 'found' | 'lacking'; probe?: () => Promise<ExecResult>; leftMs?: number; baseFiles?: Files; headFiles?: Files }) {
    const ran: string[] = []
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'inspect') return ok({ stdout: 'false\n' })
      if (args[0] !== 'run') return ok()
      if (args.some((a) => a.includes('command -v'))) {
        const names = args.slice(args.lastIndexOf('sh') + 1)
        ran.push(`probe ${names.join(' ')}`)
        return o.probe ? o.probe() : ok({ stdout: o.image === 'found' ? '' : `${names.join('\n')}\n` })
      }
      ran.push('tests')
      const nth = ran.filter((r) => r === 'tests').length
      return nth === 2 ? ok(o.base) : ok({ code: nth === 3 ? (o.again ?? 1) : 1, stdout: o.out })
    }
    const ctx = { baseDir: await repo(o.baseFiles ?? pkg()), headDir: await repo(o.headFiles ?? o.baseFiles ?? pkg()), changedPaths: [] } as unknown as GateContext
    const deadline = o.leftMs === undefined ? undefined : Date.now() + o.leftMs
    // As the gate runs it, so a check that outlasts the deadline is stopped here too.
    const { evaluated } = await evaluateGateProviders([sandboxTestsProvider({ exec, deadline })], ctx, { ...(deadline === undefined ? {} : { deadline }), minStartMs: 0 })
    return { ...evaluated[0]!.condition, ran }
  }

  it('stays a fail, run again, and says the sandbox lacks the command', async () => {
    const r = await judge({ out: await fixture('node22') })
    expect(r.status, r.detail).toBe('fail')
    expect(r.reason).toBeUndefined()
    expect(r.detail).toMatch(/they pass on base, and fail again on a second run/)
    expect(r.detail.endsWith(`; ${NOTE}`), r.detail).toBe(true)
    expect(r.coverage).toEqual({ note: NOTE })
    expect(r.ran).toEqual(['tests', 'tests', 'tests', 'probe jq'])
  })

  // Each of these once read as unknown and hid a real break. Every one is a fail now.
  it.each<[string, (jq: string) => Parameters<typeof judge>[0]]>([
    ['a script that carried on past the command and failed for its own reason', () => ({ out: '✖ failing tests:\n\n✖ artefact is good (3ms)\n  Error: Command failed: ./check.sh\n  ./check.sh: line 2: jq: command not found\n    status: 1,\n' })],
    ['a failure beside it in another workspace', (jq) => ({ out: `AssertionError [ERR_ASSERTION]: 2 == 3\n${jq}`, baseFiles: pkg({ scripts: { test: 'npm test --workspaces' } }) })],
    ['a failure lost where the output was cut', (jq) => ({ out: `> x\n[... output cut ...]\n${jq}` })],
  ])('never hides %s', async (_what, given) => {
    const r = await judge(given(await fixture('node22')))
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toContain(NOTE)
  })

  it.each<[string, (jq: string) => Parameters<typeof judge>[0]]>([
    ['the image has it', (jq) => ({ out: jq, image: 'found' })],
    ["it is a typo, even one head's own workflow installs", (jq) => ({ out: jq.replaceAll('jq', 'jqq'), headFiles: { ...pkg(), '.github/workflows/a.yml': 'run: apt-get install jqq\n' } })],
    ['the change dropped it from the dependencies', (jq) => ({ out: jq.replaceAll('jq', 'newman'), baseFiles: pkg({ devDependencies: { newman: '6' } }), headFiles: pkg() })],
    ['the change dropped it from requirements.txt', (jq) => ({ out: jq.replaceAll('jq', 'yamllint'), baseFiles: { ...pkg(), 'requirements.txt': 'flask==3\nyamllint>=1.3 # lint\n' }, headFiles: { ...pkg(), 'requirements.txt': 'flask==3\n' } })],
    ['the change dropped its package from pyproject.toml', (jq) => ({ out: jq.replaceAll('jq', 'aws'), baseFiles: { ...pkg(), 'pyproject.toml': '[project]\ndependencies = ["awscli>=1"]\n' }, headFiles: { ...pkg(), 'pyproject.toml': '[project]\ndependencies = []\n' } })],
    ['it is a folder the change removed', () => ({ out: '  File "/usr/lib/python3.12/subprocess.py", line 1955, in _execute_child\nFileNotFoundError: [Errno 2] No such file or directory: \'helm\'\n', baseFiles: { ...pkg(), 'helm/Chart.yaml': '' }, headFiles: pkg() })],
    ["base's passing run says the same", (jq) => ({ out: jq, base: { stdout: jq } })],
  ])('says nothing of the sandbox when %s', async (_what, given) => {
    const r = await judge(given(await fixture('node22')))
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).not.toContain('which may be why')
    expect(r.coverage).toBeUndefined()
  })

  it('asks for every name in one container', async () => {
    const names = ['git', 'jq', 'tar', 'helm']
    const r = await judge({ out: names.map((n) => `Error: spawn ${n} ENOENT`).join('\n'), probe: async () => ok({ stdout: 'jq\nhelm\n' }) })
    expect(r.ran.filter((x) => x.startsWith('probe'))).toEqual(['probe git jq tar helm'])
    expect(r.coverage?.note).toBe("NEAT's sandbox has no `jq` or `helm`, which may be why")
  })

  // 20 s of what is left is for cleaning up: the note never takes any of it, and never the verdict.
  it.each<[string, Partial<Parameters<typeof judge>[0]>, number]>([
    ['the deadline is nearly up', { leftMs: 21_500 }, 0],
    ['the image never answers, near the deadline', { leftMs: 23_000, probe: () => new Promise<ExecResult>(() => undefined) }, 1],
    ['the image never answers', { probe: () => new Promise<ExecResult>(() => undefined) }, 1],
    ['asking times out part of the way', { probe: async () => ok({ code: null, timedOut: true, stdout: 'jq\n' }) }, 1],
    ['asking fails', { probe: async () => Promise.reject(new Error('docker')) }, 1],
  ])('stays a fail with no note when %s', async (_what, given, probes) => {
    const from = Date.now()
    const r = await judge({ out: await fixture('node22'), ...given })
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toMatch(/fail again on a second run/)
    expect(r.detail).not.toContain('which may be why')
    expect(r.ran.filter((x) => x.startsWith('probe'))).toHaveLength(probes)
    if (given.leftMs) expect(given.leftMs - (Date.now() - from)).toBeGreaterThan(19_000)
  }, 15_000)

  it('starts no container when reading the repo took the time to ask', async () => {
    const readdir = fs.readdir.bind(fs) as (dir: string) => Promise<string[]>
    let slow = true
    const spy = vi.spyOn(fs, 'readdir').mockImplementation((async (dir: string, ...rest: []) => {
      if (slow && String(dir).endsWith(`${path.sep}requirements`)) {
        slow = false
        await new Promise((r) => setTimeout(r, 1000))
      }
      return readdir(dir, ...rest)
    }) as never)
    try {
      const r = await judge({ out: await fixture('node22'), leftMs: 22_500 })
      expect(slow).toBe(false)
      expect(r.status, r.detail).toBe('fail')
      expect(r.ran).toEqual(['tests', 'tests', 'tests'])
    } finally {
      spy.mockRestore()
    }
  })

  it('says nothing, and asks nothing, unless the check ends as a fail', async () => {
    const out = await fixture('node22')
    const already = await judge({ out, base: { code: 1 } })
    expect(already).toMatchObject({ status: 'unknown', reason: 'failing-on-base', ran: ['tests', 'tests'] })
    const flaky = await judge({ out, again: 0 })
    expect(flaky).toMatchObject({ status: 'unknown', reason: 'quarantined', ran: ['tests', 'tests', 'tests'] })
    for (const r of [already, flaky]) expect(r.detail).not.toContain('which may be why')
  })

  it("knows a tool base's workflows install, by its package's name or its command's", async () => {
    const workflow = 'steps:\n  - uses: acme/setup-widget@v1\n  # - run: apt-get install commented\n  - run: sudo apt-get install -y --no-install-recommends \\\n      imagemagick bats=1.2 && echo later\n'
    const baseFiles = { ...pkg(), '.github/workflows/ci.yml': workflow }
    const said = async (name: string): Promise<boolean> => (await judge({ out: `Error: spawn ${name} ENOENT`, baseFiles })).detail.includes(`no \`${name}\``)
    for (const name of ['convert', 'bats', 'widget']) expect(await said(name), name).toBe(true)
    for (const name of ['commented', 'echo', 'later']) expect(await said(name), name).toBe(false)
  })

  it('names at most three, whole, in one line the control plane takes', async () => {
    const names = [1, 2, 3, 4, 5].map((i) => `tool${i}`.padEnd(40, 'x'))
    const r = await judge({ out: names.map((n) => `Error: spawn ${n} ENOENT`).join('\n'), baseFiles: { ...pkg(), '.github/workflows/a.yml': `run: apt-get install ${names.join(' ')}\n` } })
    expect(r.coverage?.note).toBe(`NEAT's sandbox has no \`${names[0]}\`, \`${names[1]}\` or \`${names[2]}\`, which may be why`)
    expect(r.coverage!.note.length).toBeLessThanOrEqual(200)
  })
})
