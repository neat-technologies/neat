import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NodeType, routeId, type RouteNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { getGraph, resetGraph } from '../src/graph.js'

let dir: string
beforeEach(async () => {
  resetGraph()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-express-mounts-'))
})
afterEach(async () => fs.rm(dir, { recursive: true, force: true }))

/** Write the files over what is there and extract; each route as `METHOD path`, with `?` when its prefix is unknown. */
async function extract(files: Record<string, string>) {
  const all: Record<string, string> = { 'package.json': '{"name":"web","dependencies":{"express":"^4.21.0"}}', ...files }
  for (const [file, text] of Object.entries(all)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), text)
  }
  const graph = getGraph()
  const result = await extractFromDirectory(graph, dir)
  const routes: string[] = []
  graph.forEachNode((_id, a) => {
    const r = a as RouteNode
    if (r.type === NodeType.RouteNode) routes.push(`${r.method} ${r.pathTemplate}${r.prefixUnresolved ? '?' : ''}`)
  })
  return { routes: routes.sort(), gaps: result.unresolvedRoutePrefixes.map((g) => `${g.file}:${g.line} ${g.expression}: ${g.reason}`) }
}

const app = (...lines: string[]) => ["const express = require('express')", 'const app = express()', ...lines, 'app.listen(3000)'].join('\n')
const router = (route: string, ...lines: string[]) =>
  ["const express = require('express')", 'const router = express.Router()', `router.get('${route}', h)`, ...lines, 'module.exports = router'].join('\n')

const NOT_READ = 'the mount path is not a plain string, or is several'
const UNSURE = 'the first value may be a path or a middleware'

describe('Express routers mounted without a name of their own', () => {
  it("reads app.use('/x', require('./x')), where each router's own path is `/`", async () => {
    const { routes, gaps } = await extract({
      'server.js': app("app.get('/', h)", "app.use('/orders', require('./routes/orders'))", "app.use('/legacy', require('./routes/legacy'))"),
      'routes/orders.js': router('/'),
      'routes/legacy.js': router('/'),
    })
    expect(routes).toEqual(['GET /', 'GET /legacy', 'GET /orders'])
    expect(gaps).toEqual([])
  })

  const one = { 'users.js': router('/:id') }
  const NAMED = "const express = require('express')\nconst router = express.Router()\nrouter.get('/:id', h)\n"
  it.each<[string, string, Record<string, string>]>([
    ['middleware between', "app.use('/users', auth, limit(), require('./users'))", one],
    ['middleware after', "app.use('/users', require('./users'), notFound)", one],
    ['handlers in a list', "app.use('/users', [auth, limit()], [require('./users')])", one],
    ['a member of the require', "app.use('/users', require('./users').router)", { 'users.js': `${NAMED}module.exports = { router }` }],
    ['exports.router', "app.use('/users', require('./users').router)", { 'users.js': `${NAMED}exports.router = router` }],
    ['module.exports.router', "app.use('/users', require('./users').router)", { 'users.js': `${NAMED}module.exports.router = router` }],
    ['.default', "app.use('/users', require('./users').default)", { 'users.js': `${NAMED}export default router` }],
    ['a member bound first', "const r = require('./users').router\napp.use('/users', r)", { 'users.js': `${NAMED}module.exports = { router }` }],
    ['a member of a bound module', "const users = require('./users')\napp.use('/users', users.router)", { 'users.js': `${NAMED}module.exports = { router }` }],
    ['await import().default', "app.use('/users', (await import('./users.js')).default)", { 'users.js': `${NAMED}export default router` }],
    ['await import().router', "app.use('/users', (await import('./users.js')).router)", { 'users.js': `${NAMED}export { router }` }],
    ['a named import', "import { router } from './users.js'\napp.use('/users', router)", { 'users.js': `${NAMED}export { router }` }],
    ['a namespace import', "import * as users from './users.js'\napp.use('/users', users.router)", { 'users.js': `${NAMED}export { router }` }],
    ["a directory's index file", "app.use('/users', require('./users'))", { 'users/index.js': router('/:id') }],
    ['an index that passes one on', "app.use('/users', require('./routes').users)", { 'routes/index.js': "module.exports = { users: require('./users') }", 'routes/users.js': router('/:id') }],
    ['an index that names it first', "app.use('/users', require('./routes').users)", { 'routes/index.js': "const users = require('./users')\nmodule.exports = { users }", 'routes/users.js': router('/:id') }],
    ['an index that re-exports', "app.use('/users', require('./routes').users)", { 'routes/index.js': "export { default as users } from './users'", 'routes/users.js': `${NAMED}export default router` }],
    ['an index that is another module', "app.use('/users', require('./routes'))", { 'routes/index.js': "module.exports = require('./users')", 'routes/users.js': router('/:id') }],
    ['a file that loops back on itself', "app.use('/users', require('./users'))\napp.use('/loop', require('./a'))", { ...one, 'a.js': "module.exports = require('./b')", 'b.js': "module.exports = require('./a')" }],
  ])('%s', async (_label, mount, files) => {
    const { routes, gaps } = await extract({ 'server.js': app(mount), ...files })
    expect(routes).toEqual(['GET /users/:id'])
    expect(gaps).toEqual([])
  })

  it('reads an app and a router made in one expression', async () => {
    const { routes } = await extract({
      'server.js': "const app = require('express')()\napp.use('/users', require('./users'))",
      'users.js': "const router = require('express').Router()\nrouter.get('/:id', h)\nmodule.exports = router",
    })
    expect(routes).toEqual(['GET /users/:id'])
  })

  it('mounts several routers given in one call', async () => {
    const { routes } = await extract({ 'server.js': app("app.use('/api', require('./a'), auth, require('./b'))"), 'a.js': router('/a'), 'b.js': router('/b') })
    expect(routes).toEqual(['GET /api/a', 'GET /api/b'])
  })

  it('composes nested mounts, and one behind a middleware with no path', async () => {
    const { routes, gaps } = await extract({
      'server.js': app("const cors = require('cors')", "app.use(cors(), express.json(), require('./routes'))"),
      'routes/index.js': router('/health', 'const auth = (req, res, next) => next()', "router.use('/v1', auth, require('./v1'))"),
      'routes/v1.js': router('/me', "router.use(auth2, require('./deep'))", 'function auth2(req, res, next) { next() }'),
      'routes/deep.js': router('/deep'),
    })
    expect(routes).toEqual(['GET /health', 'GET /v1/deep', 'GET /v1/me'])
    expect(gaps).toEqual([])
  })
})

