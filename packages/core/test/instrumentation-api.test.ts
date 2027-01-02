import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { resetGraph, getGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { OTEL_INIT_CJS } from '../src/installers/templates.js'
import { NodeType } from '@neat.is/types'

// #823 — GET /instrumentation backs the instrumentation honesty probe.
// The daemon serves the ROOT `/instrumentation` a read client (the hosted
// overlay) hits. It puts each service's wiring (#2663) together with
// listUninstrumented (registry coverage gaps) and answers
//   { engaged: boolean | null, diagnosis?: { reason, fixCommand?, detail }, services? }.
// Honesty rule: only a real, named gap yields engaged:false + a diagnosis; a
// wired-and-clean setup is engaged:true; an undeterminable one is engaged:null.
// What the real installer writes is covered in instrumentation-wiring.test.ts.

describe('GET /instrumentation (ObservedOverlay probe)', () => {
  let app: FastifyInstance | null = null
  let scan: string

  async function writePkg(deps: Record<string, string>): Promise<void> {
    await fs.writeFile(
      path.join(scan, 'package.json'),
      JSON.stringify({ name: 'probe-fixture', scripts: { start: 'node server.js' }, dependencies: deps }, null, 2),
    )
    await fs.writeFile(path.join(scan, 'server.js'), '')
  }

  async function writeHook(): Promise<void> {
    // What --source-edit generates: a file with a hook's name alone doesn't count.
    await fs.writeFile(path.join(scan, 'otel-init.cjs'), OTEL_INIT_CJS)
  }

  async function start(scanPath?: string): Promise<void> {
    resetGraph()
    app = await buildApi({ graph: getGraph(), scanPath })
  }

  beforeEach(async () => {
    scan = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-instr-')))
  })

  afterEach(async () => {
    if (app) await app.close()
    app = null
    await fs.rm(scan, { recursive: true, force: true }).catch(() => {})
  })

  it('reports engaged:false with a `neat init --apply` diagnosis when no OTel hook exists', async () => {
    await writePkg({ lodash: '^4.17.0' })
    await start(scan)
    const res = await app!.inject({ method: 'GET', url: '/instrumentation' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.engaged).toBe(false)
    expect(body.diagnosis.fixCommand).toBe('neat init --apply')
    expect(body.diagnosis.reason).toContain('probe-fixture')
    expect(typeof body.diagnosis.detail).toBe('string')
  })

  it('reports engaged:false with a neat_apply_extension diagnosis naming an uninstrumented library', async () => {
    await writeHook()
    // hono resolves to a `gap` registry entry — listUninstrumented keeps it.
    await writePkg({ hono: '^4.0.0' })
    await start(scan)
    const res = await app!.inject({ method: 'GET', url: '/instrumentation' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.engaged).toBe(false)
    expect(body.diagnosis.fixCommand).toBe('neat_apply_extension')
    expect(body.diagnosis.reason).toContain('hono')
    expect(body.diagnosis.detail).toContain('hono')
  })

  it('reports engaged:true with no diagnosis when the hook is wired and nothing is missing', async () => {
    await writeHook()
    // lodash isn't in the registry, so it never surfaces as a coverage gap.
    await writePkg({ lodash: '^4.17.0' })
    await start(scan)
    const res = await app!.inject({ method: 'GET', url: '/instrumentation' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ engaged: true, services: [{ service: 'probe-fixture', wired: true }] })
  })

  it('is dual-mounted: the same verdict under /projects/default/instrumentation', async () => {
    await writeHook()
    await writePkg({ lodash: '^4.17.0' })
    await start(scan)
    const res = await app!.inject({ method: 'GET', url: '/projects/default/instrumentation' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ engaged: true, services: [{ service: 'probe-fixture', wired: true }] })
  })

  it('reports engaged:null (neutral) when the project has no scan path', async () => {
    await start(undefined)
    const res = await app!.inject({ method: 'GET', url: '/instrumentation' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ engaged: null })
  })

  it('reports engaged:null (neutral) rather than erroring when package.json is unreadable', async () => {
    await fs.writeFile(path.join(scan, 'package.json'), '{ not json')
    await start(scan)
    const res = await app!.inject({ method: 'GET', url: '/instrumentation' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ engaged: null, services: [{ wired: null }] })
    expect(res.json().diagnosis).toBeUndefined()
  })
})

// #1972: a monorepo usually has no root package.json; its services' manifests sit
// in their own folders. The instrumentation routes read the services the graph
// already knows (ServiceNode.repoPath) instead of failing on the missing root.
describe('instrumentation routes on a monorepo with no root package.json (#1972)', () => {
  let app: FastifyInstance | null = null
  let scan: string

  async function service(name: string, deps: Record<string, string>): Promise<void> {
    await fs.mkdir(path.join(scan, name), { recursive: true })
    await fs.writeFile(path.join(scan, name, 'package.json'), JSON.stringify({ name, dependencies: deps }))
    getGraph().addNode(`service:${name}`, {
      id: `service:${name}`,
      type: NodeType.ServiceNode,
      name,
      language: 'javascript',
      repoPath: name,
    } as never)
  }

  beforeEach(async () => {
    scan = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-instr-mono-')))
    resetGraph()
  })

  afterEach(async () => {
    if (app) await app.close()
    app = null
    await fs.rm(scan, { recursive: true, force: true }).catch(() => {})
  })

  it('lists uninstrumented libraries per service', async () => {
    await service('service-a', { axios: '^1.6.0', lodash: '^4.17.0' })
    await service('service-b', { pg: '^8.11.3', '@prisma/client': '^5.0.0' })
    app = await buildApi({ graph: getGraph(), scanPath: scan })
    const res = await app.inject({ method: 'GET', url: '/extend/list-uninstrumented' })
    expect(res.statusCode).toBe(200)
    const libs = res.json().libraries as Array<{ library: string; service?: string }>
    expect(libs.map((l) => [l.library, l.service])).toEqual([['@prisma/client', 'service-b']])
  })

  it("describes the hook state and each service's OTel deps", async () => {
    await service('service-a', { '@opentelemetry/api': '^1.9.0' })
    await service('service-b', { pg: '^8.11.3' })
    await fs.writeFile(path.join(scan, 'service-a', 'otel-init.cjs'), '// hook\n')
    app = await buildApi({ graph: getGraph(), scanPath: scan })
    const res = await app.inject({ method: 'GET', url: '/extend/describe' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.hookFiles).toHaveLength(1)
    expect(body.installedDeps).toEqual({ '@opentelemetry/api': '^1.9.0' })
    expect(body.byService['service-a']).toEqual({ '@opentelemetry/api': '^1.9.0' })
    expect(body.byService['service-b']).toEqual({})
  })

  it('answers 404 naming where it looked when no package.json exists anywhere, never a 500', async () => {
    app = await buildApi({ graph: getGraph(), scanPath: scan })
    for (const url of ['/extend/describe', '/extend/list-uninstrumented']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode, url).toBe(404)
      expect(res.json().error, url).toContain('package.json')
    }
  })
})
