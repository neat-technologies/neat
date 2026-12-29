import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType, serviceId } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { reconConnectors, type ConnectorSide, type StubCall } from '../src/sandbox/recon-oracles.js'
import { runReconOracles, stubbedPeers } from '../src/sandbox/recon-oracle-run.js'
import { planRunStub } from '../src/sandbox/stub-plan.js'
import type { StubLogRow } from '../src/sandbox/stub-server.js'

// recon-connectors and the stub in the oracle run (recon-oracles.md sections 2 and 3, neat#2140).
// The oracle is pure; the run is driven with Docker scripted, reading the real stub build.

const PAY = 'api.pay.test'
const MAIL = 'api.mail.test'
const SHOP = serviceId('shop')

function graph(o: { observed?: string[]; declared?: string[]; services?: string[] } = {}): NeatGraph {
  const g = makeGraph()
  for (const s of o.services ?? ['shop']) g.addNode(serviceId(s), { id: serviceId(s), type: NodeType.ServiceNode, name: s, language: 'javascript', repoPath: s === 'shop' ? '' : s } as never)
  g.addNode('file:shop:pay.js', { id: 'file:shop:pay.js', type: NodeType.FileNode, service: 'shop', path: 'pay.js' } as never)
  g.addEdgeWithKey('own', SHOP, 'file:shop:pay.js', { id: 'own', source: SHOP, target: 'file:shop:pay.js', type: 'CONTAINS', provenance: 'EXTRACTED' } as never)
  const call = (host: string, provenance: string) => {
    const target = `frontier:${host}`
    if (!g.hasNode(target)) g.addNode(target, { id: target, type: NodeType.FrontierNode, name: host, host } as never)
    const id = `${provenance}:${host}`
    g.addEdgeWithKey(id, 'file:shop:pay.js', target, { id, source: 'file:shop:pay.js', target, type: 'CALLS', provenance } as never)
  }
  for (const h of o.observed ?? []) call(h, 'OBSERVED')
  for (const h of o.declared ?? []) call(h, 'EXTRACTED')
  return g
}

const call = (host: string, method: string, caller: StubCall['caller'] = { service: SHOP }): StubCall => ({ host, method, caller })
const side = (...calls: StubCall[]): ConnectorSide => ({ calls, truncated: false })
const judge = (base: ConnectorSide, head: ConnectorSide, headExtracted = graph(), unserved: string[] = [], served = 2) =>
  reconConnectors({ base, head, headExtracted, headServices: [SHOP], hosts: { served, unserved } })

describe('recon-connectors', () => {
  it('passes when head writes no more than base, reads as often as it likes, and calls no new host', () => {
    expect(judge(side(call(PAY, 'POST'), call(PAY, 'POST')), side(call(PAY, 'POST'), call(PAY, 'GET'), call(PAY, 'HEAD')))).toMatchObject({
      status: 'pass',
      coverage: { note: 'external hosts stubbed', covered: 2, total: 2 },
    })
  })

  it('fails on one more write than base to a host both called, even when head declares it', () => {
    const r = judge(side(call(PAY, 'POST')), side(call(PAY, 'POST'), call(PAY, 'POST')), graph({ declared: [PAY] }))
    expect(r).toMatchObject({ status: 'fail', detail: `1 more write than base to ${PAY}`, evidence: { moreWrites: [{ host: PAY, base: 1, head: 2 }], newHosts: [] } })
  })

  it('counts a first write to a host base only read as one more', () => {
    expect(judge(side(call(PAY, 'GET')), side(call(PAY, 'DELETE'))).status).toBe('fail')
  })

  it('fails on a new host head does not declare, a read included, and passes one it does', () => {
    const head = side(call(PAY, 'POST'), call(MAIL, 'GET'))
    const base = side(call(PAY, 'POST'))
    expect(judge(base, head)).toMatchObject({ status: 'fail', evidence: { newHosts: [{ host: MAIL, calls: 1, services: [SHOP] }] } })
    expect(judge(base, head, graph({ declared: [MAIL] })).status).toBe('pass')
    // Seen in production is not declared by head's code.
    expect(judge(base, head, graph({ observed: [MAIL] })).status).toBe('fail')
  })

  it('needs the declaration to be from the service that called', () => {
    const g = graph({ declared: [MAIL], services: ['shop', 'jobs'] })
    expect(judge(side(), side(call(MAIL, 'POST', { service: serviceId('jobs') })), g).status).toBe('fail')
    expect(judge(side(), side(call(MAIL, 'POST', 'none')), g).status).toBe('fail')
  })

  it('is unknown, on NEAT\'s side, when the caller of a declared new host cannot be told, and still fails an undeclared one', () => {
    const head = side(call(MAIL, 'POST', 'unknown'))
    expect(judge(side(), head, graph({ declared: [MAIL] }))).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(judge(side(), head).status).toBe('fail')
  })

  it('never judges a truncated log', () => {
    const more = side(call(PAY, 'POST'))
    expect(judge(side(), { ...more, truncated: true })).toMatchObject({ status: 'unknown', reason: 'sink-truncated', detail: "the head run's stub log hit its cap" })
    expect(judge({ ...side(), truncated: true }, more)).toMatchObject({ status: 'unknown', reason: 'sink-truncated' })
  })

  it('names the hosts nothing answered for, and says when nothing was stubbed', () => {
    expect(judge(side(), side(), graph(), ['x.test', 'x.test', '10.0.0.9']).coverage).toEqual({ note: 'external hosts stubbed; not stubbed, so not judged: 10.0.0.9, x.test', covered: 2, total: 4 })
    expect(judge(side(), side(), graph(), [], 0)).toMatchObject({ status: 'pass', coverage: { note: 'no external host known, so none was stubbed' } })
  })
})

