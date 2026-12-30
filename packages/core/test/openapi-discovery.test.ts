import { describe, it, expect, afterEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { NodeType, type Policy } from '@neat.is/types'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { discoverOpenApiSpecs } from '../src/extract/openapi.js'
import { drainExtractionErrors } from '../src/extract/errors.js'
import { isSpecFileName, mayBeSpecFile, readDiscoveredSpec, sniffSpecText, SPEC_PREFIX_BYTES, MAX_SPEC_BYTES } from '../src/openapi.js'
import {
  discoveredSpecSets,
  discoveredSpecsUnder,
  discoveredSpecsVersion,
  refreshDiscoveredSpec,
  setDiscoveredSpecs,
} from '../src/spec-sources.js'
import { startPolicyTriggers } from '../src/policy-triggers.js'
import { saveGraphToDisk } from '../src/persist.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.resolve(__dirname, 'fixtures', 'openapi-discovery')

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function tmpdir(prefix = 'neat-openapi-discovery-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function write(root: string, rel: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), text)
}

async function until(check: () => Promise<boolean> | boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 25))
  }
}

const spec30 = (paths: string): string => `openapi: 3.0.3\ninfo:\n  title: t\n  version: '1'\npaths:\n${paths}`

describe('sniffSpecText: a top-level openapi or swagger key decides', () => {
  it('reads OpenAPI 3.0 and 3.1, in YAML and JSON', () => {
    expect(sniffSpecText('openapi: 3.0.3\ninfo: {}\n', true)).toEqual({ kind: 'spec' })
    expect(sniffSpecText('# comment\n---\nopenapi: "3.1.0" # trailing\n', true)).toEqual({ kind: 'spec' })
    expect(sniffSpecText("openapi: '3.1'\n", true)).toEqual({ kind: 'spec' })
    expect(sniffSpecText('{"info": {"openapi": "x"}, "openapi": "3.1.0"}', true)).toEqual({ kind: 'spec' })
    expect(sniffSpecText('\uFEFF  {\n  "openapi" : "3.0.0"\n}', true)).toEqual({ kind: 'spec' })
  })

  it('reports swagger with its version, in YAML and JSON', () => {
    expect(sniffSpecText('swagger: "2.0"\ninfo: {}\n', true)).toEqual({ kind: 'swagger', version: '2.0' })
    expect(sniffSpecText('{"swagger": "2.0", "info": {}}', true)).toEqual({ kind: 'swagger', version: '2.0' })
    // A springfox settings block in a Spring application.yml is not a swagger document.
    expect(sniffSpecText('spring:\n  name: x\nswagger:\n  controllerPackage: order.controller\n', true)).toEqual({ kind: 'none' })
    expect(sniffSpecText('{"swagger": {"enabled": true}}', true)).toEqual({ kind: 'none' })
  })

  it('leaves other versions, nested keys and other documents alone', () => {
    expect(sniffSpecText('openapi: 3.2.0\n', true)).toEqual({ kind: 'none' })
    expect(sniffSpecText('openapi: 2.0\n', true)).toEqual({ kind: 'none' })
    expect(sniffSpecText('info:\n  openapi: 3.0.0\n', true)).toEqual({ kind: 'none' })
    expect(sniffSpecText('{"info": {"openapi": "3.0.0"}}', true)).toEqual({ kind: 'none' })
    expect(sniffSpecText('openapi_docs: true\nserver:\n  port: 1\n', true)).toEqual({ kind: 'none' })
    expect(sniffSpecText('- openapi: 3.0.0\n', true)).toEqual({ kind: 'none' })
    expect(sniffSpecText('[{"openapi": "3.0.0"}]', true)).toEqual({ kind: 'none' })
  })

  it('a prefix that ends inside a likely spec is undecided; one that ends inside anything else is not a spec', () => {
    // Sorted keys put `components` first and the `openapi` key past the prefix.
    expect(sniffSpecText('{"components": {"schemas": {"A": {"type": "obj', false)).toEqual({ kind: 'undecided' })
    expect(sniffSpecText('components:\n  schemas:\n    A:\n      type: obj', false)).toEqual({ kind: 'undecided' })
    expect(sniffSpecText('{"data": [1, 2, 3, 4', false)).toEqual({ kind: 'none' })
    expect(sniffSpecText('server:\n  port: 8080\n  host: loc', false)).toEqual({ kind: 'none' })
    // A whole file with no openapi key is not a spec, whatever its keys.
    expect(sniffSpecText('{"components": {}}', true)).toEqual({ kind: 'none' })
  })

  it('names: openapi.* by name; manifests, lockfiles and tool configs never', () => {
    expect(isSpecFileName('openapi.yaml')).toBe(true)
    expect(isSpecFileName('OpenAPI.JSON')).toBe(true)
    expect(isSpecFileName('openapi.yml')).toBe(true)
    expect(isSpecFileName('openapi-v2.yaml')).toBe(false)
    expect(mayBeSpecFile('api.yaml')).toBe(true)
    expect(mayBeSpecFile('spec.json')).toBe(true)
    for (const f of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'tsconfig.build.json', 'composer.json', 'ormconfig.yml', 'index.ts']) {
      expect(mayBeSpecFile(f), f).toBe(false)
    }
  })
})

