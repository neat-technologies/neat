import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  EdgeType,
  dependencyId,
  isDependencyNodeId,
  serviceId,
  workflowId,
  type GraphEdge,
  type ServiceNode,
  type WorkflowNode,
} from '@neat.is/types'
import { getGraph, resetGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { composePins, composeUnpinned, dockerfilePins, dockerfileUnpinned, unpinnedReason } from '../src/extract/n8n/versions.js'
import { retireEdgesByFile } from '../src/extract/retire.js'
import { classifyChange, runExtractPhases } from '../src/watch.js'

// The versions n8n and its community packages run at (ADR-293 decision 10,
// dependency-inventory.md §3 "n8n versions"). Every fixture is written for this test.

let dir: string

beforeEach(async () => {
  resetGraph()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-versions-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function write(files: Record<string, unknown>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel)
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  }
}

const flow = (...types: string[]) => ({
  id: 'wf1',
  name: 'Flow',
  nodes: ['n8n-nodes-base.manualTrigger', ...types].map((type, i) => ({ name: `Step ${i}`, type, typeVersion: 1, parameters: {} })),
  connections: {},
})
const pkg = (name: string, dependencies: Record<string, string> = {}) => ({ name, version: '1.0.0', dependencies })
const lockOf = (packages: Record<string, unknown>) => ({ lockfileVersion: 3, packages: { '': {}, ...packages } })

const extract = (scope?: 'security') => extractFromDirectory(getGraph(), dir, { announce: false, ...(scope ? { scope } : {}) })
const root = () => serviceId(path.basename(dir))

/** A service's dependencies as `name@version` to where the version is written. */
function deps(service: string): Record<string, string> {
  const graph = getGraph()
  const out: Record<string, string> = {}
  if (!graph.hasNode(service)) return out
  for (const id of graph.outboundEdges(service)) {
    const e = graph.getEdgeAttributes(id) as GraphEdge
    if (e.type !== EdgeType.DEPENDS_ON || !isDependencyNodeId(e.target)) continue
    const line = e.evidence?.line
    out[e.target.slice('dep:npm:'.length)] = `${e.evidence?.file}${line !== undefined ? `:${line}` : ''}`
  }
  return out
}

describe('n8n image tags', () => {
  const from = (image: string) => dockerfilePins(`FROM ${image}\n`).map((p) => p.version)

  it.each([
    ['n8nio/n8n:1.100.2', '1.100.2'],
    ['docker.n8n.io/n8nio/n8n:1.100.2', '1.100.2'],
    ['docker.io/n8nio/n8n:1.100.2', '1.100.2'],
    [`n8nio/n8n:1.100.2@sha256:${'a'.repeat(64)}`, '1.100.2'],
    ['--platform=linux/amd64 n8nio/n8n:1.100.2 AS app', '1.100.2'],
  ])('reads %s as a pin', (image, version) => {
    expect(from(image)).toEqual([version])
  })

  it.each([
    'n8nio/n8n',
    'n8nio/n8n:latest',
    'n8nio/n8n:1',
    'n8nio/n8n:1.100',
    'n8nio/n8n:1.100.2-debian',
    'n8nio/n8n:${N8N_VERSION}',
    'n8nio/n8n:${N8N_VERSION:-1.100.2}',
    `n8nio/n8n@sha256:${'a'.repeat(64)}`,
    'n8nio/runners:1.100.2',
    'someone/n8n:1.100.2',
    'registry.example.com/n8nio/n8n:1.100.2',
  ])('reads no version from %s', (image) => {
    expect(from(image)).toEqual([])
    expect(composePins(`services:\n  n8n:\n    image: "${image}"\n`)).toEqual([])
  })

  it('reads every FROM of a Dockerfile with its line, and no comment', () => {
    const text = '# FROM n8nio/n8n:1.0.0\nARG X=1\nFROM node:20 AS build\n\nfrom n8nio/n8n:1.100.2\n'
    expect(dockerfilePins(text)).toEqual([{ name: 'n8n', version: '1.100.2', line: 5 }])
  })

  it('reads a compose image, merged ones included, on the line that names it', () => {
    const text = [
      'x-shared: &shared',
      '  # image: n8nio/n8n:1.100.2',
      '  image: docker.n8n.io/n8nio/n8n:1.100.2',
      'services:',
      '  other:',
      '    image: n8nio/n8n:1.100.20',
      '  main:',
      '    <<: *shared',
      '  worker:',
      '    <<: *shared',
      '  plain:',
      '    image: n8nio/n8n:1.100.2',
    ].join('\n')
    expect(composePins(text)).toEqual([
      { name: 'n8n', version: '1.100.20', line: 6 },
      { name: 'n8n', version: '1.100.2', line: 3 },
      { name: 'n8n', version: '1.100.2', line: 12 },
    ])
  })
})

describe('community packages a Dockerfile installs', () => {
  it('reads exact versions from npm install lines, on their own lines', () => {
    const text = [
      'FROM n8nio/n8n:latest',
      'RUN cd /home/node/.n8n/nodes && \\',
      '    # pinned on purpose',
      '    npm install --omit=dev \\',
      '      n8n-nodes-alpha@1.2.3 \\',
      '      "@acme/n8n-nodes-beta@2.0.0-rc.1"',
      'RUN ["npm", "i", "n8n-nodes-gamma@3.0.0"]',
    ].join('\n')
    expect(dockerfilePins(text)).toEqual([
      { name: 'n8n-nodes-alpha', version: '1.2.3', line: 5 },
      { name: '@acme/n8n-nodes-beta', version: '2.0.0-rc.1', line: 6 },
      { name: 'n8n-nodes-gamma', version: '3.0.0', line: 7 },
    ])
  })

  it.each([
    'RUN npm i n8n-nodes-alpha',
    'RUN npm i n8n-nodes-alpha@latest',
    'RUN npm i n8n-nodes-alpha@^1.2.3',
    'RUN npm uninstall n8n-nodes-alpha@1.2.3',
    'RUN npm i left-pad && echo n8n-nodes-alpha@1.2.3',
    'LABEL about="npm i n8n-nodes-alpha@1.2.3"',
    '# RUN npm i n8n-nodes-alpha@1.2.3',
  ])('reads nothing from %s', (line) => {
    expect(dockerfilePins(`${line}\n`)).toEqual([])
  })
})

describe('n8n versions in the graph', () => {
  it('gives the scan root n8n at the version its image tag pins, with the line', async () => {
    await write({ 'flows/flow.json': flow(), 'docker-compose.yml': 'services:\n  n8n:\n    image: n8nio/n8n:1.100.2\n' })
    await extract()
    expect(deps(root())).toEqual({ 'n8n@1.100.2': 'docker-compose.yml:3' })
    expect(getGraph().getNodeAttributes(dependencyId('npm', 'n8n', '1.100.2'))).toMatchObject({ purl: 'pkg:npm/n8n@1.100.2' })
    expect((getGraph().getNodeAttributes(root()) as ServiceNode).dependencyResolution).toBe('partial')
  })

  it('reads them on a security pass too', async () => {
    await write({ 'flow.json': flow('n8n-nodes-alpha.send'), Dockerfile: 'FROM n8nio/n8n:1.100.2\nRUN npm i n8n-nodes-alpha@1.2.3\n' })
    await extract('security')
    expect(deps(root())).toEqual({ 'n8n@1.100.2': 'Dockerfile:1', 'n8n-nodes-alpha@1.2.3': 'Dockerfile:2' })
  })

  it('gives a repo with no export no n8n', async () => {
    await write({ 'package.json': pkg('app'), 'index.js': '', 'docker-compose.yml': 'services:\n  n8n:\n    image: n8nio/n8n:1.100.2\n' })
    await extract()
    expect(deps(serviceId('app'))).toEqual({})
  })

  it('gives n8n to the service that owns the export, and to no other', async () => {
    await write({
      'api/package.json': pkg('api'),
      'api/index.js': '',
      'automations/package.json': pkg('automations'),
      'automations/flows/flow.json': flow(),
      'deploy/Dockerfile.n8n': 'FROM n8nio/n8n:1.100.2\n',
    })
    await extract()
    expect(deps(serviceId('automations'))).toEqual({ 'n8n@1.100.2': 'deploy/Dockerfile.n8n:1' })
    expect(deps(serviceId('api'))).toEqual({})
  })

  it('takes the pin beside the export over one elsewhere, and every version when two are as near', async () => {
    await write({
      'a/package.json': pkg('a'),
      'a/flow.json': flow(),
      'a/Dockerfile': 'FROM n8nio/n8n:1.100.2\n',
      'b/package.json': pkg('b'),
      'b/flow.json': { ...flow(), id: 'wf2' },
      'compose.yaml': 'services:\n  n8n:\n    image: n8nio/n8n:2.0.0\n',
    })
    await extract()
    expect(deps(serviceId('a'))).toEqual({ 'n8n@1.100.2': 'a/Dockerfile:1' })
    expect(deps(serviceId('b'))).toEqual({ 'n8n@1.100.2': 'a/Dockerfile:1', 'n8n@2.0.0': 'compose.yaml:3' })
  })

  it('leaves n8n to a lockfile that resolves it, and only then', async () => {
    const files = { 'flow.json': flow(), 'package.json': pkg('app', { n8n: '^1.0.0' }), Dockerfile: 'FROM n8nio/n8n:1.100.2\n' }
    await write({ ...files, 'package-lock.json': lockOf({ 'node_modules/n8n': { version: '1.90.0' } }) })
    await extract()
    expect(deps(serviceId('app'))).toEqual({ 'n8n@1.90.0': 'package-lock.json' })

    resetGraph()
    await write({ 'package.json': pkg('app', { ms: '^2.0.0' }), 'package-lock.json': lockOf({ 'node_modules/ms': { version: '2.1.3' } }) })
    await extract()
    expect(deps(serviceId('app'))).toEqual({ 'ms@2.1.3': 'package-lock.json', 'n8n@1.100.2': 'Dockerfile:1' })
    expect((getGraph().getNodeAttributes(serviceId('app')) as ServiceNode).dependencyResolution).toBe('partial')
  })

  it('reads no version from a test or ignored path', async () => {
    await write({
      '.gitignore': 'local/\n',
      'flow.json': flow(),
      'test/Dockerfile': 'FROM n8nio/n8n:1.100.2\n',
      'local/Dockerfile': 'FROM n8nio/n8n:1.100.2\n',
    })
    await extract()
    expect(deps(root())).toEqual({})
  })

  it('records a compose file it cannot read and carries on', async () => {
    await write({ 'flow.json': flow(), 'compose.yaml': 'services: [n8nio/n8n:1.0.0\n  : :', Dockerfile: 'FROM n8nio/n8n:1.100.2\n' })
    const result = await extract()
    expect(deps(root())).toEqual({ 'n8n@1.100.2': 'Dockerfile:1' })
    expect(result.errorEntries.some((e) => e.producer === 'n8n versions' && e.file === 'compose.yaml')).toBe(true)
  })
})

// A version the repo doesn't pin is recorded as unknown with why, never silence, so a
// security answer can't read it as "no n8n advisories" (dependency-inventory.md §3).
describe('an n8n version the repo does not pin', () => {
  const unknownOf = (svc: string) => (getGraph().getNodeAttributes(svc) as ServiceNode).unknownVersions

  it('classifies each unpinned image reference', () => {
    expect(unpinnedReason('n8nio/n8n:latest')).toBe('unpinned-tag')
    expect(unpinnedReason('n8nio/n8n')).toBe('unpinned-tag')
    expect(unpinnedReason('docker.n8n.io/n8nio/n8n')).toBe('unpinned-tag')
    expect(unpinnedReason('n8nio/n8n:1.2.3-debian')).toBe('unpinned-tag')
    expect(unpinnedReason('docker.n8n.io/n8nio/n8n:${N8N_VERSION}')).toBe('env-interpolated')
    expect(unpinnedReason('n8nio/n8n:${N8N_VERSION:-1.80.0}')).toBe('env-interpolated')
    expect(unpinnedReason(`n8nio/n8n@sha256:${'a'.repeat(64)}`)).toBe('digest-only')
    // A pin, and a different image, are not unknowns.
    expect(unpinnedReason('n8nio/n8n:1.80.0')).toBeNull()
    expect(unpinnedReason('postgres:16')).toBeNull()
    expect(dockerfileUnpinned('ARG N8N_VERSION\nFROM n8nio/n8n:${N8N_VERSION}\n')).toEqual([
      { image: 'n8nio/n8n:${N8N_VERSION}', reason: 'env-interpolated', line: 2 },
    ])
    expect(composeUnpinned('services:\n  n8n:\n    image: n8nio/n8n:latest\n')).toEqual([
      { image: 'n8nio/n8n:latest', reason: 'unpinned-tag', line: 3 },
    ])
  })

  it.each([
    ['latest', 'n8nio/n8n:latest', 'unpinned-tag'],
    ["n8n's hosting templates", 'docker.n8n.io/n8nio/n8n:${N8N_VERSION}', 'env-interpolated'],
    ['no tag', 'docker.n8n.io/n8nio/n8n', 'unpinned-tag'],
    ['a digest', `n8nio/n8n@sha256:${'b'.repeat(64)}`, 'digest-only'],
  ])('records %s as unknown on the owner, at its file and line', async (_label, image, reason) => {
    await write({ 'flows/flow.json': flow(), 'docker-compose.yml': `services:\n  n8n:\n    image: ${image}\n` })
    await extract()
    expect(deps(root())).toEqual({})
    expect(unknownOf(root())).toEqual([{ package: 'n8n', reason, side: 'repo', file: 'docker-compose.yml', line: 3, image }])
  })

  it('records an export with no n8n image anywhere as no-image-found', async () => {
    await write({ 'flows/flow.json': flow() })
    await extract()
    expect(unknownOf(root())).toEqual([{ package: 'n8n', reason: 'no-image-found', side: 'repo' }])
  })

  it('records nothing for a pinned image, and drops the unknown once one is pinned', async () => {
    await write({ 'flows/flow.json': flow(), 'docker-compose.yml': 'services:\n  n8n:\n    image: n8nio/n8n:latest\n' })
    await extract()
    expect(unknownOf(root())).toHaveLength(1)
    await write({ 'docker-compose.yml': 'services:\n  n8n:\n    image: n8nio/n8n:1.80.0\n' })
    await extract()
    expect(deps(root())).toEqual({ 'n8n@1.80.0': 'docker-compose.yml:3' })
    expect(unknownOf(root())).toBeUndefined()
  })

  it('leaves a lockfile-resolved n8n known', async () => {
    await write({
      'flow.json': flow(),
      'package.json': pkg('app', { n8n: '^1.0.0' }),
      'package-lock.json': lockOf({ 'node_modules/n8n': { version: '1.90.0' } }),
      Dockerfile: 'FROM n8nio/n8n:latest\n',
    })
    await extract()
    expect(deps(serviceId('app'))).toEqual({ 'n8n@1.90.0': 'package-lock.json' })
    expect(unknownOf(serviceId('app'))).toBeUndefined()
  })

  it('records nothing for a repo with no export', async () => {
    await write({ 'package.json': pkg('app'), 'index.js': '', 'docker-compose.yml': 'services:\n  n8n:\n    image: n8nio/n8n:latest\n' })
    await extract()
    expect(unknownOf(serviceId('app'))).toBeUndefined()
  })
})

describe('community packages in the graph', () => {
  const workflow = () => getGraph().getNodeAttributes(workflowId('n8n', 'wf1')) as WorkflowNode

  it('lists the packages an export names, with no version known', async () => {
    await write({
      'flow.json': flow('n8n-nodes-beta.x', '@acme/n8n-nodes-alpha.y', 'n8n-nodes-beta.z', '@n8n/n8n-nodes-langchain.agent', 'CUSTOM.mine'),
    })
    await extract()
    expect(workflow().communityPackages).toEqual(['@acme/n8n-nodes-alpha', 'n8n-nodes-beta'])
    expect(deps(root())).toEqual({})

    await write({ 'flow.json': flow() })
    await extract()
    expect(workflow()).not.toHaveProperty('communityPackages')
  })

  it("reads a used package and its tree from n8n's committed lockfile, over a Dockerfile", async () => {
    await write({
      'flow.json': flow('n8n-nodes-alpha.send'),
      '.n8n/nodes/package-lock.json': lockOf({
        'node_modules/n8n-nodes-alpha': { version: '1.2.3', dependencies: { axios: '^1.0.0' } },
        'node_modules/axios': { version: '1.6.0' },
        'node_modules/n8n-nodes-unused': { version: '9.0.0' },
      }),
      Dockerfile: 'FROM node:20\nRUN npm i n8n-nodes-alpha@1.0.0 n8n-nodes-unused@8.0.0\n',
    })
    await extract()
    const lock = '.n8n/nodes/package-lock.json'
    expect(deps(root())).toEqual({ 'n8n-nodes-alpha@1.2.3': lock, 'axios@1.6.0': lock })
  })
})

describe('when the pin changes', () => {
  const compose = (tag: string) => `services:\n  n8n:\n    image: n8nio/n8n:${tag}\n`

  it('a second pass moves to the new version and drops one that stops being a pin', async () => {
    await write({ 'flow.json': flow(), 'compose.yaml': compose('1.100.2') })
    await extract()
    await extract()
    expect(deps(root())).toEqual({ 'n8n@1.100.2': 'compose.yaml:3' })

    await write({ 'compose.yaml': compose('1.101.0') })
    await extract()
    expect(deps(root())).toEqual({ 'n8n@1.101.0': 'compose.yaml:3' })
    expect(getGraph().hasNode(dependencyId('npm', 'n8n', '1.100.2'))).toBe(false)

    await write({ 'compose.yaml': compose('latest') })
    await extract()
    expect(deps(root())).toEqual({})
    expect(getGraph().hasNode(dependencyId('npm', 'n8n', '1.101.0'))).toBe(false)
    expect(getGraph().getNodeAttributes(root())).not.toHaveProperty('dependencyResolution')
  })

  const change = async (file: string) => {
    retireEdgesByFile(getGraph(), file)
    await runExtractPhases(getGraph(), dir, classifyChange(file))
  }

  it('watch follows an edited image, a new package and a removed export', async () => {
    await write({ 'package.json': pkg('app'), 'flow.json': flow(), Dockerfile: 'FROM n8nio/n8n:1.100.2\nRUN npm i n8n-nodes-alpha@1.2.3\n' })
    await extract()
    const app = serviceId('app')
    expect(deps(app)).toEqual({ 'n8n@1.100.2': 'Dockerfile:1' })

    await write({ Dockerfile: 'FROM n8nio/n8n:1.101.0\nRUN npm i n8n-nodes-alpha@1.2.3\n' })
    await change('Dockerfile')
    expect(deps(app)).toEqual({ 'n8n@1.101.0': 'Dockerfile:1' })

    await write({ 'flow.json': flow('n8n-nodes-alpha.send') })
    await change('flow.json')
    expect(deps(app)).toEqual({ 'n8n@1.101.0': 'Dockerfile:1', 'n8n-nodes-alpha@1.2.3': 'Dockerfile:2' })

    await fs.rm(path.join(dir, 'flow.json'))
    await change('flow.json')
    expect(deps(app)).toEqual({})
  })
})
