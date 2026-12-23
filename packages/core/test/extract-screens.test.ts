import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { MultiDirectedGraph } from 'graphology'
import { NodeType, type FileNode, type GraphEdge, type GraphNode } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract/index.js'
import { expoRouterScreen } from '../src/extract/screens.js'

// A mobile app's screens, stamped on the files that hold them (static-extraction.md, neat#2337).

const newGraph = (): NeatGraph => new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false })

function screensOf(graph: NeatGraph): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  graph.forEachNode((_id, attrs) => {
    if (attrs.type !== NodeType.FileNode) return
    const file = attrs as FileNode
    if (file.screens) out[file.path] = file.screens.map((s) => s.name)
  })
  return out
}

describe('expoRouterScreen', () => {
  it.each([
    ['index.tsx', '/'],
    ['(tabs)/index.tsx', '/'],
    ['(tabs)/orders/[id].tsx', '/orders/[id]'],
    ['orders/index.ios.tsx', '/orders'],
    ['docs/[...rest].js', '/docs/[...rest]'],
  ])('%s is the screen %s', (file, name) => {
    expect(expoRouterScreen(file)).toBe(name)
  })

  it.each(['_layout.tsx', 'orders/_layout.tsx', '+not-found.tsx', 'orders+api.ts', '+html.tsx', 'index.test.tsx', 'logo.png'])(
    '%s is no screen',
    (file) => {
      expect(expoRouterScreen(file)).toBeNull()
    },
  )
})

describe('addScreens', () => {
  let dir: string
  const write = async (files: Record<string, string>): Promise<void> => {
    for (const [file, content] of Object.entries(files)) {
      const p = path.join(dir, file)
      await fs.mkdir(path.dirname(p), { recursive: true })
      await fs.writeFile(p, content)
    }
  }
  const pkg = (deps: Record<string, string>): string => JSON.stringify({ name: 'shop', version: '1.0.0', dependencies: deps })
  const component = (name: string): string => `export default function ${name}() { return null }\n`

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-screens-'))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('reads Expo Router screens, and drops one whose file stopped being a screen', async () => {
    await write({
      'package.json': pkg({ expo: '52.0.0', 'expo-router': '4.0.0' }),
      'app/_layout.tsx': component('Layout'),
      'app/index.tsx': component('Home'),
      'app/orders/[id].tsx': component('Order'),
      'lib/api.ts': 'export const x = 1\n',
    })
    const graph = newGraph()
    await extractFromDirectory(graph, dir)
    expect(screensOf(graph)).toEqual({ 'app/index.tsx': ['/'], 'app/orders/[id].tsx': ['/orders/[id]'] })

    await write({ 'package.json': pkg({ expo: '52.0.0' }) })
    await extractFromDirectory(graph, dir)
    expect(screensOf(graph)).toEqual({})
  })

  it('leaves an app/ directory alone when the service does not depend on expo-router', async () => {
    await write({ 'package.json': pkg({ next: '15.0.0' }), 'app/orders/page.tsx': component('Page') })
    const graph = newGraph()
    await extractFromDirectory(graph, dir)
    expect(screensOf(graph)).toEqual({})
  })

  it('reads React Navigation screens onto the file that declares the component, and nothing it cannot resolve', async () => {
    await write({
      'package.json': pkg({ 'react-native': '0.76.0', '@react-navigation/native-stack': '7.0.0' }),
      'App.tsx': `
import { createNativeStackNavigator } from '@react-navigation/native-stack'
import Home from './screens/Home'
import { OrderScreen, Settings as Prefs, Hidden } from './screens'
import { Lib } from 'some-library'
const Stack = createNativeStackNavigator()
function About() { return null }
export default function App() {
  return (
    <Stack.Navigator>
      <Stack.Screen name="Home" component={Home} />
      <Stack.Screen name={"Order"} component={OrderScreen}></Stack.Screen>
      <Stack.Screen name="Prefs" component={Prefs} />
      <Stack.Screen name="About" component={About} />
      <Stack.Screen name={ROUTES.x} component={Home} />
      <Stack.Screen name="Wrapped" component={withAuth(Home)} />
      <Stack.Screen name="Library" component={Lib} />
      <Stack.Screen name="Hidden" component={Hidden} />
    </Stack.Navigator>
  )
}
`,
      'screens/index.ts': `export { default as OrderScreen } from './Order'\nexport { Settings } from './Settings'\nexport * from './Hidden'\n`,
      'screens/Home.tsx': component('Home'),
      'screens/Order.tsx': `const Order = () => null\nexport default Order\n`,
      'screens/Settings.tsx': `export const Settings = () => null\n`,
      'screens/Hidden.tsx': `export const Hidden = () => null\n`,
    })
    const graph = newGraph()
    await extractFromDirectory(graph, dir)
    expect(screensOf(graph)).toEqual({
      'App.tsx': ['About'],
      'screens/Home.tsx': ['Home'],
      'screens/Order.tsx': ['Order'],
      'screens/Settings.tsx': ['Prefs'],
    })
  })

  it('reads the static screens config', async () => {
    await write({
      'package.json': pkg({ 'react-native': '0.76.0', '@react-navigation/native': '7.0.0' }),
      'nav.tsx': `
import { createNativeStackNavigator } from '@react-navigation/native-stack'
import Home from './Home'
import Detail from './Detail'
export const Root = createNativeStackNavigator({
  initialRouteName: 'Home',
  screens: { Home, Detail: { screen: Detail, options: { title: 'x' } }, 'Plain': Detail },
})
`,
      'Home.tsx': component('Home'),
      'Detail.tsx': component('Detail'),
    })
    const graph = newGraph()
    await extractFromDirectory(graph, dir)
    expect(screensOf(graph)).toEqual({ 'Home.tsx': ['Home'], 'Detail.tsx': ['Detail', 'Plain'] })
  })
})
