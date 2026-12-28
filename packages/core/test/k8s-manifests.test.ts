import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EdgeType, type GraphEdge, type ServiceNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { readK8sManifests } from '../src/extract/k8s-manifests.js'
import { makeGraph } from '../src/graph.js'
import { runExtractPhases } from '../src/watch.js'

// The alias and infra phases share one parse of every YAML file.

const parsed: string[] = []
vi.mock('../src/safe-parse.js', async (original) => {
  const real = await original<typeof import('../src/safe-parse.js')>()
  return {
    ...real,
    parseAllYamlDocuments: (text: string, opts?: never) => {
      parsed.push(text)
      return real.parseAllYamlDocuments(text, opts)
    },
  }
})

const MANIFEST = `apiVersion: v1
kind: Service
metadata: { name: pay, namespace: prod }
spec: { selector: { app: api } }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: api, labels: { app: api } }
spec:
  replicas: 3
  template:
    spec:
      containers:
        - name: api
          image: registry.example/api:1.2.3
          env: [{ name: UNUSED, value: x }]
---
kind: ConfigMap
metadata: { name: settings }
data: { big: text }
---
just a string
`

let root: string
beforeEach(async () => {
  parsed.length = 0
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-k8s-'))
  await write('api/package.json', JSON.stringify({ name: 'api', version: '1.0.0' }))
  await write('k8s/api.yaml', MANIFEST)
})
afterEach(() => fs.rm(root, { recursive: true, force: true }))

async function write(rel: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), text)
}

describe('Kubernetes manifests', () => {
  it('are parsed once for the aliases and the infra nodes of a pass', async () => {
    const graph = makeGraph()
    await extractFromDirectory(graph, root, { announce: false })
    expect(parsed.filter((text) => text === MANIFEST)).toHaveLength(1)

    const api = graph.getNodeAttributes('service:api') as ServiceNode
    expect(api.aliases).toEqual(expect.arrayContaining(['pay', 'pay.prod.svc.cluster.local', 'api.default']))
    expect(api).toMatchObject({ declaredImage: 'registry.example/api:1.2.3', declaredReplicas: 3 })
    expect(graph.getNodeAttributes('infra:k8s-service:pay')).toMatchObject({ namespace: 'prod' })
    const runsOn = graph
      .outboundEdges('service:api')
      .map((id) => graph.getEdgeAttributes(id) as GraphEdge)
      .find((e) => e.type === EdgeType.RUNS_ON && e.target === 'infra:k8s-deployment:api')
    expect(runsOn?.evidence).toMatchObject({ file: 'k8s/api.yaml', line: 15 })
  })

  it('keep only the fields the two phases use', async () => {
    const other = await fs.mkdtemp(path.join(root, 'other-'))
    await fs.writeFile(path.join(other, 'a.yaml'), MANIFEST)
    await fs.writeFile(path.join(other, 'values.yaml'), 'image: x\n')
    expect(await readK8sManifests(other)).toEqual([
      {
        file: path.join(other, 'a.yaml'),
        resources: [
          { kind: 'Service', name: 'pay', namespace: 'prod', selectorApp: 'api' },
          { kind: 'Deployment', name: 'api', labelApp: 'api', image: 'registry.example/api:1.2.3', replicas: 3 },
        ],
      },
    ])
  })

  it('name a pnpm lockfile too deep to read that no service uses, in a full and a security pass', async () => {
    // Beside an npm lockfile, in a folder with no package, and beside a Python service.
    const places = ['api/pnpm-lock.yaml', 'docs/pnpm-lock.yaml', 'py/pnpm-lock.yaml']
    await write('api/package-lock.json', '{"lockfileVersion":3,"packages":{}}')
    await write('py/pyproject.toml', '[project]\nname = "py"\nversion = "1.0.0"\n')
    for (const file of places) await write(file, `a: ${'['.repeat(101)}${']'.repeat(101)}\n`)
    for (const scope of ['full', 'security'] as const) {
      const read = await extractFromDirectory(makeGraph(), root, { announce: false, scope })
      expect(read.refusedFiles).toEqual(places)
    }
  })

  it('are parsed once for a watch pass that runs both phases', async () => {
    await runExtractPhases(makeGraph(), root, new Set(['services', 'aliases', 'infra']))
    expect(parsed.filter((text) => text === MANIFEST)).toHaveLength(1)
  })
})
