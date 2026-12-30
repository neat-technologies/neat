import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FlowProposal, ReconRunView, ReconSubject } from '@neat.is/types'
import { HttpError, type HttpClient } from '../src/client.js'
import { directiveLine, reconRun, reconStatus, reconSuiteGet, reconSuitePropose, renderRun, type ReconToolDeps } from '../src/tools.js'

// The Recon tools (mcp-tools.md, the Recon tools; neat#1991). The control plane and daemon are
// fakes here; the runtime has none.

const SHA = 'a'.repeat(40)
const sha = (t: string) => createHash('sha256').update(t).digest('hex')
const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join('\n')

function clientFor(map: Record<string, unknown>): { client: HttpClient; paths: string[] } {
  const paths: string[] = []
  return {
    paths,
    client: {
      async get<T>(p: string): Promise<T> {
        paths.push(p)
        if (p in map) return map[p] as T
        const prefix = Object.keys(map).find((k) => k.endsWith('*') && p.startsWith(k.slice(0, -1)))
        if (prefix) return map[prefix] as T
        throw new HttpError(404, `404 on ${p}`)
      },
    },
  }
}

function fakeFetch(answer: (url: string, init: RequestInit) => { status: number; body?: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    const r = answer(url, init)
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

const view = (over: Partial<ReconRunView> = {}): ReconRunView => ({
  where: 'local',
  runId: '0123456789abcdef',
  status: 'completed',
  verdict: 'passed',
  blocks: false,
  subject: { scope: 'full', commit: SHA },
  conditions: [{ name: 'routes', status: 'pass', source: 'oracle' }],
  directives: [],
  ...over,
})

describe('renderRun', () => {
  it('reads only passed as clear, and every other verdict as blocking, with the reason and its side', () => {
    expect(text(renderRun(view()))).toMatch(/Recon passed .*clear/)
    const unknown = text(renderRun(view({ verdict: 'unknown', blocks: true, reason: 'worker-lost', conditions: [{ name: 'steps', status: 'unknown', source: 'oracle', reason: 'sandbox-unavailable' }] })))
    expect(unknown).toMatch(/unknown \(worker-lost, NEAT's side/)
    expect(unknown).toMatch(/blocks like a failure, and is never a pass/)
    expect(unknown).toContain("not run  steps: sandbox-unavailable (NEAT's side)")
    expect(text(renderRun(view({ verdict: 'in-flight', status: 'running', blocks: true })))).toMatch(/still running.*blocks/)
    expect(text(renderRun(view({ verdict: 'cancelled', blocks: true, reason: 'superseded' })))).toMatch(/cancelled .*blocks/)
  })

  it('names a pass that checked nothing instead of counting it as passed (neat-infra#757)', () => {
    const out = text(renderRun(view({
      conditions: [
        { name: 'ui', status: 'pass', source: 'oracle', empty: 'nothing-to-check' },
        { name: 'recon-observed-breaks', status: 'pass', source: 'oracle', empty: 'no-production-graph' },
        { name: 'routes', status: 'pass', source: 'oracle' },
      ],
    })))
    expect(out).toContain('nothing to check  ui: no pages were opened')
    expect(out).toContain('nothing to check  recon-observed-breaks: production edges not checked: no production graph')
    expect(out).toContain('1 condition(s) passed.')
    // A condition whose words are just "nothing to check" says it once.
    const once = text(renderRun(view({ conditions: [{ name: 'openapi', status: 'pass', source: 'oracle', empty: 'nothing-to-check' }] })))
    expect(once).toContain('nothing to check  openapi')
    expect(once).not.toContain('openapi: nothing to check')
  })

  it('renders each directive from its fixed template, with its graph ids and locus', () => {
    const out = text(renderRun(view({ verdict: 'failed', blocks: true, directives: [{ code: 'dns', nodes: ['service:api'], locus: { file: 'src/api.ts', lineStart: 12, provenance: 'OBSERVED' } }] })))
    expect(out).toContain("For the user to fix on the repo's side")
    expect(out).toContain("A host the app calls doesn't resolve. Check the DNS or the configured host for service:api (src/api.ts:12). [dns]")
    expect(directiveLine({ code: 'no-locus', nodes: ['service:x'], locus: null })).toBe('The failure has no code locus NEAT can point to. Look at service:x. [no-locus]')
  })
})

describe('recon_run', () => {
  const daemon = { endpoint: 'http://127.0.0.1:8080/', authToken: 't' }
  const subject = (over: Partial<ReconSubject> = {}): ReconSubject => ({ owner: 'acme', name: 'shop', commit: SHA, clean: true, pushed: true, subjectDigest: sha(''), ...over })

  it('starts a local run through the daemon, under the project when one is named', async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ status: 202, body: view({ status: 'running', verdict: 'in-flight', blocks: true }) }))
    const deps: ReconToolDeps = { env: {}, daemon, fetchImpl }
    const out = text(await reconRun(clientFor({}).client, deps, { project: 'shop' }))
    expect(out).toMatch(/Started a local Recon run.*still running/s)
    expect(calls[0]!.url).toBe('http://127.0.0.1:8080/projects/shop/recon/runs')
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ scope: 'blast-radius' })
  })

  it('refuses a hosted run on a dirty or unpushed tree, and starts nothing', async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ status: 201, body: {} }))
    const deps: ReconToolDeps = { env: { NEAT_API_KEY: 'k', NEAT_CP_PROJECT_ID: 'p1', NEAT_CP_URL: 'https://cp.test' }, daemon, fetchImpl }
    const dirty = text(await reconRun(clientFor({ '/recon/subject': subject({ clean: false }) }).client, deps, {}))
    expect(dirty).toMatch(/not committed.*Nothing was started/s)
    const unpushed = text(await reconRun(clientFor({ '/recon/subject': subject({ pushed: false }) }).client, deps, {}))
    expect(unpushed).toMatch(/isn't pushed/)
    expect(calls).toHaveLength(0)
  })

  it("starts a hosted run on the clean, pushed HEAD with the daemon's repository", async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ status: 201, body: { id: 'run_1', status: 'queued' } }))
    const deps: ReconToolDeps = { env: { NEAT_API_KEY: 'k', NEAT_CP_PROJECT_ID: 'p1', NEAT_CP_URL: 'https://cp.test' }, daemon, fetchImpl }
    const out = text(await reconRun(clientFor({ '/recon/subject': subject() }).client, deps, { scope: 'full' }))
    expect(out).toMatch(/Started a hosted Recon run/)
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ owner: 'acme', name: 'shop', commit: SHA, scope: 'full', trigger: { kind: 'agent' } })
  })

  it('needs a full commit over HTTP, and reads hosted Recon that is not there as unknown, never a pass', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 503, body: { capabilities: { available: false, blockers: ['no runner configured'] } } }))
    const deps: ReconToolDeps = { env: { NEAT_API_KEY: 'k', NEAT_CP_PROJECT_ID: 'p1' }, daemon, fetchImpl }
    expect(text(await reconRun(clientFor({}).client, deps, { remote: true }))).toMatch(/pass commit/)
    expect(text(await reconRun(clientFor({}).client, deps, { commit: 'abc123' }))).toMatch(/full 40-character/)
    const out = text(await reconRun(clientFor({ '/recon/subject': subject() }).client, deps, { remote: true, commit: SHA }))
    expect(out).toMatch(/unknown \(sandbox-unavailable, NEAT's side/)
    expect(out).toContain('no runner configured')
  })

  it('says an unreachable control plane is not a verdict', async () => {
    const fetchImpl = (async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const deps: ReconToolDeps = { env: { NEAT_API_KEY: 'k', NEAT_CP_PROJECT_ID: 'p1' }, daemon, fetchImpl }
    const r = await reconRun(clientFor({ '/recon/subject': subject() }).client, deps, {})
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/not a verdict/)
  })

  it('tells a hosted project with no credentials how to log in', async () => {
    const r = await reconStatus(clientFor({}).client, { env: {}, binding: 'hosted' }, {})
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/neat login/)
  })
})

