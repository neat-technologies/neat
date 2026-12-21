import { describe, it, expect, afterEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { NodeType, type Policy } from '@neat.is/types'

// Count evaluations without changing them, so coalescing and the skip are visible.
const evaluations = vi.hoisted(() => ({ count: 0 }))
vi.mock('../src/policy.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/policy.js')>()
  return {
    ...real,
    evaluateAllPolicies: (...args: Parameters<typeof real.evaluateAllPolicies>) => {
      evaluations.count++
      return real.evaluateAllPolicies(...args)
    },
  }
})

import { makeGraph, type NeatGraph } from '../src/graph.js'
import { startPolicyTriggers, suppliedFromMerged } from '../src/policy-triggers.js'
import { HostedPolicySources } from '../src/policy-union.js'
import type { DirectoryPolicySources } from '../src/policy-sources.js'

const ownerPolicy: Policy = {
  id: 'service-owner',
  name: 'services must declare an owner',
  severity: 'warning',
  rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' },
}

function addService(graph: NeatGraph, name: string): void {
  graph.mergeNode(`service:${name}`, {
    id: `service:${name}`,
    type: NodeType.ServiceNode,
    name,
    language: 'javascript',
  })
}

async function readViolations(file: string): Promise<Array<{ policyId: string; subject: { nodeId?: string } }>> {
  try {
    const raw = await fs.readFile(file, 'utf8')
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

async function until(check: () => Promise<boolean>, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('policy loop (policy-evaluation.md Triggers, ADR-297)', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    vi.useRealTimers()
    while (cleanups.length) await cleanups.pop()!()
    evaluations.count = 0
  })

  async function setup(policies: Policy[] | string | null, opts: { pollMs?: number; spanWindowMs?: number } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-policy-loop-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const policyPath = path.join(dir, 'policy.json')
    const violationsPath = path.join(dir, 'neat-out', 'policy-violations.ndjson')
    if (typeof policies === 'string') await fs.writeFile(policyPath, policies)
    else if (policies) await fs.writeFile(policyPath, JSON.stringify({ version: 1, policies }))
    const graph = makeGraph()
    addService(graph, 'checkout')
    const errors: Error[] = []
    const loop = await startPolicyTriggers({
      project: 'p',
      graph,
      policyPath,
      violationsPath,
      pollMs: opts.pollMs ?? 0,
      spanWindowMs: opts.spanWindowMs ?? 50,
      onError: (e) => errors.push(e),
    })
    cleanups.push(() => loop.stop())
    return { dir, policyPath, violationsPath, graph, loop, errors }
  }

  it('evaluates on start, so the violations are on disk when it resolves', async () => {
    const { violationsPath, loop } = await setup([ownerPolicy])
    expect(loop.state()).toMatchObject({ status: 'loaded' })
    const rows = await readViolations(violationsPath)
    expect(rows.map((r) => r.subject.nodeId)).toEqual(['service:checkout'])
  })

  it('a missing policy.json is no policies, with no error and no ledger written', async () => {
    const { violationsPath, loop, errors } = await setup(null)
    expect(loop.state()).toEqual({ status: 'loaded', policies: [] })
    expect(errors).toEqual([])
    expect(await readViolations(violationsPath)).toEqual([])
  })

  it('a policy.json that fails to parse evaluates nothing until it parses again', async () => {
    const { policyPath, violationsPath, loop, errors } = await setup('{ not json')
    expect(loop.state().status).toBe('invalid')
    expect(errors.map((e) => e.message).join('\n')).toMatch(/failed to parse/)
    await loop.trigger()
    expect(await readViolations(violationsPath)).toEqual([])

    await fs.writeFile(policyPath, JSON.stringify({ version: 1, policies: [ownerPolicy] }))
    await loop.reload()
    expect(loop.state().status).toBe('loaded')
    expect(await readViolations(violationsPath)).toHaveLength(1)
  })

  it('a reload to a broken file stops evaluating the policies it had', async () => {
    const { policyPath, graph, violationsPath, loop } = await setup([ownerPolicy])
    await fs.writeFile(policyPath, '{ "version": 1, "policies": [ { "id": 3 } ] }')
    await loop.reload()
    expect(loop.state().status).toBe('invalid')
    addService(graph, 'billing')
    await loop.trigger()
    expect((await readViolations(violationsPath)).map((r) => r.subject.nodeId)).toEqual(['service:checkout'])
  })

  it('picks up an edit to policy.json without a restart', async () => {
    const { policyPath, violationsPath } = await setup(null, { pollMs: 20 })
    expect(await readViolations(violationsPath)).toEqual([])
    await fs.writeFile(policyPath, JSON.stringify({ version: 1, policies: [ownerPolicy] }))
    await until(async () => (await readViolations(violationsPath)).length === 1)
  })

  it('skips an evaluation when neither the graph nor the policies changed', async () => {
    const { graph, loop, violationsPath } = await setup([ownerPolicy])
    const after = evaluations.count
    await loop.trigger()
    await loop.trigger()
    expect(evaluations.count).toBe(after)

    addService(graph, 'billing')
    await loop.trigger()
    expect(evaluations.count).toBe(after + 1)
    expect((await readViolations(violationsPath)).map((r) => r.subject.nodeId).sort()).toEqual([
      'service:billing',
      'service:checkout',
    ])
  })

  it('reloading the same bytes changes nothing', async () => {
    const { loop } = await setup([ownerPolicy])
    const after = evaluations.count
    await loop.reload()
    expect(evaluations.count).toBe(after)
  })

  it('a burst of span asks runs one evaluation', async () => {
    const { graph, loop } = await setup([ownerPolicy], { spanWindowMs: 1000 })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const after = evaluations.count
    for (let i = 0; i < 50; i++) {
      addService(graph, `svc-${i}`)
      loop.schedule()
    }
    expect(evaluations.count).toBe(after)
    await vi.advanceTimersByTimeAsync(1000)
    vi.useRealTimers()
    await loop.flush()
    expect(evaluations.count).toBe(after + 1)
  })

  it('steady span traffic still evaluates during the stream, not never', async () => {
    const { graph, loop } = await setup([ownerPolicy], { spanWindowMs: 100 })
    const after = evaluations.count
    // A span every 10ms for about 600ms: a debounce that each span pushed back
    // would not evaluate once until the stream stopped.
    for (let i = 0; i < 60; i++) {
      addService(graph, `svc-${i}`)
      loop.schedule()
      await new Promise((r) => setTimeout(r, 10))
    }
    const during = evaluations.count - after
    expect(during).toBeGreaterThanOrEqual(2)
    // Coalesced all the same: far fewer evaluations than spans.
    expect(during).toBeLessThan(20)
  })

  it('a trigger during a running evaluation runs one trailing evaluation', async () => {
    const { graph, loop } = await setup([ownerPolicy])
    const after = evaluations.count
    addService(graph, 'a')
    const first = loop.trigger()
    addService(graph, 'b')
    void loop.trigger()
    void loop.trigger()
    await first
    await loop.flush()
    expect(evaluations.count).toBe(after + 2)
  })

  it('stop ends the watch and any scheduled evaluation', async () => {
    const { graph, loop, policyPath, violationsPath } = await setup(null, { pollMs: 20 })
    loop.stop()
    addService(graph, 'late')
    loop.schedule()
    await fs.writeFile(policyPath, JSON.stringify({ version: 1, policies: [ownerPolicy] }))
    await new Promise((r) => setTimeout(r, 200))
    expect(await readViolations(violationsPath)).toEqual([])
  })
})