describe('an Express mount path NEAT can not read', () => {
  it.each([
    ['a template with a value', '`${base}/users`', NOT_READ],
    ['a sum', "base + '/users'", NOT_READ],
    ['a list of paths', "['/users', '/people']", NOT_READ],
    ['a pattern', '/^\\/users/', NOT_READ],
    ['a constant', 'PREFIX', NOT_READ],
  ])('%s is reported, and the routes below are marked', async (_label, expression, reason) => {
    const { routes, gaps } = await extract({
      'server.js': app("const PREFIX = '/users'", "app.get('/health', h)", `app.use(${expression}, require('./users'))`),
      'users.js': router('/:id', "router.use('/pets', require('./pets'))"),
      'pets.js': router('/:pet'),
    })
    expect(routes).toEqual(['GET /:id?', 'GET /:pet?', 'GET /health'])
    expect(gaps).toEqual([`server.js:5 ${expression}: ${reason}`])
  })

  it.each([
    ["const config = require('./config')", 'config.prefix'],
    ["const config = require('config')", "config.get('prefix')"],
    ["const { PREFIX } = require('@acme/settings')", 'PREFIX'],
    ["const auth = require('./auth')", 'auth'],
    ["const { apiPath } = require('./config')", "apiPath('v1')"],
  ])('%s: a value that may be a middleware is reported, and the route stays as it is', async (bind, first) => {
    const { routes, gaps } = await extract({ 'server.js': app(bind, `app.use(${first}, require('./users'))`), 'users.js': router('/users/:id') })
    expect(routes).toEqual(['GET /users/:id'])
    expect(gaps).toEqual([`server.js:4 ${first}: ${UNSURE}`])
  })

  it('reports nothing for a middleware that comes with no router', async () => {
    const { gaps } = await extract({ 'server.js': app("const auth = require('./auth')", 'app.use(auth, notFound)', "app.use('/x', auth)"), 'auth.js': 'module.exports = (req, res, next) => next()' })
    expect(gaps).toEqual([])
  })

  it('marks the routes of a router that a function builds, when it is mounted under a path', async () => {
    const built = { 'users.js': "const express = require('express')\nmodule.exports = (db) => {\n  const router = express.Router()\n  router.get('/:id', h)\n  return router\n}" }
    const under = await extract({ 'server.js': app("app.use('/users', require('./users')(db))"), ...built })
    expect(under.routes).toEqual(['GET /:id?'])
    expect(under.gaps).toEqual(["server.js:3 '/users': the router is built by a call"])
    resetGraph()
    const atRoot = await extract({ 'server.js': app("app.use(require('./users')(db))"), ...built })
    expect(atRoot).toEqual({ routes: ['GET /:id'], gaps: [] })
  })

  it('reports a router mounted at two paths, and marks it unless one of them is the root', async () => {
    const two = await extract({ 'server.js': app("app.use('/v1', require('./users'))", "app.use('/v2', require('./users'))"), 'users.js': router('/users') })
    expect(two.routes).toEqual(['GET /users?'])
    expect(two.gaps).toEqual(['users.js:1 users.js: mounted at more than one path: /v1, /v2'])
    resetGraph()
    const root = await extract({ 'server.js': app("app.use(require('./users'))", "app.use('/v2', require('./users'))") })
    expect(root.routes).toEqual(['GET /users'])
  })
})

describe('a route whose path the pass now reads', () => {
  it('leaves no route behind under its short path', async () => {
    const files = { 'users.js': router('/:id') }
    expect((await extract({ 'server.js': app("app.use(PREFIX(), require('./users'))"), ...files })).routes).toEqual(['GET /:id'])
    expect((await extract({ 'server.js': app("app.use('/users', require('./users'))") })).routes).toEqual(['GET /users/:id'])
    expect(getGraph().hasNode(routeId('web', 'GET', '/users/:id'))).toBe(true)
  })
})