describe('recon_status', () => {
  it('says there is no run yet, and blocks', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 404, body: { error: 'no Recon run yet' } }))
    expect(text(await reconStatus(clientFor({}).client, { env: {}, daemon: { endpoint: 'http://x' }, fetchImpl }, {}))).toMatch(/No Recon run yet.*call recon_run/)
  })

  // Hosted /mcp (INFRA-ADR-039): the control plane names the project's repository and the caller holds a project key,
  // which reaches the run, the start and the verdict routes, never the run list.
  it('over HTTP with a project key, reads the run for a commit through the verdict route', async () => {
    const { calls, fetchImpl } = fakeFetch((url) => {
      if (url === 'https://cp.test/me/projects/p1/recon') return { status: 403, body: { error: 'refused' } }
      if (url.includes('/recon/verdict?')) return { status: 200, body: { verdict: 'passed', blocks: false, runId: 'rcn_7' } }
      return { status: 200, body: { id: 'rcn_7', status: 'completed', verdict: 'passed', conditions: [{ name: 'routes', status: 'pass', source: 'oracle' }] } }
    })
    const deps: ReconToolDeps = { env: { NEAT_API_KEY: 'neat_pk_x', NEAT_CP_URL: 'https://cp.test', NEAT_CP_PROJECT_ID: 'p1' }, binding: 'hosted', repo: { owner: 'acme', name: 'shop' }, fetchImpl }
    const { client, paths } = clientFor({})
    expect(text(await reconStatus(client, deps, { remote: true, commit: SHA }))).toMatch(/Recon passed \(hosted run rcn_7/)
    expect(new URL(calls[1]!.url).searchParams.get('owner')).toBe('acme')
    expect(paths).toEqual([])
    // Without a run id or a commit, it says what to pass.
    expect(text(await reconStatus(client, deps, { remote: true }))).toMatch(/pass the run id/)
  })
})

