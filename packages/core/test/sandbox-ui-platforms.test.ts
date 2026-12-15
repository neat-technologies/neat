import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { pickPlatforms, planUiPlatforms } from '../src/sandbox/ui-platforms.js'

// Which client platforms a Recon UI run drives (recon-ui.md section 1, neat-infra#508).

const newGraph = (): NeatGraph => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })

function service(g: NeatGraph, name: string, fields: { framework?: string; dependencies?: Record<string, string> } = {}): string {
  const id = `service:${name}`
  g.addNode(id, { id, type: NodeType.ServiceNode, name, language: 'javascript', ...fields } as unknown as GraphNode)
  return id
}

function lockDep(g: NeatGraph, svc: string, name: string, scope: 'direct' | 'transitive', dev = false): void {
  const id = `dependency:npm:${name}@1.0.0`
  if (!g.hasNode(id)) {
    g.addNode(id, { id, type: NodeType.DependencyNode, name, ecosystem: 'npm', version: '1.0.0', purl: `pkg:npm/${name}@1.0.0` } as unknown as GraphNode)
  }
  const eid = `${svc}->${id}:DEPENDS_ON`
  g.addEdgeWithKey(eid, svc, id, {
    id: eid, source: svc, target: id, type: EdgeType.DEPENDS_ON, provenance: Provenance.EXTRACTED,
    dependency: { scope, dev, introducedBy: [] },
  } as unknown as GraphEdge)
}

describe('pickPlatforms', () => {
  const pick = (...names: string[]) => pickPlatforms(new Set(names))

  it('picks electron alone, whatever the renderer uses', () => {
    expect(pick('electron', 'react-dom', 'vite')).toEqual([{ platform: 'electron', marker: 'electron' }])
  })

  it('picks mobile-web for expo, react-native, capacitor and ionic, before the web markers', () => {
    expect(pick('expo', 'react-native', 'react-dom')).toEqual([{ platform: 'mobile-web', marker: 'expo' }])
    expect(pick('react-native')).toEqual([{ platform: 'mobile-web', marker: 'react-native' }])
    expect(pick('@capacitor/core', 'vue')).toEqual([{ platform: 'mobile-web', marker: '@capacitor/core' }])
    expect(pick('@ionic/react', 'react-dom')).toEqual([{ platform: 'mobile-web', marker: '@ionic/react' }])
  })

  it('adds web to a mobile app only with react-native-web', () => {
    expect(pick('expo', 'react-native', 'react-native-web', 'react-dom')).toEqual([
      { platform: 'mobile-web', marker: 'expo' },
      { platform: 'web', marker: 'react-native-web' },
    ])
  })

  it('picks web from a meta-framework label first, then a web package', () => {
    expect(pick('next', 'react-dom')).toEqual([{ platform: 'web', marker: 'next' }])
    expect(pick('vite', 'vue')).toEqual([{ platform: 'web', marker: 'vue' }])
    expect(pick('@angular/core')).toEqual([{ platform: 'web', marker: '@angular/core' }])
  })

  it('picks nothing for a server', () => {
    expect(pick('express', 'nestjs', 'pg')).toEqual([])
  })
})

describe('planUiPlatforms on a graph', () => {
  it("reads the framework label, the manifest and the direct lockfile dependencies, never a transitive one", () => {
    const g = newGraph()
    service(g, 'site', { framework: 'next' })
    service(g, 'admin', { dependencies: { vue: '3.0.0' } })
    const desk = service(g, 'desk')
    lockDep(g, desk, 'electron', 'direct', true)
    const api = service(g, 'api', { dependencies: { express: '4.0.0' } })
    lockDep(g, api, 'react-dom', 'transitive')
    const plan = planUiPlatforms(g)
    expect(plan.platforms).toEqual(['web', 'electron'])
    expect(plan.picks).toEqual([
      { platform: 'web', service: 'service:admin', marker: 'vue' },
      { platform: 'electron', service: 'service:desk', marker: 'electron' },
      { platform: 'web', service: 'service:site', marker: 'next' },
    ])
    expect(plan.reserved).toEqual([])
    expect(plan.unknownNames).toEqual([])
  })

  it('never reads ServiceNode.platform, the hosting platform', () => {
    const g = newGraph()
    g.addNode('service:edge', { id: 'service:edge', type: NodeType.ServiceNode, name: 'edge', language: 'javascript', platform: 'cloudflare' } as unknown as GraphNode)
    expect(planUiPlatforms(g).platforms).toEqual([])
  })

  it('adds the suite platforms, notes reserved ones and returns unknown names, never removing a pick', () => {
    const g = newGraph()
    service(g, 'site', { framework: 'next' })
    const plan = planUiPlatforms(g, ['ios', 'mobile-web', 'tablet', 'android', 'ios'])
    expect(plan.platforms).toEqual(['web', 'mobile-web'])
    expect(plan.reserved).toEqual(['android', 'ios'])
    expect(plan.unknownNames).toEqual(['tablet'])
  })

  it('has no platform to judge when the suite names only reserved ones and the code shows none', () => {
    const g = newGraph()
    service(g, 'api', { dependencies: { express: '4.0.0' } })
    const plan = planUiPlatforms(g, ['ios'])
    expect(plan.platforms).toEqual([])
    expect(plan.reserved).toEqual(['ios'])
  })

  it('gives the same plan whatever order the services were added in', () => {
    const a = newGraph()
    service(a, 'b', { framework: 'astro' })
    service(a, 'a', { dependencies: { 'react-native': '0.86.0' } })
    const b = newGraph()
    service(b, 'a', { dependencies: { 'react-native': '0.86.0' } })
    service(b, 'b', { framework: 'astro' })
    expect(planUiPlatforms(a)).toEqual(planUiPlatforms(b))
  })
})

describe('planUiPlatforms on extracted apps (experiment 1 shapes)', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
  })

  async function tree(files: Record<string, unknown>): Promise<string> {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-'))
    dirs.push(base)
    for (const [rel, body] of Object.entries(files)) {
      const file = path.join(base, rel)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, typeof body === 'string' ? body : JSON.stringify(body))
    }
    return base
  }

  it('picks mobile-web and web for Expo blank, electron for an Electron app, web for Next, with no lockfiles', async () => {
    const root = await tree({
      // expo/examples `blank`, verbatim: no name, no scripts, no lockfile
      'mobile/package.json': { dependencies: { expo: '^57.0.1', react: '19.2.3', 'react-dom': '19.2.3', 'react-native': '0.86.0', 'react-native-web': '^0.21.0' } },
      // electron-quick-start's shape: electron as a devDependency only
      'desk/package.json': { name: 'desk', main: 'main.js', devDependencies: { electron: '39.0.0' } },
      'site/package.json': { name: 'site', scripts: { dev: 'next dev' }, dependencies: { next: '15.0.0', react: '19.0.0', 'react-dom': '19.0.0' } },
    })
    const g = newGraph()
    await extractFromDirectory(g, root)
    const plan = planUiPlatforms(g)
    expect(plan.platforms).toEqual(['web', 'mobile-web', 'electron'])
    expect(plan.picks.map((p) => [p.service, p.platform, p.marker])).toEqual([
      ['service:desk', 'electron', 'electron'],
      ['service:mobile', 'mobile-web', 'expo'],
      ['service:mobile', 'web', 'react-native-web'],
      ['service:site', 'web', 'next'],
    ])
  })
})