// The daemon path: a neatd slot runs the loop (daemon.md, Continuous extraction triggers).
describe('neatd slots evaluate policies (#2177)', () => {
  const cleanups: Array<() => Promise<void>> = []
  const saved = new Map<string, string | undefined>()
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {})
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    saved.clear()
  })

  async function bootSlot(policies: Policy[] | null) {
    for (const key of ['NEAT_HOME', 'PORT', 'OTEL_PORT', 'HOST', 'NEAT_AUTH_TOKEN', 'NEAT_ADVISORIES']) saved.set(key, process.env[key])
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neatd-policy-home-'))
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neatd-policy-proj-')))
    cleanups.push(() => fs.rm(home, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    process.env.NEAT_HOME = home
    process.env.PORT = '0'
    process.env.OTEL_PORT = '0'
    process.env.HOST = '127.0.0.1'
    delete process.env.NEAT_AUTH_TOKEN
    process.env.NEAT_ADVISORIES = 'off'
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'policy-alpha', version: '0.0.0' }))
    if (policies) await fs.writeFile(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies }))
    const { addProject } = await import('../src/registry.js')
    await addProject({ name: 'policy-alpha', path: dir, languages: ['javascript'] })
    const { startDaemon } = await import('../src/daemon.js')
    const handle = await startDaemon({ bindListeners: false })
    cleanups.push(handle.stop)
    await handle.initialBootstrap
    const slot = handle.slots.get('policy-alpha')
    expect(slot?.status).toBe('active')
    return { slot: slot!, dir }
  }

  it('writes violations from the boot extraction, then from spans', async () => {
    const { slot } = await bootSlot([ownerPolicy])
    const boot = await readViolations(slot.paths.policyViolationsPath)
    expect(boot.length).toBeGreaterThan(0)
    expect(boot.every((r) => r.policyId === 'service-owner')).toBe(true)

    // A span-shaped change: the span path asks through schedulePolicies.
    addService(slot.graph, 'from-a-span')
    slot.schedulePolicies()
    await until(async () =>
      (await readViolations(slot.paths.policyViolationsPath)).some((r) => r.subject.nodeId === 'service:from-a-span'),
    )
  }, 20_000)

  it('picks up a policy.json written after boot, without a restart', async () => {
    const { slot, dir } = await bootSlot(null)
    expect(await readViolations(slot.paths.policyViolationsPath)).toEqual([])
    await fs.writeFile(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies: [ownerPolicy] }))
    // The daemon checks the file's mtime every 2s.
    await until(async () => (await readViolations(slot.paths.policyViolationsPath)).length > 0, 8000)
  }, 20_000)
})

