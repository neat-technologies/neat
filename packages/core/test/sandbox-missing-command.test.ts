import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { declaredDependency, missingCommands, onCiMachine } from '../src/sandbox/missing-command.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// Real output of each runner, stdout then stderr as the provider joins them (pytest's rules are
// shortened): `only` has every failure calling `jq`, and `mixed` has the same tests calling `jqq`
// beside a failure of another kind.
const fixture = (kind: 'only' | 'mixed', name: string): Promise<string> => fs.readFile(path.join(__dirname, 'fixtures', 'missing-command', kind, `${name}.txt`), 'utf8')
const RUNNERS = ['node22', 'node26', 'vitest', 'jest', 'mocha', 'pytest', 'unittest']

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})
async function repo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-missing-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  return dir
}

describe('a command the sandbox lacks, read from a failed run (neat#2483)', () => {
  it.each([...RUNNERS, 'nest22', 'nest26'])('%s: explains a run whose every failure is the command', async (runner) => {
    expect(missingCommands(await fixture('only', runner), 1)).toEqual({ names: ['jq'], explains: true })
  })

  it.each([...RUNNERS, 'node18'])('%s: names it and explains nothing beside a failure of another kind', async (runner) => {
    expect(missingCommands(await fixture('mixed', runner), 1)).toEqual({ names: ['jqq'], explains: false })
  })

  it('explains a test command that is itself missing, only on exit 127', async () => {
    const out = await fixture('only', 'npm')
    expect(missingCommands(out, 127)).toEqual({ names: ['jq'], explains: true })
    expect(missingCommands(out, 1)).toBeUndefined()
  })

  it.each(RUNNERS)('%s: explains nothing when the output was cut among the failures', async (runner) => {
    const lines = (await fixture('only', runner)).split('\n')
    const at = lines.reduce((last, l, i) => (/^not ok 2|^✖ [^f]|^ FAIL|^ {2}● |^ {2}\d\) |^FAILED .*\.py|^ERROR: /.test(l) ? i : last), -1)
    expect(at).toBeGreaterThan(0)
    const cut = [...lines.slice(0, at), '[... output cut ...]', ...lines.slice(at + 2)].join('\n')
    expect(missingCommands(cut, 1)?.explains ?? false).toBe(false)
  })

  it('reads nothing from a failure that only mentions the command', async () => {
    const out = (await fixture('only', 'mocha')).replace(/Error: (?:spawn(?:Sync)? jq ENOENT|Command failed: jq --version)/g, "AssertionError: expected 'spawnSync jq ENOENT' to equal 'ok'")
    expect(missingCommands(out, 1)).toBeUndefined()
  })

  it('takes neither a path nor a file Python could not open for a command', async () => {
    const byPath = (await fixture('only', 'node22')).replaceAll('jq ENOENT', './bin/jq ENOENT').replaceAll('jq: not found', './bin/jq: not found')
    expect(missingCommands(byPath, 1)).toBeUndefined()
    const opened = (await fixture('only', 'pytest')).replace(/^\S*subprocess\.py:\d+: FileNotFoundError$/m, 'test_p.py:3: FileNotFoundError')
    expect(missingCommands(opened, 1)?.explains).toBe(false)
  })

  it('explains nothing beside an unhandled error or a missed coverage threshold', async () => {
    const out = await fixture('only', 'vitest')
    expect(missingCommands(`${out}\n⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯\n`, 1)?.explains).toBe(false)
    expect(missingCommands(`${out}\nERROR: Coverage for lines (40%) does not meet global threshold (80%)\n`, 1)?.explains).toBe(false)
  })

  it('needs one set of totals for every test command that failed', async () => {
    const out = await fixture('only', 'vitest')
    expect(missingCommands(`${out}\n${await fixture('only', 'node22')}`, 1, 2)?.explains).toBe(true)
    expect(missingCommands(out, 1, 2)?.explains).toBe(false)
    expect(missingCommands(`${out}\n Failed:    web#test, api#test\n`, 1)?.explains).toBe(false)
  })

  it('knows a CI tool from the hosted image or the repo’s own workflows, and a typo from neither', async () => {
    const dir = await repo({
      '.github/workflows/ci.yml':
        'jobs:\n  t:\n    steps:\n      - uses: acme/setup-widget@v1\n      # - run: apt-get install commented\n      - run: sudo apt-get install -y --no-install-recommends \\\n          imagemagick bats=1.2 && echo later\n',
    })
    for (const name of ['jq', 'convert', 'bats', 'widget']) expect(await onCiMachine(name, dir), name).toBe(true)
    for (const name of ['jqq', 'commented', 'echo', 'later']) expect(await onCiMachine(name, dir), name).toBe(false)
  })

  it('leaves a command the repo declares as a dependency to the repo', async () => {
    const node = await repo({ 'package.json': JSON.stringify({ devDependencies: { newman: '^6.0.0' } }) })
    const py = await repo({ 'pyproject.toml': '[project]\nname = "yq"\ndependencies = ["ansible>=2"]\n', 'requirements-dev.txt': 'yamllint==1.0\n' })
    expect(await declaredDependency('newman', [node])).toBe(true)
    expect(await declaredDependency('ansible', [py])).toBe(true)
    expect(await declaredDependency('yamllint', [py])).toBe(true)
    expect(await declaredDependency('yq', [node, py])).toBe(false)
  })
})

