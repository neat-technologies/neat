import { execFileSync } from 'node:child_process'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NoRegressionGateVerdict } from '@neat.is/types'
import { holdToBaseRules, RECORDINGS_DIR, RULE_FILES } from '../src/base-rules.js'
import { runGateCommand } from '../src/gate-cli.js'
import { makeGraph } from '../src/graph.js'
import { hasUiFlows, UI_FLOWS_DIR } from '../src/sandbox/ui-replay-run.js'
import { readSeededDatabase } from '../src/sandbox/seeded-postgres.js'
import { createPrVerdictRunner, parsePrVerdictRequest, type PrVerdictRequest } from '../src/pr-verdict.js'

// neat#2586: a change is compared from where its branch was cut, and held to the rules its base has now.

type Tree = Record<string, string>
const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})
const tmp = async (): Promise<string> => {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-base-rules-')))
  dirs.push(d)
  return d
}
const write = async (dir: string, files: Tree): Promise<void> => {
  for (const [f, c] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true })
    await fs.writeFile(path.join(dir, f), c)
  }
}
const read = (dir: string, f: string): Promise<string | null> => fs.readFile(path.join(dir, f), 'utf8').catch(() => null)
const policy = (id: string, onViolation = 'block', extra: object = {}) => ({ id, onViolation, ...extra })
const policies = (...list: object[]): string => JSON.stringify({ version: 1, policies: list })
const ids = (text: string | null): string[] => (JSON.parse(text!) as { policies: { id: string }[] }).policies.map((p) => p.id).sort()

