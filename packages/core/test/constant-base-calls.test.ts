import { describe, it, expect, beforeEach } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { EdgeType, extractedEdgeId, fileId, routeId } from '@neat.is/types'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(__dirname, 'fixtures', 'constant-base-calls')

// #2739: a call whose address is a module-level constant plus a fixed path gets its route edge in JavaScript (`+`)
// and Python (`+` and f-strings), as Go's already did. A base known only at runtime, or a name the function binds
// itself, gives none.
describe('calls built from a constant base plus a path (#2739)', () => {
  beforeEach(() => resetGraph())

  const calls = (file: string, method: string, route: string) => {
    const [svc, rel] = file.split(':')
    return getGraph().hasEdge(extractedEdgeId(fileId(svc!, rel!), routeId('users', method, route), EdgeType.CALLS))
  }
  const routeEdgesFrom = (file: string): string[] => {
    const [svc, rel] = file.split(':')
    const id = fileId(svc!, rel!)
    const out: string[] = []
    getGraph().forEachOutEdge(id, (_e, attrs, _s, target) => {
      if ((attrs as { type?: string }).type === EdgeType.CALLS && target.startsWith('route:')) out.push(target)
    })
    return out
  }

  it('JavaScript: BASE + "/users/" + id calls GET /users/:id', async () => {
    await extractFromDirectory(getGraph(), FIXTURES)
    expect(calls('jsclient:plus.js', 'GET', '/users/:id')).toBe(true)
  })

  it('JavaScript: a constant built with + keeps its whole value, so API + "/items" is GET /v1/items', async () => {
    await extractFromDirectory(getGraph(), FIXTURES)
    expect(calls('jsclient:versioned.js', 'GET', '/v1/items')).toBe(true)
  })

  it('JavaScript: a base only known at runtime, or a parameter named like the constant, claims no route', async () => {
    await extractFromDirectory(getGraph(), FIXTURES)
    expect(routeEdgesFrom('jsclient:runtime.js')).toEqual([])
  })

  it('Python: + and f-strings over a module constant, with requests and httpx', async () => {
    await extractFromDirectory(getGraph(), FIXTURES)
    expect(calls('pyclient:users_api.py', 'GET', '/users/:id')).toBe(true)
    expect(calls('pyclient:users_api.py', 'DELETE', '/users/:id')).toBe(true)
    expect(calls('pyclient:users_api.py', 'GET', '/users/health')).toBe(true)
  })

  it('Python: a parameter that shadows the module constant claims no route', async () => {
    await extractFromDirectory(getGraph(), FIXTURES)
    expect(routeEdgesFrom('pyclient:shadowed.py')).toEqual([])
  })
})
