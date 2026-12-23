import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyReport, pythonInstaller, renderPatch } from '../src/installers/index.js'
import { setPythonLockRunner } from '../src/installers/python.js'
import { diffLocks, lockedPackages, refusedChanges } from '../src/installers/python-lock.js'

// ADR-322 / ADR-186: NEAT checks the lock it asked for. The lock tool here is
// a stub `uv` on PATH, run through the real process runner, that writes the
// lockfile the test hands it, so the check sees exactly what a locker wrote.

const FIXTURES = path.resolve(__dirname, 'fixtures', 'python-start-path')
const tmpDirs: string[] = []
let savedPath: string | undefined

const pkg = (name: string, version: string) => `[[package]]\nname = "${name}"\nversion = "${version}"\n`
const BEFORE = ['version = 1\nrevision = 3\n', pkg('fastapi', '0.110.0'), pkg('opentelemetry-api', '1.45.3'), pkg('starlette', '0.36.3')].join('\n')

async function setup(nextLock: string): Promise<{ dir: string; bin: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pylockguard-'))
  tmpDirs.push(root)
  const dir = path.join(root, 'svc')
  await fs.cp(path.join(FIXTURES, 'fastapi-template'), dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'uv.lock'), BEFORE)
  const bin = path.join(root, 'bin')
  await fs.mkdir(bin)
  await fs.writeFile(path.join(root, 'next.lock'), nextLock)
  await fs.writeFile(
    path.join(bin, 'uv'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "uv 0.9.26"; exit 0; fi\nif [ "$1" = "lock" ]; then cp "${path.join(root, 'next.lock')}" ./uv.lock; exit 0; fi\nexit 2\n`,
  )
  await fs.chmod(path.join(bin, 'uv'), 0o755)
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`
  return { dir, bin }
}

beforeEach(() => {
  savedPath = process.env.PATH
  setPythonLockRunner(undefined) // the real runner, finding the stub on PATH
})

afterEach(async () => {
  process.env.PATH = savedPath
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

describe('the lock check', () => {
  it('a lock that bumps an unrelated pin is put back byte for byte, with the manifest, and the start is unplaced', async () => {
    const bumped = [
      'version = 1\nrevision = 3\n',
      pkg('fastapi', '0.111.0'),
      pkg('neat-otel', '0.1.0'),
      pkg('opentelemetry-api', '1.46.2'),
      pkg('opentelemetry-distro', '0.67b2'),
      pkg('starlette', '0.36.3'),
    ].join('\n')
    const { dir } = await setup(bumped)
    const pyBefore = await fs.readFile(path.join(dir, 'pyproject.toml'))
    const lockBefore = await fs.readFile(path.join(dir, 'uv.lock'))
    const dockerBefore = await fs.readFile(path.join(dir, 'Dockerfile'), 'utf8')

    const plan = await pythonInstaller.plan(dir)
    expect(plan.lockCommand?.argv).toEqual(['uv', 'lock'])
    const result = await pythonInstaller.apply(plan)

    expect(result.outcome).toBe('failed')
    expect(result.reason).toContain('fastapi 0.110.0 -> 0.111.0')
    expect((await fs.readFile(path.join(dir, 'uv.lock'))).equals(lockBefore)).toBe(true)
    expect((await fs.readFile(path.join(dir, 'pyproject.toml'))).equals(pyBefore)).toBe(true)
    expect(await fs.readFile(path.join(dir, 'Dockerfile'), 'utf8')).toBe(dockerBefore)
    expect(result.unplaced).toEqual([
      {
        file: path.join(dir, 'Dockerfile'),
        line: 65,
        start: 'CMD ["fastapi", "run", "--workers", "4"]',
        reason: `the lock was refused (fastapi 0.110.0 -> 0.111.0); run \`cd ${dir} && uv add 'neat-otel>=0.1.0' 'opentelemetry-distro>=0.49b0' 'opentelemetry-exporter-otlp>=1.28.0'\`, review the lockfile change, and re-run neat`,
      },
    ])
    expect(applyReport(result).some((l) => l.startsWith('start path unplaced:'))).toBe(true)
  })

  it('a lock that only adds packages and moves an OTel package one minor is accepted, and every change is listed', async () => {
    const otelOnly = [
      'version = 1\nrevision = 3\n',
      pkg('fastapi', '0.110.0'),
      pkg('neat-otel', '0.1.0'),
      pkg('opentelemetry-api', '1.46.2'),
      pkg('opentelemetry-distro', '0.67b2'),
      pkg('starlette', '0.36.3'),
      pkg('wrapt', '1.17.2'),
    ].join('\n')
    const { dir } = await setup(otelOnly)
    const plan = await pythonInstaller.plan(dir)
    const patch = renderPatch([{ installer: 'python', plan }])
    expect(patch).toContain('every existing pin must hold')
    expect(patch).toContain('adds neat-otel, opentelemetry-distro, opentelemetry-exporter-otlp')

    const result = await pythonInstaller.apply(plan)
    expect(result.outcome).toBe('instrumented')
    expect(await fs.readFile(path.join(dir, 'uv.lock'), 'utf8')).toBe(otelOnly)
    expect(await fs.readFile(path.join(dir, 'Dockerfile'), 'utf8')).toContain('CMD ["opentelemetry-instrument", "fastapi"')
    expect(applyReport(result)).toEqual([
      'lock change: neat-otel added 0.1.0',
      'lock change: opentelemetry-api 1.45.3 -> 1.46.2',
      'lock change: opentelemetry-distro added 0.67b2',
      'lock change: wrapt added 1.17.2',
    ])
  })
})

describe('refusedChanges', () => {
  const changes = (before: Record<string, string>, after: Record<string, string>) => {
    const toLock = (m: Record<string, string>) => Object.entries(m).map(([n, v]) => pkg(n, v)).join('\n')
    return refusedChanges(diffLocks(lockedPackages(toLock(before))!, lockedPackages(toLock(after))!))
  }

  it('accepts additions and a one-minor forward step for OTel packages only', () => {
    expect(changes({ 'opentelemetry-api': '1.45.3' }, { 'opentelemetry-api': '1.46.2', protobuf: '5.29.0' })).toEqual([])
    expect(changes({ 'opentelemetry-semantic-conventions': '0.66b3' }, { 'opentelemetry-semantic-conventions': '0.67b2' })).toEqual([])
    expect(changes({ 'opentelemetry-api': '1.45.3' }, { 'opentelemetry-api': '1.45.4' })).toEqual([])
  })

  it('refuses any other change', () => {
    expect(changes({ requests: '2.31.0' }, { requests: '2.31.1' })).toEqual(['requests 2.31.0 -> 2.31.1'])
    expect(changes({ requests: '2.31.0' }, {})).toEqual(['requests 2.31.0 was removed'])
    expect(changes({ 'opentelemetry-api': '1.44.0' }, { 'opentelemetry-api': '1.46.0' })).toEqual(['opentelemetry-api 1.44.0 -> 1.46.0'])
    expect(changes({ 'opentelemetry-api': '1.46.0' }, { 'opentelemetry-api': '1.45.0' })).toEqual(['opentelemetry-api 1.46.0 -> 1.45.0'])
    expect(changes({ 'opentelemetry-api': '1.46.0' }, { 'opentelemetry-api': '2.0.0' })).toEqual(['opentelemetry-api 1.46.0 -> 2.0.0'])
  })
})