describe("the base's rules, laid over both sides", () => {
  const held = async (rules: Tree, base: Tree, head: Tree) => {
    const root = await tmp()
    const at = { rulesDir: path.join(root, 'rules'), baseDir: path.join(root, 'base'), headDir: path.join(root, 'head') }
    for (const [d, files] of [[at.rulesDir, rules], [at.baseDir, base], [at.headDir, head]] as const) {
      await fs.mkdir(d)
      await write(d, files)
    }
    return { ...at, ok: await holdToBaseRules(at) }
  }

  it('holds a branch cut before a rule existed to that rule, in every rule file', async () => {
    const now = { 'policy.json': policies(policy('no-direct-db')), '.neat/conditions.json': '[{"kind":"x"}]', '.neat/recon.yml': 'checks: {}\n', '.neat/qa.json': '{"steps":[]}' }
    const r = await held(now, {}, { 'a.js': '1' })
    expect(r.ok).toBe(true)
    for (const [f, text] of Object.entries(now)) for (const d of [r.baseDir, r.headDir]) expect(await read(d, f), f).toBe(text)
    expect(await read(r.headDir, 'a.js')).toBe('1')
  })

  it('takes the looser rules an old commit had from both sides, whatever the file', async () => {
    const r = await held({ '.neat/recon.yml': 'strict' }, { '.neat/recon.yml': 'loose' }, { '.neat/recon.yml': 'loose' })
    expect([await read(r.baseDir, '.neat/recon.yml'), await read(r.headDir, '.neat/recon.yml')]).toEqual(['strict', 'strict'])
  })

  it('takes a rule the base has dropped since from both sides', async () => {
    const r = await held({}, { 'policy.json': policies(policy('old')) }, { 'policy.json': policies(policy('old')) })
    expect([await read(r.baseDir, 'policy.json'), await read(r.headDir, 'policy.json')]).toEqual([null, null])
  })

  it("keeps the branch's own edits, and an edit never drops a rule the base has gained or tightened", async () => {
    const r = await held(
      { 'policy.json': policies(policy('a'), policy('b', 'block'), policy('new')) },
      { 'policy.json': policies(policy('a'), policy('b', 'log')) },
      { 'policy.json': policies(policy('a', 'alert'), policy('b', 'log'), policy('mine')) },
    )
    const head = JSON.parse((await read(r.headDir, 'policy.json'))!) as { version: number; policies: { id: string; onViolation: string }[] }
    expect(head.version).toBe(1)
    expect(Object.fromEntries(head.policies.map((p) => [p.id, p.onViolation]))).toEqual({ a: 'alert', b: 'block', new: 'block', mine: 'block' })
    expect(ids(await read(r.baseDir, 'policy.json'))).toEqual(['a', 'b', 'new'])
  })

  it('merges stated conditions the same way', async () => {
    const r = await held({ '.neat/conditions.json': '[{"n":1},{"n":2}]' }, { '.neat/conditions.json': '[{"n":1}]' }, { '.neat/conditions.json': '[{"n":1},{"n":3}]' })
    expect(JSON.parse((await read(r.headDir, '.neat/conditions.json'))!)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }])
  })

  it("leaves a file the branch broke as it is, so the check that reads it still says so", async () => {
    const r = await held({ 'policy.json': policies(policy('a'), policy('new')) }, { 'policy.json': policies(policy('a')) }, { 'policy.json': '{nope' })
    expect(await read(r.headDir, 'policy.json')).toBe('{nope')
  })

  it("brings a spec a new rule names, and leaves each side's own copy of one it has", async () => {
    const rule = (spec: string) => policies(policy('api', 'block', { rule: { type: 'openapi', spec } }))
    const gained = await held({ 'policy.json': rule('./api/new.yaml'), 'api/new.yaml': 'new' }, {}, {})
    expect([await read(gained.baseDir, 'api/new.yaml'), await read(gained.headDir, 'api/new.yaml')]).toEqual(['new', 'new'])
    const had = await held({ 'policy.json': rule('api.yaml'), 'api.yaml': 'now' }, { 'api.yaml': 'then' }, { 'api.yaml': 'then' })
    expect(await read(had.headDir, 'api.yaml')).toBe('then')
    const outside = await held({ 'policy.json': rule('../../x.yaml') }, {}, {})
    expect(outside.ok).toBe(true)
  })

  it("takes from the base every file the rules are, and every file they point to", async () => {
    expect(RECORDINGS_DIR).toBe(UI_FLOWS_DIR.split(path.sep).join('/'))
    const suite = 'testData:\n  database: seeded\n  seed: db/seed.sql\n'
    const spec = policies(policy('api', 'block', { rule: { type: 'openapi', spec: 'api/new.yaml' } }))
    const flows = { [`${RECORDINGS_DIR}/login.json`]: 'login now', [`${RECORDINGS_DIR}/pay.json`]: 'pay' }
    const now: Tree = { ...Object.fromEntries(RULE_FILES.map((f) => [f, `[] ${f}`])), ...flows, 'policy.json': spec, '.neat/recon.yml': suite, 'db/seed.sql': 'select 2', 'api/new.yaml': 'new' }
    // Cut before any of it, and cut when each file held something else.
    const then: Tree = { ...Object.fromEntries(Object.keys(now).map((f) => [f, 'then'])) }
    delete then['api/new.yaml']
    for (const cut of [{}, then]) {
      const r = await held(now, cut, { ...cut, 'mine.js': '1' })
      expect(r.ok).toBe(true)
      for (const [f, text] of Object.entries(now)) {
        expect(await read(r.baseDir, f), f).toBe(text)
        // Nothing reads the seed from the head's side.
        if (f !== 'db/seed.sql') expect(await read(r.headDir, f), f).toBe(text)
      }
      expect(await readSeededDatabase(r.baseDir)).toMatchObject({ ok: true, seed: { sql: 'select 2' } })
    }
  })

  it("lays recorded flows over one file at a time, and leaves no empty folder when the base has dropped them", async () => {
    const at = (n: string) => `${RECORDINGS_DIR}/${n}.json`
    const r = await held({ [at('a')]: 'now', [at('b')]: 'now' }, { [at('a')]: 'then', [at('b')]: 'then', [at('gone')]: 'x' }, { [at('a')]: 'then', [at('b')]: 'edited', [at('gone')]: 'x', [at('mine')]: 'm' })
    expect(await Promise.all(['a', 'b', 'gone', 'mine'].map((n) => read(r.baseDir, at(n))))).toEqual(['now', 'now', null, null])
    expect(await Promise.all(['a', 'b', 'gone', 'mine'].map((n) => read(r.headDir, at(n))))).toEqual(['now', 'edited', null, 'm'])
    const dropped = await held({}, { [at('a')]: 'x' }, { [at('a')]: 'x' })
    expect([hasUiFlows(dropped.baseDir), hasUiFlows(dropped.headDir)]).toEqual([false, false])
  })

  it('writes nothing, and says so, when a rule file is behind a link', async () => {
    const root = await tmp()
    const at = { rulesDir: path.join(root, 'rules'), baseDir: path.join(root, 'base'), headDir: path.join(root, 'head') }
    await write(at.rulesDir, { '.neat/recon.yml': 'strict' })
    await write(at.baseDir, { '.neat/recon.yml': 'loose' })
    await write(at.headDir, { 'elsewhere/recon.yml': 'loose' })
    await fs.symlink('elsewhere', path.join(at.headDir, '.neat'))
    expect(await holdToBaseRules(at)).toBe(false)
    expect([await read(at.baseDir, '.neat/recon.yml'), await read(at.headDir, 'elsewhere/recon.yml')]).toEqual(['loose', 'loose'])
  })
})

