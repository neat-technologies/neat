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
import { renderPatch } from '../src/installers/index.js'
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
  let home: string
  const prevHome = process.env.NEAT_HOME

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-core-attach-'))
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-core-attach-home-'))
    process.env.NEAT_HOME = home
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'svc', version: '1.0.0', main: 'index.js', dependencies: { express: '^4.18.0' } }, null, 2) + '\n',
    )
    await fs.writeFile(path.join(root, 'index.js'), 'module.exports = 1\n')
    await fs.writeFile(path.join(root, 'package-lock.json'), '{}\n')
  })

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.NEAT_HOME
    else process.env.NEAT_HOME = prevHome
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(home, { recursive: true, force: true })
  })

  it('plans with the installer the CLI uses, by attachment, and renders the same patch', async () => {
    const target = await resolveAttachTarget({ path: root })
    const plan = await planAttach(target)
    const direct = await javascriptInstaller.plan(root, { project: target.project })
    expect(plan.patch).toBe(renderPatch([{ installer: 'javascript', plan: direct }]))
    expect(direct.entrypointEdits).toEqual([])
    expect(plan.files.map((f) => path.basename(f.path)).sort()).toEqual(['.env.neat', 'package.json'])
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
})