// #2230: a hosted slot gives the loop its bound repos' merged set instead of a policy.json.
describe('policy loop with supplied sources (a hosted project)', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!()
    evaluations.count = 0
  })

  const loaded = (policies: Policy[]): DirectoryPolicySources => ({
    status: 'loaded',
    policies,
    hash: JSON.stringify(policies),
    specs: new Map(),
    errors: [],
    skipped: [],
  })
  const teamPolicy: Policy = { ...ownerPolicy, onViolation: 'block', rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'team' } }

  async function setup(store: HostedPolicySources) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-policy-supplied-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    // A policy.json beside the ledger, which a supplied loop must not read.
    await fs.writeFile(path.join(dir, 'policy.json'), JSON.stringify({ version: 1, policies: [{ ...ownerPolicy, id: 'from-file' }] }))
    const violationsPath = path.join(dir, 'neat-out', 'policy-violations.ndjson')
    const graph = makeGraph()
    addService(graph, 'checkout')
    const errors: Error[] = []
    const loop = await startPolicyTriggers({
      project: 'p',
      graph,
      sources: () => suppliedFromMerged(store.merged()),
      violationsPath,
      pollMs: 20,
      spanWindowMs: 50,
      onError: (e) => errors.push(e),
    })
    cleanups.push(() => loop.stop())
    return { violationsPath, graph, loop, errors }
  }

  it('evaluates every repo\'s rule under a shared id, at the stricter action', async () => {
    const store = new HostedPolicySources()
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', loaded([ownerPolicy]))
    store.set('acme/b', loaded([teamPolicy]))
    const { violationsPath, loop } = await setup(store)
    expect(loop.state()).toMatchObject({ status: 'loaded' })
    const rows = (await readViolations(violationsPath)) as Array<{ id: string; onViolation: string }>
    expect(rows.map((r) => r.id).sort()).toEqual(['service-owner:service:checkout#acme/a', 'service-owner:service:checkout#acme/b'])
    expect(rows.every((r) => r.onViolation === 'block')).toBe(true)
  })

  it('evaluates nothing while a bound repo is pending or its policy.json is broken, and picks up the set on reload', async () => {
    const store = new HostedPolicySources()
    store.retain(['acme/a', 'acme/b'])
    store.set('acme/a', loaded([ownerPolicy]))
    const { violationsPath, loop, errors } = await setup(store)
    expect(loop.state().status).toBe('invalid')
    expect(errors.map((e) => e.message).join('\n')).toMatch(/acme\/b/)
    expect(await readViolations(violationsPath)).toEqual([])

    store.set('acme/b', { status: 'invalid', error: 'policy.json failed to parse: x' })
    await loop.reload()
    expect(loop.state().status).toBe('invalid')
    expect(await readViolations(violationsPath)).toEqual([])

    store.set('acme/b', loaded([]))
    await loop.reload()
    expect(loop.state().status).toBe('loaded')
    expect((await readViolations(violationsPath)).map((r) => r.subject.nodeId)).toEqual(['service:checkout'])
  })

  it('skips a reload whose set did not move, and never reads a policy.json', async () => {
    const store = new HostedPolicySources()
    store.retain(['acme/a'])
    store.set('acme/a', loaded([ownerPolicy]))
    const { loop, violationsPath } = await setup(store)
    const after = evaluations.count
    await loop.reload()
    expect(evaluations.count).toBe(after)
    // Past a poll interval, the file beside the ledger has still not been read.
    await new Promise((r) => setTimeout(r, 80))
    expect((await readViolations(violationsPath)).map((r) => r.policyId)).toEqual(['service-owner'])
  })
})
