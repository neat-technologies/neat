import { describe, expect, it } from 'vitest'
import { NodeType } from '@neat.is/types'
import { HttpError, type HttpClient } from '../src/client.js'
import { investigate, namedRouteScore, routeNamedIn } from '../src/tools/investigation.js'

// A symptom that names an HTTP route starts from that route, even when text search
// ranks a shorter sibling first (#2271, the first-hour audit: "POST /api/users/login
// returns 500" resolved to POST /api/users).

function clientFor(map: Record<string, unknown>): { client: HttpClient; paths: string[] } {
  const paths: string[] = []
  return {
    paths,
    client: {
      async get<T>(path: string): Promise<T> {
        paths.push(path)
        const decoded = decodeURIComponent(path)
        if (decoded in map) return map[decoded] as T
        if (path in map) return map[path] as T
        throw new HttpError(404, `404 on ${path}`)
      },
    },
  }
}

const card = (affectedNode: string) => ({
  kind: 'incident',
  id: null,
  at: null,
  incidentKind: null,
  service: 'api',
  affectedNode,
  message: null,
  noIncident: { reason: 'composed from the graph; no recorded incident for this node' },
  locus: null,
  rootCause: null,
  headline: `ROUTE ${affectedNode.replace(/^route:api:/, '')} has no recorded incident`,
})

const route = (r: string) => ({ id: `route:api:${r}`, type: NodeType.RouteNode, name: r })

describe('routeNamedIn', () => {
  it('reads the method and path a symptom names', () => {
    expect(routeNamedIn('POST /api/users/login returns 500')).toEqual({ method: 'POST', path: '/api/users/login' })
    expect(routeNamedIn('why does "get /api/articles?limit=5" time out')).toEqual({ method: 'GET', path: '/api/articles' })
    expect(routeNamedIn('checkout is slow')).toBeUndefined()
    // A method word inside another word is not a route.
    expect(routeNamedIn('the GETTER /x')).toBeUndefined()
  })
})

describe('namedRouteScore', () => {
  const named = { method: 'POST', path: '/api/users/login' }
  it('scores a literal match over a template match, and a sibling not at all', () => {
    expect(namedRouteScore('route:api:POST /api/users/login', named)).toBe(2)
    expect(namedRouteScore('route:api:POST /api/users/:action', named)).toBe(1)
    expect(namedRouteScore('route:api:ALL /api/users/login', named)).toBe(1)
    expect(namedRouteScore('route:api:POST /api/users', named)).toBe(0)
    expect(namedRouteScore('route:api:GET /api/users/login', named)).toBe(0)
    expect(namedRouteScore('service:api', named)).toBe(0)
    // A trailing slash is the same path.
    expect(namedRouteScore('route:api:POST /api/users/login/', named)).toBe(2)
  })
  it('fits a concrete path to its template', () => {
    expect(namedRouteScore('route:api:GET /api/articles/:slug', { method: 'GET', path: '/api/articles/how-to-train' })).toBe(1)
    expect(namedRouteScore('route:api:GET /api/articles/{slug}', { method: 'GET', path: '/api/articles/how-to-train' })).toBe(1)
  })
})

describe('investigate with a named route', () => {
  it('starts from the route the symptom names, not the sibling search ranked first', async () => {
    const { client } = clientFor({
      '/search?q=POST /api/users/login returns 500': {
        query: 'POST /api/users/login returns 500',
        matches: [route('POST /api/users'), route('POST /api/users/login'), route('POST /api/articles')],
      },
      '/graph/incident-card/route:api:POST /api/users/login': card('route:api:POST /api/users/login'),
    })
    const text = (await investigate(client, { target: 'POST /api/users/login returns 500' })).content[0]!.text
    expect(text).toContain('resolved "POST /api/users/login returns 500" → route:api:POST /api/users/login (the route it names)')
    expect(text).not.toContain('→ route:api:POST /api/users ')
  })

  it('searches for the route itself when the sentence matched none, and fits it to a template', async () => {
    const { client } = clientFor({
      '/search?q=GET /api/articles/how-to-train is 500': {
        query: 'x',
        matches: [{ id: 'service:api', type: NodeType.ServiceNode, name: 'api' }],
      },
      '/search?q=GET /api/articles/how-to-train': {
        query: 'GET /api/articles/how-to-train',
        matches: [route('GET /api/articles'), route('GET /api/articles/:slug')],
      },
      '/graph/incident-card/route:api:GET /api/articles/:slug': card('route:api:GET /api/articles/:slug'),
    })
    const text = (await investigate(client, { target: 'GET /api/articles/how-to-train is 500' })).content[0]!.text
    expect(text).toContain('→ route:api:GET /api/articles/:slug (the route it names)')
  })

  it('finds a template through the path prefix when the concrete path matches no text', async () => {
    const { client } = clientFor({
      '/search?q=GET /api/articles/how-to-train is slow': { query: 'x', matches: [] },
      // A concrete slug shares no text with `:slug`; the full path finds nothing.
      '/search?q=GET /api/articles/how-to-train': { query: 'x', matches: [] },
      '/search?q=GET /api/articles': {
        query: 'GET /api/articles',
        matches: [route('GET /api/articles'), route('GET /api/articles/feed'), route('GET /api/articles/:slug')],
      },
      '/graph/incident-card/route:api:GET /api/articles/:slug': card('route:api:GET /api/articles/:slug'),
    })
    const text = (await investigate(client, { target: 'GET /api/articles/how-to-train is slow' })).content[0]!.text
    expect(text).toContain('→ route:api:GET /api/articles/:slug (the route it names)')
  })

  it('names failing nodes elsewhere instead of jumping to them', async () => {
    const { client } = clientFor({
      '/search?q=POST /api/users/login returns 500': { query: 'x', matches: [route('POST /api/users/login')] },
      '/incidents/lead': { ranked: [{ node: 'service:billing' }] },
      '/graph/incident-card/route:api:POST /api/users/login': card('route:api:POST /api/users/login'),
    })
    const text = (await investigate(client, { target: 'POST /api/users/login returns 500' })).content[0]!.text
    expect(text).toContain('→ route:api:POST /api/users/login (the route it names)')
    expect(text).toContain('failing elsewhere: service:billing')
  })

  it('leaves a symptom that names no route to the existing resolution', async () => {
    const { client, paths } = clientFor({
      '/search?q=checkout flow': { query: 'checkout flow', matches: [{ id: 'service:checkout', type: NodeType.ServiceNode, name: 'checkout' }] },
      '/graph/incident-card/service:checkout': card('service:checkout'),
    })
    const text = (await investigate(client, { target: 'checkout flow' })).content[0]!.text
    expect(text).toContain('resolved "checkout flow" → service:checkout')
    expect(text).not.toContain('the route it names')
    expect(paths.filter((p) => p.includes('/search')).length).toBe(1)
  })
})
