import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { NoRegressionGateVerdict } from '@neat.is/types'
import ignore from 'ignore'
import { minimatch, Minimatch } from 'minimatch'
import { extractFromDirectory } from '../src/extract.js'
import { cachedIgnoreWeight, clearIgnoreCache, loadIgnoreChain, MAX_CACHED_WEIGHT } from '../src/extract/gitignore.js'
import { linearTest } from '../src/extract/linear-regex.js'
import { globMatcher, ignoreRules, MAX_EXPANSIONS, MAX_GLOBSTARS, MAX_IGNORE_CHARS, MAX_IGNORE_LINES, MAX_IGNORE_REPEATING_CHARS, MAX_IGNORE_REPETITIONS, MAX_IGNORE_WILDCARD_LINES, MAX_NEGATED_GROUPS, MAX_PATTERN_CHARS, RefusedPatternError } from '../src/extract/repo-globs.js'
import { discoverServices, expandWorkspaceGlobs } from '../src/extract/services.js'
import { makeGraph } from '../src/graph.js'
import { runGateCommand } from '../src/gate-cli.js'
import { createPrVerdictRunner, gateFromCheckouts } from '../src/pr-verdict.js'
import { BuildContextError, copyBuildContext } from '../src/sandbox/context.js'
import { monorepoGlobs } from '../src/sandbox/package-files.js'
import { coverageOf } from '../src/recon-worker.js'
import { runSecurityCommand } from '../src/security-cli.js'
import { scanDiffLocal } from '../src/security-diff.js'

// static-extraction.md, §A repository's globs.

// Shapes taken from public repositories.
const IGNORES = [
  'node_modules', '/dist', 'build/', '*.log', '!keep.log', 'npm-debug.log*', 'report.[0-9]*.[0-9]*.[0-9]*.[0-9]*.json', '**/*.py[cod]', '.env*', '!.env.example',
  'docs/**/build', '**/target/**', '/packages/*/lib', '*~', '\\#*#', '.*.sw[a-p]', '[._]*.s[a-v][a-z]', '*.tsbuildinfo', 'foo/**', 'a/**/b/**/c', '* copy*', 'Thumbs.db ', '[Bb]in/', '**/[Pp]ackages/*', '?rc', 'x\\ y',
]
const GLOBS = [
  'packages/*', 'apps/**', 'packages/*/examples/*', '**', '*', '/docs/', '*.ts', 'src/**/*.test.ts', '.github/workflows/*.yml', '{apps,packages}/*', 'packages/!(internal)', 'pkg-*-[a-z]*', '@(a|b)/+(x|y*)', '**/a/**/b/*c*d*',
  '[!.]*/*', 'a?c/*.*.*', 'libs/{a,b*}/**', '*(ab|a)*b', '[[:alpha:]]*[[:digit:]]',
]
const NAMES = [
  'a', 'b', 'ab', 'x', '.', 'dist', 'build', 'lib', 'a.log', 'keep.log', 'npm-debug.log.1', 'report.1.2.3.4.json', 'm.pyc', '.env', '.env.example', 'docs', 'target', 'packages', 'internal', 'apps', 'src', 'a.test.ts', 'b.ts', '.github', 'workflows',
  'ci.yml', '.a.swp', '#x#', 'x y', 'a copy.txt', 'bin', 'Bin', 'pkg-a-b1', 'acd', 'a1', 'c', 'xcxd', 'node_modules', 'Thumbs.db', 'arc', '.b.c.d', 'examples',
]
let seed = 11
const rnd = (n: number): number => {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
  return (seed >> 8) % n
}
const pick = <T>(from: readonly T[]): T => from[rnd(from.length)]!
const PATHS = [...NAMES, ...Array.from({ length: 400 }, () => Array.from({ length: 2 + rnd(3) }, () => pick(NAMES)).join('/'))].filter((p) => !/^\.\/|^\.$/.test(p))
const PIECES = ['a', 'b', 'x', '.', '-', '*', '*', '*', '**', '/', '/', '?', '[ab]', '[!a]', '[a-', '\\*', '!', '+', '(', ')', '1', '[0-9]', 'src', '.js']
const random = () => Array.from({ length: 1 + rnd(7) }, () => pick(PIECES)).join('')

