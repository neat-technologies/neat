import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { neatAttachApply, neatAttachDryRun, neatAttachRollback, attachTools, type AttachDeps } from '../src/tools.js'
import type { ToolContext } from '../src/tools.js'

// The attach family (ADR-305, docs/contracts/mcp-attach.md): a dry-run that writes
// nothing, an apply bound to its plan id, and a rollback that leaves the repo
// byte-identical. The package manager is stubbed with one that rewrites the
// lockfile from package.json, the way a real install follows the manifest.

const text = (r: { content: Array<{ text: string }> }) => r.content[0]!.text

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  async function walk(d: string): Promise<void> {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) await walk(p)
      else out[path.relative(dir, p)] = await fs.readFile(p, 'base64')
    }
  }
  await walk(dir)
  return out
}

const installs: Array<{ pm: string; cwd: string }> = []
// A stand-in for `npm install`: the lockfile follows package.json's dependencies.
async function fakeInstall(cmd: { pm: 'npm' | 'pnpm' | 'yarn' | 'bun'; cwd: string; args: string[] }) {
  installs.push({ pm: cmd.pm, cwd: cmd.cwd })
  const pkg = JSON.parse(await fs.readFile(path.join(cmd.cwd, 'package.json'), 'utf8'))
  await fs.writeFile(path.join(cmd.cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, deps: pkg.dependencies }, null, 2) + '\n')
  return { pm: cmd.pm, cwd: cmd.cwd, args: cmd.args, exitCode: 0, stderr: '' }
}

const deps = (cwd: string): AttachDeps => ({ cwd, apply: { runInstall: fakeInstall }, rollback: { runInstall: fakeInstall } })

const planIdOf = (out: string): string => out.match(/planId "([0-9a-f]+)"/)![1]!

