import { describe, it, expect } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { serviceId, type GraphEdge, type GraphNode, type ServiceNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract/index.js'
import { idsFromJson, idsFromSource } from '../src/extract/infra/expo.js'

// An Expo app's two store identifiers onto its ServiceNode, and nothing else from its config (static-extraction.md,
// neat#2243).

describe('idsFromJson', () => {
  it('reads expo.ios.bundleIdentifier and expo.android.package, with or without the expo wrapper', () => {
    expect(idsFromJson({ expo: { name: 'Shop', ios: { bundleIdentifier: 'com.acme.shop' }, android: { package: 'com.acme.shop' } } })).toEqual({ iosBundleId: 'com.acme.shop', androidPackage: 'com.acme.shop' })
    expect(idsFromJson({ ios: { bundleIdentifier: 'com.acme.shop' } })).toEqual({ iosBundleId: 'com.acme.shop' })
  })

  it('takes nothing that is not a reverse-DNS identifier', () => {
    expect(idsFromJson({ expo: { ios: { bundleIdentifier: 'shop' }, android: { package: 42 } } })).toEqual({})
  })
})

describe('idsFromSource', () => {
  it('reads a plain literal under ios and android', () => {
    const src = `import { ExpoConfig } from 'expo/config'
const config: ExpoConfig = { name: 'Shop', ios: { bundleIdentifier: 'com.acme.shop' }, android: { package: \`com.acme.shop\` } }
export default config`
    expect(idsFromSource(src)).toEqual({ iosBundleId: 'com.acme.shop', androidPackage: 'com.acme.shop' })
  })

  it('leaves a value built at build time, or two different values, unknown', () => {
    expect(idsFromSource(`export default { ios: { bundleIdentifier: process.env.BUNDLE_ID }, android: { package: \`com.acme.\${env}\` } }`)).toEqual({})
    expect(idsFromSource(`export default ({ config }) => IS_DEV ? { ios: { bundleIdentifier: 'com.acme.dev' } } : { ios: { bundleIdentifier: 'com.acme.shop' } }`)).toEqual({})
  })
})

describe('extraction', () => {
  it('stamps the identifiers on the app service, and records no other app.json field', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-expo-ids-'))
    try {
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { expo: '^52.0.0', 'react-native': '0.76.0' } }))
      await fs.writeFile(path.join(dir, 'App.tsx'), 'export default function App() { return null }\n')
      await fs.writeFile(
        path.join(dir, 'app.json'),
        JSON.stringify({ expo: { name: 'Shop', slug: 'shop-secret-slug', ios: { bundleIdentifier: 'com.acme.shop', buildNumber: '7' }, android: { package: 'com.acme.shop.android', versionCode: 7 }, extra: { apiKey: 'should-never-be-read' } } }),
      )
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      await extractFromDirectory(g, dir)
      const node = g.getNodeAttributes(serviceId('shop')) as ServiceNode
      expect(node).toMatchObject({ iosBundleId: 'com.acme.shop', androidPackage: 'com.acme.shop.android' })
      expect(JSON.stringify(g.export())).not.toMatch(/should-never-be-read|shop-secret-slug|buildNumber|versionCode/)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