describe('extraction discovers OpenAPI specs (ADR-297 decision 1)', () => {
  it('finds the 3.0 and 3.1 specs, reports the swagger file, and leaves the rest', async () => {
    const graph = makeGraph()
    drainExtractionErrors()
    const result = await extractFromDirectory(graph, FIXTURE, { announce: false })
    const set = discoveredSpecsUnder(graph, FIXTURE)
    expect(set.map((d) => d.file)).toEqual(['legacy/swagger.json', 'orders/openapi.yaml', 'specs/billing.yaml'])

    const orders = set.find((d) => d.file === 'orders/openapi.yaml')!
    expect(orders.service).toBe('orders-api')
    expect(orders.errors).toEqual([])
    expect(orders.spec!.operations.map((o) => `${o.method} ${o.template} ${o.operationId}`)).toEqual([
      'GET /orders listOrders',
      'GET /orders/{id} getOrder',
    ])

    // 3.1, owned by no service, its server path on every operation. The two bad
    // refs are errors and their parts are skipped.
    const billing = set.find((d) => d.file === 'specs/billing.yaml')!
    expect(billing.service).toBeUndefined()
    expect(billing.spec!.operations.map((o) => `${o.method} ${o.template}`)).toEqual(['GET /v2/invoices'])
    expect(billing.errors.map((e) => e.message)).toEqual([
      'specs/billing.yaml: remote $ref "https://example.com/shared/paths.yaml#/invoice" is not read; only local and relative-file refs resolve (path /invoices/{id} skipped)',
      'specs/billing.yaml: $ref "../../outside.yaml#/refunds" resolves outside the scan root (path /refunds skipped)',
    ])

    const swagger = set.find((d) => d.file === 'legacy/swagger.json')!
    expect(swagger.spec).toBeNull()
    expect(swagger.errors.map((e) => e.message)).toEqual([
      'legacy/swagger.json: swagger 2.0 is not read; only OpenAPI 3.0 and 3.1 are read',
    ])

    // Each is an extraction error through the extractor's own sink (ADR-065), naming the file.
    const openapiErrors = result.errorEntries.filter((e) => e.producer === 'openapi')
    expect(openapiErrors.map((e) => [path.relative(FIXTURE, e.file), e.error])).toEqual([
      ['legacy/swagger.json', 'legacy/swagger.json: swagger 2.0 is not read; only OpenAPI 3.0 and 3.1 are read'],
      ['specs/billing.yaml', billing.errors[0]!.message],
      ['specs/billing.yaml', billing.errors[1]!.message],
    ])
  })

  it('puts nothing from a spec into the graph or the snapshot', async () => {
    const graph = makeGraph()
    await extractFromDirectory(graph, FIXTURE, { announce: false })
    expect(discoveredSpecsUnder(graph, FIXTURE).length).toBe(3)

    // Discovery alone adds no node and no edge.
    const before = { order: graph.order, size: graph.size }
    await discoverOpenApiSpecs(graph, [], FIXTURE)
    expect({ order: graph.order, size: graph.size }).toEqual(before)

    // No operation, operationId, response or spec-only path anywhere in the snapshot.
    const out = path.join(await tmpdir(), 'graph.json')
    await saveGraphToDisk(graph, out)
    const snapshot = await fs.readFile(out, 'utf8')
    for (const needle of ['listOrders', 'getOrder', 'listInvoices', 'legacyGet', '/orders/{id}', '/v2/invoices', 'no such order', 'operationId']) {
      expect(snapshot, needle).not.toContain(needle)
    }
    // Nor any node a spec could have minted: the routes are the code's.
    const routes: string[] = []
    graph.forEachNode((id, attrs) => {
      if ((attrs as { type: string }).type === NodeType.RouteNode) routes.push(id)
    })
    expect(routes.sort()).toEqual(['route:orders-api:GET /internal/health', 'route:orders-api:GET /orders'])
  })

  it('skips node_modules, vendored and gitignored trees, test material, lockfiles and compose files', async () => {
    const root = await tmpdir()
    const spec = spec30('  /x:\n    get:\n      responses:\n        "200":\n          description: ok\n')
    await write(root, 'package.json', JSON.stringify({ name: 'svc', version: '1.0.0', main: 'index.js' }))
    await write(root, 'index.js', 'module.exports = 1\n')
    await write(root, 'api/openapi.yaml', spec)
    await write(root, 'node_modules/some-pkg/openapi.yaml', spec)
    await write(root, 'vendor/lib/openapi.json', JSON.stringify({ openapi: '3.0.0', paths: {} }))
    await write(root, '.gitignore', 'generated/\n')
    await write(root, 'generated/openapi.yaml', spec)
    await write(root, 'fixtures/api.yaml', spec)
    await write(root, 'src/__tests__/openapi.yaml', spec)
    await write(root, 'pnpm-lock.yaml', spec)
    await write(root, 'compose.yaml', spec)
    const graph = makeGraph()
    await extractFromDirectory(graph, root, { announce: false })
    expect(discoveredSpecsUnder(graph, root).map((d) => d.file)).toEqual(['api/openapi.yaml'])
  })

  it('reads a candidate past its prefix only when the prefix looks like a spec', async () => {
    const root = await tmpdir()
    const filler = (n: number): Record<string, unknown> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`S${i}`, { type: 'object', description: 'x'.repeat(40) }]))
    // A spec with sorted keys: `components` fills the prefix, `openapi` comes after it.
    const sorted = JSON.stringify({ components: { schemas: filler(400) }, info: { title: 't', version: '1' }, openapi: '3.1.0', paths: { '/sorted': { get: { responses: { '200': { description: 'ok' } } } } } })
    // A large data file that is not a spec.
    const data = JSON.stringify({ rows: Array.from({ length: 2000 }, (_, i) => ({ i, openapi: '3.0.0' })) })
    expect(sorted.length).toBeGreaterThan(SPEC_PREFIX_BYTES)
    expect(data.length).toBeGreaterThan(SPEC_PREFIX_BYTES)
    await write(root, 'api/sorted.json', sorted)
    await write(root, 'data/rows.json', data)

    const readFile = vi.spyOn(fs, 'readFile')
    const graph = makeGraph()
    await discoverOpenApiSpecs(graph, [], root)
    const fullReads = readFile.mock.calls.map((c) => path.relative(root, String(c[0])))
    expect(discoveredSpecsUnder(graph, root).map((d) => `${d.file} ${d.spec?.operations.map((o) => o.template).join(',')}`)).toEqual([
      'api/sorted.json /sorted',
    ])
    expect(fullReads).not.toContain(path.join('data', 'rows.json'))
    expect(fullReads).toContain(path.join('api', 'sorted.json'))
  })

  it('a spec over the size limit is an error naming the limit, and is never read', async () => {
    const root = await tmpdir()
    const big = path.join(root, 'openapi.json')
    await fs.writeFile(big, '')
    // Sparse, so the test writes nothing to disk.
    await fs.truncate(big, MAX_SPEC_BYTES + 1)
    const readFile = vi.spyOn(fs, 'readFile')
    const read = await readDiscoveredSpec(root, 'openapi.json')
    expect(read?.spec).toBeNull()
    expect(read?.errors[0]?.message).toBe(`openapi.json: ${MAX_SPEC_BYTES + 1} bytes is over the ${MAX_SPEC_BYTES}-byte limit for an OpenAPI file; not read`)
    expect(readFile).not.toHaveBeenCalled()
  })

  it('a file named openapi.* that is not 3.0 or 3.1 is an error; any other name is silently not a spec', async () => {
    const root = await tmpdir()
    await write(root, 'openapi.yaml', 'openapi: 3.2.0\ninfo: {}\npaths: {}\n')
    await write(root, 'other.yaml', 'openapi: 3.2.0\ninfo: {}\npaths: {}\n')
    const graph = makeGraph()
    drainExtractionErrors()
    await discoverOpenApiSpecs(graph, [], root)
    const set = discoveredSpecsUnder(graph, root)
    expect(set.map((d) => [d.file, d.errors.map((e) => e.message)])).toEqual([
      ['openapi.yaml', ['openapi.yaml: openapi 3.2.0 is not read; only OpenAPI 3.0 and 3.1 are read']],
    ])
    expect(drainExtractionErrors().map((e) => e.producer)).toEqual(['openapi'])
  })

  it('each pass replaces its own source set and leaves other sources alone; a security pass touches none', async () => {
    const a = await tmpdir()
    const b = await tmpdir()
    const spec = spec30('  /a:\n    get:\n      responses:\n        "200":\n          description: ok\n')
    await write(a, 'openapi.yaml', spec)
    await write(b, 'api.yaml', spec)
    const graph = makeGraph()
    await discoverOpenApiSpecs(graph, [], a, { source: 'org/a' })
    await discoverOpenApiSpecs(graph, [], b, { source: 'org/b' })
    expect(discoveredSpecSets(graph).map((s) => [s.source, s.specs.map((d) => d.file)])).toEqual([
      ['org/a', ['openapi.yaml']],
      ['org/b', ['api.yaml']],
    ])
    await fs.rm(path.join(a, 'openapi.yaml'))
    await discoverOpenApiSpecs(graph, [], a, { source: 'org/a' })
    expect(discoveredSpecSets(graph).map((s) => [s.source, s.specs.map((d) => d.file)])).toEqual([
      ['org/a', []],
      ['org/b', ['api.yaml']],
    ])
    const version = discoveredSpecsVersion(graph)
    await write(a, 'openapi.yaml', spec)
    await extractFromDirectory(graph, a, { source: 'org/a', scope: 'security', announce: false })
    expect(discoveredSpecsVersion(graph)).toBe(version)
    expect(discoveredSpecSets(graph).find((s) => s.source === 'org/a')!.specs).toEqual([])
  })

  it('refreshing an entry re-reads it, and drops it once the file is gone or is no longer a spec', async () => {
    const root = await tmpdir()
    await write(root, 'api.yaml', spec30('  /one:\n    get:\n      responses:\n        "200":\n          description: ok\n'))
    await write(root, 'gone.yaml', spec30('  /gone:\n    get:\n      responses:\n        "200":\n          description: ok\n'))
    const graph = makeGraph()
    await discoverOpenApiSpecs(graph, [], root)
    await write(root, 'api.yaml', spec30('  /two:\n    get:\n      responses:\n        "200":\n          description: ok\n'))
    expect(await refreshDiscoveredSpec(graph, root, 'api.yaml')).toBe(true)
    expect(discoveredSpecsUnder(graph, root).find((d) => d.file === 'api.yaml')!.spec!.operations.map((o) => o.template)).toEqual(['/two'])
    await fs.rm(path.join(root, 'gone.yaml'))
    await refreshDiscoveredSpec(graph, root, 'gone.yaml')
    await write(root, 'api.yaml', 'server:\n  port: 1\n')
    await refreshDiscoveredSpec(graph, root, 'api.yaml')
    expect(discoveredSpecsUnder(graph, root)).toEqual([])
    expect(await refreshDiscoveredSpec(graph, root, 'never.yaml')).toBe(false)
  })
})

