import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { stringify } from 'yaml'
import type { GateCondition } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { createPrVerdictRunner, gateFromCheckouts } from '../src/pr-verdict.js'
import { scanDiffGraphs } from '../src/security-diff.js'
import { coverageOf } from '../src/recon-worker.js'
import { allows, allowsPython, gapNote, packageGaps, passNote, type PackageCoverage } from '../src/extract/dependencies/coverage.js'
import { declaredInRequirements, includedRequirements, resolveRequirementsPins } from '../src/extract/dependencies/python-lock.js'
import { parseNpmLock } from '../src/extract/dependencies/npm-lock.js'
import { parseYarnBerry } from '../src/extract/dependencies/yarn-lock.js'
import { parsePnpmLock } from '../src/extract/dependencies/pnpm-lock.js'

vi.mock('../src/security-diff.js', async (original) => ({ ...(await original<object>()), scanDiffGraphs: vi.fn() }))

// `security` doesn't pass when a file NEAT reads leaves the packages unknown (no-regression-gate.md section 3,
// dependency-inventory.md section 3). The advisory lookup finds nothing here, so only that knowledge decides.

type Files = Record<string, unknown>
const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

async function tree(files: Files): Promise<string> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-cover-'))
  dirs.push(parent)
  const root = path.join(parent, 'app')
  for (const [rel, content] of Object.entries(files)) {
    if (content === undefined) continue
    const p = path.join(root, rel)
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  }
  return root
}

async function looked(base: Files, head: Files): Promise<string[]> {
  const seen: string[] = []
  await gateFromCheckouts({
    baseDir: await tree(base),
    headDir: await tree({ ...base, ...head }),
    gate: { tests: 'pass' },
    providers: [],
    deps: {
      scanDiff: (async (_b: unknown, h: { forEachNode(f: (id: string) => void): void }) => {
        h.forEachNode((id) => void (id.startsWith('dep:') && seen.push(id.replace(/^dep:[^:]+:/, ''))))
        return { introduced: [], removed: [], asOf: '2026-12-01T00:00:00Z' }
      }) as never,
    },
  })
  return seen.sort()
}

async function security(base: Files, head: Files): Promise<GateCondition> {
  const v = await gateFromCheckouts({
    baseDir: await tree(base),
    headDir: await tree({ ...base, ...head }),
    gate: { tests: 'pass' },
    providers: [],
    deps: { scanDiff: (async () => ({ introduced: [], removed: [], asOf: '2026-12-01T00:00:00Z' })) as never },
  })
  return v.conditions.find((c) => c.name === 'security')!
}

const pkg = (dependencies: Record<string, string>, more: Files = {}): Files => ({ name: 'app', version: '1.0.0', main: 'index.js', dependencies, ...more })
const npm = (own: Files, packages: Files = {}, more: Files = {}): Files => ({
  name: 'app', lockfileVersion: 3, packages: { '': own, 'node_modules/left': { version: '1.2.0', dependencies: { right: '^2.0.0' } }, 'node_modules/right': { version: '2.1.0' }, ...packages }, ...more,
})
const LEFT = { left: '^1.0.0' }
const NPM: Files = { 'package.json': pkg(LEFT), 'package-lock.json': npm({ dependencies: LEFT }), 'index.js': 'module.exports = 1\n' }
const ADDED = { ...LEFT, added: '^3.0.0' }

const pnpm = (deps: Record<string, [string, string]>, more: Files = {}, packages: Record<string, unknown> = {}): string =>
  stringify({
    lockfileVersion: '9.0',
    importers: { '.': { dependencies: Object.fromEntries(Object.entries(deps).map(([n, [specifier, version]]) => [n, { specifier, version }])) } },
    snapshots: { 'left@1.2.0': { dependencies: { right: '2.1.0' } }, 'right@2.1.0': {}, ...packages },
    ...more,
  })
const PNPM: Files = { 'package.json': pkg(LEFT), 'pnpm-lock.yaml': pnpm({ left: ['^1.0.0', '1.2.0'] }), 'index.js': 'module.exports = 1\n' }

const OWN = "---\nlockfileVersion: '9.0'\nimporters:\n  .:\n    packageManagerDependencies:\n      pnpm:\n        specifier: 11.0.0\n        version: 11.0.0\npackages: {}\nsnapshots: {}\n---\n"
const YARN_LOCK = '# yarn lockfile v1\n\n\nleft@^1.0.0:\n  version "1.2.0"\n  dependencies:\n    right "^2.0.0"\n\nright@^2.0.0:\n  version "2.1.0"\n'
const YARN: Files = { 'package.json': pkg(LEFT), 'yarn.lock': YARN_LOCK, 'index.js': 'module.exports = 1\n' }

const unknown = (note: RegExp) => ({ status: 'unknown', reason: 'graph-uncovered', detail: expect.stringMatching(note), coverage: { note: expect.stringMatching(note) } })

describe('a lockfile that could not be read', () => {
  const cases: Array<[string, Files, Files]> = [
    ['package-lock.json', NPM, { 'package.json': pkg(ADDED), 'package-lock.json': '{ "lockfileVersion": 3, "packages": {' }],
    ['package-lock.json', NPM, { 'package-lock.json': '' }],
    ['pnpm-lock.yaml', PNPM, { 'package.json': pkg(ADDED), 'pnpm-lock.yaml': 'importers: [\n' }],
    ['pnpm-lock.yaml', PNPM, { 'pnpm-lock.yaml': '' }],
    ['yarn.lock', YARN, { 'yarn.lock': '__metadata:\n  version: 8\nq: [\n' }],
  ]
  it.each(cases)('%s names the file', async (file, base, head) => {
    expect(await security(base, head)).toMatchObject(unknown(new RegExp(`^${file.replace('.', '\\.')} could not be read`)))
  })

  it('keeps its answer when base has the same file and the packages did not change', async () => {
    const both = { ...NPM, 'package-lock.json': '{ "lockfileVersion": 3' }
    const same = await security(both, { 'index.js': 'module.exports = 2\n' })
    expect(same.status).toBe('pass')
    expect(same.coverage?.note).toMatch(/^package-lock\.json could not be read, on base or on head/)
    expect(same.detail).toContain(same.coverage!.note)
    expect((await security(both, { 'package.json': pkg(ADDED) })).status).toBe('unknown')
  })

  it('reports a manifest that could not be read, once head changed it', async () => {
    expect(await security(NPM, { 'package.json': '{ "name": "app",' })).toMatchObject(unknown(/^package\.json could not be read/))
  })
})

describe('a workspace pattern that was not read', () => {
  const list = (pattern: string): Files => ({ workspaces: [pattern] })
  const good = 'packages/*'
  const refused = `packages/${'x'.repeat(600)}*`
  const member = { 'packages/b/package.json': { name: 'b', version: '1.0.0', main: 'index.js', dependencies: LEFT }, 'packages/b/index.js': 'module.exports = 1\n' }
  const own = { dependencies: { left: { specifier: '^1.0.0', version: '1.2.0' } } }
  const inPnpm = (pattern: string): string => stringify({ packages: [pattern] })
  // The lockfile left in the member would be taken for its own.
  const leftover = { 'packages/b/package-lock.json': { name: 'b', lockfileVersion: 3, packages: { '': {} } } }
  const managers: Array<[string, string, Files, (pattern: string) => unknown]> = [
    ['npm', 'package.json', { ...NPM, ...member }, (p) => pkg(LEFT, list(p))],
    ['yarn', 'package.json', { ...YARN, ...member }, (p) => pkg(LEFT, list(p))],
    ['pnpm', 'pnpm-workspace.yaml', { ...PNPM, ...member, ...leftover, 'pnpm-lock.yaml': pnpm({}, { importers: { '.': own, 'packages/b': own } }) }, inPnpm],
  ]
  for (const [name, file, files, write] of managers) {
    for (const [sides, before] of [['on head', good], ['on both sides', refused]] as const) {
      it(`is all the check says with ${name}, ${sides}`, async () => {
        const got = await security({ ...files, [file]: write(before) }, { [file]: write(refused), 'index.js': 'module.exports = 2\n' })
        expect(got).toMatchObject({ status: 'unknown', reason: 'graph-uncovered', coverage: { note: '1 file(s) hold something NEAT could not read' } })
        expect(got.detail).toMatch(new RegExp(`\\); 1 file\\(s\\) hold something NEAT could not read: ${file.replace('.', '\\.')}$`))
      })
    }
  }
})

