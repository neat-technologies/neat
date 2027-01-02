import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import { LeanUnavailableError } from '../src/formal/lean.js'
import { createPrVerdictRunner, PROVE_RESERVE_MS, type PrVerdictDeps, type PrVerdictRequest } from '../src/pr-verdict.js'

// ADR-297 decision 6 (#2188): the hosted POST /pr-verdict holds the head's policy.json and
// .neat/conditions.json the way `neat gate` does, through the same proof providers, as a
// stage of its own under the verdict's deadline.

const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const request = (over: Partial<PrVerdictRequest> = {}): PrVerdictRequest => ({
  owner: 'acme',
  name: 'shop',
  baseSha: BASE,
  headSha: HEAD,
  cloneUrl: 'https://x-access-token:ghs_secret123@github.com/acme/shop.git',
  changedFiles: ['src/index.js', 'src/db.js'],
  ...over,
})

const pkg = JSON.stringify({ name: 'shop-api', version: '1.0.0', dependencies: { express: '^4', pg: '^8' } })
const APP_ONLY: Record<string, string> = {
  'package.json': pkg,
  'src/index.js': "const express=require('express');const app=express();app.get('/health',(q,r)=>r.send('ok'));app.listen(3000)",
}
// The PR adds a GET /orders route and the module behind it.
const WITH_DB: Record<string, string> = {
  'package.json': pkg,
  'src/index.js':
    "const express=require('express');const db=require('./db');const app=express();" +
    "app.get('/orders',async(q,r)=>r.json(await db.orders()));app.get('/health',(q,r)=>r.send('ok'));app.listen(3000)",
  'src/db.js':
    "const {Pool}=require('pg');const p=new Pool({host:'db.internal',database:'shop'});exports.orders=()=>p.query('select * from orders')",
}
// Every route must name an owner. The one the PR adds names none.
const OWNED_ROUTES = JSON.stringify({
  version: 1,
  policies: [
    { id: 'route-owned', name: 'routes have an owner', severity: 'error', onViolation: 'block', rule: { type: 'ownership', nodeType: 'RouteNode', field: 'owner' } },
  ],
})

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

async function tmp(prefix: string): Promise<string> {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
  dirs.push(d)
  return d
}

async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [f, c] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true })
    await fs.writeFile(path.join(dir, f), c)
  }
}

/** A clone that lays down `base` or `head` for whichever commit was asked for. */
const clones = (base: Record<string, string>, head: Record<string, string>): PrVerdictDeps['cloneCommit'] =>
  async (_url, sha, dest) => write(dest, sha === BASE ? base : head)

const noLean = { lean: async () => { throw new LeanUnavailableError('offline') } }
const BUILTINS = ['blast-radius', 'tests', 'no-new-divergence', 'security']