describe('recon_run on hosted /mcp', () => {
  it("starts on the host-named repository and the caller's commit, and reads no checkout", async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ status: 201, body: { id: 'rcn_7', status: 'queued', scope: 'blast-radius' } }))
    const deps: ReconToolDeps = { env: { NEAT_API_KEY: 'neat_pk_x', NEAT_CP_URL: 'https://cp.test', NEAT_CP_PROJECT_ID: 'p1' }, binding: 'hosted', repo: { owner: 'acme', name: 'shop' }, fetchImpl }
    const { client, paths } = clientFor({})
    const out = text(await reconRun(client, deps, { remote: true, commit: SHA }))
    expect(out).toMatch(/Started a hosted Recon run/)
    expect(out).toContain('rcn_7')
    expect(calls[0]!.url).toBe('https://cp.test/me/projects/p1/recon/runs')
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ owner: 'acme', name: 'shop', commit: SHA, trigger: { kind: 'agent' } })
    expect(paths).toEqual([])
  })
})

describe('recon_suite_get', () => {
  it('says a malformed suite blocks every run, an absent one is the preset, and shows a present one', async () => {
    const h = sha('')
    expect(text(await reconSuiteGet(clientFor({ '/recon/suite': { present: true, malformed: '.neat/recon.yml: budgets.minutes: invalid_type', reconFileHash: h } }).client, {}))).toMatch(/malformed.*budgets\.minutes/)
    expect(text(await reconSuiteGet(clientFor({ '/recon/suite': { present: false, reconFileHash: h } }).client, {}))).toMatch(/no .neat\/recon.yml.*default preset/)
    expect(text(await reconSuiteGet(clientFor({ '/recon/suite': { present: true, suite: { checks: { ui: 'warn' } }, reconFileHash: h } }).client, {}))).toContain('"ui": "warn"')
  })
})