describe('one stub plan for both sides', () => {
  const fixture = { host: 'hooks.test', method: 'POST', path: '/x', status: 200 }
  it('serves the hosts either graph or the live graph saw, and the fixtures\'', () => {
    const r = planRunStub({ baseGraph: graph({ observed: [PAY] }), headGraph: graph({ observed: [`${MAIL}:443`] }), liveGraph: graph({ observed: ['crm.test', '10.0.0.9'] }), aliases: [], fixtures: [fixture] })
    expect(r).toMatchObject({ ok: true, plan: { unservable: ['10.0.0.9'], fixtures: [fixture] } })
    expect(r.ok && r.plan.hosts.map((h) => h.host)).toEqual([MAIL, PAY, 'crm.test', 'hooks.test'])
  })
  it('stubs no host a side boots, and refuses a fixture for one', () => {
    const input = { baseGraph: graph({ observed: [PAY] }), headGraph: graph(), aliases: [PAY] }
    expect(planRunStub({ ...input, fixtures: [] })).toMatchObject({ ok: true, plan: { hosts: [] } })
    expect(planRunStub({ ...input, fixtures: [{ ...fixture, host: PAY }] }).ok).toBe(false)
  })
  it('names a stubbed peer by every node id it has, port or none', () => {
    const plan = { hosts: [{ host: PAY }], unservable: [], fixtures: [] }
    expect(stubbedPeers([graph({ observed: [PAY, MAIL] }), graph({ observed: [`${PAY}:443`] })], plan)).toEqual(new Set([`frontier:${PAY}`, `frontier:${PAY}:443`]))
  })
})