describe('the tests check on a missing command (neat#2483)', () => {
  const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1000, ...over })
  const pkg = (deps = {}): string => JSON.stringify({ name: 'x', version: '1.0.0', scripts: { test: 'node --test' }, devDependencies: deps })

  // Head's run, base's, then head's again. The probe answers for the image.
  async function judge(o: { head: string; base?: number; image?: 'found' | 'lacking'; deps?: Record<string, string> }) {
    const ran: string[] = []
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'inspect') return ok({ stdout: 'false\n' })
      if (args[0] !== 'run') return ok()
      if (args.some((a) => a.includes('command -v'))) {
        ran.push(`probe ${args[args.length - 1]}`)
        return ok({ stdout: `${o.image ?? 'lacking'}\n` })
      }
      ran.push('tests')
      const onBase = ran.filter((r) => r === 'tests').length === 2
      return onBase ? ok({ code: o.base ?? 0 }) : ok({ code: 1, stdout: o.head })
    }
    const files = { 'package.json': pkg(o.deps), 'a.test.js': '' }
    const ctx = { baseDir: await repo(files), headDir: await repo(files), changedPaths: [] } as unknown as GateContext
    return { ...(await sandboxTestsProvider({ exec }).run(ctx)), ran }
  }

  it('is unknown, names the command and runs nothing again', async () => {
    const r = await judge({ head: await fixture('only', 'node22') })
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable', evidence: { outcome: 'command-missing', missingCommands: ['jq'] } })
    expect(r.detail).toBe("NEAT can't check these tests yet: the tests call `jq`, which NEAT's sandbox image doesn't have (exit 1); they pass on base")
    expect(r.coverage?.note).toBe("the tests call `jq`, which NEAT's sandbox image doesn't have")
    expect(r.ran).toEqual(['tests', 'tests', 'probe jq'])
  })

  it('stays a fail, run again and naming it, for a typo or a failure beside it', async () => {
    for (const head of [(await fixture('only', 'node22')).replaceAll('jq', 'jqq'), await fixture('mixed', 'node22')]) {
      const r = await judge({ head })
      expect(r.status, r.detail).toBe('fail')
      expect(r.detail).toMatch(/fail again on a second run.*; the tests call `jqq`, which NEAT's sandbox image doesn't have$/)
      expect(r.ran).toEqual(['tests', 'tests', 'probe jqq', 'tests'])
    }
  })

  it('stays a fail when the image has the command, or the repo declares it', async () => {
    const head = await fixture('only', 'node22')
    const has = await judge({ head, image: 'found' })
    expect(has.status).toBe('fail')
    expect(has.detail).not.toContain('jq')
    expect((await judge({ head, deps: { jq: '1.0.0' } })).status).toBe('fail')
  })

  it('stays already failing, and asks nothing, when base fails too', async () => {
    const r = await judge({ head: await fixture('only', 'node22'), base: 1 })
    expect(r).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
    expect(r.ran).toEqual(['tests', 'tests'])
  })
})
