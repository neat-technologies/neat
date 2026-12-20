import { describe, it, expect } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { serviceId, type GraphEdge, type GraphNode, type ServiceNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract/index.js'
import { idsFromJson, idsFromSource, readSource } from '../src/extract/infra/expo.js'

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

  it('reads an assigned field, and treats a platform block built elsewhere as unknown', () => {
    expect(idsFromSource(`export default ({ config }) => { config.ios.bundleIdentifier = 'com.acme.shop'; return config }`)).toEqual({ iosBundleId: 'com.acme.shop' })
    expect(readSource(`export default ({ config }) => { config.ios.bundleIdentifier = process.env.ID; return config }`).ios).toEqual({ kind: 'unknown' })
    expect(readSource(`const iosConfig = makeIos(); export default { ios: iosConfig }`).ios).toEqual({ kind: 'unknown' })
    expect(readSource(`export default ({ config }) => { config.android = { package: 'com.acme.shop' }; return config }`).android).toEqual({ kind: 'literal', value: 'com.acme.shop' })
    // A spread of the base with no field of its own leaves the field to app.json.
    expect(readSource(`export default ({ config }) => ({ ...config, ios: { ...config.ios } })`).ios).toEqual({ kind: 'absent' })
  })

  it('reads ??=, bracket access and Object.assign the same way', () => {
    expect(readSource(`export default ({ config }) => { config.ios.bundleIdentifier ??= 'com.acme.shop'; return config }`).ios).toEqual({ kind: 'literal', value: 'com.acme.shop' })
    expect(readSource(`export default ({ config }) => { config['android']['package'] = 'com.acme.shop'; return config }`).android).toEqual({ kind: 'literal', value: 'com.acme.shop' })
    expect(readSource(`export default ({ config }) => { Object.assign(config.ios, { bundleIdentifier: 'com.acme.shop' }); return config }`).ios).toEqual({ kind: 'literal', value: 'com.acme.shop' })
    expect(readSource(`export default ({ config }) => { Object.assign(config.ios, extra); return config }`).ios).toEqual({ kind: 'unknown' })
  })

  it('leaves a value built at build time, or two different values, unknown', () => {
    expect(idsFromSource(`export default { ios: { bundleIdentifier: process.env.BUNDLE_ID }, android: { package: \`com.acme.\${env}\` } }`)).toEqual({})
    expect(idsFromSource(`export default ({ config }) => IS_DEV ? { ios: { bundleIdentifier: 'com.acme.dev' } } : { ios: { bundleIdentifier: 'com.acme.shop' } }`)).toEqual({})
  })
})

describe('extraction', () => {
  async function extract(files: Record<string, string>): Promise<ServiceNode> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-expo-ids-'))
    try {
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { expo: '^52.0.0' } }))
      await fs.writeFile(path.join(dir, 'App.tsx'), 'export default function App() { return null }\n')
      for (const [n, t] of Object.entries(files)) await fs.writeFile(path.join(dir, n), t)
      const g: NeatGraph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })
      await extractFromDirectory(g, dir)
      return g.getNodeAttributes(serviceId('shop')) as ServiceNode
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
  const appJson = JSON.stringify({ expo: { ios: { bundleIdentifier: 'com.acme.base' }, android: { package: 'com.acme.base' } } })

  it("lets app.config.* win over app.json the way Expo does: its literal, or unknown when it's built", async () => {
    const built = await extract({ 'app.json': appJson, 'app.config.ts': `export default ({ config }) => ({ ...config, ios: { bundleIdentifier: IS_DEV ? 'com.acme.dev' : 'com.acme.shop' } })` })
    expect(built.iosBundleId).toBeUndefined()
    // The source doesn't mention android, so app.json's package stands.
    expect(built.androidPackage).toBe('com.acme.base')
    const literal = await extract({ 'app.json': appJson, 'app.config.js': `module.exports = ({ config }) => ({ ...config, ios: { bundleIdentifier: 'com.acme.shop' } })` })
    expect(literal.iosBundleId).toBe('com.acme.shop')
  })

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