describe('a declared package the lockfile does not resolve', () => {
  describe('in a package the workspace list leaves out', () => {
    const list = ['packages/*', '!packages/x']
    const x = (dependencies: Record<string, string>): Files => ({ name: 'x', version: '1.0.0', main: 'index.js', dependencies })
    const own = (dependencies: Record<string, string>, more: Files = {}): Files => ({ ...npm({ dependencies }, more), name: 'x' })
    const base: Files = { ...NPM, 'package.json': pkg(LEFT, { workspaces: list }), 'packages/x/package.json': x(LEFT), 'packages/x/index.js': 'module.exports = 1\n' }
    const locked: Files = { ...base, 'packages/x/package-lock.json': own(LEFT) }

    it('with its own lockfile, by that lockfile', async () => {
      expect(await security(locked, { 'packages/x/package.json': x(ADDED) })).toMatchObject(unknown(/^added \(packages\/x\/package\.json\)/))
      const added = { 'packages/x/package.json': x(ADDED), 'packages/x/package-lock.json': own(ADDED, { 'node_modules/added': { version: '3.1.0' } }) }
      expect(await security(locked, added)).toMatchObject({ status: 'pass' })
      expect(await looked(locked, added)).toContain('added@3.1.0')
    })

    it('without one, as not looked up', async () => {
      const got = await security(base, { 'packages/x/package.json': x(ADDED) })
      expect(got.detail).toMatch(/; 2 declared package\(s\) not looked up: there is no lockfile NEAT reads/)
    })

    it('the same when the change is what leaves it out', async () => {
      const before = { ...locked, 'package.json': pkg(LEFT, { workspaces: ['packages/*'] }) }
      const added = { 'package.json': locked['package.json'], 'packages/x/package.json': x(ADDED), 'packages/x/package-lock.json': own(ADDED, { 'node_modules/added': { version: '3.1.0' } }) }
      expect(await looked(before, added)).toContain('added@3.1.0')
    })
  })

  it.each(['packages/{b,c}', 'packages/?', 'packages/[ab]', 'packages/@(b|c)'])('in a member the workspace list names as %s', async (list) => {
    const member = (dependencies: Record<string, string>): Files => ({ name: 'b', version: '1.0.0', main: 'index.js', dependencies })
    for (const files of [NPM, YARN]) {
      const base = { ...files, 'package.json': pkg(LEFT, { workspaces: [list] }), 'packages/b/package.json': member(LEFT), 'packages/b/index.js': 'module.exports = 1\n' }
      expect(await security(base, { 'packages/b/package.json': member(ADDED) })).toMatchObject(unknown(/^added \(packages\/b\/package\.json\): the lockfile has no matching version/))
    }
  })

  const cases: Array<[string, Files, Files]> = [
    ['npm, added', NPM, { 'package.json': pkg(ADDED) }],
    ['npm, range changed', NPM, { 'package.json': pkg({ left: '^2.0.0' }) }],
    ['npm, dev', NPM, { 'package.json': pkg(LEFT, { devDependencies: { added: '^3.0.0' } }) }],
    ['npm, optional and not listed', NPM, { 'package.json': pkg(LEFT, { optionalDependencies: { added: '^3.0.0' } }) }],
    ['npm, alias', NPM, { 'package.json': pkg({ ...LEFT, added: 'npm:other@^3.0.0' }) }],
    ['npm, entry with an empty version', NPM, { 'package.json': pkg(ADDED), 'package-lock.json': npm({ dependencies: ADDED }, { 'node_modules/added': { version: '' } }) }],
    ['npm, version and tarball differ', NPM, { 'package.json': pkg(ADDED), 'package-lock.json': npm({ dependencies: ADDED }, { 'node_modules/added': { version: '3.1.0', resolved: 'https://registry.npmjs.org/added/-/added-3.0.0.tgz' } }) }],
    ['npm, entry without a version', NPM, { 'package.json': pkg(ADDED), 'package-lock.json': npm({ dependencies: ADDED }, { 'node_modules/added': {} }) }],
    ['pnpm, added', PNPM, { 'package.json': pkg(ADDED) }],
    ['pnpm, catalog the lockfile does not list', PNPM, { 'package.json': pkg({ ...LEFT, added: 'catalog:' }) }],
    ['yarn, added', YARN, { 'package.json': pkg(ADDED) }],
    ['yarn, range changed', YARN, { 'package.json': pkg({ left: '^2.0.0' }) }],
  ]
  it.each(cases)('%s', async (_name, base, head) => {
    expect(await security(base, head)).toMatchObject(unknown(/^(added|left) \(package\.json\): the lockfile has no matching version/))
  })

  const bare = 'left@^1.0.0:\n  version "1.2.0"\n'
  it.each([
    ['npm, a tag', NPM, { 'package.json': pkg({ ...LEFT, added: 'latest' }), 'package-lock.json': npm({ dependencies: { ...LEFT, added: 'latest' } }, { 'node_modules/added': {} }) }],
    ['npm, needed by another package', NPM, { 'package-lock.json': npm({ dependencies: LEFT }, { 'node_modules/right': {} }) }],
    ['yarn', YARN, { 'package.json': pkg(ADDED), 'yarn.lock': `${YARN_LOCK}\nadded@^3.0.0:\n` }],
    ['yarn berry', { ...YARN, 'yarn.lock': '__metadata:\n  version: 8\n"left@npm:^1.0.0":\n  version: 1.2.0\n' }, {
      'package.json': pkg(ADDED), 'yarn.lock': '__metadata:\n  version: 8\n"left@npm:^1.0.0":\n  version: 1.2.0\n"added@npm:^3.0.0":\n  resolution: "added@npm:3.1.0"\n',
    }],
  ] as Array<[string, Files, Files]>)('%s: an entry with no version', async (_n, base, head) => {
    expect(await security(base, head)).toMatchObject(unknown(/^(added|right) .*no matching version/))
  })

  it('reports a yarn.lock with an unresolved merge', async () => {
    expect(await security(YARN, { 'yarn.lock': `<<<<<<< HEAD\n${YARN_LOCK}=======\n${bare}>>>>>>> branch\n` })).toMatchObject(unknown(/^yarn\.lock could not be read/))
  })

  it('counts every declared package when base had no lockfile it could read', async () => {
    const declares = { ...NPM, 'package.json': pkg(ADDED) }
    expect(await security({ ...declares, 'package-lock.json': undefined }, { 'package-lock.json': NPM['package-lock.json'] })).toMatchObject(unknown(/^added /))
    expect(await security({ ...declares, 'package-lock.json': '{' }, { 'package-lock.json': NPM['package-lock.json'] })).toMatchObject(unknown(/^added /))
  })

  it.each([['npm', NPM], ['pnpm', PNPM], ['yarn', YARN]] as Array<[string, Files]>)('%s: a mismatch base already had keeps its answer', async (_n, files) => {
    const base = { ...files, 'package.json': pkg(ADDED) }
    expect((await security(base, { 'index.js': 'module.exports = 2\n' })).status).toBe('pass')
  })

  it('reports a package the lockfile lost', async () => {
    expect(await security(NPM, { 'package-lock.json': { name: 'app', lockfileVersion: 3, packages: { '': {} } } })).toMatchObject(unknown(/^left /))
    expect(await security(YARN, { 'yarn.lock': '# yarn lockfile v1\n' })).toMatchObject(unknown(/^left /))
  })

  it('reports a package only another locked package needs', async () => {
    expect(await security(YARN, { 'yarn.lock': YARN_LOCK.slice(0, YARN_LOCK.indexOf('\nright@')) })).toMatchObject(unknown(/^right \(yarn\.lock\)/))
    const cut = npm({ dependencies: LEFT }, { 'node_modules/right': undefined })
    expect(await security(NPM, { 'package-lock.json': cut })).toMatchObject(unknown(/^right \(package-lock\.json\)/))
  })

  it.each([['npm', NPM, 'package-lock.json'], ['pnpm', PNPM, 'pnpm-lock.yaml'], ['yarn', YARN, 'yarn.lock']] as Array<[string, Files, string]>)(
    '%s: reports a lockfile that is gone', async (_n, files, lock) => {
      expect(await security(files, { [lock]: undefined })).toMatchObject(unknown(new RegExp(`^${lock.replace('.', '\\.')} is gone`)))
    })
})

