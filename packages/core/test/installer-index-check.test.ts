import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  checkServed,
  javascriptInstaller,
  pythonInstaller,
  renderPatch,
  setIndexLookup,
  type IndexListing,
  type IndexLookup,
} from '../src/installers/index.js'

// #2420: an installer checks that the index serves the NEAT package version it
// writes. Not served: nothing changes and the apply fails. Not checked: the
// plan stands and says so. The lookup is faked here; the real-index run is in
// the PR.

const dirs: string[] = []
async function tmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const ENV_KEYS = ['NEAT_INDEX_CHECK', 'PIP_INDEX_URL', 'PIP_EXTRA_INDEX_URL', 'UV_INDEX_URL', 'UV_DEFAULT_INDEX', 'UV_EXTRA_INDEX_URL', 'npm_config_registry']
const saved: Record<string, string | undefined> = {}
let asked: string[] = []

function fakeIndex(listings: Record<string, IndexListing>): IndexLookup {
  return async (index, name) => {
    asked.push(`${index}:${name}`)
    return listings[`${index}:${name}`] ?? { versions: [] }
  }
}

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  asked = []
})
afterEach(async () => {
  setIndexLookup(undefined)
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

// An index that serves nothing the installer's own range (>=0.1.0) accepts.
const PYPI_TOO_OLD = { 'PyPI:neat-otel': { versions: ['0.0.9'] } }

async function reqsService(extra = ''): Promise<string> {
  const dir = await tmp('neat-2420-reqs-')
  await fs.writeFile(path.join(dir, 'requirements.txt'), `${extra}flask==3.0.0\n`)
  await fs.writeFile(path.join(dir, 'Procfile'), 'web: python app.py\n')
  await fs.writeFile(path.join(dir, 'app.py'), 'import flask\n')
  return dir
}

async function pyprojectService(tail = ''): Promise<string> {
  const dir = await tmp('neat-2420-pyproject-')
  await fs.writeFile(
    path.join(dir, 'pyproject.toml'),
    `[project]\nname = "svc"\nversion = "0.1.0"\ndependencies = [\n    "flask==3.0.0",\n]\n${tail}`,
  )
  await fs.writeFile(path.join(dir, 'Procfile'), 'web: python app.py\n')
  await fs.writeFile(path.join(dir, 'app.py'), 'import flask\n')
  return dir
}

describe('checkServed', () => {
  it('PyPI: no served version satisfies the range', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    expect(await checkServed('PyPI', 'neat-otel', '>=0.1.1')).toEqual({ status: 'not-served', served: ['0.0.9'] })
  })
  it('PyPI: a served version satisfies the range', async () => {
    setIndexLookup(fakeIndex({ 'PyPI:neat-otel': { versions: ['0.1.0', '0.1.2'] } }))
    expect(await checkServed('PyPI', 'neat-otel', '>=0.1.1')).toEqual({ status: 'served', version: '0.1.2' })
  })
  it('a package the index has no record of is not served', async () => {
    setIndexLookup(fakeIndex({}))
    expect((await checkServed('PyPI', 'neat-otel', '>=0.1.0')).status).toBe('not-served')
  })
  it('an unreachable index is not checked, never not served', async () => {
    setIndexLookup(fakeIndex({ 'PyPI:neat-otel': { unreachable: 'PyPI could not be reached (ENOTFOUND)' } }))
    expect(await checkServed('PyPI', 'neat-otel', '>=0.1.1')).toEqual({
      status: 'not-checked',
      why: 'PyPI could not be reached (ENOTFOUND)',
    })
  })
  it('npm: a caret range against the registry versions', async () => {
    setIndexLookup(fakeIndex({ 'npm:@neat.is/otel-node': { versions: ['0.13.9', '0.13.10'] } }))
    expect(await checkServed('npm', '@neat.is/otel-node', '^0.13.10')).toEqual({ status: 'served', version: '0.13.10' })
    expect((await checkServed('npm', '@neat.is/otel-node', '^0.13.11')).status).toBe('not-served')
  })
})

describe('Python: neat-otel not served', () => {
  it('requirements.txt: the plan changes nothing, lists it unplaced, and the apply fails with the file untouched', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    const dir = await reqsService()
    const before = await fs.readFile(path.join(dir, 'requirements.txt'), 'utf8')
    const plan = await pythonInstaller.plan(dir, { project: 'shop' })
    expect(plan.dependencyEdits).toEqual([])
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.unserved).toEqual([
      { file: path.join(dir, 'requirements.txt'), name: 'neat-otel', range: '>=0.1.0', index: 'PyPI', served: ['0.0.9'] },
    ])
    expect(plan.warnings?.[0]).toContain('neat-otel>=0.1.0 is not on PyPI (PyPI serves 0.0.9)')
    expect(plan.warnings?.[0]).toContain('NEAT changed nothing in this service')
    const patch = renderPatch([{ installer: 'python', plan }])
    expect(patch).toContain('### unplaced: NEAT package not served by its index')
    expect(patch).toContain('  neat-otel>=0.1.0')
    expect(patch).not.toContain('### dependencies')

    const result = await pythonInstaller.apply(plan)
    expect(result.outcome).toBe('failed')
    expect(result.reason).toBe('neat-otel>=0.1.0 is not on PyPI; NEAT changed nothing in this service')
    expect(result.writtenFiles).toEqual([])
    expect(await fs.readFile(path.join(dir, 'requirements.txt'), 'utf8')).toBe(before)
    expect(await fs.readFile(path.join(dir, 'Procfile'), 'utf8')).toBe('web: python app.py\n')
  })

  it('pyproject.toml: the same', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    const dir = await pyprojectService()
    const before = await fs.readFile(path.join(dir, 'pyproject.toml'), 'utf8')
    const plan = await pythonInstaller.plan(dir, { project: 'shop' })
    expect(plan.unserved?.map((u) => u.file)).toEqual([path.join(dir, 'pyproject.toml')])
    expect((await pythonInstaller.apply(plan)).outcome).toBe('failed')
    expect(await fs.readFile(path.join(dir, 'pyproject.toml'), 'utf8')).toBe(before)
  })

  it('served: the plan is the one it always was, with no warning', async () => {
    setIndexLookup(fakeIndex({ 'PyPI:neat-otel': { versions: ['0.1.0', '0.1.1'] } }))
    const dir = await reqsService()
    const plan = await pythonInstaller.plan(dir, { project: 'shop' })
    expect(plan.unserved).toBeUndefined()
    expect(plan.dependencyEdits.map((e) => e.name)).toContain('neat-otel')
    expect(plan.warnings ?? []).toEqual([])
  })
})

