import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NotAGitCheckoutError, digestOf, readSubject } from '../src/recon-subject.js'

// The Recon subject (rest-api.md, GET /recon/subject; neat-infra recon-runs.md rule 1), against
// real git repositories, so membership is what git decides.

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const EMPTY = sha('')

let root: string
let repo: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString().trim()

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-subject-'))
  repo = path.join(root, 'app')
  await fs.mkdir(repo)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  git('config', 'core.autocrlf', 'false')
  await fs.writeFile(path.join(repo, 'a.txt'), 'x\n')
  await fs.writeFile(path.join(repo, 'b.sh'), 'echo\n')
  await fs.symlink('a.txt', path.join(repo, 'link'))
  await fs.writeFile(path.join(repo, '.gitignore'), 'ignored.log\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'base')
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('readSubject', () => {
  it('reads a clean tree as clean, with the empty set digest, HEAD and no repository without a GitHub origin', async () => {
    const s = await readSubject(repo)
    expect(s).toEqual({ owner: null, name: null, commit: git('rev-parse', 'HEAD'), clean: true, pushed: false, subjectDigest: EMPTY })
  })

  it('takes owner and name from a GitHub origin', async () => {
    git('remote', 'add', 'origin', 'git@github.com:acme/shop.git')
    const s = await readSubject(repo)
    expect([s.owner, s.name]).toEqual(['acme', 'shop'])
  })

  it('leaves out an edit staged and then reverted, a chmod alone, and an unchanged symbolic link', async () => {
    await fs.writeFile(path.join(repo, 'a.txt'), 'z\n')
    git('add', 'a.txt')
    await fs.writeFile(path.join(repo, 'a.txt'), 'x\n')
    await fs.chmod(path.join(repo, 'b.sh'), 0o755)
    const s = await readSubject(repo)
    expect(s.clean).toBe(true)
    expect(s.subjectDigest).toBe(EMPTY)
  })

  it('hashes a changed file over its raw bytes, a retargeted link over its target, a deletion as deleted, and an untracked file, sorted bytewise', async () => {
    await fs.writeFile(path.join(repo, 'a.txt'), 'changed\r\n')
    await fs.rm(path.join(repo, 'link'))
    await fs.symlink('b.sh', path.join(repo, 'link'))
    await fs.rm(path.join(repo, 'b.sh'))
    await fs.writeFile(path.join(repo, 'new.txt'), 'hi')
    await fs.writeFile(path.join(repo, 'ignored.log'), 'never counted')
    const s = await readSubject(repo)
    expect(s.clean).toBe(false)
    const lines = [
      ['a.txt', sha('changed\r\n')],
      ['b.sh', 'deleted'],
      ['link', sha('b.sh')],
      ['new.txt', sha('hi')],
    ]
    const expected = sha(lines.map(([p, h]) => `${p}\0${h}\n`).join(''))
    expect(s.subjectDigest).toBe(expected)
  })

  it('takes the whole repository, not the directory it was asked from', async () => {
    await fs.mkdir(path.join(repo, 'pkg'))
    await fs.writeFile(path.join(repo, 'outside.txt'), 'top level')
    const fromSub = await readSubject(path.join(repo, 'pkg'))
    expect(fromSub.clean).toBe(false)
    expect(fromSub.subjectDigest).toBe(sha(`outside.txt\0${sha('top level')}\n`))
  })

  it('says pushed when a remote branch contains HEAD', async () => {
    const remote = path.join(root, 'remote.git')
    execFileSync('git', ['init', '-q', '--bare', remote])
    git('remote', 'add', 'upstream', remote)
    git('push', '-q', 'upstream', 'main')
    expect((await readSubject(repo)).pushed).toBe(true)
  })

  it('refuses a directory outside any git checkout', async () => {
    const bare = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-subject-none-'))
    try {
      await expect(readSubject(bare)).rejects.toBeInstanceOf(NotAGitCheckoutError)
    } finally {
      await fs.rm(bare, { recursive: true, force: true })
    }
  })
})

describe('digestOf', () => {
  it('sorts by bytes, not UTF-16 code units', () => {
    // By UTF-8 bytes U+FF61 (0xEF ...) comes before U+1F600 (0xF0 ...). JS sort() on the strings
    // compares UTF-16 code units and puts U+1F600's surrogate (0xD83D) first.
    const a = Buffer.from('\u{FF61}', 'utf8')
    const b = Buffer.from('\u{1F600}', 'utf8')
    const d = digestOf([
      { path: b, hash: 'deleted' },
      { path: a, hash: 'deleted' },
    ])
    const bytewise = sha(Buffer.concat([a, Buffer.from('\0deleted\n'), b, Buffer.from('\0deleted\n')]))
    expect(d).toBe(bytewise)
    expect(['\u{1F600}', '\u{FF61}'].sort()[0]).toBe('\u{1F600}')
  })

  it('gives sha256 of the empty string for the empty set', () => {
    expect(digestOf([])).toBe(EMPTY)
  })
})