describe('the matchers give the libraries’ answers', () => {
  const globs = [...GLOBS, ...IGNORES, ...Array.from({ length: 300 }, random)].filter((g) => g && !g.startsWith('#'))
  it('for globs', () => {
    for (const glob of globs) {
      for (const dot of [false, true]) {
        const matches = globMatcher(glob, { dot })
        for (const p of PATHS) if (matches(p) !== minimatch(p, glob, { dot })) expect.fail(`${glob} ${p} ${dot}`)
      }
    }
  })

  it('for .gitignore files', () => {
    const files = [IGNORES, ...IGNORES.map((l) => [l]), ...Array.from({ length: 300 }, () => Array.from({ length: 1 + rnd(4) }, () => (rnd(3) === 0 ? '!' : '') + random()))]
    for (const lines of files) {
      const { rules, refused } = ignoreRules(lines.join('\n'))
      const library = ignore().add(lines.join('\n'))
      if (refused.length > 0) {
        // The library makes an expression the engine rejects, and throws when it gets to it.
        expect(refused.every((r) => r.message.endsWith('it is not a valid pattern'))).toBe(true)
        continue
      }
      for (const p of PATHS) if (rules.ignores(p) !== library.ignores(p)) expect.fail(`${JSON.stringify(lines)} ${p}`)
    }
  })

  it('for every expression, not only the ones the seam replaces', () => {
    for (const glob of globs) {
      for (const part of new Minimatch(glob, { dot: true }).set.flat()) {
        if (!(part instanceof RegExp)) continue
        const test = linearTest(part)
        for (const name of NAMES) if (test?.(name) !== RegExp.prototype.test.call(part, name)) expect.fail(`${part} ${name}`)
      }
    }
  })
})