describe('a second lockfile next to the first', () => {
  it('is reported when head adds it', async () => {
    expect(await security(PNPM, { 'package-lock.json': npm({ dependencies: LEFT }) })).toMatchObject(unknown(/^package-lock\.json is new beside pnpm-lock\.yaml/))
  })
})

describe('an ordinary change keeps its pass', () => {
  const V1 = (extra: Files = {}) => ({ name: 'app', lockfileVersion: 1, dependencies: { left: { version: '1.2.0', requires: { right: '^2.0.0' } }, right: { version: '2.1.0' }, ...extra } })
  const V5 = (deps: Record<string, [string, string]>, packages: Files = {}) =>
    stringify({
      lockfileVersion: 5.4,
      specifiers: Object.fromEntries(Object.entries(deps).map(([n, [r]]) => [n, r])),
      dependencies: Object.fromEntries(Object.entries(deps).map(([n, [, v]]) => [n, v])),
      packages: { '/left/1.2.0': { dependencies: { right: '2.1.0' } }, '/right/2.1.0': {}, ...packages },
    })
  const only = (range: string): Files => pkg({ ...LEFT, added: range })
  const workspace: Files = {
    'package.json': { name: 'root', private: true, workspaces: ['packages/*'] },
    'packages/a/package.json': { name: 'a', version: '1.0.0', main: 'index.js', dependencies: LEFT },
    'packages/b/package.json': { name: 'b', version: '1.0.0', main: 'index.js' },
  }
  const wsNpm = (a: Files): Files => npm({ workspaces: ['packages/*'] }, { 'packages/a': a, 'packages/b': {}, 'node_modules/a': { link: true, resolved: 'packages/a' }, 'node_modules/b': { link: true, resolved: 'packages/b' } })

  const cases: Array<[string, Files, Files]> = [
    ['npm: added with its lockfile', NPM, { 'package.json': pkg(ADDED), 'package-lock.json': npm({ dependencies: ADDED }, { 'node_modules/added': { version: '3.1.0' } }) }],
    ['npm: a range widened within the locked version', NPM, { 'package.json': pkg({ left: '>=1.1' }) }],
    ['npm: file:', NPM, { 'package.json': only('file:./vendor/added') }],
    ['npm: link:', NPM, { 'package.json': only('link:../added') }],
    ['npm: git+https', NPM, { 'package.json': only('git+https://example.com/x/added.git#v1') }],
    ['npm: github shorthand', NPM, { 'package.json': only('acme/added#main') }],
    ['npm: peer', NPM, { 'package.json': pkg(LEFT, { peerDependencies: { added: '^3.0.0' } }) }],
    ['npm: optional for another platform', NPM, {
      'package.json': pkg(LEFT, { optionalDependencies: { added: '^3.0.0' } }),
      'package-lock.json': npm({ dependencies: LEFT, optionalDependencies: { added: '^3.0.0' } }),
    }],
    ['npm: a locked package\'s optional dependency with no entry', NPM, {
      'package-lock.json': npm({ dependencies: LEFT }, { 'node_modules/right': { version: '2.1.0', optionalDependencies: { 'right-linux': '1.0.0' }, peerDependencies: { react: '*' } } }),
    }],
    ['npm: override', NPM, {
      'package.json': pkg(ADDED, { overrides: { added: '4.0.0' } }),
      'package-lock.json': npm({ dependencies: ADDED }, { 'node_modules/added': { version: '4.0.0' } }),
    }],
    ['npm: alias', NPM, {
      'package.json': only('npm:other@^3.0.0'),
      'package-lock.json': npm({ dependencies: { ...LEFT, added: 'npm:other@^3.0.0' } }, { 'node_modules/added': { name: 'other', version: '3.1.0' } }),
    }],
    ['npm: a tag', NPM, { 'package.json': only('latest'), 'package-lock.json': npm({ dependencies: { ...LEFT, added: 'latest' } }, { 'node_modules/added': { version: '3.1.0' } }) }],
    ['npm: a sibling of the workspace', { ...workspace, 'package-lock.json': wsNpm({ dependencies: LEFT }) }, {
      'packages/a/package.json': { name: 'a', version: '1.0.0', main: 'index.js', dependencies: { ...LEFT, b: '*' } },
    }],
    ['npm v1: added with its lockfile', { ...NPM, 'package-lock.json': V1() }, { 'package.json': pkg(ADDED), 'package-lock.json': V1({ added: { version: '3.1.0' } }) }],
    ['pnpm: added with its lockfile', PNPM, { 'package.json': pkg(ADDED), 'pnpm-lock.yaml': pnpm({ left: ['^1.0.0', '1.2.0'], added: ['^3.0.0', '3.1.0(left@1.2.0)'] }, {}, { 'added@3.1.0(left@1.2.0)': {} }) }],
    ['pnpm: a document of its own packages first', { ...PNPM, 'pnpm-lock.yaml': `${OWN}${PNPM['pnpm-lock.yaml'] as string}` }, {
      'package.json': pkg(ADDED), 'pnpm-lock.yaml': `${OWN}${pnpm({ left: ['^1.0.0', '1.2.0'], added: ['^3.0.0', '3.1.0'] }, {}, { 'added@3.1.0': {} })}`,
    }],
    ['pnpm: catalog', PNPM, { 'package.json': only('catalog:'), 'pnpm-lock.yaml': pnpm({ left: ['^1.0.0', '1.2.0'], added: ['catalog:', '3.1.0'] }, {}, { 'added@3.1.0': {} }) }],
    ['pnpm: alias', PNPM, { 'package.json': only('npm:other@^3.0.0'), 'pnpm-lock.yaml': pnpm({ left: ['^1.0.0', '1.2.0'], added: ['npm:other@^3.0.0', 'other@3.1.0'] }, {}, { 'other@3.1.0': {} }) }],
    ['pnpm: override', PNPM, {
      'package.json': pkg(ADDED, { pnpm: { overrides: { added: '4.0.0' } } }),
      'pnpm-lock.yaml': pnpm({ left: ['^1.0.0', '1.2.0'], added: ['4.0.0', '4.0.0'] }, { overrides: { added: '4.0.0' } }, { 'added@4.0.0': {} }),
    }],
    ['pnpm: workspace:', PNPM, { 'package.json': only('workspace:*') }],
    ['pnpm v5: added with its lockfile', { ...PNPM, 'pnpm-lock.yaml': V5({ left: ['^1.0.0', '1.2.0'] }) }, {
      'package.json': pkg(ADDED), 'pnpm-lock.yaml': V5({ left: ['^1.0.0', '1.2.0'], added: ['^3.0.0', '3.1.0_left@1.2.0'] }, { '/added/3.1.0_left@1.2.0': {} }),
    }],
    ['yarn: added with its lockfile', YARN, { 'package.json': pkg(ADDED), 'yarn.lock': `${YARN_LOCK}\nadded@^3.0.0:\n  version "3.1.0"\n` }],
    ['yarn: resolution', YARN, {
      'package.json': pkg(ADDED, { resolutions: { added: '4.0.0' } }), 'yarn.lock': `${YARN_LOCK}\nadded@4.0.0:\n  version "4.0.0"\n`,
    }],
    ['yarn: alias', YARN, { 'package.json': only('npm:other@^3.0.0'), 'yarn.lock': `${YARN_LOCK}\n"added@npm:other@^3.0.0":\n  version "3.1.0"\n` }],
    ['yarn: a sibling of the workspace', { ...workspace, 'yarn.lock': YARN_LOCK }, {
      'packages/a/package.json': { name: 'a', version: '1.0.0', main: 'index.js', dependencies: { ...LEFT, b: '1.0.0' } },
    }],
    ['a package outside the workspace', { ...PNPM, 'pnpm-workspace.yaml': 'packages: ["libs/*"]\n', 'tools/x/package.json': { name: 'x', main: 'i.js' } }, {
      'tools/x/package.json': { name: 'x', main: 'i.js', dependencies: { added: '^3.0.0' } },
    }],
    ['a package removed', NPM, { 'package.json': pkg({}), 'package-lock.json': { name: 'app', lockfileVersion: 3, packages: { '': {} } } }],
    ['npm: a leftover lockfile of another package manager', { ...PNPM, 'package-lock.json': npm({ dependencies: LEFT }) }, {
      'package.json': pkg(ADDED), 'pnpm-lock.yaml': pnpm({ left: ['^1.0.0', '1.2.0'], added: ['^3.0.0', '3.1.0'] }, {}, { 'added@3.1.0': {} }),
    }],
    ['npm-shrinkwrap.json: added with its lockfile', { ...NPM, 'package-lock.json': undefined, 'npm-shrinkwrap.json': NPM['package-lock.json'] }, {
      'package.json': pkg(ADDED), 'npm-shrinkwrap.json': npm({ dependencies: ADDED }, { 'node_modules/added': { version: '3.1.0' } }),
    }],
    ['npm: a lockfile that starts with a byte order mark', NPM, {
      'package.json': pkg(ADDED), 'package-lock.json': `\uFEFF${JSON.stringify(npm({ dependencies: ADDED }, { 'node_modules/added': { version: '3.1.0' } }))}`,
    }],
    ['npm to pnpm', NPM, { 'package-lock.json': undefined, 'pnpm-lock.yaml': PNPM['pnpm-lock.yaml'] }],
  ]
  it.each(cases)('%s', async (_name, base, head) => {
    const c = await security(base, head)
    expect(c.detail).not.toMatch(/could not be read|no matching version|is gone/)
    expect(c.status).toBe('pass')
  })
})

