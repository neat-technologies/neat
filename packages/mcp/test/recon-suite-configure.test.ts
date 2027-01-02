import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RECON_YML_STARTER } from '@neat.is/types'
import { HttpError, type HttpClient } from '../src/client.js'
import { reconSuiteConfigure } from '../src/tools.js'

// recon_suite_configure (mcp-tools.md; recon-suite.md section 10): the person's own configuration
// of recon.yml through their agent. The daemon is a fake here.

const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('\n')

function clientFor(map: Record<string, unknown>): HttpClient {
  return {
    async get<T>(p: string): Promise<T> {
      if (p in map) return map[p] as T
      const prefix = Object.keys(map).find((k) => k.endsWith('*') && p.startsWith(k.slice(0, -1)))
      if (prefix) return map[prefix] as T
      throw new HttpError(404, `404 on ${p}`)
    },
  } as HttpClient
}

describe('recon_suite_configure', () => {
  let root: string
  let repo: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-configure-'))
    repo = path.join(root, 'app')
    await fs.mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  const inProject = (yes = true) => clientFor({ '/recon/suite?dir=*': { present: false, reconFileHash: '', dirInProject: yes }, '/recon/suite': { present: false, reconFileHash: '' } })

  it('creates the file from the starter, with the keys set, when there is none', async () => {
    const r = await reconSuiteConfigure(inProject(), { dir: repo, edits: [{ path: 'budgets.minutes', value: 15 }, { path: 'checks.replay', value: 'warn' }] })
    expect(text(r)).toMatch(/created from the starter file/)
    const written = await fs.readFile(path.join(repo, '.neat', 'recon.yml'), 'utf8')
    expect(written).toContain('# NEAT Recon suite')
    expect(written).toMatch(/budgets:\n {2}minutes: 15/)
    expect(written).toMatch(/checks:\n {2}replay: warn/)
  })

  it('edits an existing file in place, keeping comments and other keys, and removes a key', async () => {
    const file = path.join(repo, '.neat', 'recon.yml')
    await fs.mkdir(path.dirname(file))
    await fs.writeFile(file, '# ours\nplatforms: [web] # keep\nchecks:\n  replay: warn\n')
    await reconSuiteConfigure(inProject(), { dir: repo, edits: [{ path: 'checks.replay' }, { path: 'autoMerge.classes', value: ['advisory-bump'] }] })
    const out = await fs.readFile(file, 'utf8')
    expect(out).toContain('# ours')
    expect(out).toContain('platforms: [ web ] # keep')
    expect(out).not.toContain('checks')
    expect(out).toContain('advisory-bump')
  })

  it('refuses an edit that would make the file malformed, and writes nothing', async () => {
    for (const edits of [[{ path: 'checks.security', value: 'warn' }], [{ path: 'budgets.minutes', value: 'soon' }], [{ path: 'flows.add', value: ['flow:aaaaaaaaaaaa'] }], [{ path: 'nope', value: 1 }]]) {
      const r = await reconSuiteConfigure(inProject(), { dir: repo, edits })
      expect(r.isError).toBe(true)
      expect(text(r)).toMatch(/Nothing was written/)
    }
    await expect(fs.stat(path.join(repo, '.neat', 'recon.yml'))).rejects.toThrow()
  })

  it('writes nothing outside the project, through a symbolic link, or over HTTP', async () => {
    expect(text(await reconSuiteConfigure(inProject(false), { dir: repo, edits: [{ path: 'budgets.minutes', value: 10 }] }))).toMatch(/outside the daemon's project/)
    await fs.mkdir(path.join(root, 'elsewhere'))
    await fs.symlink(path.join(root, 'elsewhere'), path.join(repo, '.neat'))
    expect(text(await reconSuiteConfigure(inProject(), { dir: repo, edits: [{ path: 'budgets.minutes', value: 10 }] }))).toMatch(/symbolic link/)
    const remote = await reconSuiteConfigure(inProject(), { dir: repo, remote: true, edits: [{ path: 'budgets.minutes', value: 10 }] })
    expect(text(remote)).toMatch(/reached over HTTP/)
    expect(text(remote)).toContain('minutes: 10')
  })

  it('returns the text without dir, from the starter when the project has no file', async () => {
    const r = await reconSuiteConfigure(inProject(), { edits: [{ path: 'platforms', value: ['web', 'mobile-web'] }] })
    expect(text(r)).toMatch(/No dir was given/)
    expect(text(r)).toContain('mobile-web')
    expect(RECON_YML_STARTER).toContain('version: 1')
  })
})
