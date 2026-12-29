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

const NOT_READ = 'the mount path is not a plain string'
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

  it('keeps the paths it can read beside one it can not', async () => {
    const files = { 'users.js': router('/:id') }
    for (const second of ["app.use(PREFIX, require('./users'))", "app.use([PREFIX, '/users'], require('./users'))"]) {
      resetGraph()
      const { routes, gaps } = await extract({ 'server.js': app("const PREFIX = '/v2'", "app.use('/users', require('./users'))", second), ...files })
      expect(routes, second).toEqual(['GET /users/:id'])
      expect(gaps, second).toEqual([expect.stringContaining(`server.js:5 `)])
    }
  })
})

describe('an Express router mounted at more than one path', () => {
  const users = { 'users.js': router('/users') }
  const local = "const users = require('./users')"
  const mw = 'function auth(req, res, next) { next() }'
  it.each<[string, string[], Record<string, string>, string[]]>([
    ['by name, then inline', [local, "app.use('/api', users)", "app.use('/v1', require('./users'))"], {}, ['/api/users', '/v1/users']],
    ['by name twice', [local, "app.use('/api', users)", "app.use('/v1', users)"], {}, ['/api/users', '/v1/users']],
    ['inline twice', ["app.use('/api', require('./users'))", "app.use('/v1', require('./users'))"], {}, ['/api/users', '/v1/users']],
    ['at the root too', [local, "app.use('/api', users)", 'app.use(users)'], {}, ['/api/users', '/users']],
    ['in a list of handlers', [local, "app.use('/api', users)", "app.use('/v1', [log, users])"], {}, ['/api/users', '/v1/users']],
    ['at a list of paths', ["app.use(['/api', '/v1'], require('./users'))"], {}, ['/api/users', '/v1/users']],
    ['behind a middleware of the same file', [local, mw, "app.use('/api', users)", 'app.use(auth, users)'], {}, ['/api/users', '/users']],
    ['in a second app file', [local, "app.use('/api', users)"], { 'dev.js': app("app.use('/dev', require('./users'))") }, ['/api/users', '/dev/users']],
    ['below another router', [local, "app.use('/api', users)", "app.use('/teams', require('./teams'))"], { 'teams.js': router('/', "router.use('/:id', require('./users'))") }, ['/api/users', '/teams', '/teams/:id/users']],
  ])('%s: its routes are declared at every one', async (_label, mounts, files, expected) => {
    const { routes, gaps } = await extract({ 'server.js': app(...mounts), ...users, ...files })
    expect(routes).toEqual(expected.map((p) => `GET ${p}`))
    expect(gaps).toEqual([])
  })

  it('gives each router of one file its own path', async () => {
    const two = "const express = require('express')\nconst a = express.Router()\nconst b = express.Router()\na.get('/x', h).get('/x2', h)\nb.get('/y', h)\nmodule.exports = { a, b }"
    const { routes, gaps } = await extract({ 'server.js': app("const { a } = require('./r')", "app.use('/a', a)", "app.use('/b', require('./r').b)"), 'r.js': two })
    expect(routes).toEqual(['GET /a/x', 'GET /a/x2', 'GET /b/y'])
    expect(gaps).toEqual([])
  })

  it("places a router in the app's own file, and an app that another one mounts", async () => {
    const { routes, gaps } = await extract({
      'server.js': app("app.get('/health', h)", 'const api = express.Router()', "api.get('/me', h)", "app.use('/api', api)", "app.use('/admin', require('./admin'))"),
      'admin.js': "const express = require('express')\nconst admin = express()\nadmin.get('/stats', h)\nmodule.exports = admin",
    })
    expect(routes).toEqual(['GET /admin/stats', 'GET /api/me', 'GET /health'])
    expect(gaps).toEqual([])
  })

  it("doesn't guess between two routers of the same name", async () => {
    const same = "const express = require('express')\nexports.a = () => 1\nfunction one() { const router = express.Router(); router.get('/x', h); return router }\nfunction two() { const router = express.Router(); router.get('/y', h); return router }\nexports.router = router"
    const { routes, gaps } = await extract({ 'server.js': app("app.use('/a', require('./r').router)", "app.use('/b', require('./r').router)"), 'r.js': same })
    expect(routes).toEqual(['GET /x?', 'GET /y?'])
    expect(gaps).toEqual(['r.js:1 router: more than one router is named router'])
  })

  it('follows a limited number of mounts below an app, and says so', async () => {
    const files: Record<string, string> = { 'server.js': app("app.use('/api', require('./r0'))") }
    for (let i = 0; i < 30; i++) files[`r${i}.js`] = router(`/own${i}`, ...(i < 29 ? [`router.use('/d', require('./r${i + 1}'))`] : []))
    const { routes, gaps } = await extract(files)
    expect(routes).toContain(`GET /api${'/d'.repeat(23)}/own23`)
    expect(routes.filter((r) => r.endsWith('?')).sort()).toEqual([24, 25, 26, 27, 28, 29].map((i) => `GET /own${i}?`))
    expect(gaps).toEqual(['r24.js:1 r24.js: mounted deeper than NEAT follows'])
  })

  it('stops at a limit and says so', async () => {
    const many = Array.from({ length: 40 }, (_, i) => `app.use('/p${i}', require('./users'))`)
    const { routes, gaps } = await extract({ 'server.js': app(...many), ...users })
    expect(routes).toHaveLength(32)
    expect(gaps).toEqual(['users.js:1 users.js: mounted at more paths than NEAT follows'])
  })
})