describe('the hosted verdict holds policies (#2188)', () => {
  it('keeps the four conditions when the head has no policy.json and no conditions', async () => {
    const run = createPrVerdictRunner({ cloneCommit: clones(APP_ONLY, WITH_DB), prove: noLean })
    const out = await run(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(out.gate.conditions.map((c) => c.name)).toEqual(BUILTINS)
  })

  it('adds a required proven-policies that is unknown with prover-unavailable when Lean cannot run', async () => {
    const run = createPrVerdictRunner({
      cloneCommit: clones({ ...APP_ONLY, 'policy.json': OWNED_ROUTES }, { ...WITH_DB, 'policy.json': OWNED_ROUTES }),
      prove: noLean,
    })
    const out = await run(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(out.gate.conditions.map((c) => c.name)).toEqual([...BUILTINS, 'proven-policies'])
    const proof = out.gate.conditions.find((c) => c.name === 'proven-policies')!
    expect(proof).toMatchObject({ status: 'unknown', reason: 'prover-unavailable', detail: 'Lean toolchain unavailable: offline' })
    // Unknown, never fail. It is still required, so the verdict does not pass on it.
    expect(proof.status).not.toBe('fail')
    expect(out.gate.passed).toBe(false)
  })

  it("holds the change to base's policies when the head deletes policy.json (#2715)", async () => {
    const run = createPrVerdictRunner({
      cloneCommit: clones({ ...APP_ONLY, 'policy.json': OWNED_ROUTES }, WITH_DB),
      prove: noLean,
    })
    const out = await run(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(out.gate.conditions.map((c) => c.name)).toEqual([...BUILTINS, 'proven-policies'])
    expect(out.gate.conditions.find((c) => c.name === 'proven-policies')!.detail).toContain('this change removes the policy route-owned')
    expect(out.gate.passed).toBe(false)
  })

  it("doesn't let a project's first policies decide the verdict (#2715)", async () => {
    const run = createPrVerdictRunner({
      cloneCommit: clones(APP_ONLY, { ...WITH_DB, 'policy.json': OWNED_ROUTES }),
      prove: noLean,
    })
    const out = await run(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    const proof = out.gate.conditions.find((c) => c.name === 'proven-policies')!
    expect(proof.status).toBe('unknown')
    expect(out.gate.advisory).toContain('proven-policies')
    expect(proof.detail).toContain("the project's first policies")
  })

  it("holds the change to the default branch's policies when the caller names its commit (#2715)", async () => {
    const MAIN = 'c'.repeat(40)
    const asked: string[] = []
    const run = createPrVerdictRunner({
      cloneCommit: async (_url, sha, dest) => {
        asked.push(sha)
        if (sha === 'd'.repeat(40)) throw new Error('not our ref')
        await write(dest, sha === MAIN ? { ...APP_ONLY, 'policy.json': OWNED_ROUTES } : sha === BASE ? APP_ONLY : WITH_DB)
      },
      prove: noLean,
    })
    const proof = async (over: Partial<PrVerdictRequest>) => {
      asked.length = 0
      const { gate } = await run(request(over), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
      return { condition: gate.conditions.find((c) => c.name === 'proven-policies'), blocks: !(gate.advisory ?? []).includes('proven-policies'), clones: asked.length }
    }
    expect(await proof({ defaultBranchSha: MAIN })).toMatchObject({ condition: { detail: expect.stringContaining("also held to the default branch's policy route-owned") }, blocks: true, clones: 3 })
    // Not found, and not fetched: said, and not blocking.
    for (const sha of [null, 'd'.repeat(40)]) {
      expect(await proof({ defaultBranchSha: sha })).toMatchObject({ condition: { status: 'unknown', detail: expect.stringContaining("the default branch's policies can't be read") }, blocks: false })
    }
    // Base is the default branch's commit, or the caller says nothing: no third clone.
    expect(await proof({ defaultBranchSha: BASE })).toEqual({ condition: undefined, blocks: true, clones: 2 })
    expect(await proof({})).toEqual({ condition: undefined, blocks: true, clones: 2 })
  })

  it('holds the head’s stated conditions, read at the clone’s root and never above it', async () => {
    const conditions = JSON.stringify([{ kind: 'no-new-node-of-type', nodeType: 'RouteNode' }])
    const run = createPrVerdictRunner({
      cloneCommit: clones(APP_ONLY, { ...WITH_DB, '.neat/conditions.json': conditions }),
      prove: noLean,
    })
    const out = await run(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(out.gate.conditions.find((c) => c.name === 'stated-conditions')).toMatchObject({ status: 'unknown', reason: 'prover-unavailable' })
    expect(out.gate.passed).toBe(false)

    // A git working tree above the checkouts, with conditions of its own: the clone has no
    // .git here, so a lookup that walked up to the nearest git root would read them.
    const tmpRoot = await tmp('neat-pr-above-')
    await write(tmpRoot, { '.git/HEAD': 'ref: refs/heads/main\n', '.neat/conditions.json': conditions })
    const above = createPrVerdictRunner({ cloneCommit: clones(APP_ONLY, WITH_DB), tmpRoot, prove: noLean })
    const out2 = await above(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(out2.gate.conditions.map((c) => c.name)).toEqual(BUILTINS)
  })

  // A clock that jumps to `left` ms before the deadline once the head is extracted, so the
  // proofs start with only that much of the verdict's time.
  function lateRunner(left: number, prove: PrVerdictDeps['prove']) {
    let offset = 0
    let start: number | undefined
    const timeoutMs = 60_000
    const now = () => {
      const t = Date.now() + offset
      start ??= t
      return t
    }
    return createPrVerdictRunner({
      cloneCommit: clones(APP_ONLY, { ...WITH_DB, 'policy.json': OWNED_ROUTES }),
      timeoutMs,
      now,
      extract: (async (g: never, dir: string, opts: never) => {
        const { extractFromDirectory } = await import('../src/extract.js')
        const r = await extractFromDirectory(g, dir, opts)
        if (dir.includes(`${path.sep}head${path.sep}`)) offset = start! + timeoutMs - left - Date.now()
        return r
      }) as never,
      prove,
    })
  }

  it('answers with prover-unavailable, not a 504, when the proofs outlast the deadline', async () => {
    // 150ms of proof budget past the reserve, and a Lean install that never finishes.
    const run = lateRunner(PROVE_RESERVE_MS + 150, { lean: () => new Promise(() => {}) })
    const out = await run(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(out.gate.conditions.map((c) => c.name)).toEqual([...BUILTINS, 'proven-policies'])
    expect(out.gate.conditions.find((c) => c.name === 'proven-policies')).toMatchObject({ status: 'unknown', reason: 'prover-unavailable' })
    // The other conditions ran and stand.
    expect(out.gate.conditions.find((c) => c.name === 'tests')).toMatchObject({ status: 'pass' })
  })

  it('caps Lean at what is left, and a check stopped at that cap is prover-unavailable', async () => {
    const checks: Array<number | undefined> = []
    const run = lateRunner(PROVE_RESERVE_MS + 150, {
      lean: async () => ({}) as never,
      check: async (_env, _src, t) => {
        checks.push(t)
        return { ok: false, output: '', nonStandardAxioms: [], timedOut: true }
      },
    })
    const out = await run(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(checks.length).toBe(1)
    expect(checks[0]).toBeLessThanOrEqual(150)
    expect(out.gate.conditions.find((c) => c.name === 'proven-policies')).toMatchObject({ status: 'unknown', reason: 'prover-unavailable' })
  })

  it('does not start the proofs when the reserve is all that is left', async () => {
    let called = false
    const run = lateRunner(PROVE_RESERVE_MS - 100, { lean: async () => { called = true; return {} as never } })
    const out = await run(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(called).toBe(false)
    expect(out.gate.conditions.find((c) => c.name === 'proven-policies')).toMatchObject({ status: 'unknown', reason: 'prover-unavailable' })
  })

  it('keeps plain unproven, without the reason, when Lean ran and could not decide', async () => {
    const run = createPrVerdictRunner({
      cloneCommit: clones(APP_ONLY, { ...WITH_DB, 'policy.json': OWNED_ROUTES }),
      prove: { lean: async () => ({}) as never, check: async () => ({ ok: false, output: '', nonStandardAxioms: [], timedOut: false }) },
    })
    const out = await run(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    const proof = out.gate.conditions.find((c) => c.name === 'proven-policies')!
    expect(proof.status).toBe('unknown')
    expect(proof.reason).toBeUndefined()
  })
})

// The real toolchain, where the machine has one: a head that adds an unowned route is
// refuted, and the same policy over a change that adds none is proven.
describe.skipIf(!process.env.NEAT_LEAN_ELAN_HOME)('the hosted verdict proves policies with Lean (#2188)', () => {
  it('fails the verdict on a new violation and passes it without one', async () => {
    const failing = createPrVerdictRunner({ cloneCommit: clones(APP_ONLY, { ...WITH_DB, 'policy.json': OWNED_ROUTES }) })
    const bad = await failing(request(), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(bad.gate.conditions.find((c) => c.name === 'proven-policies')).toMatchObject({ status: 'fail' })
    expect(bad.gate.passed).toBe(false)

    const fine = createPrVerdictRunner({
      cloneCommit: clones(WITH_DB, { ...WITH_DB, 'src/index.js': `${WITH_DB['src/index.js']}\n`, 'policy.json': OWNED_ROUTES }),
    })
    const good = await fine(request({ changedFiles: ['src/index.js'] }), { liveGraph: makeGraph(), gate: { tests: 'pass' } })
    expect(good.gate.conditions.find((c) => c.name === 'proven-policies')).toMatchObject({ status: 'pass' })
  }, 120_000)
})
