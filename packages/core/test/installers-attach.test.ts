import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import {
  applyAttach,
  attachRecordDir,
  planAttach,
  resolveAttachTarget,
  rollbackAttach,
} from '../src/installers/attach.js'
import { discoverServices } from '../src/extract/services.js'
import { planOptionsOver } from '../src/installers/apply.js'
import { renderPatch, setIndexLookup, type IndexLookup } from '../src/installers/index.js'
import { javascriptInstaller } from '../src/installers/javascript.js'

// The base attach as plan / apply / rollback (ADR-305, mcp-attach.md). The MCP
// tools' own suite drives the full loop; this one holds the core's rules.

const okInstall = async (cmd: { pm: 'npm' | 'pnpm' | 'yarn' | 'bun'; cwd: string; args: string[] }) => ({
  pm: cmd.pm,
  cwd: cmd.cwd,
  args: cmd.args,
  exitCode: 0,
  stderr: '',
})

describe('installers/attach (ADR-305)', () => {
  let root: string
  let previousLookup: IndexLookup
  let home: string
  const prevHome = process.env.NEAT_HOME

  beforeEach(async () => {
    // No network: an index that can't be asked leaves the plan as it is.
    previousLookup = setIndexLookup(async () => undefined)
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-core-attach-'))
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-core-attach-home-'))
    process.env.NEAT_HOME = home
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'svc', version: '1.0.0', main: 'index.js', scripts: { start: 'node index.js' }, dependencies: { express: '^4.18.0' } }, null, 2) + '\n',
    )
    await fs.writeFile(path.join(root, 'index.js'), 'module.exports = 1\n')
    await fs.writeFile(path.join(root, 'package-lock.json'), '{}\n')
  })

  afterEach(async () => {
    setIndexLookup(previousLookup)
    if (prevHome === undefined) delete process.env.NEAT_HOME
    else process.env.NEAT_HOME = prevHome
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(home, { recursive: true, force: true })
  })

  it('plans with the installer the CLI uses, by attachment, and renders the same patch', async () => {
    const target = await resolveAttachTarget({ path: root })
    const plan = await planAttach(target)
    const services = await discoverServices(root)
    const direct = await javascriptInstaller.plan(root, planOptionsOver(services, target.project, { repoRoot: root })(services[0]!))
    expect(plan.patch).toBe(renderPatch([{ installer: 'javascript', plan: direct }]))
    expect(direct.entrypointEdits).toEqual([])
    expect(plan.files.map((f) => path.basename(f.path)).sort()).toEqual(['.env.neat', 'package.json', 'services.json'])
  })

  it('the plan id is stable for an unchanged repo and moves when a touched file changes', async () => {
    const target = await resolveAttachTarget({ path: root })
    const a = await planAttach(target)
    const b = await planAttach(target)
    expect(a.planId).toBe(b.planId)
    await fs.appendFile(path.join(root, 'package.json'), '\n')
    expect((await planAttach(target)).planId).not.toBe(a.planId)
  })

  it('apply records prior bytes in NEAT_HOME, never in the repo, and marks the record rolled back after a rollback', async () => {
    const target = await resolveAttachTarget({ path: root })
    const plan = await planAttach(target)
    const res = await applyAttach(target, plan.planId, { runInstall: okInstall, log: { info: () => {}, warn: () => {}, error: () => {} } })
    expect(res.status).toBe('applied')
    if (res.status !== 'applied') return
    expect(res.recordPath.startsWith(attachRecordDir(root))).toBe(true)
    expect(res.recordPath.startsWith(root)).toBe(false)
    const rec = JSON.parse(await fs.readFile(res.recordPath, 'utf8'))
    expect(rec.status).toBe('applied')
    const envEntry = rec.files.find((f: { path: string }) => path.basename(f.path) === '.env.neat')
    expect(envEntry).toEqual(expect.objectContaining({ existed: false }))
    expect(envEntry.before).toBeUndefined()
    expect(rec.installs).toEqual([expect.objectContaining({ pm: 'npm', cwd: root, lockfilesBefore: ['package-lock.json'] })])

    const back = await rollbackAttach(root, { runInstall: okInstall })
    expect(back.status).toBe('rolled-back')
    expect(JSON.parse(await fs.readFile(res.recordPath, 'utf8')).status).toBe('rolled-back')
  })

  it('apply with a stale plan id writes nothing and keeps no record', async () => {
    const target = await resolveAttachTarget({ path: root })
    const res = await applyAttach(target, '0000000000000000', { runInstall: okInstall })
    expect(res.status).toBe('stale')
    expect(JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).dependencies['@neat.is/otel-node']).toBeUndefined()
    await expect(fs.readdir(path.join(home, 'attach'))).rejects.toThrow()
  })

  it('a Go module gets .env.neat and the eBPF command named, never run', async () => {
    await fs.rm(path.join(root, 'package.json'))
    await fs.rm(path.join(root, 'package-lock.json'))
    await fs.writeFile(path.join(root, 'go.mod'), 'module example.com/svc\n\ngo 1.22\n')
    await fs.writeFile(path.join(root, 'main.go'), 'package main\n\nfunc main() {}\n')
    const plan = await planAttach(await resolveAttachTarget({ path: root }))
    expect(plan.installs).toEqual([])
    expect(plan.files.map((f) => path.basename(f.path))).toEqual(['.env.neat'])
    expect(plan.instructions[0]?.command).toMatch(/attach go|Linux/)
  })

  const quiet = { info: () => {}, warn: () => {}, error: () => {} }
  const tree = async (): Promise<Record<string, string>> => {
    const out: Record<string, string> = {}
    for (const e of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
      if (e.isFile()) out[path.relative(root, path.join(e.parentPath, e.name))] = await fs.readFile(path.join(e.parentPath, e.name), 'utf8')
    }
    return out
  }

  it('shows, records and rolls back every start-path file: the script, the Dockerfile and the service map (ADR-322)', async () => {
    await fs.writeFile(
      path.join(root, 'Dockerfile'),
      'FROM node:20\nWORKDIR /app\nCOPY package.json package-lock.json ./\nRUN npm ci\nCOPY . .\nCMD ["node", "index.js"]\n',
    )
    const before = await tree()
    const target = await resolveAttachTarget({ path: root })
    const plan = await planAttach(target)
    const shown = plan.files.map((f) => path.relative(root, f.path)).sort()
    expect(shown).toContain('Dockerfile')
    expect(shown).toContain(path.join('.neat', 'services.json'))

    const res = await applyAttach(target, plan.planId, { runInstall: okInstall, log: quiet })
    expect(res.status).toBe('applied')
    if (res.status !== 'applied') return
    const after = await tree()
    expect(after['package.json']).toContain('node --require @neat.is/otel-node/register index.js')
    expect(after['Dockerfile']).toContain('@neat.is/otel-node/register')
    // Nothing changed that the dry-run did not show.
    const changed = Object.keys(after).filter((f) => after[f] !== before[f]).sort()
    expect(changed).toEqual(shown)
    expect(res.nextSteps.join('\n')).toContain('these start commands carry the preload')

    expect((await rollbackAttach(root, { runInstall: okInstall })).status).toBe('rolled-back')
    expect(await tree()).toEqual(before)
    await expect(fs.stat(path.join(root, '.neat'))).rejects.toThrow()
  })

  it('a package with no start the preload can go on is skipped with the reason, and nothing is written', async () => {
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'svc', main: 'index.js', dependencies: { express: '^4.18.0' } }) + '\n')
    const before = await tree()
    const target = await resolveAttachTarget({ path: root })
    const plan = await planAttach(target)
    expect(plan.files).toEqual([])
    expect(plan.installs).toEqual([])
    expect(plan.services[0]).toMatchObject({ status: 'skipped', reason: expect.stringContaining('no start command') })
    expect((await applyAttach(target, plan.planId, { runInstall: okInstall, log: quiet })).status).toBe('nothing')
    expect(await tree()).toEqual(before)
  })

  describe('a uv project', () => {
    const LOCK = 'version = 1\n\n[[package]]\nname = "fastapi"\nversion = "0.110.0"\n'
    const prevPath = process.env.PATH
    let bin: string

    // A stand-in `uv` on PATH: `lock` writes the lockfile from the manifest.
    const fakeUv = async (lockBody: string): Promise<void> => {
      bin = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-fake-uv-'))
      await fs.writeFile(path.join(bin, 'uv'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "uv 0.9.0"; exit 0; fi\n${lockBody}\n`, { mode: 0o755 })
      process.env.PATH = `${bin}${path.delimiter}${prevPath}`
    }

    beforeEach(async () => {
      for (const f of ['package.json', 'package-lock.json', 'index.js']) await fs.rm(path.join(root, f))
      await fs.writeFile(path.join(root, 'pyproject.toml'), '[project]\nname = "svc"\nversion = "1.0.0"\ndependencies = [\n    "fastapi>=0.110",\n]\n')
      await fs.writeFile(path.join(root, 'main.py'), 'from fastapi import FastAPI\napp = FastAPI()\n')
      await fs.writeFile(path.join(root, 'Procfile'), 'web: uvicorn main:app --port 8000\n')
      await fs.writeFile(path.join(root, 'uv.lock'), LOCK)
    })

    afterEach(async () => {
      process.env.PATH = prevPath
      await fs.rm(bin, { recursive: true, force: true })
    })

    it('names the lock run, and rollback re-locks and says the lockfile came back', async () => {
      await fakeUv(
        `cat > uv.lock <<'EOF'\n${LOCK}EOF\nif grep -q neat-otel pyproject.toml; then printf '\\n[[package]]\\nname = "neat-otel"\\nversion = "0.1.2"\\n' >> uv.lock; fi`,
      )
      const before = await tree()
      const target = await resolveAttachTarget({ path: root })
      const plan = await planAttach(target)
      expect(plan.locks).toEqual([{ cwd: root, argv: ['uv', 'lock'], lockfile: path.join(root, 'uv.lock') }])
      expect(plan.instructions).toEqual([{ dir: root, command: 'uv sync' }])
      expect(await tree()).toEqual(before)

      const res = await applyAttach(target, plan.planId, { log: quiet })
      expect(res.status).toBe('applied')
      expect(await fs.readFile(path.join(root, 'uv.lock'), 'utf8')).toContain('neat-otel')

      const back = await rollbackAttach(root)
      expect(back.status).toBe('rolled-back')
      if (back.status !== 'rolled-back') return
      expect(back.locks).toEqual([expect.objectContaining({ exitCode: 0, restored: true })])
      expect(await tree()).toEqual(before)
    })

    it('a lock that fails attaches nothing: the apply reports failed and the repo is as it was', async () => {
      await fakeUv('echo "no solution" >&2; exit 1')
      const before = await tree()
      const target = await resolveAttachTarget({ path: root })
      const res = await applyAttach(target, (await planAttach(target)).planId, { log: quiet })
      expect(res.status).toBe('failed')
      expect(await tree()).toEqual(before)
      expect((await rollbackAttach(root)).status).toBe('nothing')
    })
  })
})