describe('what makes a long .gitignore quick to ask', () => {
  it('gives the engine’s answers for long patterns, on names that nearly match', () => {
    let matches = 0
    for (let i = 0; i < 3000; i++) {
      // Few enough repetitions for the engine this is held against.
      const pattern = Array.from({ length: 2 + rnd(i % 4 === 0 ? 60 : 9) }, () => pick(['a', 'b', 'ab', 'c', 'a', 'b', '?', '[ab]', '[!a]', '/', 'é', '.', '*', '/**/'])).join('')
      if ((pattern.match(/\*+/g)?.length ?? 0) > 4) continue
      const re = (ignore().add(pattern) as unknown as { _rules: { _rules: Array<{ regex: RegExp }> } })._rules._rules[0]!.regex
      const test = linearTest(re)!
      for (let k = 0; k < 6; k++) {
        const near = pattern.replace(/\/?\*\*\/?/g, () => pick(['/', '/x/', '/a/b/'])).replace(/\*/g, () => pick(['', 'a', 'aab', 'xé'])).replace(/\?|\[!?ab?\]/g, () => pick(['a', 'b', 'x'])).replace(/^\//, '') + pick(['', '', '/', 'a', '\n'])
        if (re.test(near)) matches++
        if (test(near) !== re.test(near)) expect.fail(`${pattern} ${JSON.stringify(near)}`)
      }
    }
    expect(matches).toBeGreaterThan(1000)
  })

  it('gives the library’s answers when lines without a wildcard are looked up by name', () => {
    const words = ['a', 'A', 'build', 'a.b', 'é', 'É', 'ß', 'k', '\u212a', 'x y', '+', '(b)', '$', '\\#a', 'a\\*', '\\!b']
    const names = [...words.slice(0, 13), '#a', 'a*', '!b']
    const line = () => pick(['', '', '!']) + pick(['', '', '/']) + Array.from({ length: 1 + rnd(3) }, () => (rnd(5) === 0 ? pick(['*', '**', '*.b', 'a*', '?']) : pick(words))).join('/') + pick(['', '', '/', ' '])
    for (let i = 0; i < 4000; i++) {
      const text = Array.from({ length: 1 + rnd(8) }, line).join('\n')
      const [library, { rules }] = [ignore().add(text), ignoreRules(text)]
      for (let k = 0; k < 8; k++) {
        const p = Array.from({ length: 1 + rnd(3) }, () => pick(names)).join('/') + pick(['', '', '/'])
        const { ignored, unignored } = library.test(p)
        expect([text, p, rules.test(p)]).toEqual([text, p, { ignored, unignored }])
        if (rules.ignores(p) !== library.ignores(p)) expect.fail(`${JSON.stringify(text)} ${p}`)
      }
    }
  })
})

describe('limits', () => {
  it('asks a .gitignore at its limits about many names', () => {
    // Lines that go on past their last letter, so no quick look rules them out.
    const costly = '[z]*1*q\n'.repeat(MAX_IGNORE_REPETITIONS / 2)
    const { rules, refused } = ignoreRules(costly + Array.from({ length: MAX_IGNORE_WILDCARD_LINES - MAX_IGNORE_REPETITIONS / 2 }, (_, i) => `*q${i}`).join('\n'))
    expect(refused).toEqual([])
    for (let i = 0; i < 200; i++) expect(rules.ignores(`src/${'a1'.repeat(60)}${i}.q`)).toBe(false)
  }, 20_000)

  it.each([
    ['lines', 'a\n'.repeat(MAX_IGNORE_LINES + 1)],
    ['characters', `${'a'.repeat(500)}\n`.repeat(MAX_IGNORE_CHARS / 500 + 1)],
    ['lines with a wildcard', '?b\n'.repeat(MAX_IGNORE_WILDCARD_LINES + 1)],
    ['wildcards in lines with several', 'a*b*c\n'.repeat(MAX_IGNORE_REPETITIONS / 2 + 1)],
    ['characters in those lines', `*${'a'.repeat(400)}*\n`.repeat(MAX_IGNORE_REPEATING_CHARS / 400)],
  ])('refuses a .gitignore over the limit on %s whole', (_, text) => {
    const { rules, refused } = ignoreRules(text)
    expect(refused.map((r) => r.message)).toEqual([expect.stringContaining('its patterns were not read')])
    expect(rules.ignores('a')).toBe(false)
  })

  it('has room for lines with one wildcard past the limit for several', () => {
    const { rules, refused } = ignoreRules('*.log\n**/dist\n'.repeat(MAX_IGNORE_WILDCARD_LINES / 2))
    expect([refused.length, rules.ignores('a/dist')]).toEqual([0, true])
  })

  it.each([
    ['optional parts', '?(a)'.repeat(26), 'a'.repeat(26)],
    ['one repeated choice', '+(a|a|aa)b', 'a'.repeat(60)],
    ['choices of two lengths', `${'@(a|aa)'.repeat(28)}b`, `${'a'.repeat(42)}c`],
    ['choices of the same', `${'@(a|a)'.repeat(26)}b`, `${'a'.repeat(26)}c`],
    ['choices one in the other', `${'@(a|@(a|?(a)))'.repeat(24)}b`, `${'a'.repeat(24)}c`],
  ])('is quick on a glob with %s', (_, pattern, name) => {
    const started = performance.now()
    globMatcher(pattern)(name)
    globMatcher(pattern)(`${name}x`)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('counts neither comments nor blank lines', () => {
    expect(ignoreRules('# a comment\n\n'.repeat(MAX_IGNORE_LINES) + 'dist').rules.ignores('dist')).toBe(true)
  })

  it('reads a pattern at the limits over a long name and a deep path', () => {
    const name = 'a'.repeat(255)
    const deep = 'a/'.repeat(100) + 'a'
    for (const pattern of ['*a'.repeat(120) + 'b', '**/*a*/'.repeat(MAX_GLOBSTARS) + 'b', '+(a|*a)'.repeat(40) + 'b', 'a' + '!(a*b)'.repeat(MAX_NEGATED_GROUPS) + 'b']) {
      for (const p of [name, deep]) {
        expect(globMatcher(pattern, { dot: true })(p)).toBe(false)
        expect(ignoreRules(pattern).rules.ignores(p)).toBe(false)
      }
    }
  }, 10_000)

  it.each([
    ['length', 'a'.repeat(MAX_PATTERN_CHARS + 1)],
    ['**', '**/a/'.repeat(MAX_GLOBSTARS + 1)],
    ['braces', '{a,b}'.repeat(Math.log2(MAX_EXPANSIONS) + 1)],
    ['!(...)', '!(a)'.repeat(MAX_NEGATED_GROUPS + 1)],
  ])('refuses a glob past the limit on %s', (_, pattern) => {
    expect(() => globMatcher(pattern)).toThrow(RefusedPatternError)
  })

  it('counts neighbouring ** once', () => {
    expect(globMatcher('**/'.repeat(MAX_GLOBSTARS + 4) + 'a')('x/y/a')).toBe(true)
  })

  it('keeps the other lines of a .gitignore, and does not read a long comment as a pattern', () => {
    const { rules, refused } = ignoreRules(['dist', 'a'.repeat(MAX_PATTERN_CHARS + 1), '#'.repeat(MAX_PATTERN_CHARS + 1), '*.log'].join('\n'))
    expect(refused).toHaveLength(1)
    expect([rules.ignores('dist'), rules.ignores('x.log'), rules.ignores('src')]).toEqual([true, true, false])
  })
})

describe('a pattern that is not read never lets a check pass', () => {
  const refused = 'a'.repeat(MAX_PATTERN_CHARS + 1)
  const pkg = (extra: object = {}) => JSON.stringify({ name: 'shop', version: '1.0.0', main: 'app.js', ...extra })
  const dirs: string[] = []
  beforeEach(() => {
    clearIgnoreCache()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
  })
  async function tree(files: Record<string, string>, dir?: string): Promise<string> {
    const root = dir ?? (await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-repo-globs-'))))
    if (!dir) dirs.push(root)
    for (const [file, text] of Object.entries({ 'package.json': pkg(), 'app.js': 'module.exports = 1\n', ...files })) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await fs.writeFile(path.join(root, file), text)
    }
    return root
  }

  it.each([
    ['.gitignore', { '.gitignore': `dist\n${refused}\n` }],
    ['src/.gitignore', { 'src/.gitignore': `${refused}\n`, 'src/a.js': 'module.exports = 2\n' }],
    ['src/deep/.gitignore', { '.gitignore': 'x\n'.repeat(MAX_IGNORE_LINES - 1), 'src/.gitignore': 'y\n', 'src/deep/.gitignore': 'z\n', 'src/deep/a.js': 'module.exports = 2\n' }],
    ['CODEOWNERS', { CODEOWNERS: `${refused} @team\n* @all\n` }],
    ['package.json', { 'package.json': pkg({ workspaces: ['packages/*', `packages/${refused}*`] }), 'packages/a/package.json': pkg({ name: 'a' }) }],
    ['pnpm-workspace.yaml', { 'app.js': "require('b')\n", 'pnpm-workspace.yaml': `packages:\n  - packages/*\n  - packages/${refused}*\n`, 'packages/a/package.json': pkg({ name: 'a' }), 'packages/a/i.js': "import 'b'\n" }],
    ['pnpm-workspace.yaml', { 'app.js': "import 'b'\n", 'pnpm-workspace.yaml': `packages:\n  - packages/*\n  - "!packages/${refused}*"\n`, 'packages/a/package.json': pkg({ name: 'a' }), 'packages/a/i.js': "import 'b'\n" }],
  ])('a scan reports one in %s once, and reads the rest', async (file, files) => {
    const result = await extractFromDirectory(makeGraph(), await tree(files as Record<string, string>))
    const entries = result.errorEntries.filter((e) => e.producer === 'repo patterns')
    expect(entries).toHaveLength(1)
    expect(entries[0]!.file).toContain(file)
    expect(result.nodesAdded).toBeGreaterThan(0)
  })

  // Each answer is npm's own (@npmcli/map-workspaces 5.0.3) for these folders.
  it.each([
    [['packages/{b,c}'], ['packages/b', 'packages/c']],
    [['packages/?'], ['packages/a', 'packages/b', 'packages/c']],
    [['packages/[ab]'], ['packages/a', 'packages/b']],
    [['packages/@(b|c)'], ['packages/b', 'packages/c']],
    [['{apps/web,packages/b/d}'], ['apps/web', 'packages/b/d']],
    [['/packages/b/', './packages/c'], ['packages/b', 'packages/c']],
    [['packages/b/**'], ['packages/b', 'packages/b/d']],
    [['packages/{b,c}/**'], ['packages/b', 'packages/b/d', 'packages/c']],
    [['packages/*', '!packages/b'], ['packages/a', 'packages/c']],
    [['!packages/b', 'packages/*'], ['packages/a', 'packages/c']],
    [['packages/*', '!packages/{a,b}'], ['packages/c']],
    [['packages/*', '!packages/[ab]', 'packages/b'], ['packages/a', 'packages/b', 'packages/c']],
    [['packages/*', '!**/b/**'], ['packages/a', 'packages/c']],
    [['!!packages/b'], ['packages/b']],
    [['!packages/b'], []],
  ])('a workspace list %j names %j', async (list, members) => {
    const folders = ['apps/web', 'packages/a', 'packages/b', 'packages/b/d', 'packages/c']
    const root = await tree({
      'package.json': pkg({ workspaces: list }),
      ...Object.fromEntries(folders.map((f) => [`${f}/package.json`, pkg({ name: f.replaceAll('/', '-') })])),
    })
    expect((await expandWorkspaceGlobs(root, list)).map((d) => path.relative(root, d)).sort()).toEqual(members)
    expect(await monorepoGlobs(root)).toEqual(list)
    const found = (await discoverServices(root)).map((s) => path.relative(root, s.dir)).filter((d) => d !== '')
    // Service discovery alone keeps what the list leaves out.
    if (list.some((g) => /^!(?!!)/.test(g))) expect(found).toEqual(expect.arrayContaining(members))
    else expect(found.sort()).toEqual(members)
  })

  it('keeps a package a workspace list leaves out as a service', async () => {
    const root = await tree({ 'package.json': pkg({ workspaces: ['packages/{a,b}', '!packages/b'] }), 'packages/a/package.json': pkg({ name: 'a' }), 'packages/b/package.json': pkg({ name: 'b' }) })
    expect((await discoverServices(root)).map((s) => s.pkg.name).filter((n) => n.length === 1).sort()).toEqual(['a', 'b'])
  })

  it('reads a .gitignore again on the next pass, and keeps few of them at a time', async () => {
    const root = await tree({ '.git/HEAD': '', '.gitignore': `${refused}\n` })
    expect((await extractFromDirectory(makeGraph(), root)).refusedFiles).toEqual(['.gitignore'])
    await fs.writeFile(path.join(root, '.gitignore'), 'dist\n')
    expect((await extractFromDirectory(makeGraph(), root)).refusedFiles).toEqual([])

    for (let i = 0; i < 12; i++) {
      await tree({ [`d${i}/.gitignore`]: 'x\n'.repeat(MAX_IGNORE_LINES - 1) }, root)
      const chain = await loadIgnoreChain(path.join(root, `d${i}`))
      expect(chain.map((l) => l.ig.ignores('x'))).toEqual([false, true])
      expect(cachedIgnoreWeight()).toBeLessThanOrEqual(MAX_CACHED_WEIGHT)
    }
  })

  it('makes the gate and the PR verdict unknown, and names the file', async () => {
    const plain = {}
    const pattern = { '.gitignore': `${refused}\n` }
    const yaml = { 'k8s/deploy.yaml': `a: ${'['.repeat(150)}${']'.repeat(150)}\n` }
    const both = { ...pattern, ...yaml }
    const cases: Array<[Record<string, string>, Record<string, string>, string, string]> = [
      [plain, pattern, '1 file(s) hold something NEAT could not read: .gitignore', ''],
      [plain, { CODEOWNERS: `${refused} @team\n` }, ': CODEOWNERS', ''],
      [pattern, pattern, ': .gitignore', ''],
      [pattern, plain, ': .gitignore', '; merging this change fixes it'],
      [yaml, plain, ': k8s/deploy.yaml', '; merging this change fixes it'],
      [both, plain, ': .gitignore, k8s/deploy.yaml', '; merging this change fixes them'],
      [both, yaml, ': .gitignore, k8s/deploy.yaml', '; merging this change fixes .gitignore'],
      [plain, both, ': .gitignore, k8s/deploy.yaml', ''],
    ]
    const scanDiff = async () => ({ introduced: [], resolved: [], asOf: '2026-01-01', advisories: 'enabled' }) as never
    const check = (gate: NoRegressionGateVerdict, detail: string, fixed: string, tests: string) => {
      expect(gate.passed).toBe(false)
      for (const c of gate.conditions) {
        if (c.name === 'tests') {
          expect(c.status).toBe(tests)
          continue
        }
        expect(c).toMatchObject({ status: 'unknown', reason: 'graph-uncovered' })
        expect(c.detail.endsWith(detail + fixed)).toBe(true)
        // What a hosted run keeps: one line, without the names.
        const all = fixed.endsWith('it') || fixed.endsWith('them') ? fixed : ''
        expect(coverageOf(c.coverage, c.status)?.note).toBe(`${detail.split(',').length} file(s) hold something NEAT could not read${all}`)
      }
    }
    for (const [base, head, detail, fixed] of cases) {
      const [baseDir, headDir] = [await tree(base), await tree(head)]
      const gate = (holds?: () => Promise<boolean>) => gateFromCheckouts({ baseDir, headDir, gate: { tests: 'pass' }, providers: [], deps: { scanDiff }, ...(holds ? { headHoldsBase: holds } : {}) })
      check(await gate(async () => true), detail, fixed, 'pass')
      // Where base may have moved on since the branch was cut, or that can't be told, nothing is said to be fixed.
      check(await gate(async () => false), detail, '', 'pass')
      check(await gate(), detail, '', 'pass')
      const verdict = createPrVerdictRunner({ cloneCommit: async (_, sha, dest) => void (await tree(sha.startsWith('a') ? base : head, dest)) })
      const { gate: hosted, body } = await verdict({ owner: 'acme', name: 'shop', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), cloneUrl: 'https://github.com/acme/shop.git' }, { liveGraph: makeGraph() })
      check(hosted!, detail, '', 'unknown')
      for (const file of detail.split(': ').at(-1)!.split(', ')) expect(body).toContain(`\`${file}\``)
      expect(body).toContain('Not everything was read')
    }
  }, 60_000)

  it('says merging fixes it only when the change itself took it out', async () => {
    const dir = await tree({})
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' })
    const commit = (message: string) => { git('add', '-A'); git('commit', '-qm', message) }
    const bad = () => fs.writeFile(path.join(dir, '.gitignore'), `${refused}\n`)
    git('init', '-q', '-b', 'main')
    commit('start')
    git('branch', 'before')
    await bad()
    commit('a line that is not read')
    git('checkout', '-q', '-b', 'fix')
    await fs.rm(path.join(dir, '.gitignore'))
    commit('take it out')
    const told = async (...argv: string[]): Promise<boolean> => {
      let out = ''
      await runGateCommand(argv, { cwd: dir, out: (s: string) => void (out += s), err: () => {}, env: { NEAT_SECURITY_ADVISORIES: 'off' } } as never)
      expect(out).toContain('hold something NEAT could not read')
      return out.includes('merging this change fixes it')
    }
    expect(await told('--base', 'main', '--head', 'fix', '--json')).toBe(true)
    expect(await told('--head', 'fix', '--json')).toBe(true)
    // It reached main after this branch was cut, so merging leaves it there.
    expect(await told('--base', 'main', '--head', 'before', '--json')).toBe(false)

    // The same with a checkout of each, as the action has them.
    const base = path.join(await tree({}), 'base')
    git('worktree', 'add', '-q', '--detach', base, 'main')
    expect(await told('--base', base, '--head', dir)).toBe(true)
    git('checkout', '-q', 'before')
    expect(await told('--base', base, '--head', dir)).toBe(false)
  }, 60_000)

  it('stops the security scans', async () => {
    const baseDir = await tree({})
    const headDir = await tree({ '.gitignore': `${refused}\n` })
    const env = { NEAT_HOME: await tree({}), NEAT_ADVISORIES: 'off' }
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: baseDir })
    execFileSync('git', ['add', '.'], { cwd: baseDir })
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'base'], { cwd: baseDir })
    await fs.writeFile(path.join(baseDir, '.gitignore'), `${refused}\n`)
    await expect(scanDiffLocal(baseDir, { base: 'main' }, { env })).rejects.toThrow('was not read')

    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await runSecurityCommand(['scan', headDir]).catch(() => 'threw')).not.toBe(0)
  }, 60_000)

  it('stops the sandbox copy and the sandbox’s own workspace reader', async () => {
    const out = await tree({})
    const dir = await tree({ 'src/.gitignore': `${refused}\n`, 'src/a.js': '' })
    await expect(copyBuildContext(dir, path.join(out, 'ctx'))).rejects.toThrow(BuildContextError)
    for (const glob of [`packages/${refused}*`, `!packages/${refused}*`]) {
      const repo = await tree({ 'package.json': pkg({ workspaces: ['packages/*', glob] }), 'packages/a/package.json': pkg({ name: 'a' }) })
      await expect(monorepoGlobs(repo).then((globs) => expandWorkspaceGlobs(repo, globs!))).rejects.toThrow(RefusedPatternError)
    }
  })
})
