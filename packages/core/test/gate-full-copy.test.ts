import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CopyTooLargeError, materializeRef } from '../src/security-diff.js'

// The copy a sandboxed gate run builds and tests (sandbox-qa.md section 1, neat#2375): the whole
// tree as git has it, bounded in total, and never a way out of itself on the host.

let root: string
let repo: string
let out: string
const sh = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString().trim()
const put = async (rel: string, body: string | Buffer) => {
  await fs.mkdir(path.dirname(path.join(repo, rel)), { recursive: true })
  await fs.writeFile(path.join(repo, rel), body)
}
const commit = () => {
  sh(['add', '-A'])
  sh(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'c'])
  return sh(['rev-parse', 'HEAD'])
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-full-copy-'))
  repo = path.join(root, 'repo')
  out = path.join(root, 'out')
  await fs.mkdir(repo)
  sh(['init', '-q'])
  sh(['config', 'core.symlinks', 'true'])
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('the full copy of a sandboxed gate run', () => {
  it('keeps a blob over 2 MB that the extraction copy leaves out', async () => {
    await put('data/big.json', Buffer.alloc(3 * 1024 * 1024, 0x61))
    const sha = commit()
    await materializeRef(repo, sha, '', path.join(out, 'scan'))
    await expect(fs.access(path.join(out, 'scan/data/big.json'))).rejects.toThrow()
    await materializeRef(repo, sha, '', path.join(out, 'full'), { full: true })
    expect((await fs.stat(path.join(out, 'full/data/big.json'))).size).toBe(3 * 1024 * 1024)
  })

  it('keeps the executable bit', async () => {
    await put('scripts/run.sh', '#!/bin/sh\n')
    await fs.chmod(path.join(repo, 'scripts/run.sh'), 0o755)
    await put('README', 'x')
    const sha = commit()
    await materializeRef(repo, sha, '', out, { full: true })
    expect((await fs.stat(path.join(out, 'scripts/run.sh'))).mode & 0o111).not.toBe(0)
    expect((await fs.stat(path.join(out, 'README'))).mode & 0o111).toBe(0)
  })

  it('keeps a link inside the copy as a link, and makes none that leave it, through other links too', async () => {
    await put('pkg/real.txt', 'inside')
    await fs.symlink('pkg/real.txt', path.join(repo, 'inside-link'))
    await fs.symlink('/etc/hosts', path.join(repo, 'absolute'))
    await fs.symlink('../outside', path.join(repo, 'dotdot'))
    // Lexically inside, really outside: `here` is the copy's root, so `here/..` is its parent.
    await fs.symlink('.', path.join(repo, 'here'))
    await fs.symlink('here/..', path.join(repo, 'via-here'))
    const sha = commit()
    const report = await materializeRef(repo, sha, '', out, { full: true })
    expect((await fs.lstat(path.join(out, 'inside-link'))).isSymbolicLink()).toBe(true)
    expect(await fs.readFile(path.join(out, 'inside-link'), 'utf8')).toBe('inside')
    expect(report.linksLeftOut.sort()).toEqual(['absolute', 'dotdot', 'via-here'])
    for (const gone of ['absolute', 'dotdot', 'via-here']) await expect(fs.lstat(path.join(out, gone))).rejects.toThrow()
  })

  it('makes no link that would leave once its target is there, and keeps one that dangles inside', async () => {
    await put('pkg/real.txt', 'inside')
    await fs.symlink('.', path.join(repo, 'here'))
    await fs.symlink('here/here/../later', path.join(repo, 'later'))
    await fs.symlink('made/../pkg/real.txt', path.join(repo, 'up-from-missing'))
    await fs.symlink('dist/index.js', path.join(repo, 'built'))
    const report = await materializeRef(repo, commit(), '', out, { full: true })
    expect(report.linksLeftOut.sort()).toEqual(['later', 'up-from-missing'])
    expect(await fs.readlink(path.join(out, 'built'))).toBe('dist/index.js')
  })

  it('decides every link in one pass: 10k good and 10k escaping links in seconds', async () => {
    await put('a.txt', 'hi')
    await fs.symlink('.', path.join(repo, 'd'))
    for (let i = 0; i < 10_000; i++) await fs.symlink('a.txt', path.join(repo, `a${String(i).padStart(5, '0')}`))
    for (let i = 0; i < 10_000; i++) await fs.symlink('d/..', path.join(repo, `z${String(i).padStart(5, '0')}`))
    const sha = commit()
    const t = Date.now()
    const report = await materializeRef(repo, sha, '', out, { full: true })
    expect(Date.now() - t).toBeLessThan(30_000)
    expect(report.linksLeftOut).toHaveLength(10_000)
    expect(await fs.readFile(path.join(out, 'a09999'), 'utf8')).toBe('hi')
  }, 120_000)

  it('never writes through a link already in the way', async () => {
    await put('sub/file.txt', 'x')
    const sha = commit()
    const elsewhere = path.join(root, 'elsewhere')
    await fs.mkdir(elsewhere)
    await fs.mkdir(out)
    await fs.symlink(elsewhere, path.join(out, 'sub'))
    await expect(materializeRef(repo, sha, '', out, { full: true })).rejects.toThrow(/through a link/)
    expect(await fs.readdir(elsewhere)).toEqual([])
  })

  it('stops at the total cap rather than handing on a partial copy', async () => {
    await put('a.bin', Buffer.alloc(600))
    await put('b.bin', Buffer.alloc(600))
    const sha = commit()
    await expect(materializeRef(repo, sha, '', out, { full: true, maxBytes: 1000 })).rejects.toBeInstanceOf(CopyTooLargeError)
  })
})