describe('the stub in the oracle run, with Docker scripted', () => {
  let base: string
  let head: string
  const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
  const row = (host: string, method: string, from = '172.20.0.5'): StubLogRow => ({ host, method, path: '/v1/secret-token', status: 200, ms: 1, from })

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-connectors-base-'))
    head = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-connectors-head-'))
    for (const d of [base, head]) {
      await fs.mkdir(path.join(d, '.neat'))
      await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ name: 'shop', scripts: { start: 'node s.js' } }))
      await fs.writeFile(path.join(d, '.neat', 'qa.json'), JSON.stringify({ steps: [{ name: 'pay', request: { path: '/pay' } }] }))
      await fs.writeFile(path.join(d, '.neat', 'stubs.json'), JSON.stringify({ fixtures: [{ host: PAY, method: 'POST', path: '/v1/charges', status: 201 }] }))
    }
  })
  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true })
    await fs.rm(head, { recursive: true, force: true })
  })
  const ctx = (): GateContext => ({ baseDir: base, headDir: head, baseGraph: graph(), headGraph: graph(), changedPaths: [] })

  const SPAN = JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'shop' } }] }, scopeSpans: [{ spans: [{ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'GET /pay', kind: 2, startTimeUnixNano: '1', endTimeUnixNano: '2' }] }] }] })

  /** Docker as a healthy run sees it. `logs` are the stub logs, base's then head's. */
  function docker(logs: Array<StubLogRow[] | null>, over: (args: string[]) => ExecResult | null = () => null) {
    const calls: string[][] = []
    const dockerfiles: string[] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'build') dockerfiles.push(await fs.readFile(args[args.indexOf('--file') + 1]!, 'utf8'))
      const scripted = over(args)
      if (scripted) return scripted
      if (args[0] === 'exec' && args.at(-1) === 'log') {
        const rows = logs.shift()
        return rows ? ok({ stdout: `${JSON.stringify({ rows, truncated: false })}\n` }) : ok({ code: 1 })
      }
      if (args[0] === 'cp') {
        const text = args[1]!.endsWith('/truncated') ? '0' : args[1]!.endsWith('spans.ndjson') ? `${SPAN}\n` : 'PEM'
        await fs.writeFile(args[2]!, text)
        return ok()
      }
      if (args[0] === 'image' && args.includes('{{.Config.User}}')) return ok({ stdout: 'node\n' })
      if (args[0] === 'image') return ok({ stdout: 'null|null\n' })
      if (args[0] === 'inspect') {
        const format = args[2]!
        if (format.includes('OOMKilled')) return ok({ stdout: 'true false\n' })
        if (format.includes('IPAddress')) return ok({ stdout: args[3]!.includes('mailer') ? '172.20.0.9 \n' : '172.20.0.5 \n' })
        return ok({ stdout: format.includes('ExitCode') ? 'true 0\n' : 'true\n' })
      }
      if (args.includes('/usr/bin/id')) return ok({ stdout: '1000\n' })
      if (args.at(-2)?.startsWith('http://')) return ok({ stdout: `${JSON.stringify((JSON.parse(args.at(-1)!) as unknown[]).map(() => ({ status: 200 })))}\n` })
      return ok()
    }
    return { exec, calls, dockerfiles }
  }
  const run = (exec: Exec) => runReconOracles(ctx(), { exec, sleep: async () => {} })

  it('boots a stub per side before the app, with the trust layer on the attach layer, and fails the planted write', async () => {
    const d = docker([[row(PAY, 'POST')], [row(PAY, 'POST'), row(PAY, 'POST')]])
    const r = await run(d.exec)
    expect(r['recon-connectors']).toMatchObject({ status: 'fail', detail: `1 more write than base to ${PAY}` })
    for (const name of ['recon-errors', 'recon-divergences', 'recon-observed-breaks'] as const) expect(r[name].status).toBe('pass')
    // The concrete path the stub logged never leaves the run.
    expect(JSON.stringify(r)).not.toContain('secret-token')

    const started = d.calls.filter((c) => c[0] === 'run' && c.includes('--detach')).map((c) => c[c.indexOf('--name') + 1]!.replace(/-[0-9a-f]{12}$/, ''))
    expect(started).toEqual(['neat-sink', 'neat-stub', 'neat-sandbox-app', 'neat-sink', 'neat-stub', 'neat-sandbox-app'])
    const stub = d.calls.find((c) => c[0] === 'run' && c.some((a) => a.startsWith('neat-stub-')))!
    expect(stub).toEqual(expect.arrayContaining(['--network-alias', PAY]))
    expect(d.calls.find((c) => c.some((a) => a.startsWith('neat-sandbox-app-')) && c[0] === 'run')!.some((a) => a.endsWith('-trust'))).toBe(true)
    expect(d.dockerfiles.some((f) => /^FROM neat-sandbox-[0-9a-f]+-otel\n/.test(f) && f.includes('neat-ca.pem'))).toBe(true)
  })

  it('never puts a Host header the app made up in the verdict', async () => {
    const r = await run(docker([[], [row('jane@customer.test', 'POST')]]).exec)
    expect(r['recon-connectors'].status).toBe('fail')
    expect(JSON.stringify(r)).not.toContain('jane')
  })

  it('leaves all four unknown when a stub cannot start, and drops what it had started', async () => {
    const d = docker([], (args) => (args[0] === 'run' && args.some((a) => a.startsWith('neat-stub-')) ? ok({ code: 125 }) : null))
    const r = await run(d.exec)
    for (const c of Object.values(r)) expect(c).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(d.calls.some((c) => c[0] === 'rm' && c.some((a) => a.startsWith('neat-sink-')))).toBe(true)
  })

  it('leaves all four unknown when a stub log cannot be read back', async () => {
    const r = await run(docker([[row(PAY, 'POST')], null]).exec)
    for (const c of Object.values(r)) expect(c).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable', detail: "the head stub's log could not be read" })
  })

  it('leaves all four unknown on the repo\'s side when the fixtures are malformed, and boots nothing', async () => {
    await fs.writeFile(path.join(base, '.neat', 'stubs.json'), '{')
    const d = docker([])
    for (const c of Object.values(await run(d.exec))) expect(c).toMatchObject({ status: 'unknown', reason: 'no-runtime-plan' })
    expect(d.calls).toEqual([])
  })

  it('builds no stub and no trust layer when nothing names an external host', async () => {
    for (const d of [base, head]) await fs.rm(path.join(d, '.neat', 'stubs.json'))
    const d = docker([])
    const r = await run(d.exec)
    expect(r['recon-connectors']).toMatchObject({ status: 'pass', coverage: { note: 'no external host known, so none was stubbed' } })
    expect(d.calls.some((c) => c.some((a) => a.includes('neat-stub') || a.includes('-trust')))).toBe(false)
  })

  it('leaves room beside the app for the stub and the sink (sandbox-qa.md section 1)', async () => {
    const d = docker([[], []], (args) => (args[0] === 'info' ? ok({ stdout: `${8192 * 1024 * 1024} 8\n` }) : null))
    expect((await run(d.exec))['recon-connectors'].status).toBe('pass')
    const memory = d.calls.filter((c) => c[0] === 'run' && c.includes('--detach')).map((c) => c[c.indexOf('--memory') + 1])
    expect(memory.filter((m) => m !== '256m')).toEqual(['3328m', '3328m'])
  })

  it('with app.start beside a compose file, reads the calls of the app and of the services as one side (neat#2548)', async () => {
    for (const d of [base, head]) {
      await fs.writeFile(path.join(d, 'docker-compose.yml'), 'services:\n  web:\n    build: .\n  mailer:\n    image: acme/mailer:1\n    expose: ["8025"]\n')
      await fs.mkdir(path.join(d, '.neat'), { recursive: true })
      await fs.writeFile(path.join(d, '.neat/qa.json'), JSON.stringify({ app: { start: 'node server.js' }, steps: [{ name: 'home', request: { path: '/' } }, { name: 'mail', service: 'mailer', request: { path: '/send' } }] }))
    }
    const c = (): GateContext => ({ ...ctx(), headGraph: graph({ declared: [PAY], services: ['shop', 'mailer', 'web'] }) })
    // One log for each boot, in order: base's app, base's services, head's app, head's services.
    const go = (logs: Array<StubLogRow[] | null>) => runReconOracles(c(), { exec: docker(logs).exec, sleep: async () => {} })
    const call = [row(PAY, 'POST', '172.20.0.9')]
    expect((await go([[], [], [], []]))['recon-connectors'].status).toBe('pass')
    expect((await go([[], [], [], call]))['recon-connectors']).toMatchObject({ status: 'fail', evidence: { newHosts: [{ host: PAY, services: [serviceId('mailer')] }] } })
    // The same call from the app, which declares it in head's graph.
    expect((await go([[], [], call, []]))['recon-connectors'].status).toBe('pass')
    // Base's app already called the host, so the services calling it on head isn't new.
    expect((await go([call, [], [], call]))['recon-connectors'].status).toBe('pass')
    for (const at of [0, 1, 2, 3]) {
      const logs = [0, 1, 2, 3].map((i) => (i === at ? null : []))
      expect((await go(logs))['recon-connectors']).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    }
  })

  it('on a compose topology, puts a new call to the service whose address made it', async () => {
    for (const d of [base, head]) {
      await fs.writeFile(path.join(d, 'docker-compose.yml'), 'services:\n  web:\n    build: .\n  mailer:\n    image: acme/mailer:1\n    expose: ["8025"]\n')
    }
    const c = (): GateContext => ({ ...ctx(), headGraph: graph({ declared: [PAY], services: ['shop', 'mailer', 'web'] }) })
    const go = (from: string) => runReconOracles(c(), { exec: docker([[], [row(PAY, 'POST', from)]]).exec, sleep: async () => {} })
    expect((await go('172.20.0.9'))['recon-connectors']).toMatchObject({ status: 'fail', evidence: { newHosts: [{ host: PAY, services: [serviceId('mailer')] }] } })
    expect((await go('172.20.0.77'))['recon-connectors']).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    const boot = docker([[], []])
    const r = await runReconOracles(c(), { exec: boot.exec, sleep: async () => {} })
    expect(r['recon-connectors'].coverage?.note).toContain('unattached, so its calls are missing from the run graph: mailer')
    // Every service trusts the run's CA, the pulled one included.
    const services = boot.calls.filter((a) => a[0] === 'run' && a.some((x) => /^neat-compose-[0-9a-f]+-\d-(web|mailer)$/.test(x)))
    expect(services).toHaveLength(4)
    expect(services.every((a) => a.some((x) => x.endsWith('-trust')))).toBe(true)
  })
})
