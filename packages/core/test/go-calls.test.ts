import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
import type { GraphEdge } from '@neat.is/types'
import { EdgeType, symbolId } from '@neat.is/types'
import { getGraph, resetGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'

// ADR-290 decision 4: Go symbol edges across files and packages of one module, and
// methods only on a receiver whose struct type the package declares. Every call in
// the fixture is either one that must resolve or one that must stay unresolved.

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.resolve(__dirname, 'fixtures', 'go-calls')
const SVC = 'shop'
const main = (q: string) => symbolId(SVC, 'main.go', q)

function goCalls(): Set<string> {
  const out = new Set<string>()
  getGraph().forEachEdge((_id, attrs) => {
    const e = attrs as GraphEdge
    if (e.type === EdgeType.CALLS && e.source.startsWith(`symbol:${SVC}:`) && e.target.startsWith(`symbol:${SVC}:`)) {
      out.add(`${e.source} -> ${e.target}`)
    }
  })
  return out
}

describe('Go calls across files and packages (ADR-290)', () => {
  beforeEach(() => resetGraph())

  it('resolves exactly the calls the code spells out, and nothing else', async () => {
    await extractFromDirectory(getGraph(), FIXTURE)
    expect(goCalls()).toEqual(
      new Set([
        `${main('Server.Start')} -> ${main('Server.route')}`,
        `${main('main')} -> ${symbolId(SVC, 'store/store.go', 'Open')}`,
        `${main('main')} -> ${symbolId(SVC, 'helpers.go', 'helper')}`,
        `${main('main')} -> ${main('Server.Start')}`,
        `${main('shadowed')} -> ${main('Server.Start')}`,
        `${symbolId(SVC, 'store/store.go', 'Open')} -> ${symbolId(SVC, 'store/store.go', 'newDB')}`,
      ]),
    )
  })

  it('pins each edge to its call site', async () => {
    await extractFromDirectory(getGraph(), FIXTURE)
    let found: GraphEdge | undefined
    getGraph().forEachEdge((_id, attrs) => {
      const e = attrs as GraphEdge
      if (e.source === main('main') && e.target === symbolId(SVC, 'store/store.go', 'Open')) found = e
    })
    expect(found?.evidence?.file).toBe('main.go')
    expect(found?.evidence?.snippet).toContain('store.Open()')
  })
})