describe('Express routers that mount each other', () => {
  const mounting = (route: string, at: string, file: string, inline: boolean) =>
    ["const express = require('express')", 'const router = express.Router()', 'module.exports = router', `router.get('${route}', h)`, inline ? `router.use('${at}', require('${file}'))` : `const other = require('${file}')\nrouter.use('${at}', other)`].join('\n')

  it.each([['inline', true], ['by name', false]])('are followed for one lap, %s', async (_label, inline) => {
    const { routes, gaps } = await extract({
      'server.js': app("app.use('/users', require('./users'))", "app.use('/posts', require('./posts'))"),
      'users.js': mounting('/all', '/:id/posts', './posts', inline),
      'posts.js': mounting('/new', '/:id/author', './users', inline),
    })
    expect(routes).toEqual(['GET /posts/:id/author/all', 'GET /posts/new', 'GET /users/:id/posts/new', 'GET /users/all'])
    expect(gaps).toEqual([])
  })

  it.each([
    ['inline', "const router = require('express').Router()\nmodule.exports = router\nrouter.get('/p', h)\nrouter.use('/again', require('./a'))"],
    ['by name', "const router = require('express').Router()\nrouter.get('/p', h)\nrouter.use('/again', router)\nmodule.exports = router"],
  ])('one that mounts itself, %s', async (_label, text) => {
    expect((await extract({ 'server.js': app("app.use('/api', require('./a'))"), 'a.js': text })).routes).toEqual(['GET /api/p'])
  })

  it('two apps that mount each other', async () => {
    const sub = (route: string, at: string, file: string) => `const app = require('express')()\nmodule.exports = app\napp.get('${route}', h)\napp.use('${at}', require('${file}'))`
    expect((await extract({ 'a.js': sub('/x', '/b', './b'), 'b.js': sub('/y', '/a', './a') })).routes).toEqual(['GET /b/y', 'GET /x'])
  })

  it('a dozen that all mount each other, without following every order', async () => {
    const n = 12
    const files: Record<string, string> = { 'server.js': app("app.use('/r', require('./r0'))") }
    for (let i = 0; i < n; i++) files[`r${i}.js`] = router('/own', ...Array.from({ length: n }, (_, j) => `router.use('/${j}', require('./r${j}'))`))
    const start = Date.now()
    const { routes, gaps } = await extract(files)
    expect(Date.now() - start).toBeLessThan(10_000)
    expect(routes.length).toBeLessThanOrEqual(n * 32)
    expect(gaps.length).toBeGreaterThan(0)
    for (const gap of gaps) expect(gap).toMatch(/mounted at more paths than NEAT follows$/)
  })
})

describe('a route whose path the pass now reads', () => {
  it('leaves no route behind under its short path', async () => {
    const files = { 'users.js': router('/:id') }
    expect((await extract({ 'server.js': app("app.use(PREFIX(), require('./users'))"), ...files })).routes).toEqual(['GET /:id'])
    expect((await extract({ 'server.js': app("app.use('/users', require('./users'))") })).routes).toEqual(['GET /users/:id'])
    expect(getGraph().hasNode(routeId('web', 'GET', '/users/:id'))).toBe(true)
  })
  it('follows a mount that is added, moved and taken away', async () => {
    const files = { 'users.js': router('/:id') }
    const step = async (...mounts: string[]) => (await extract({ 'server.js': app(...mounts), ...files })).routes
    expect(await step("app.use('/users', require('./users'))")).toEqual(['GET /users/:id'])
    expect(await step("app.use('/users', require('./users'))", "app.use('/v1', require('./users'))")).toEqual(['GET /users/:id', 'GET /v1/:id'])
    expect(await step("app.use('/v1', require('./users'))")).toEqual(['GET /v1/:id'])
    expect(await step('app.use(`${base}/v1`, require("./users"))')).toEqual(['GET /:id?'])
    expect(await step("app.get('/health', h)")).toEqual(['GET /:id', 'GET /health'])
  })
})