describe('the policy loop and discovered specs (ADR-297 decisions 1 and 6)', () => {
  const ordersSpecPolicy: Policy = {
    id: 'orders-spec',
    name: 'orders-api implements its spec',
    severity: 'error',
    rule: { type: 'openapi', spec: 'orders/openapi.yaml' },
  }
  const ownerPolicy: Policy = {
    id: 'service-owner',
    name: 'services must declare an owner',
    severity: 'warning',
    rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' },
  }

  async function project(policies: Policy[]): Promise<{ root: string; graph: NeatGraph; violationsPath: string }> {
    const root = await tmpdir('neat-openapi-policy-')
    await fs.cp(FIXTURE, root, { recursive: true })
    await fs.writeFile(path.join(root, 'policy.json'), JSON.stringify({ version: 1, policies }))
    const graph = makeGraph()
    await extractFromDirectory(graph, root, { announce: false })
    return { root, graph, violationsPath: path.join(root, 'neat-out', 'policy-violations.ndjson') }
  }

  async function ids(file: string): Promise<string[]> {
    const raw = await fs.readFile(file, 'utf8').catch(() => '')
    return raw.trim() === '' ? [] : raw.trim().split('\n').map((l) => (JSON.parse(l) as { id: string }).id).sort()
  }

  it('a discovered spec no rule names raises nothing; naming it opts it in', async () => {
    const { root, graph, violationsPath } = await project([ownerPolicy])
    expect(discoveredSpecsUnder(graph, root).some((d) => d.file === 'orders/openapi.yaml' && d.spec)).toBe(true)
    const loop = await startPolicyTriggers({ project: 'p', graph, policyPath: path.join(root, 'policy.json'), violationsPath, pollMs: 0 })
    cleanups.push(() => loop.stop())
    expect((await ids(violationsPath)).filter((id) => id.startsWith('orders-spec'))).toEqual([])
    expect(await ids(violationsPath)).toEqual(['service-owner:service:orders-api'])

    await fs.writeFile(path.join(root, 'policy.json'), JSON.stringify({ version: 1, policies: [ownerPolicy, ordersSpecPolicy] }))
    await loop.reload()
    expect((await ids(violationsPath)).filter((id) => id.startsWith('orders-spec'))).toEqual([
      'orders-spec:undeclared:orders-api:GET /internal/health',
      'orders-spec:unimplemented:orders-api:GET /orders/:param',
    ])
  })

  it('watches every discovered spec: an edit re-reads it without re-evaluating, and a removed file drops out', async () => {
    const { root, graph, violationsPath } = await project([ownerPolicy])
    const errors: Error[] = []
    const loop = await startPolicyTriggers({ project: 'p', graph, policyPath: path.join(root, 'policy.json'), violationsPath, pollMs: 30, onError: (e) => errors.push(e) })
    cleanups.push(() => loop.stop())
    const before = await ids(violationsPath)
    const ordersOps = (): string[] => discoveredSpecsUnder(graph, root).find((d) => d.file === 'orders/openapi.yaml')?.spec?.operations.map((o) => o.template) ?? []
    expect(ordersOps()).toEqual(['/orders', '/orders/{id}'])

    await new Promise((r) => setTimeout(r, 50))
    await write(root, 'orders/openapi.yaml', spec30('  /orders:\n    get:\n      responses:\n        "200":\n          description: ok\n'))
    await until(() => ordersOps().join() === '/orders')
    await loop.flush()
    expect(await ids(violationsPath)).toEqual(before)

    await fs.rm(path.join(root, 'specs', 'billing.yaml'))
    await until(() => !discoveredSpecsUnder(graph, root).some((d) => d.file === 'specs/billing.yaml'))
    expect(errors).toEqual([])
  })

  it('starts watching a spec a later extraction pass discovers', async () => {
    const { root, graph, violationsPath } = await project([ownerPolicy])
    const loop = await startPolicyTriggers({ project: 'p', graph, policyPath: path.join(root, 'policy.json'), violationsPath, pollMs: 30 })
    cleanups.push(() => loop.stop())
    await write(root, 'specs/late.yaml', spec30('  /late:\n    get:\n      responses:\n        "200":\n          description: ok\n'))
    await discoverOpenApiSpecs(graph, [], root)
    await loop.trigger()
    const lateOps = (): string[] => discoveredSpecsUnder(graph, root).find((d) => d.file === 'specs/late.yaml')?.spec?.operations.map((o) => o.template) ?? []
    expect(lateOps()).toEqual(['/late'])
    await new Promise((r) => setTimeout(r, 50))
    await write(root, 'specs/late.yaml', spec30('  /later:\n    get:\n      responses:\n        "200":\n          description: ok\n'))
    await until(() => lateOps().join() === '/later')
  })

  it('does not watch specs discovered under another root', async () => {
    const { root, graph, violationsPath } = await project([ownerPolicy])
    const elsewhere = await tmpdir()
    await write(elsewhere, 'openapi.yaml', spec30('  /clone:\n    get:\n      responses:\n        "200":\n          description: ok\n'))
    await discoverOpenApiSpecs(graph, [], elsewhere, { source: 'org/clone' })
    // Each root reads only its own specs.
    expect(discoveredSpecsUnder(graph, elsewhere).map((d) => d.file)).toEqual(['openapi.yaml'])
    expect(discoveredSpecsUnder(graph, root).map((d) => d.file)).not.toContain('openapi.yaml')
    const loop = await startPolicyTriggers({ project: 'p', graph, policyPath: path.join(root, 'policy.json'), violationsPath, pollMs: 30 })
    cleanups.push(() => loop.stop())
    const cloneOps = (): string[] => discoveredSpecSets(graph).find((s) => s.source === 'org/clone')!.specs[0]!.spec!.operations.map((o) => o.template)
    await new Promise((r) => setTimeout(r, 50))
    await write(elsewhere, 'openapi.yaml', spec30('  /changed:\n    get:\n      responses:\n        "200":\n          description: ok\n'))
    await new Promise((r) => setTimeout(r, 300))
    expect(cloneOps()).toEqual(['/clone'])
  })
})