describe('Python: not checked never blocks', () => {
  it('offline: writes as planned and says the version was not verified', async () => {
    setIndexLookup(fakeIndex({ 'PyPI:neat-otel': { unreachable: 'PyPI could not be reached (no answer in 5s)' } }))
    const dir = await reqsService()
    const plan = await pythonInstaller.plan(dir, { project: 'shop' })
    expect(plan.unserved).toBeUndefined()
    expect(plan.dependencyEdits.map((e) => e.name)).toContain('neat-otel')
    expect(plan.warnings).toContainEqual(
      expect.stringContaining('neat-otel>=0.1.0 not verified: PyPI could not be reached (no answer in 5s). Writing it as planned'),
    )
    const result = await pythonInstaller.apply(plan)
    expect(result.outcome).toBe('instrumented')
    expect(await fs.readFile(path.join(dir, 'requirements.txt'), 'utf8')).toContain('neat-otel>=0.1.0')
  })

  it('a private index in the environment: not asked, not blocked', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    process.env.PIP_INDEX_URL = 'https://pypi.internal.example.com/simple'
    const dir = await reqsService()
    const plan = await pythonInstaller.plan(dir, { project: 'shop' })
    expect(asked).toEqual([])
    expect(plan.unserved).toBeUndefined()
    expect(plan.warnings).toContainEqual(expect.stringContaining("an index NEAT can't query (PIP_INDEX_URL names https://pypi.internal.example.com/simple)"))
  })

  it('PIP_INDEX_URL pointing at pypi.org is still checked', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    process.env.PIP_INDEX_URL = 'https://pypi.org/simple'
    const plan = await pythonInstaller.plan(await reqsService(), { project: 'shop' })
    expect(plan.unserved).toHaveLength(1)
  })

  it('an --index-url line in requirements.txt', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    const plan = await pythonInstaller.plan(await reqsService('--index-url https://mirror.example.com/simple\n'), { project: 'shop' })
    expect(plan.unserved).toBeUndefined()
    expect(plan.warnings).toContainEqual(expect.stringContaining('requirements.txt sets --index-url'))
  })

  it('a [[tool.uv.index]] or [[tool.poetry.source]] in pyproject.toml', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    for (const tail of [
      '\n[[tool.uv.index]]\nname = "internal"\nurl = "https://mirror.example.com/simple"\n',
      '\n[[tool.poetry.source]]\nname = "internal"\nurl = "https://mirror.example.com/simple"\n',
    ]) {
      const plan = await pythonInstaller.plan(await pyprojectService(tail), { project: 'shop' })
      expect(plan.unserved).toBeUndefined()
      expect(plan.dependencyEdits.map((e) => e.name)).toContain('neat-otel')
    }
    expect(asked).toEqual([])
  })

  it('NEAT_INDEX_CHECK=off skips the check', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    process.env.NEAT_INDEX_CHECK = 'off'
    const plan = await pythonInstaller.plan(await reqsService(), { project: 'shop' })
    expect(asked).toEqual([])
    expect(plan.unserved).toBeUndefined()
  })
})