describe('recon_suite_propose', () => {
  let root: string
  let repo: string
  const A = `flow:${'a'.repeat(12)}`
  const B = `flow:${'b'.repeat(12)}`
  const step = (ref: string, n: number, k: number, p: string) => ({ name: `${ref} ${n}/${k} GET ${p}`, request: { method: 'GET', path: p }, expect: { status: 200 } })
  const proposal = (reconYml: string, qaSteps: number, over: Partial<FlowProposal> = {}): FlowProposal =>
    ({
      env: 'production',
      add: [
        { ref: A, steps: [{ method: 'GET', template: '/cart', statusClass: '2xx' }, { method: 'GET', template: '/checkout', statusClass: '2xx' }], sessions: 5, qaSteps: [step(A, 1, 2, '/cart'), step(A, 2, 2, '/checkout')] },
        { ref: B, steps: [{ method: 'GET', template: '/', statusClass: '2xx' }, { method: 'GET', template: '/shop', statusClass: '2xx' }], sessions: 4, qaSteps: [step(B, 1, 2, '/'), step(B, 2, 2, '/shop')] },
      ],
      patch: { qa: { steps: [step(A, 1, 2, '/cart'), step(A, 2, 2, '/checkout'), step(B, 1, 2, '/'), step(B, 2, 2, '/shop')] }, recon: { flows: { add: [A, B] } } },
      listed: [],
      deferred: [],
      cut: [],
      cutCounts: { method: 0, 'destructive-get': 0 },
      refusedSessions: { rate: 0, cap: 0 },
      sessions: 9,
      basis: { qaSteps, reconFileHash: sha(reconYml) },
      ...over,
    }) as FlowProposal

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'recon-propose-'))
    repo = path.join(root, 'app')
    await fs.mkdir(path.join(repo, '.neat'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  const YML = '# our suite\nflows:\n  skip: []\nchecks:\n  ui: warn\n'
  const QA = JSON.stringify({ steps: [{ name: 'health', request: { path: '/health' } }] })
  const routes = (p: FlowProposal, inProject = true) => ({
    '/recon/flows/proposal': p,
    '/recon/suite?dir=*': { present: true, reconFileHash: p.basis.reconFileHash, dirInProject: inProject },
  })

  it('proposes and writes nothing without apply', async () => {
    const out = text(await reconSuitePropose(clientFor(routes(proposal('', 0))).client, {}))
    expect(out).toMatch(/2 flow\(s\) proposed.*Nothing was written/s)
    expect(out).toContain(`${A}, walked by 5 session(s): GET /cart (2xx) → GET /checkout (2xx)`)
  })

  it('says an empty proposal is too few sessions yet', async () => {
    expect(text(await reconSuitePropose(clientFor(routes(proposal('', 0, { add: [], sessions: 2 }))).client, {}))).toMatch(/2 session\(s\) recorded.*needs at least 3/)
  })

  it('writes both files after the basis check, keeping recon.yml comments and keys, for the refs named', async () => {
    await fs.writeFile(path.join(repo, '.neat', 'recon.yml'), YML)
    await fs.writeFile(path.join(repo, '.neat', 'qa.json'), QA)
    const out = text(await reconSuitePropose(clientFor(routes(proposal(YML, 1))).client, { apply: true, dir: repo, refs: [B] }))
    expect(out).toMatch(/Accepted 1 flow\(s\): appended 2 step\(s\).*Commit both files/s)
    const yml = await fs.readFile(path.join(repo, '.neat', 'recon.yml'), 'utf8')
    expect(yml).toContain('# our suite')
    expect(yml).toContain('ui: warn')
    expect(yml).toMatch(new RegExp(`add:\\n\\s+- "?${B}"?`))
    expect(yml).not.toContain(A)
    const qa = JSON.parse(await fs.readFile(path.join(repo, '.neat', 'qa.json'), 'utf8'))
    expect(qa.steps.map((s: { name: string }) => s.name)).toEqual(['health', `${B} 1/2 GET /`, `${B} 2/2 GET /shop`])
    expect((await fs.readdir(path.join(repo, '.neat'))).sort()).toEqual(['qa.json', 'recon.yml'])
  })

  it('writes nothing when the files moved since the proposal, or the dir is outside the project', async () => {
    await fs.writeFile(path.join(repo, '.neat', 'recon.yml'), YML)
    const stale = await reconSuitePropose(clientFor(routes(proposal('# an older file\n', 0))).client, { apply: true, dir: repo })
    expect(text(stale)).toMatch(/files changed since this proposal.*Nothing was written/s)
    const outside = await reconSuitePropose(clientFor(routes(proposal(YML, 0), false)).client, { apply: true, dir: repo })
    expect(text(outside)).toMatch(/outside the daemon's project/)
    expect(await fs.readFile(path.join(repo, '.neat', 'recon.yml'), 'utf8')).toBe(YML)
    await expect(fs.stat(path.join(repo, '.neat', 'qa.json'))).rejects.toThrow()
  })

  it('refuses a symbolic link and an unknown ref', async () => {
    const elsewhere = path.join(root, 'elsewhere.yml')
    await fs.writeFile(elsewhere, '')
    await fs.symlink(elsewhere, path.join(repo, '.neat', 'recon.yml'))
    expect(text(await reconSuitePropose(clientFor(routes(proposal('', 0))).client, { apply: true, dir: repo }))).toMatch(/symbolic link/)
    expect(text(await reconSuitePropose(clientFor(routes(proposal('', 0))).client, { apply: true, refs: [`flow:${'c'.repeat(12)}`] }))).toMatch(/not in this proposal/)
  })

  // The real file system, with renames onto recon.yml (and optionally the restore of qa.json) failing.
  const failingFs = (failRestore: boolean) => ({
    lstat: async (p: string) => fs.lstat(p).catch(() => null),
    readFile: async (p: string) => fs.readFile(p).catch(() => null),
    mkdir: async (p: string) => {
      await fs.mkdir(p)
    },
    writeFile: (p: string, d: string | Buffer) => fs.writeFile(p, d, { flag: 'wx' }),
    rename: async (from: string, to: string) => {
      if (to.endsWith('recon.yml')) throw new Error('EIO: injected')
      if (failRestore && from.includes('.restore.')) throw new Error('EIO: injected restore')
      await fs.rename(from, to)
    },
    unlink: (p: string) => fs.unlink(p),
  })

  it("puts qa.json back exactly when recon.yml can't be replaced after it", async () => {
    await fs.writeFile(path.join(repo, '.neat', 'recon.yml'), YML)
    await fs.writeFile(path.join(repo, '.neat', 'qa.json'), QA)
    const r = await reconSuitePropose(clientFor(routes(proposal(YML, 1))).client, { apply: true, dir: repo }, failingFs(false))
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/was put back as it was, so nothing was changed/)
    expect(await fs.readFile(path.join(repo, '.neat', 'qa.json'), 'utf8')).toBe(QA)
    expect(await fs.readFile(path.join(repo, '.neat', 'recon.yml'), 'utf8')).toBe(YML)
    expect((await fs.readdir(path.join(repo, '.neat'))).sort()).toEqual(['qa.json', 'recon.yml'])
  })

  it('removes a qa.json it created, and says exactly what changed when it cannot put one back', async () => {
    const created = await reconSuitePropose(clientFor(routes(proposal('', 0))).client, { apply: true, dir: repo }, failingFs(false))
    expect(text(created)).toMatch(/nothing was changed/)
    expect(await fs.readdir(path.join(repo, '.neat'))).toEqual([])
    await fs.writeFile(path.join(repo, '.neat', 'qa.json'), QA)
    const stuck = await reconSuitePropose(clientFor(routes(proposal('', 1))).client, { apply: true, dir: repo }, failingFs(true))
    expect(text(stuck)).toMatch(/could not put .*qa\.json back: qa\.json now has the 4 new step\(s\) and recon\.yml is unchanged/)
    expect(text(stuck)).toContain('git checkout -- .neat/qa.json')
    // The restore's temporary file is removed too.
    expect((await fs.readdir(path.join(repo, '.neat'))).sort()).toEqual(['qa.json'])
  })

  it('says to delete a new qa.json it could not remove', async () => {
    const fsys = failingFs(false)
    const stuckNew = await reconSuitePropose(clientFor(routes(proposal('', 0))).client, { apply: true, dir: repo }, {
      ...fsys,
      unlink: async (p: string) => {
        if (p.endsWith('qa.json')) throw new Error('EBUSY')
        await fs.unlink(p)
      },
    })
    expect(text(stuckNew)).toMatch(/did not exist before, so delete \.neat\/qa\.json/)
    expect(text(stuckNew)).not.toContain('git checkout')
  })

  it('returns the contents over HTTP or without dir, and writes nothing', async () => {
    const out = text(await reconSuitePropose(clientFor(routes(proposal('', 0))).client, { apply: true, dir: repo, remote: true }))
    expect(out).toMatch(/reached over HTTP, so nothing was written/)
    expect(out).toContain('--- .neat/recon.yml')
    expect(out).toContain(`- ${A}`)
    expect(await fs.readdir(path.join(repo, '.neat'))).toEqual([])
  })
})