describe('the discovered set is the store the daemon, watch and REST share', () => {
  it("is keyed on the graph, so one graph never sees another graph's specs", () => {
    const one = makeGraph()
    const two = makeGraph()
    setDiscoveredSpecs(one, { root: '/r', specs: [{ file: 'a.yaml', spec: null, errors: [] }] })
    expect(discoveredSpecSets(two)).toEqual([])
    expect(discoveredSpecsUnder(one, '/r').map((d) => d.file)).toEqual(['a.yaml'])
  })
})

describe('neat watch: policy.json and spec edits reload policies without a needless re-extract', () => {
  it('policy.json runs no extractor; a spec edit runs only discovery; both reload the policies', async () => {
    const { startWatch } = await import('../src/watch.js')
    const advisoriesBefore = process.env.NEAT_ADVISORIES
    process.env.NEAT_ADVISORIES = 'off'
    cleanups.push(() => {
      if (advisoriesBefore === undefined) delete process.env.NEAT_ADVISORIES
      else process.env.NEAT_ADVISORIES = advisoriesBefore
    })
    const root = await tmpdir('neat-openapi-watch-')
    await fs.cp(FIXTURE, root, { recursive: true })
    const owner: Policy = { id: 'service-owner', name: 'owner', severity: 'warning', rule: { type: 'ownership', nodeType: NodeType.ServiceNode, field: 'owner' } }
    await fs.writeFile(path.join(root, 'policy.json'), JSON.stringify({ version: 1, policies: [owner] }))
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    })
    const graph = makeGraph()
    const handle = await startWatch(graph, {
      scanPath: root,
      outPath: path.join(root, 'neat-out', 'graph.json'),
      errorsPath: path.join(root, 'neat-out', 'errors.ndjson'),
      staleEventsPath: path.join(root, 'neat-out', 'stale.ndjson'),
      host: '127.0.0.1',
      port: 0,
      otelPort: 0,
      debounceMs: 50,
    })
    cleanups.push(handle.stop)
    const violationsPath = path.join(root, 'neat-out', 'policy-violations.ndjson')
    const ids = async (): Promise<string[]> => {
      const raw = await fs.readFile(violationsPath, 'utf8').catch(() => '')
      return raw.trim() === '' ? [] : raw.trim().split('\n').map((l) => (JSON.parse(l) as { id: string }).id).sort()
    }
    expect(discoveredSpecsUnder(graph, root).map((d) => d.file)).toEqual(['legacy/swagger.json', 'orders/openapi.yaml', 'specs/billing.yaml'])
    // Let chokidar settle on the copied tree before editing it: wait for the log to go quiet.
    const quiet = async (): Promise<void> => {
      let seen = -1
      let since = Date.now()
      await until(() => {
        if (logs.length !== seen) {
          seen = logs.length
          since = Date.now()
        }
        return Date.now() - since > 800
      }, 15_000)
    }
    await new Promise((r) => setTimeout(r, 300))
    await quiet()

    // Naming the discovered spec in policy.json: the policies reload, no phase re-runs.
    logs.length = 0
    await fs.writeFile(
      path.join(root, 'policy.json'),
      JSON.stringify({ version: 1, policies: [owner, { id: 'orders-spec', name: 'orders spec', severity: 'error', rule: { type: 'openapi', spec: 'orders/openapi.yaml' } }] }),
    )
    await until(async () => (await ids()).some((id) => id.startsWith('orders-spec:')), 20_000)
    await until(() => logs.some((l) => l.includes('[watch] policy.json changed: policies reloaded')), 20_000)
    expect(logs.filter((l) => l.includes('[watch] re-extract'))).toEqual([])

    // Editing that spec: discovery runs beside the phases that already read a YAML
    // file (databases, configs), never a full re-extract, and the edit takes effect.
    await quiet()
    logs.length = 0
    await write(root, 'orders/openapi.yaml', spec30('  /orders:\n    get:\n      responses:\n        "200":\n          description: ok\n  /internal/health:\n    get:\n      responses:\n        "200":\n          description: ok\n  /orders/{id}/cancel:\n    post:\n      responses:\n        "200":\n          description: ok\n'))
    await until(async () => (await ids()).includes('orders-spec:unimplemented:orders-api:POST /orders/:param/cancel'), 20_000)
    // The policy loop watches the named spec itself (#2228), so the new violation can land
    // before the re-extract pass finishes and logs. Wait for that pass's log, not a delay.
    await until(() => logs.some((l) => l.includes('[watch] re-extract')), 20_000)
    const passes = logs.filter((l) => l.includes('[watch] re-extract'))
    expect(passes.length).toBeGreaterThan(0)
    for (const p of passes) expect(p).toMatch(/phases=(?=\S*openapi)(?:databases|configs|openapi)(?:,(?:databases|configs|openapi))* /)
  }, 90_000)
})