describe('Node: @neat.is/otel-node not served', () => {
  it('the plan adds no dependency, writes no start path or .env.neat, and the apply fails', async () => {
    setIndexLookup(fakeIndex({ 'npm:@neat.is/otel-node': { versions: ['0.0.1'] } }))
    const dir = await tmp('neat-2420-node-')
    const pkg = JSON.stringify({ name: 'orders', version: '1.0.0', main: 'index.js', scripts: { start: 'node index.js' }, dependencies: { express: '^4.19.0' } }, null, 2) + '\n'
    await fs.writeFile(path.join(dir, 'package.json'), pkg)
    await fs.writeFile(path.join(dir, 'index.js'), "require('express')().listen(3000)\n")
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(plan.unserved?.[0]).toMatchObject({ name: '@neat.is/otel-node', index: 'npm', served: ['0.0.1'] })
    expect(plan.generatedFiles ?? []).toEqual([])
    expect(plan.startPath).toBeUndefined()
    const result = await javascriptInstaller.apply(plan)
    expect(result.outcome).toBe('failed')
    expect(await fs.readFile(path.join(dir, 'package.json'), 'utf8')).toBe(pkg)
    await expect(fs.stat(path.join(dir, '.env.neat'))).rejects.toThrow()
  })
})

describe('neat init --apply exits 1 when an apply failed', () => {
  it('a service whose neat-otel is not served', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    const repo = await reqsService()
    const home = await tmp('neat-2420-home-')
    const prevHome = process.env.NEAT_HOME
    const prevLog = console.log
    const prevErr = console.error
    const prevWarn = console.warn
    const out: string[] = []
    process.env.NEAT_HOME = home
    console.log = (...a: unknown[]) => void out.push(a.join(' '))
    console.error = (...a: unknown[]) => void out.push(a.join(' '))
    console.warn = (...a: unknown[]) => void out.push(a.join(' '))
    let exitCode: number
    try {
      const { runInit } = await import('../src/cli.js')
      ;({ exitCode } = await runInit({
        scanPath: repo,
        outPath: path.join(repo, 'neat-out', 'graph.json'),
        project: 'shop-2420',
        projectExplicit: true,
        apply: true,
        dryRun: false,
        noInstall: false,
        verbose: false,
      }))
    } finally {
      console.log = prevLog
      console.error = prevErr
      console.warn = prevWarn
      process.env.NEAT_HOME = prevHome
    }
    expect(exitCode).toBe(1)
    const text = out.join('\n')
    expect(text).toMatch(/apply: .*failed 1/)
    expect(text).toContain('neat-otel>=0.1.0 is not on PyPI')
    expect(await fs.readFile(path.join(repo, 'requirements.txt'), 'utf8')).toBe('flask==3.0.0\n')
  })
})

describe('the bare run counts a failed apply', () => {
  it('applyInstallersOver tallies the service as failed and writes nothing', async () => {
    setIndexLookup(fakeIndex(PYPI_TOO_OLD))
    const repo = await reqsService()
    const { discoverServices } = await import('../src/extract/services.js')
    const { applyInstallersOver } = await import('../src/orchestrator.js')
    const prevErr = console.error
    const prevWarn = console.warn
    const prevLog = console.log
    const err: string[] = []
    console.error = (...a: unknown[]) => void err.push(a.join(' '))
    console.warn = () => {}
    console.log = () => {}
    try {
      const tally = await applyInstallersOver(await discoverServices(repo), 'shop', { repoRoot: repo })
      expect(tally.failed).toBe(1)
      expect(tally.instrumented).toBe(0)
    } finally {
      console.error = prevErr
      console.warn = prevWarn
      console.log = prevLog
    }
    expect(err.join('\n')).toContain('neat-otel>=0.1.0 is not on PyPI; NEAT changed nothing in this service')
    expect(await fs.readFile(path.join(repo, 'requirements.txt'), 'utf8')).toBe('flask==3.0.0\n')
  })
})