describe('attach tools (ADR-305)', () => {
  let root: string
  let home: string
  const prevHome = process.env.NEAT_HOME

  beforeEach(async () => {
    installs.length = 0
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-attach-repo-'))
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-attach-home-'))
    process.env.NEAT_HOME = home
    await fs.mkdir(path.join(root, 'api'))
    // Compact JSON on purpose: the installer re-serialises it, and the rollback
    // has to put these exact bytes back.
    await fs.writeFile(
      path.join(root, 'api', 'package.json'),
      '{ "name": "api", "version": "1.0.0", "main": "index.js", "scripts": { "start": "node index.js" }, "dependencies": { "express": "^4.18.0" } }\n',
    )
    await fs.writeFile(path.join(root, 'api', 'index.js'), "require('express')().listen(3000)\n")
    await fakeInstall({ pm: 'npm', cwd: path.join(root, 'api'), args: [] })
    installs.length = 0
    await fs.mkdir(path.join(root, 'worker'))
    await fs.writeFile(path.join(root, 'worker', 'requirements.txt'), 'fastapi>=0.110\n')
    await fs.writeFile(path.join(root, 'worker', 'Procfile'), 'web: uvicorn main:app --port 8000\n')
    await fs.writeFile(path.join(root, 'worker', 'main.py'), 'from fastapi import FastAPI\napp = FastAPI()\n')
  })

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.NEAT_HOME
    else process.env.NEAT_HOME = prevHome
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(home, { recursive: true, force: true })
  })

  it('the dry-run writes nothing and shows every file, the package-manager run and a plan id', async () => {
    const before = await snapshot(root)
    const out = text(await neatAttachDryRun({ path: root }, deps(root)))
    expect(await snapshot(root)).toEqual(before)
    expect(await fs.readdir(home)).toEqual([])
    expect(installs).toEqual([])
    expect(out).toContain('Nothing was written')
    expect(out).toContain('modify  api/package.json')
    expect(out).toContain('create  api/.env.neat')
    expect(out).toContain('modify  worker/requirements.txt')
    expect(out).toContain('modify  worker/Procfile')
    expect(out).toMatch(/npm install .* \(in api\)/)
    expect(out).toContain('pip install -r requirements.txt')
    expect(out).toContain('"@neat.is/otel-node"')
    expect(planIdOf(out)).toMatch(/^[0-9a-f]{16}$/)
  })

  it('apply refuses a plan id that no longer matches and writes nothing', async () => {
    const out = text(await neatAttachDryRun({ path: root }, deps(root)))
    const id = planIdOf(out)
    await fs.writeFile(path.join(root, 'api', 'package.json'), '{ "name": "api", "main": "index.js", "dependencies": {} }\n')
    const before = await snapshot(root)
    const res = await neatAttachApply({ path: root, planId: id }, deps(root))
    expect(res.isError).toBe(true)
    expect(text(res)).toContain('Nothing was written')
    expect(await snapshot(root)).toEqual(before)
    expect(installs).toEqual([])
  })

  it('apply runs exactly the plan, records it outside the repo, and rollback leaves the repo byte-identical', async () => {
    const original = await snapshot(root)
    const id = planIdOf(text(await neatAttachDryRun({ path: root }, deps(root))))
    const applied = await neatAttachApply({ path: root, planId: id }, deps(root))
    expect(applied.isError).toBeUndefined()
    const out = text(applied)
    expect(out).toContain('no other source was edited')
    expect(out).toContain('these start commands carry the preload')

    const pkg = JSON.parse(await fs.readFile(path.join(root, 'api', 'package.json'), 'utf8'))
    expect(pkg.dependencies['@neat.is/otel-node']).toBeDefined()
    const env = await fs.readFile(path.join(root, 'api', '.env.neat'), 'utf8')
    // The start command carries the preload, so .env.neat has no NODE_OPTIONS (ADR-322).
    expect(pkg.scripts.start).toBe('node --require @neat.is/otel-node/register index.js')
    expect(env).not.toMatch(/^NODE_OPTIONS=/m)
    expect(env).toContain(`NEAT_PROJECT=${path.basename(root)}`)
    expect(await fs.readFile(path.join(root, 'worker', 'requirements.txt'), 'utf8')).toContain('neat-otel')
    // No source file changed.
    expect(await fs.readFile(path.join(root, 'api', 'index.js'), 'base64')).toBe(original['api/index.js'])
    expect(await fs.readFile(path.join(root, 'worker', 'main.py'), 'base64')).toBe(original['worker/main.py'])
    expect(installs).toEqual([{ pm: 'npm', cwd: path.join(root, 'api') }])
    // The lockfile moved only through the package manager.
    expect(await fs.readFile(path.join(root, 'api', 'package-lock.json'), 'utf8')).toContain('@neat.is/otel-node')

    // The record lives in NEAT_HOME, owner-only, and holds no repo file in the repo.
    const [dir] = await fs.readdir(path.join(home, 'attach'))
    const [rec] = await fs.readdir(path.join(home, 'attach', dir!))
    const stat = await fs.stat(path.join(home, 'attach', dir!, rec!))
    expect(stat.mode & 0o777).toBe(0o600)

    installs.length = 0
    const rolled = await neatAttachRollback({ path: root }, deps(root))
    expect(rolled.isError).toBeUndefined()
    expect(text(rolled)).toContain('Rolled back')
    expect(installs).toEqual([{ pm: 'npm', cwd: path.join(root, 'api') }])
    expect(await snapshot(root)).toEqual(original)

    // A second rollback has nothing to undo.
    expect(text(await neatAttachRollback({ path: root }, deps(root)))).toContain('No attach to roll back')
  })

  it('rollback refuses when a file the apply wrote was edited since, and changes nothing', async () => {
    const id = planIdOf(text(await neatAttachDryRun({ path: root }, deps(root))))
    await neatAttachApply({ path: root, planId: id }, deps(root))
    await fs.appendFile(path.join(root, 'api', '.env.neat'), 'MY_SETTING=1\n')
    const before = await snapshot(root)
    const res = await neatAttachRollback({ path: root }, deps(root))
    expect(res.isError).toBe(true)
    expect(text(res)).toContain('api/.env.neat')
    expect(await snapshot(root)).toEqual(before)
  })

  it('where no lockfile existed, rollback names the one the apply created and never removes it', async () => {
    await fs.rm(path.join(root, 'api', 'package-lock.json'))
    const original = await snapshot(root)
    const id = planIdOf(text(await neatAttachDryRun({ path: root }, deps(root))))
    await neatAttachApply({ path: root, planId: id }, deps(root))
    expect(await fs.readFile(path.join(root, 'api', 'package-lock.json'), 'utf8')).toContain('otel-node')
    installs.length = 0
    const out = text(await neatAttachRollback({ path: root }, deps(root)))
    expect(out).toContain('NEAT never removes a lockfile')
    expect(out).toContain('api/package-lock.json')
    expect(installs).toEqual([])
    // Every other file is back; the lockfile the install made is left for the developer.
    const after = await snapshot(root)
    expect(after['api/package-lock.json']).toBeDefined()
    delete after['api/package-lock.json']
    expect(after).toEqual(original)
  })

  it('a second dry-run after an apply has nothing to attach for the attached service', async () => {
    const id = planIdOf(text(await neatAttachDryRun({ path: root }, deps(root))))
    await neatAttachApply({ path: root, planId: id }, deps(root))
    const out = text(await neatAttachDryRun({ path: root }, deps(root)))
    expect(out).toContain('no change planned: api')
    expect(out).not.toContain('modify  api/package.json')
  })

  it('refuses a relative path and the home directory', async () => {
    const rel = await neatAttachDryRun({ path: 'api' }, deps(root))
    expect(rel.isError).toBe(true)
    expect(text(rel)).toContain('must be absolute')
    const homeDir = await neatAttachDryRun({ path: os.homedir() }, deps(root))
    expect(homeDir.isError).toBe(true)
    expect(text(homeDir)).toContain('home directory')
  })

  it('without a path it attaches the project the server runs in', async () => {
    await fs.mkdir(path.join(root, '.neat'))
    await fs.writeFile(
      path.join(root, '.neat', 'project.json'),
      JSON.stringify({ schemaVersion: 1, projectId: 'prj_01JQ0000000000000000000000', name: 'shop' }) + '\n',
    )
    const out = text(await neatAttachDryRun({}, deps(path.join(root, 'api'))))
    expect(out).toContain(`Dry run for ${root} (project shop)`)
  })

  it('without an installed core it writes nothing and names the two ways to attach', async () => {
    const before = await snapshot(root)
    const none = { ...deps(root), load: async () => undefined }
    for (const res of [
      await neatAttachDryRun({ path: root }, none),
      await neatAttachApply({ path: root, planId: 'x' }, none),
      await neatAttachRollback({ path: root }, none),
    ]) {
      expect(res.isError).toBe(true)
      expect(text(res)).toContain('npx neat.is <path>')
      expect(text(res)).toContain('npx -y -p neat.is neat-mcp')
    }
    expect(await snapshot(root)).toEqual(before)
  })

  it('refuses to run when the server is served over HTTP', async () => {
    const ctx = { remote: true } as unknown as ToolContext
    for (const def of attachTools) {
      const call = def.build(ctx) as unknown as (input: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
      const res = await call({ path: root, planId: 'x' })
      expect(res.isError).toBe(true)
      expect(text(res)).toContain('local stdio server')
    }
    expect(await fs.readdir(home)).toEqual([])
  })
})