describe('/pr-verdict compared from the merge base', () => {
  const BASE = 'a'.repeat(40)
  const HEAD = 'b'.repeat(40)
  const CUT = 'c'.repeat(40)
  const service = (deps: Record<string, string>) => JSON.stringify({ name: 'shop', version: '1.0.0', dependencies: deps })
  const modules = (n: number, text: string): Tree => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/m${i}.js`, `exports.v = '${text}'\n`]))
  const verdictOf = async (trees: Record<string, Tree>, over: Partial<PrVerdictRequest> = {}) => {
    const cloned: string[] = []
    const run = createPrVerdictRunner({ cloneCommit: async (_u, sha, dest) => { cloned.push(sha); await write(dest, trees[sha]!) }, tmpRoot: await tmp() })
    const request = { owner: 'acme', name: 'shop', baseSha: BASE, headSha: HEAD, cloneUrl: 'https://x-access-token:t@github.com/acme/shop.git', ...over }
    return { cloned, v: await run(request, { liveGraph: makeGraph() }) }
  }
  // OSV stand-in: lodash's two advisories by name, the records from fixtures.
  const osv = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/v1/querybatch')) {
      const { queries } = JSON.parse(String(init?.body)) as { queries: { package: { name: string } }[] }
      return Response.json({ results: queries.map((q) => ({ vulns: q.package.name === 'lodash' ? [{ id: 'GHSA-35jh-r3h4-6jhm' }, { id: 'GHSA-p6mc-m468-83gw' }] : [] })) })
    }
    return new Response(readFileSync(path.join(__dirname, 'fixtures/osv', `${decodeURIComponent(url.split('/v1/vulns/')[1] ?? '')}.json`), 'utf8'))
  }) as typeof fetch
  const size = (v: Awaited<ReturnType<typeof verdictOf>>['v']) => v.gate.conditions.find((c) => c.name === 'blast-radius')!.detail

  it("doesn't count files the base changed after the branch was cut", async () => {
    // The base rewrote 60 files; the branch adds one.
    const cut = { 'package.json': service({}), ...modules(60, 'old') }
    const trees = { [CUT]: cut, [BASE]: { ...cut, ...modules(60, 'new') }, [HEAD]: { ...cut, 'src/mine.js': 'exports.v = 1\n' } }
    const asToday = await verdictOf(trees)
    expect(asToday.v.changedFiles).toBe(61)
    expect(asToday.v).not.toHaveProperty('mergeBase')
    const { v, cloned } = await verdictOf(trees, { mergeBaseSha: CUT })
    expect(v.changedFiles).toBe(1)
    expect(size(v)).toContain('1 changed')
    expect(v).toMatchObject({ base: { sha: BASE }, head: { sha: HEAD }, mergeBase: { sha: CUT } })
    expect(cloned).toEqual([BASE, HEAD, CUT])
  })

  it("doesn't blame a branch for vulnerable versions the base has updated since", async () => {
    vi.stubEnv('NEAT_HOME', await tmp())
    vi.stubGlobal('fetch', osv)
    const at = (version: string): Tree => ({
      'package.json': service({ lodash: version }),
      'package-lock.json': JSON.stringify({ name: 'shop', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'shop', version: '1.0.0', dependencies: { lodash: version } }, 'node_modules/lodash': { version } } }),
      'app.js': "const _ = require('lodash')\nmodule.exports = () => _.template('x')\n",
    })
    const security = (v: Awaited<ReturnType<typeof verdictOf>>['v']) => v.gate.conditions.find((c) => c.name === 'security')!.status
    const trees = { [CUT]: at('4.17.15'), [BASE]: at('4.17.21'), [HEAD]: { ...at('4.17.15'), 'src/mine.js': 'exports.v = 1\n' } }
    expect(security((await verdictOf(trees)).v)).toBe('fail')
    expect(security((await verdictOf(trees, { mergeBaseSha: CUT })).v)).toBe('pass')
    // One the branch adds itself still fails.
    const adds = { ...trees, [CUT]: at('4.17.21') }
    expect(security((await verdictOf(adds, { mergeBaseSha: CUT })).v)).toBe('fail')
  })

  it('compares a branch that has merged the base in as it is, from the base', async () => {
    const tree = { 'package.json': service({}), 'src/a.js': 'exports.v = 1\n' }
    const { v, cloned } = await verdictOf({ [BASE]: tree, [HEAD]: { ...tree, 'src/a.js': 'exports.v = 2\n' } }, { mergeBaseSha: BASE })
    expect(cloned).toEqual([BASE, HEAD])
    expect(v).not.toHaveProperty('mergeBase')
  })

  it("holds a branch cut from an old commit to a policy the base has gained since", async () => {
    const strict = JSON.stringify({ version: 1, policies: 'not a list' })
    const cut = { 'package.json': service({}), 'src/a.js': 'exports.v = 1\n' }
    const trees = { [CUT]: cut, [BASE]: { ...cut, 'policy.json': strict }, [HEAD]: { ...cut, 'src/a.js': 'exports.v = 2\n' } }
    const { v } = await verdictOf(trees, { mergeBaseSha: CUT })
    // A policy.json that doesn't parse fails its condition: the plainest sign that the base's file is the one read.
    expect(v.gate.conditions.find((c) => c.name === 'proven-policies')?.status).not.toBe('pass')
    expect(v.gate.conditions.some((c) => c.name === 'proven-policies')).toBe(true)
    expect(v.changedFiles).toBe(1)
  })

  it('ignores a merge base that is the head, which would find nothing', async () => {
    const tree = { 'package.json': service({}), 'src/a.js': 'exports.v = 1\n' }
    const { v, cloned } = await verdictOf({ [BASE]: tree, [HEAD]: { ...tree, 'src/a.js': 'exports.v = 2\n' } }, { mergeBaseSha: HEAD })
    expect(cloned).toEqual([BASE, HEAD])
    expect(v.changedFiles).toBe(1)
    expect(v).not.toHaveProperty('mergeBase')
  })

  it('takes a full sha in the body and nothing else', () => {
    const body = { owner: 'acme', name: 'shop', baseSha: BASE, headSha: HEAD, cloneUrl: 'https://github.com/acme/shop.git' }
    expect(parsePrVerdictRequest({ ...body, mergeBaseSha: CUT }).mergeBaseSha).toBe(CUT)
    expect(() => parsePrVerdictRequest({ ...body, mergeBaseSha: 'main' })).toThrow('invalid pr-verdict body')
  })
})

describe('neat gate --rules', () => {
  const green: NoRegressionGateVerdict = { conditions: [{ name: 'tests', status: 'pass', detail: 'ok' }], findings: [], passed: true }
  const setup = async () => {
    const root = await tmp()
    const src = path.join(root, 'src')
    await fs.mkdir(src)
    const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
    const commit = async (files: Tree) => { await write(src, files); git(src, 'add', '-A'); git(src, 'commit', '-qm', 'c'); return git(src, 'rev-parse', 'HEAD') }
    git(src, 'init', '-q', '-b', 'main')
    const cut = await commit({ 'a.ts': 'old', '.neat/recon.yml': 'loose' })
    git(src, 'checkout', '-qb', 'change')
    const head = await commit({ 'mine.ts': '1' })
    git(src, 'checkout', '-q', 'main')
    const base = await commit({ 'a.ts': 'new', '.neat/recon.yml': 'strict', '.neat/conditions.json': '[]' })
    // As the worker fetches: three commits, none with its history.
    const shallow = path.join(root, 'app')
    await fs.mkdir(shallow)
    git(shallow, 'init', '-q')
    git(shallow, 'fetch', '-q', '--depth=1', `file://${src}`, head, base, cut)
    return { shallow, cut, head, base, scratch: await tmp() }
  }

  it("compares the code with --base and reads the rules of --rules, in a clone with no history", async () => {
    const { shallow, cut, head, base, scratch } = await setup()
    const out: string[] = []
    let seen: Record<string, string | null> = {}
    const code = await runGateCommand(['--json', '--base', cut, '--head', head, '--rules', base], {
      cwd: shallow, tmpRoot: scratch, out: (s) => out.push(s), err: () => undefined,
      gate: async ({ baseDir, headDir }) => {
        seen = { base: await read(baseDir, 'a.ts'), head: await read(headDir, 'a.ts'), mine: await read(headDir, 'mine.ts'), baseRules: await read(baseDir, '.neat/recon.yml'), headRules: await read(headDir, '.neat/recon.yml') }
        return green
      },
    })
    expect(code).toBe(0)
    expect(seen).toEqual({ base: 'old', head: 'old', mine: '1', baseRules: 'strict', headRules: 'strict' })
    expect(JSON.parse(out.join(''))).toMatchObject({ baseSha: cut, headSha: head })
    expect(await fs.readdir(scratch)).toEqual([])
  })

  it('says what it compared from and whose rules it used, and never calls the first the base', async () => {
    const { shallow, cut, head, base, scratch } = await setup()
    const heading = async (from: string) => {
      const out: string[] = []
      await runGateCommand(['--base', from, '--head', head, '--rules', base], { cwd: shallow, tmpRoot: scratch, out: (s) => out.push(s), err: () => undefined, gate: async () => green })
      // eslint-disable-next-line no-control-regex
      return out.join('').replace(/\u001b\[[0-9;]*m/g, '').split('\n')[0]
    }
    expect(await heading(cut)).toBe(`neat gate compared from ${cut.slice(0, 7)} (${cut}), rules from ${base.slice(0, 7)} (${base}), head ${head}`)
    // The head itself is nothing to compare from, so it is the base again.
    expect(await heading(head)).toBe(`neat gate base ${base.slice(0, 7)} (${base}), head ${head}`)
  })

  it('is a usage error without both refs, or with one that is not there', async () => {
    const { shallow, cut, head, scratch } = await setup()
    const run = (args: string[]) => runGateCommand(args, { cwd: shallow, tmpRoot: scratch, out: () => undefined, err: () => undefined, gate: async () => green })
    expect(await run(['--rules', cut])).toBe(2)
    expect(await run(['--base', cut, '--head', head, '--rules', 'nope'])).toBe(2)
  })
})
