import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pythonInstaller } from '../src/installers/index.js'
import { setPythonLockRunner } from '../src/installers/python.js'
import { fakeLockTools } from './python-lock-fake.js'

// ADR-322: a locked project's image installs from its lockfile (`uv sync
// --frozen`, `poetry install`), so the start is wrapped only once the
// project's own lock tool has added the OTel packages to it.

const FIXTURES = path.resolve(__dirname, 'fixtures', 'python-start-path')
const tmpDirs: string[] = []

async function copyFixture(name: string, sub = ''): Promise<{ root: string; dir: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `neat-pylock-${name}-`))
  tmpDirs.push(root)
  const dir = path.join(root, sub)
  await fs.cp(path.join(FIXTURES, name), dir, { recursive: true })
  return { root, dir }
}

afterEach(async () => {
  setPythonLockRunner(undefined)
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

const read = (dir: string, file: string) => fs.readFile(path.join(dir, file), 'utf8')

describe('a locked project', () => {
  it('runs the lock tool after the manifest edit and before any start is wrapped', async () => {
    const { dir } = await copyFixture('fastapi-template')
    const seen: Array<{ pyproject: string; docker: string }> = []
    const fake = fakeLockTools()
    setPythonLockRunner(async (argv, cwd) => {
      if (argv[1] === 'lock') seen.push({ pyproject: await read(dir, 'pyproject.toml'), docker: await read(dir, 'Dockerfile') })
      return fake.run(argv, cwd)
    })
    const plan = await pythonInstaller.plan(dir)
    expect(plan.lockCommand).toEqual({ cwd: dir, argv: ['uv', 'lock'], lockfile: path.join(dir, 'uv.lock'), tool: 'uv' })
    const result = await pythonInstaller.apply(plan)
    expect(result.outcome).toBe('instrumented')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.pyproject).toContain('"neat-otel>=0.1.0"')
    expect(seen[0]!.docker).not.toContain('opentelemetry-instrument')
    expect(await read(dir, 'Dockerfile')).toContain('CMD ["opentelemetry-instrument", "fastapi"')
    // Locked now: a second plan neither edits nor locks.
    const again = await pythonInstaller.plan(dir)
    expect(again.lockCommand).toBeUndefined()
    expect(again.dependencyEdits).toEqual([])
  })

  it('a uv workspace locks at the workspace root, where uv.lock is', async () => {
    const { root, dir } = await copyFixture('fastapi-template', 'backend')
    await fs.rename(path.join(dir, 'uv.lock'), path.join(root, 'uv.lock'))
    setPythonLockRunner(fakeLockTools().run)
    const plan = await pythonInstaller.plan(dir)
    expect(plan.lockCommand).toMatchObject({ cwd: root, lockfile: path.join(root, 'uv.lock') })
  })

  it('without the lock tool, the manifest is edited and every start is unplaced, never wrapped', async () => {
    const { dir } = await copyFixture('fastapi-template')
    setPythonLockRunner(fakeLockTools({ missing: ['uv'] }).run)
    const plan = await pythonInstaller.plan(dir)
    expect(plan.lockCommand).toBeUndefined()
    expect(plan.dependencyEdits.map((e) => e.name).slice(0, 3)).toEqual(['neat-otel', 'opentelemetry-distro', 'opentelemetry-exporter-otlp'])
    expect(plan.dependencyEdits.map((e) => e.name)).toContain('opentelemetry-instrumentation-sqlalchemy')
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.unplaced?.map((u) => u.reason)).toEqual([
      `its dependencies install from ${path.join(dir, 'uv.lock')}, which doesn't have the OTel packages yet: run \`uv lock\` in ${dir} and re-run neat (\`uv\` is not on PATH)`,
    ])
    await pythonInstaller.apply(plan)
    expect(await read(dir, 'Dockerfile')).not.toContain('opentelemetry-instrument')
  })

  it('a failed lock restores the manifest and wraps nothing', async () => {
    const { dir } = await copyFixture('fastapi-template')
    const before = await read(dir, 'pyproject.toml')
    setPythonLockRunner(fakeLockTools({ lockExit: 2 }).run)
    const plan = await pythonInstaller.plan(dir)
    const result = await pythonInstaller.apply(plan)
    expect(result.outcome).toBe('failed')
    expect(result.reason).toMatch(/^`uv lock` failed in .* \(exit 2\): error: resolution failed; nothing was changed$/)
    expect(await read(dir, 'pyproject.toml')).toBe(before)
    expect(await read(dir, 'Dockerfile')).not.toContain('opentelemetry-instrument')
  })

  it('Poetry 2 runs `poetry lock`; Poetry 1 runs `poetry lock --no-update`', async () => {
    for (const [version, argv] of [
      ['2.1.3', ['poetry', 'lock']],
      ['1.8.5', ['poetry', 'lock', '--no-update']],
    ] as const) {
      const { dir } = await copyFixture('poetry-shell')
      setPythonLockRunner(fakeLockTools({ poetryVersion: version }).run)
      expect((await pythonInstaller.plan(dir)).lockCommand?.argv).toEqual(argv)
    }
  })

  it('pdm.lock is not locked by NEAT, so its starts are unplaced', async () => {
    const { dir } = await copyFixture('fastapi-template')
    await fs.rename(path.join(dir, 'uv.lock'), path.join(dir, 'pdm.lock'))
    setPythonLockRunner(fakeLockTools().run)
    const plan = await pythonInstaller.plan(dir)
    expect(plan.lockCommand).toBeUndefined()
    expect(plan.unplaced?.[0]?.reason).toMatch(/run `pdm lock` .*NEAT does not run `pdm lock`/)
  })

  it('a manifest that already has the packages, with a lockfile that lacks them, still locks', async () => {
    const { dir } = await copyFixture('fastapi-template')
    setPythonLockRunner(fakeLockTools({ missing: ['uv'] }).run)
    await pythonInstaller.apply(await pythonInstaller.plan(dir))
    setPythonLockRunner(fakeLockTools().run)
    const plan = await pythonInstaller.plan(dir)
    expect(plan.dependencyEdits).toEqual([])
    expect(plan.lockCommand?.argv).toEqual(['uv', 'lock'])
    expect(plan.entrypointEdits.map((e) => e.after)).toEqual(['CMD ["opentelemetry-instrument", "fastapi", "run", "--workers", "4"]'])
  })
})

describe('hashed requirements', () => {
  it('a requirements.txt with hashes is not edited, and its starts are unplaced', async () => {
    const { dir } = await copyFixture('awesome-fastapi')
    await fs.writeFile(path.join(dir, 'requirements.txt'), 'fastapi==0.110.0 \\\n    --hash=sha256:aaaa\n')
    const plan = await pythonInstaller.plan(dir)
    expect(plan.dependencyEdits).toEqual([])
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.unplaced?.map((u) => path.basename(u.file))).toEqual(['requirements.txt', 'Dockerfile'])
    expect(plan.unplaced?.[1]?.reason).toBe("its dependencies install from the hashed requirements.txt, which doesn't have the OTel packages yet")
  })

  it('a Dockerfile that installs with --require-hashes counts as hashed', async () => {
    const { dir } = await copyFixture('awesome-fastapi')
    const docker = (await read(dir, 'Dockerfile')).replace('pip install -r requirements.txt', 'pip install --require-hashes -r requirements.txt')
    await fs.writeFile(path.join(dir, 'Dockerfile'), docker)
    const plan = await pythonInstaller.plan(dir)
    expect(plan.dependencyEdits).toEqual([])
    expect(plan.unplaced?.[0]?.reason).toMatch(/installed with hashes/)
  })
})