describe('no lockfile on either side', () => {
  const BARE: Files = { 'package.json': pkg({ exact: '1.0.0', ...LEFT }), 'index.js': 'module.exports = 1\n' }
  it('keeps its pass and says how many packages were not looked up', async () => {
    const c = await security(BARE, { 'package.json': pkg({ exact: '1.0.0', ...ADDED }) })
    expect(c.status).toBe('pass')
    expect(c.coverage?.note).toMatch(/^2 declared package\(s\) not looked up/)
    expect(c.detail).toContain(c.coverage!.note)
  })

  it('says nothing when every version is exact', async () => {
    expect((await security({ ...BARE, 'package.json': pkg({ exact: '1.0.0' }) }, {})).coverage).toBeUndefined()
  })
})

describe('Python', () => {
  const UV = (deps: string[], names: string[], extra = ''): string =>
    `version = 1\n\n[[package]]\nname = "app"\nversion = "0.1.0"\nsource = { virtual = "." }\ndependencies = [${names.map((n) => `{ name = "${n}" }`).join(', ')}]\n\n[package.metadata]\nrequires-dist = [${deps.map((d) => `{ name = "${d.split('>')[0]}", specifier = "${d.slice(d.indexOf('>'))}" }`).join(', ')}]\n` +
    names.map((n) => `\n[[package]]\nname = "${n}"\nversion = "2.1.0"\n`).join('') + extra
  const project = (deps: string[], more = ''): string => `[project]\nname = "app"\nversion = "0.1.0"\ndependencies = [${deps.map((d) => `"${d}"`).join(', ')}]\n${more}`
  const UVBASE: Files = { 'pyproject.toml': project(['left>=2']), 'uv.lock': UV(['left>=2'], ['left']), 'main.py': 'x = 1\n' }
  const poetry = (more = ''): string => `[tool.poetry]\nname = "app"\nversion = "0.1.0"\n[tool.poetry.dependencies]\npython = "^3.11"\nleft = "^2.0"\n${more}`
  const PLOCK = '[[package]]\nname = "left"\nversion = "2.1.0"\n'
  const PBASE: Files = { 'pyproject.toml': poetry(), 'poetry.lock': PLOCK, 'main.py': 'x = 1\n' }

  it.each([
    ['uv, added', UVBASE, { 'pyproject.toml': project(['left>=2', 'added>=3']) }, /^added \(pyproject\.toml\)/],
    ['uv, range changed', UVBASE, { 'pyproject.toml': project(['left>=3']) }, /^left /],
    ['uv, not readable', UVBASE, { 'uv.lock': '[[package]\n' }, /^uv\.lock could not be read/],
    ['uv, gone', UVBASE, { 'uv.lock': undefined }, /^uv\.lock is gone/],
    ['uv, project not listed any more', UVBASE, { 'uv.lock': 'version = 1\n' }, /^left \(pyproject\.toml\)/],
    ['requirements, not UTF-8', { 'requirements.txt': 'left==2.0.0\n', 'main.py': 'x = 1\n' }, { 'requirements.txt': 'l\0e\0f\0t\0=\0=\0' + '1\0' }, /^requirements\.txt could not be read/],
    ['poetry, added', PBASE, { 'pyproject.toml': poetry('added = "^3.0"\n') }, /^added /],
    ['poetry, not readable', PBASE, { 'poetry.lock': '[[package]\n' }, /^poetry\.lock could not be read/],
    ['poetry, gone', PBASE, { 'poetry.lock': undefined }, /^poetry\.lock is gone/],
    ['poetry, lost', PBASE, { 'poetry.lock': '' }, /^left /],
  ] as Array<[string, Files, Files, RegExp]>)('%s is reported', async (_n, base, head, note) => {
    expect(await security(base, head)).toMatchObject(unknown(note))
  })

  it.each([
    ['uv, added with its lockfile', UVBASE, { 'pyproject.toml': project(['left>=2', 'added>=2']), 'uv.lock': UV(['left>=2', 'added>=2'], ['left', 'added']) }],
    ['uv, path source', UVBASE, { 'pyproject.toml': project(['left>=2', 'added'], '[tool.uv.sources]\nadded = { path = "../added" }\n') }],
    ['uv, workspace source', UVBASE, { 'pyproject.toml': project(['left>=2', 'added'], '[tool.uv.sources]\nadded = { workspace = true }\n') }],
    ['poetry, added with its lockfile', PBASE, { 'pyproject.toml': poetry('Added_Pkg = "~3.0"\n'), 'poetry.lock': `${PLOCK}\n[[package]]\nname = "added-pkg"\nversion = "3.0.4"\n` }],
    ['poetry, path', PBASE, { 'pyproject.toml': poetry('added = { path = "../added" }\n') }],
    ['requirements, a pin changed', { 'requirements.txt': 'left==2.0.0\n', 'main.py': 'x = 1\n' }, { 'requirements.txt': 'left==2.1.0\n' }],
  ] as Array<[string, Files, Files]>)('%s keeps its pass', async (_n, base, head) => {
    const c = await security(base, head)
    expect([c.status, c.coverage]).toEqual(['pass', undefined])
  })

  it('looks up what an included requirements file pins, once each', async () => {
    const graph = new MultiDirectedGraph({ allowSelfLoops: false })
    const root = await tree({
      'requirements.txt': '-r requirements/base.txt\nleft==2.0.0\n', 'main.py': 'x = 1\n',
      'requirements/base.txt': '--requirement=more.txt  # shared\nadded==3.0.0\n', 'requirements/more.txt': '-r ../requirements.txt\nright==1.0.0\n',
    })
    const read = await extractFromDirectory(graph as never, root, { announce: false })
    expect(read.packageCoverage.map((c) => [c.manifest, c.declared.map((d) => d.name)])).toEqual([
      ['requirements.txt', ['left']], ['requirements/base.txt', ['added']], ['requirements/more.txt', ['right']],
    ])
    const from = graph.mapEdges((_e, a) => [String(a.target), a.evidence?.file]).filter(([t]) => t.startsWith('dep:'))
    expect(Object.fromEntries(from)).toEqual({
      'dep:PyPI:left@2.0.0': 'requirements.txt', 'dep:PyPI:added@3.0.0': 'requirements/base.txt', 'dep:PyPI:right@1.0.0': 'requirements/more.txt',
    })
  })

  it('reports an included requirements file it could not read', async () => {
    const base: Files = { 'requirements.txt': 'left==2.0.0\n', 'main.py': 'x = 1\n' }
    expect(await security(base, { 'requirements.txt': '-r other.txt\nleft==2.0.0\n' })).toMatchObject(unknown(/^other\.txt could not be read/))
    expect((await security(base, { 'requirements.txt': '-r ../outside.txt\n' })).status).toBe('unknown')
    expect((await security(base, { 'requirements.txt': '-r https://example.com/r.txt\n' })).status).toBe('unknown')
    const had = { ...base, 'requirements.txt': '-r other.txt\nleft==2.0.0\n' }
    expect(await security(had, { 'main.py': 'x = 2\n' })).toMatchObject({ status: 'pass', coverage: { note: expect.stringMatching(/^other\.txt could not be read/) } })
    expect((await security(had, { 'other.txt': 'added==1.0.0\n' })).status).toBe('pass')
  })

  it('keeps its pass while an address or a file past the first 100 stays the same, and names it once it changes', async () => {
    const at = (url: string): Files => ({ 'requirements.txt': `-r ${url}\nleft==2.0.0\n`, 'main.py': 'x = 1\n' })
    const same = await security(at('https://user:word@example.com/r.txt'), { 'main.py': 'x = 2\n' })
    expect(same).toMatchObject({ status: 'pass', coverage: { note: expect.stringMatching(/^An address in requirements\.txt could not be read/) } })
    const other = await security(at('https://user:word@example.com/r.txt'), at('https://user:word@example.com/s.txt'))
    expect(other).toMatchObject(unknown(/^An address in requirements\.txt/))
    expect(JSON.stringify([same, other])).not.toContain('word')

    const many: Files = { 'main.py': 'x = 1\n', 'requirements.txt': Array.from({ length: 150 }, (_, i) => `-r r/${i}.txt`).join('\n') }
    for (let i = 0; i < 150; i++) many[`r/${i}.txt`] = `p${i}==1.0.0\n`
    expect(await security(many, { 'main.py': 'x = 2\n' })).toMatchObject({ status: 'pass', coverage: { note: expect.stringMatching(/^A later file in requirements\.txt could not be read/) } })
    expect(await security(many, { 'r/149.txt': 'p149==2.0.0\n' })).toMatchObject(unknown(/^A later file in requirements\.txt could not be read/))
  })

  it('reads lines where pip ends them', () => {
    const names = (text: string): string[] => declaredInRequirements(text).map((d) => d.name)
    expect(names('left==1.0.0\n# a path ends in \\\nadded==1.0.0\n')).toEqual(['left', 'added'])
    expect(names('left==1.0.0 \\\n  # why \\\nadded==1.0.0\n')).toEqual(['left', 'added'])
    for (const end of ['\r', '\v', '\f', '\x1c', '\x85', '\u2028', '\u2029', '\r\n']) {
      expect(names(`# note${end}left==1.0.0${end}added==1.0.0`)).toEqual(['left', 'added'])
      expect(resolveRequirementsPins(`# note${end}left==1.0.0${end}added==1.0.0`, 'r').dependencies.map((d) => d.name)).toEqual(['left', 'added'])
    }
    expect(includedRequirements('--requirem a.txt\n--requiremen=b.txt\n--require-hashes\n--require c.txt\n')).toEqual(['a.txt', 'b.txt'])
  })

  it('reads an include written over two lines, and compares thousands of them quickly', async () => {
    expect(includedRequirements('-r \\\n  a.txt\n--requirement "b.txt" # why\n-rc.txt\n--requirements d.txt\n-c e.txt\n')).toEqual(['a.txt', 'b.txt', 'c.txt'])
    const started = performance.now()
    includedRequirements(`-r a${' '.repeat(400_000)}b\n`)
    const read = { packageCoverage: Array.from({ length: 20_000 }, (_, i) => ({ service: 's', ecosystem: 'PyPI', manifest: `${i}.txt`, lockfile: null, unread: null, declared: [], missing: [] })), errorEntries: [] }
    packageGaps(read as never, read as never)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('reads a uv workspace member from the lockfile at its root', async () => {
    const lock = (deps: string[], names: string[]) => UV(deps, names).replace('virtual = "."', 'editable = "backend"')
    const base: Files = { 'backend/pyproject.toml': project(['left>=2']), 'backend/main.py': 'x = 1\n', 'uv.lock': lock(['left>=2'], ['left']) }
    const c = await security(base, { 'backend/pyproject.toml': project(['left>=2', 'added>=2']), 'uv.lock': lock(['left>=2', 'added>=2'], ['left', 'added']) })
    expect([c.status, c.coverage]).toEqual(['pass', undefined])
    expect(await security(base, { 'backend/pyproject.toml': project(['left>=2', 'added>=2']) })).toMatchObject(unknown(/^added \(backend\/pyproject\.toml\)/))
    // A project the lockfile doesn't list isn't governed by it.
    const other = await security({ ...base, 'tool/pyproject.toml': project(['x>=1']).replace('"app"', '"tool"'), 'tool/main.py': 'x = 1\n' }, { 'tool/pyproject.toml': project(['x>=1', 'y>=1']).replace('"app"', '"tool"') })
    expect(other.status).toBe('pass')
    expect(other.coverage?.note).toMatch(/^2 declared/)
  })

  it('does not ask a uv.lock for the version of the repository\'s own packages', async () => {
    const member = '\n[[package]]\nname = "mine"\nsource = { editable = "libs/mine" }\ndependencies = [{ name = "left" }]\n'
    const head: Files = { 'pyproject.toml': project(['left>=2', 'mine>=0']), 'uv.lock': UV(['left>=2', 'mine>=0'], ['left'], member).replace('{ name = "left" }]', '{ name = "left" }, { name = "mine" }]') }
    expect(await security(UVBASE, head)).toMatchObject({ status: 'pass' })
  })

  it('reads a requirements file in one pass, whatever is on a line', () => {
    const long = ' '.repeat(400_000)
    const text = `left==1.0.0${long}x\nright>=2 \\\n  --hash=sha256:aa # why\nadded @ https://example.com/a.whl#egg=added${long}\n`
    const started = performance.now()
    expect(declaredInRequirements(text).map((d) => [d.name, d.found])).toEqual([['left', true], ['right', false], ['added', false]])
    resolveRequirementsPins(text, 'requirements.txt')
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('compares specifiers', () => {
    expect(allowsPython('>=2.0,<3', '2.1.0')).toBe(true)
    expect(allowsPython('^0.3.1', '0.4.0')).toBe(false)
    expect(allowsPython('~=1.4.2', '1.4.9')).toBe(true)
    expect(allowsPython('~=1.4.2', '1.5.0')).toBe(false)
    expect(allowsPython('==1.4.*', '1.4.9')).toBe(true)
    expect(allowsPython('@https://example.com/x.whl', '1.0')).toBeNull()
  })
})

describe('the packages looked up', () => {
  const two = (n: string): string => ['1.0.0', '2.0.0'].map((v) => `\n[[package]]\nname = "${n}"\nversion = "${v}"\n`).join('')
  const both: Files = { ...NPM, 'pnpm-lock.yaml': PNPM['pnpm-lock.yaml'] }
  const later = pnpm({ left: ['^1.0.0', '1.3.0'] }, {}, { 'left@1.3.0': {} })
  it.each([
    ['yarn, an alias', YARN, { 'package.json': pkg({ ...LEFT, short: 'npm:long@^3.0.0' }), 'yarn.lock': `${YARN_LOCK}\n"short@npm:long@^3.0.0":\n  version "3.1.0"\n` }, ['long@3.1.0']],
    ['npm, a peer dependency', NPM, { 'package.json': pkg(LEFT, { peerDependencies: { host: '^3.0.0' } }), 'package-lock.json': npm({ dependencies: LEFT }, { 'node_modules/host': { version: '3.1.0', peer: true } }) }, ['host@3.1.0']],
    ['poetry, two versions of one package', { 'pyproject.toml': '[tool.poetry]\nname = "app"\n[tool.poetry.dependencies]\nsplit = "*"\n', 'poetry.lock': two('split'), 'main.py': 'x = 1\n' }, {}, ['split@1.0.0', 'split@2.0.0']],
    ['the lockfile packageManager names', { ...both, 'package.json': pkg(LEFT, { packageManager: 'pnpm@10.1.0' }) }, { 'pnpm-lock.yaml': later }, ['left@1.3.0']],
    ['packageManager changed', both, { 'package.json': pkg(LEFT, { packageManager: 'pnpm@10.1.0' }), 'pnpm-lock.yaml': later }, ['left@1.3.0']],
    ['requirements, ===', { 'requirements.txt': 'left===2.0.0\n', 'main.py': 'x = 1\n' }, {}, ['left@2.0.0']],
    ['requirements, a pin over two lines', { 'requirements.txt': 'left == \\\n  2.0.0\n', 'main.py': 'x = 1\n' }, {}, ['left@2.0.0']],
  ] as Array<[string, Files, Files, string[]]>)('%s', async (_n, base, head, want) => {
    expect(await looked(base, head)).toEqual(expect.arrayContaining(want))
  })
})

describe('a lockfile inside a workspace member', () => {
  const old = npm({ dependencies: LEFT }, { 'node_modules/left': { version: '1.0.1' } })
  const root = (members: Files): string => stringify({ lockfileVersion: '9.0', importers: { '.': {}, ...members }, snapshots: { 'left@1.2.0': {}, 'left@2.0.0': {} } })
  const at = (range: string, version: string): Files => ({ a: { dependencies: { left: { specifier: range, version } } } })
  const base: Files = {
    'package.json': { name: 'root', private: true }, 'pnpm-workspace.yaml': 'packages: ["a"]\n', 'pnpm-lock.yaml': root(at('^1.0.0', '1.2.0')),
    'a/package.json': { ...pkg(LEFT), name: 'a' }, 'a/index.js': 'module.exports = 1\n', 'a/package-lock.json': old,
  }

  it('gives way to the one at the root', async () => {
    const bump: Files = { 'a/package.json': { ...pkg({ left: '^2.0.0' }), name: 'a' }, 'pnpm-lock.yaml': root(at('^2.0.0', '2.0.0')) }
    expect(await security(base, bump)).toMatchObject({ status: 'pass' })
    expect(await looked(base, bump)).toEqual(['left@2.0.0'])
    expect((await security(base, { 'a/package.json': bump['a/package.json'] })).status).toBe('unknown')
  })

  it('is read when the root has none, or none for that member', async () => {
    expect(await looked({ ...base, 'pnpm-lock.yaml': root({}) }, {})).toEqual(['left@1.0.1'])
    expect(await looked({ ...base, 'pnpm-lock.yaml': undefined }, {})).toEqual(['left@1.0.1'])
  })
})

describe('an override, resolution or catalog entry the lockfile does not follow', () => {
  const lockWith = (overrides: Files): Files => ({ ...NPM, 'package.json': pkg(LEFT, { overrides }) })
  it.each([
    ['npm', NPM, { 'package.json': pkg(LEFT, { overrides: { right: '2.2.0' } }) }],
    ['yarn', YARN, { 'package.json': pkg(LEFT, { resolutions: { '**/right': '2.2.0' } }) }],
    ['pnpm, package.json', PNPM, { 'package.json': pkg(LEFT, { pnpm: { overrides: { right: '2.2.0' } } }) }],
    ['pnpm, workspace file', PNPM, { 'pnpm-workspace.yaml': 'overrides:\n  right: 2.2.0\n' }],
  ] as Array<[string, Files, Files]>)('%s is reported', async (_n, base, head) => {
    expect(await security(base, head)).toMatchObject(unknown(/^right \(.*(lock|yaml)/))
  })

  it('reports a pnpm catalog entry', async () => {
    const lock = pnpm({ left: ['catalog:', '1.2.0'] }, { catalogs: { default: { left: { specifier: '^1.0.0', version: '1.2.0' } } } })
    const base: Files = { ...PNPM, 'package.json': pkg({ left: 'catalog:' }), 'pnpm-lock.yaml': lock, 'pnpm-workspace.yaml': 'catalog:\n  left: ^1.0.0\n' }
    expect((await security(base, { 'index.js': 'module.exports = 2\n' })).status).toBe('pass')
    expect(await security(base, { 'pnpm-workspace.yaml': 'catalog:\n  left: ^2.0.0\n' })).toMatchObject(unknown(/^left /))
  })

  // pnpm 12 reads it as text; earlier ones refuse it.
  it('reads a pnpm catalog entry or override without quotes as text', async () => {
    const at = (range: string, version: string): Files => ({
      'pnpm-workspace.yaml': `catalog:\n  left: ${range}\n`,
      'pnpm-lock.yaml': pnpm({ left: ['catalog:', version] }, { catalogs: { default: { left: { specifier: range, version } } } }, { [`left@${version}`]: {} }),
    })
    const base: Files = { ...PNPM, 'package.json': pkg({ left: 'catalog:' }), ...at('1.2', '1.2.0') }
    for (const [head, version] of [[{ 'index.js': 'module.exports = 2\n' }, '1.2.0'], [at('3.10', '3.10.0'), '3.10.0']] as Array<[Files, string]>) {
      expect((await security(base, head)).status).toBe('pass')
      expect(await looked(base, head)).toEqual([`left@${version}`])
    }
    expect(await security(base, { 'pnpm-workspace.yaml': 'catalog:\n  left: 3.10\n' })).toMatchObject(unknown(/^left /))
    expect(await security(PNPM, { 'pnpm-workspace.yaml': 'overrides:\n  right: 2.10\n' })).toMatchObject(unknown(/^right /))
  })

  it('keeps its pass when the lockfile follows it, when it is not compared, and when base had it', async () => {
    for (const overrides of [{ right: '^2.0.0' }, { right: '$left' }, { left: { right: '9.0.0' } }, { 'right@^1': '9.0.0' }, { other: '1.0.0' }, { right: '9.0.0', left: { right: '2.1.0' } }, { right: '9.0.0', 'right@^2': '2.1.0' }]) {
      expect((await security(NPM, { 'package.json': pkg(LEFT, { overrides }) })).status).toBe('pass')
    }
    // npm installs the one inside it and leaves the other out.
    const two: Files = { ...NPM, 'package-lock.json': npm({ dependencies: LEFT }, { 'node_modules/right': { version: '2.2.0' }, 'node_modules/left/node_modules/right': { version: '2.1.0' } }) }
    expect((await security(two, { 'package.json': pkg(LEFT, { overrides: { right: '^2.2.0' } }) })).status).toBe('pass')
    expect(await security(two, { 'package.json': pkg(LEFT, { overrides: { right: '^2.3.0' } }) })).toMatchObject(unknown(/^right /))
    expect((await security(lockWith({ right: '9.0.0' }), { 'index.js': 'module.exports = 2\n' })).status).toBe('pass')
  })
})

describe('what a Berry workspace member asks for', () => {
  const NEW = '"added@npm:^3.0.0":\n  version: 3.1.0\n  resolution: "added@npm:3.1.0"\n'
  const lock = (range: string, entry: string): string =>
    '__metadata:\n  version: 8\n\n"app@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:."\n  dependencies:\n    b: "workspace:*"\n\n' +
    `"b@workspace:*, b@workspace:packages/b":\n  version: 0.0.0-use.local\n  resolution: "b@workspace:packages/b"\n${range && `  dependencies:\n    added: "${range}"\n`}\n${entry}`
  const member = (range?: string): Files => ({ name: 'b', version: '1.0.0', main: 'i.js', dependencies: range ? { added: range } : {} })
  // With the root an app or not: only the first walks through the member.
  const base = (rootRuns: boolean): Files => ({
    'package.json': { name: 'app', private: true, workspaces: ['packages/*'], ...(rootRuns ? { main: 'index.js', dependencies: { b: 'workspace:*' } } : {}) },
    ...(rootRuns ? { 'index.js': 'module.exports = 1\n' } : {}),
    '.yarnrc.yml': 'catalog:\n  added: ^3.0.0\ncatalogs:\n  old:\n    added: ^3.0.0\n',
    'packages/b/i.js': '1\n', 'packages/b/package.json': member(), 'yarn.lock': lock('', ''),
  })
  const PATCH = 'patch:added@npm%3A3.1.0#./p.patch'
  const patched = '"added@patch:added@npm%3A3.1.0#./p.patch::locator=b%40workspace%3Apackages%2Fb":\n  version: 3.1.0\n  resolution: "added@patch:added@npm%3A3.1.0#./p.patch::version=3.1.0&hash=1&locator=b%40workspace%3Apackages%2Fb"\n'

  it.each([['catalog:', 'catalog:', NEW], ['a named catalog', 'catalog:old', NEW], ['a patch', PATCH, patched], ['a patch written without npm:', 'patch:added@3.1.0#./p.patch', patched]])('%s is looked up', async (_n, range, entry) => {
    for (const rootRuns of [true, false]) {
      const head = { 'packages/b/package.json': member(range), 'yarn.lock': lock(range, entry) }
      expect((await security(base(rootRuns), head)).status).toBe('pass')
      expect(await looked(base(rootRuns), head)).toEqual(['added@3.1.0'])
    }
  })

  it.each([['a catalog without it', 'catalog:none', NEW], ['a catalog range the lockfile lacks', 'catalog:', ''], ['a patch the lockfile lacks', PATCH, '']])('%s is reported', async (_n, range, entry) => {
    for (const rootRuns of [true, false]) {
      expect(await security(base(rootRuns), { 'packages/b/package.json': member(range), 'yarn.lock': lock(range, entry) })).toMatchObject(unknown(/^added /))
    }
  })

  it('looks up what a range written without quotes resolves to', async () => {
    const entry = '"added@npm:1.10":\n  version: 1.10.0\n  resolution: "added@npm:1.10.0"\n  dependencies:\n    inner: 2\n\n"inner@npm:2":\n  version: 2.0.4\n  resolution: "inner@npm:2.0.4"\n'
    for (const range of ['1.10', 'catalog:']) {
      for (const rootRuns of [true, false]) {
        const head = { '.yarnrc.yml': 'catalog:\n  added: 1.10\n', 'packages/b/package.json': member(range), 'yarn.lock': lock(range, entry).replace('"1.10"', '1.10') }
        expect((await security(base(rootRuns), head)).status).toBe('pass')
        expect(await looked(base(rootRuns), head)).toEqual(['added@1.10.0', 'inner@2.0.4'])
      }
    }
  })

  // The entries of a real Yarn 3 lockfile, as Yarn wrote them.
  const REAL = `# This file is generated by running "yarn install" inside your project.
# Manual changes might be lost - proceed with caution!

__metadata:
  version: 6
  cacheKey: 8

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    once: ^1.3.0
  languageName: unknown
  linkType: soft

"once@npm:^1.3.0":
  version: 1.4.0
  resolution: "once@npm:1.4.0"
  dependencies:
    wrappy: 1
  languageName: node
  linkType: hard

"wrappy@npm:1":
  version: 1.0.2
  resolution: "wrappy@npm:1.0.2"
  languageName: node
  linkType: hard
`
  it('reads a Yarn 3 lockfile with unquoted ranges', async () => {
    const files: Files = { 'package.json': pkg({ once: '^1.3.0' }), 'yarn.lock': REAL, 'index.js': 'module.exports = 1\n' }
    expect((await security(files, { 'index.js': 'module.exports = 2\n' })).status).toBe('pass')
    expect((await security({ ...files, 'package.json': pkg({}), 'yarn.lock': REAL.replace('    once: ^1.3.0\n', '') }, files)).status).toBe('pass')
    expect(await looked(files, {})).toEqual(['once@1.4.0', 'wrappy@1.0.2'])
  })

  it('takes every value of a Berry lockfile as text', () => {
    const ranges = ['2', '1.10', '1e3', 'true', 'null', '0x10', '~']
    const text = REAL.replace('    wrappy: 1\n', ranges.map((r, i) => `    p${i}: ${r}\n`).join(''))
    expect(parseYarnBerry(text).get('once@npm:^1.3.0')!.deps).toEqual(ranges.map((r, i) => [`p${i}`, r]))
  })

  // pnpm quotes what isn't text, so a number here is not its own writing.
  it('gives an answer for a pnpm range that is a number', async () => {
    const lock = pnpm({ left: ['2', '1.2.0'] }).replace('"2"', '2')
    expect(lock).toContain('specifier: 2\n')
    expect(await security(PNPM, { 'package.json': pkg({ left: '2' }), 'pnpm-lock.yaml': lock })).toMatchObject(unknown(/^left /))
    expect((await security(PNPM, { 'pnpm-workspace.yaml': 'catalog:\n  left: 1.10\noverrides:\n  right: 2\n' })).status).toBe('pass')
  })

  it('a link keeps its pass', async () => {
    const entry = '"added@link:../x::locator=b%40workspace%3Apackages%2Fb":\n  version: 0.0.0-use.local\n  resolution: "added@link:../x::locator=b%40workspace%3Apackages%2Fb"\n'
    expect((await security(base(true), { 'packages/b/package.json': member('link:../x'), 'yarn.lock': lock('link:../x', entry) })).status).toBe('pass')
  })
})

it('compares a renamed service with the one at the same path', async () => {
  const base = { ...NPM, 'package.json': pkg(ADDED) }
  expect((await security(base, { 'package.json': pkg(ADDED, { name: 'app2' }) })).status).toBe('pass')
  expect(await security(NPM, { 'package.json': pkg(ADDED, { name: 'app2' }) })).toMatchObject(unknown(/^added /))
})

describe('a lockfile with an entry twice', () => {
  const BERRY = (left: string[]): string => '__metadata:\n  version: 8\n\n' + left.map((v) => `"left@npm:^1.0.0":\n  version: ${v}\n  resolution: "left@npm:${v}"\n\n`).join('') + '"app@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:."\n  dependencies:\n    left: "npm:^1.0.0"\n'
  it('is read by its last one from a Berry yarn.lock, and not read from a pnpm-lock.yaml', async () => {
    const base: Files = { 'package.json': pkg(LEFT), 'yarn.lock': BERRY(['1.2.0', '1.3.0']), 'index.js': 'module.exports = 1\n' }
    expect(await looked(base, {})).toEqual(['left@1.3.0'])
    expect(await security(base, { 'yarn.lock': BERRY(['1.3.0']) })).toMatchObject({ status: 'pass' })
    expect(await security(PNPM, { 'pnpm-lock.yaml': `${String(PNPM['pnpm-lock.yaml'])}snapshots: {}\n` })).toMatchObject(unknown(/^pnpm-lock\.yaml could not be read/))
  })

  it('takes one pass over a large one', () => {
    const n = 20_000
    const text = `lockfileVersion: '9.0'\nimporters:\n  .: {}\nsnapshots:\n${Array.from({ length: n }, (_, i) => `  p${i}@1.0.0: {}\n`).join('')}`
    const cpu = (f: () => void): number => { const c = process.cpuUsage(); f(); return process.cpuUsage(c).user / 1000 }
    expect(cpu(() => void parsePnpmLock(text))).toBeLessThan(8_000)
  }, 60_000)
})

describe('older lockfile formats', () => {
  it('reads package-lock.json v1 with nested packages, aliases and git addresses', () => {
    const lock = parseNpmLock(JSON.stringify({
      lockfileVersion: 1,
      dependencies: {
        a: { version: '1.0.0', requires: { b: '^1.0.0' }, dependencies: { b: { version: '1.1.0' } } },
        c: { version: 'npm:@s/real@2.0.0' }, d: { version: 'git+https://example.com/d.git#abc' },
      },
    }))
    expect(lock.packages!['node_modules/a/node_modules/b']!.version).toBe('1.1.0')
    expect(lock.packages!['node_modules/c']).toMatchObject({ name: '@s/real', version: '2.0.0' })
    expect(lock.packages!['node_modules/d']!.version).toBeUndefined()
  })

  it('reads the project from a pnpm-lock.yaml with two documents, and refuses any other pair', () => {
    expect(Object.keys(parsePnpmLock(`${OWN}${PNPM['pnpm-lock.yaml'] as string}`).importers!['.']!.dependencies!)).toEqual(['left'])
    const project = PNPM['pnpm-lock.yaml'] as string
    expect(() => parsePnpmLock(`${project}---\n${project}`)).toThrow(/more documents/)
    expect(() => parsePnpmLock(`${OWN}${project}---\n${project}`)).toThrow(/more documents/)
  })

  it('reads pnpm-lock.yaml v5 with peers, scopes and references', () => {
    const lock = parsePnpmLock('lockfileVersion: 5.3\nspecifiers:\n  "@s/a": ^1.0.0\ndependencies:\n  "@s/a": 1.0.0_b@2.0.0\npackages:\n  /@s/a/1.0.0_b@2.0.0:\n    dependencies:\n      c: /d/3.0.0\n  /d/3.0.0: {}\n')
    expect(lock.importers!['.']!.dependencies!['@s/a']).toEqual({ specifier: '^1.0.0', version: '1.0.0(b@2.0.0)' })
    expect(lock.snapshots!['@s/a@1.0.0(b@2.0.0)']!.dependencies).toEqual({ c: 'd@3.0.0' })
  })
})

describe('the hosted verdict', () => {
  it('holds the same rule', async () => {
    const [BASE, HEAD] = ['a'.repeat(40), 'b'.repeat(40)]
    const conditions = async (head: Files): Promise<GateCondition> => {
      vi.mocked(scanDiffGraphs).mockResolvedValueOnce({ introduced: [], removed: [], unchanged: 0, asOf: '2026-12-01T00:00:00Z' } as never)
      const run = createPrVerdictRunner({
        cloneCommit: async (_url, sha, dest) => fs.cp(await tree(sha === BASE ? NPM : { ...NPM, ...head }), dest, { recursive: true }),
      })
      const v = await run(
        { owner: 'acme', name: 'app', cloneUrl: 'https://example.com/acme/app', baseSha: BASE, headSha: HEAD } as never,
        { liveGraph: new MultiDirectedGraph({ allowSelfLoops: false }) as never },
      )
      return v.gate!.conditions.find((c) => c.name === 'security')!
    }
    expect((await conditions({ 'index.js': 'module.exports = 2\n' })).status).toBe('pass')
    expect(await conditions({ 'package.json': pkg(ADDED) })).toMatchObject(unknown(/^added \(package\.json\)/))
    expect(await conditions({ 'package-lock.json': '' })).toMatchObject(unknown(/^package-lock\.json could not be read/))
  })
})

describe('the note', () => {
  it('is one line the hosted worker sends, whatever the names are', () => {
    const long = 'x'.repeat(300)
    const cover = (over: Partial<PackageCoverage>): PackageCoverage => ({ service: 's', ecosystem: 'npm', manifest: `${long}/package.json`, lockfile: `${long}/yarn.lock`, unread: null, declared: [], missing: [], ...over })
    const missing = Array.from({ length: 5000 }, (_, i) => ({ name: `a\n${i}${long}`, range: '1', found: false }))
    const notes = [
      gapNote(packageGaps(undefined, { packageCoverage: [cover({ declared: missing })] })),
      gapNote(packageGaps(undefined, { packageCoverage: [cover({ unread: 'x' })] })),
      gapNote(packageGaps({ packageCoverage: [cover({})] }, { packageCoverage: [cover({ lockfile: null })] })),
      gapNote(packageGaps({ packageCoverage: [cover({})] }, { packageCoverage: [cover({ lockfile: `${long}/b`, beside: [`${long}/yarn.lock`] })] })),
      passNote(packageGaps({ packageCoverage: [cover({ unread: 'x' })] }, { packageCoverage: [cover({ unread: 'x' })] })),
      passNote(packageGaps(undefined, { packageCoverage: [cover({ lockfile: null, declared: missing })] })),
    ]
    for (const note of notes) expect(coverageOf({ note })).toEqual({ note })
  })

  it('reads a range the way npm does', () => {
    expect(allows('npm:@s/x@^1.0.0', '1.2.0')).toBe(true)
    expect(allows('^2.0.0', '1.2.0')).toBe(false)
    expect(allows('latest', '1.2.0')).toBe(false)
  })
})
