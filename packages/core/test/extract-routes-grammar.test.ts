import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import { describe, expect, it } from 'vitest'
import { expressMountPrefixes, type ExpressMounts, nestjsRoutesFromSource, nextRoutesFromFile, serverRoutesFromSource } from '../src/extract/routes.js'
import { GRAMMAR_BY_EXT } from '../src/extract/symbols.js'

// The JS-family route readers parse a file with the grammar its extension names (neat#2368). Moving `.ts` /
// `.tsx` off the JavaScript grammar must not lose or rename a route the JavaScript grammar read: every route
// fixture is read through both, and the route ids must match. The only files allowed to differ are the ones
// written to show what the JavaScript grammar missed, and there the TypeScript reading may only add routes.

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(__dirname, 'fixtures')
const JS_FAMILY = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'])
const MISSED_BY_JAVASCRIPT = new Set([
  'routes/next-app/app/invoices/[invoiceId]/route.ts',
  'routes/fastify-server/typed.ts',
  'routes/next-app/app/webhooks/route.ts',
])

function parserFor(grammar: unknown): Parser {
  const p = new Parser()
  p.setLanguage(grammar as Parameters<Parser['setLanguage']>[0])
  return p
}
const javascript = parserFor(JavaScript)
const byExtension = new Map(Object.entries(GRAMMAR_BY_EXT).map(([ext, g]) => [ext, parserFor(g)]))

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(full)
    return JS_FAMILY.has(path.extname(entry.name)) ? [full] : []
  })
}

// Every reader, under every gate it can run with: an id is `reader:METHOD template@line`.
function routeIds(source: string, rel: string, parser: Parser): string[] {
  const ids: string[] = []
  const add = (reader: string, routes: { method: string; pathTemplate: string; line: number }[]) => {
    for (const r of routes) ids.push(`${reader}:${r.method} ${r.pathTemplate}@${r.line}`)
  }
  add('express', serverRoutesFromSource(source, parser, true, false, false))
  add('fastify', serverRoutesFromSource(source, parser, false, true, false))
  add('hono', serverRoutesFromSource(source, parser, false, false, true))
  add('nestjs', nestjsRoutesFromSource(source, parser))
  add('next', nextRoutesFromFile(source, rel, parser))
  return ids.sort()
}

/** The one prefix every router of the file is served under. */
const prefixOf = (m: ExpressMounts, file: string): string | undefined => m.files.get(file)?.other.prefixes[0]

describe('route readers read the same routes under the grammar the extension names (neat#2368)', () => {
  const files = sourceFiles(FIXTURES)

  it('has fixtures to compare', () => {
    expect(files.filter((f) => routeIds(fs.readFileSync(f, 'utf8'), path.relative(FIXTURES, f), javascript).length > 0).length).toBeGreaterThan(10)
  })

  it.each(files.map((f) => [path.relative(FIXTURES, f).split(path.sep).join('/'), f]))('%s', (rel, file) => {
    const source = fs.readFileSync(file, 'utf8')
    const own = byExtension.get(path.extname(file))!
    const before = routeIds(source, rel, javascript)
    const after = routeIds(source, rel, own)
    if (MISSED_BY_JAVASCRIPT.has(rel)) {
      expect(after).toEqual(expect.arrayContaining(before))
      expect(after.length).toBeGreaterThan(before.length)
    } else {
      expect(after).toEqual(before)
    }
  })
})

describe('the Express mount pass composes the same prefixes under either grammar (neat#2368)', () => {
  // Every fixture directory with a package.json is a service: run the whole-program mount pass over its
  // JS-family files with the JavaScript grammar pinned, then with the grammar each extension names.
  const services = (function find(dir: string): string[] {
    const here = fs.existsSync(path.join(dir, 'package.json')) ? [dir] : []
    return here.concat(
      fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name !== 'node_modules')
        .flatMap((e) => find(path.join(dir, e.name))),
    )
  })(FIXTURES)

  it('has services to compare', () => {
    expect(services.length).toBeGreaterThan(10)
  })

  it.each(services.map((d) => [path.relative(FIXTURES, d).split(path.sep).join('/'), d]))('%s', async (_rel, dir) => {
    const files = sourceFiles(dir).map((f) => ({ path: f, content: fs.readFileSync(f, 'utf8') }))
    const before = (await expressMountPrefixes(files, dir, null, () => javascript)).files
    const after = (await expressMountPrefixes(files, dir, null)).files
    expect(after).toEqual(before)
  })
})

describe('TypeScript shapes the readers take (neat#2368)', () => {
  const ts = byExtension.get('.ts')!

  it('keeps a NestJS method decorator across a comment before the method', () => {
    const source = [
      "import { Controller, Get, Post } from '@nestjs/common'",
      "@Controller('cats')",
      'export class CatsController {',
      "  @Get(':id')",
      '  // @UseGuards(AuthGuard)',
      '  async one(id: string): Promise<string> { return id }',
      '',
      "  @Post() // creates one",
      '  /** Body is validated upstream. */',
      '  async create(): Promise<void> {}',
      '}',
    ].join('\n')
    const routes = nestjsRoutesFromSource(source, ts).map((r) => `${r.method} ${r.pathTemplate}`)
    expect(routes).toEqual(['GET /cats/:id', 'POST /cats'])
  })

  it('unwraps `as` and `satisfies` around an Express path and a Fastify options object', () => {
    const source = [
      "app.get('/x' as const, h)",
      "fastify.route({ method: 'GET' as const, url: '/a', handler: h })",
      "fastify.route({ method: 'GET', url: '/b', handler: h } as RouteOptions)",
      "fastify.route({ method: ['PUT'] as const, url: '/c', handler: h } satisfies RouteOptions)",
    ].join('\n')
    expect(serverRoutesFromSource(source, ts, true, false, false).map((r) => `${r.method} ${r.pathTemplate}`)).toEqual(['GET /x'])
    expect(serverRoutesFromSource(source, ts, false, true, false).map((r) => `${r.method} ${r.pathTemplate}`)).toEqual([
      'GET /x', 'GET /a', 'GET /b', 'PUT /c',
    ])
  })

  it('composes the mount prefix of a typed Express app, which the JavaScript grammar left bare', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neat-typed-mount-'))
    try {
      const write = (name: string, lines: string[]) => {
        fs.writeFileSync(path.join(dir, name), lines.join('\n'))
        return { path: path.join(dir, name), content: lines.join('\n') }
      }
      const users = write('users.ts', ["import { Router } from 'express'", 'const users = Router()', "users.get('/users', h)", 'export default users'])
      const app = (typed: boolean) =>
        write('app.ts', [
          "import express from 'express'",
          "import users from './users'",
          typed ? 'const app: express.Express = express()' : 'const app = express()',
          "app.use('/api', users)",
        ])
      expect(prefixOf(await expressMountPrefixes([app(false), users], dir, null), 'users.ts')).toBe('/api')
      expect(prefixOf(await expressMountPrefixes([app(true), users], dir, null), 'users.ts')).toBe('/api')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads a mount through `!`, `as`, `satisfies` and parentheses, on the receiver and on the require (#2382 review)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neat-wrapped-mount-'))
    try {
      const write = (name: string, lines: string[]) => {
        fs.writeFileSync(path.join(dir, name), lines.join('\n'))
        return { path: path.join(dir, name), content: lines.join('\n') }
      }
      const cases: Array<[string, string[], string[]]> = [
        ['receiver !', ["const r = require('./r')", "app!.use('/api', r)"], ["r.get('/t', h)"]],
        ['router receiver !', ["const r = require('./r')", "app.use('/api', r)"], ["r!.get('/t', h)"]],
        ['require as', ["const r = require('./r') as Router", "app.use('/api', r)"], ["r.get('/t', h)"]],
        ['require !', ["const r = require('./r')!", "app.use('/api', r)"], ["r.get('/t', h)"]],
        // Semicolons: a line opening with `(` would otherwise continue the one before it.
        ['parenthesised', ["const r = (require('./r') as unknown) as Router;", "(app as any).use(('/api' as const), (r!));"], [";(r as any).get('/t', h)"]],
      ]
      for (const [label, app, router] of cases) {
        const files = [
          write('app.ts', ["const express = require('express')", 'const app = express()', ...app]),
          write('r.ts', ["const express = require('express')", 'const r = express.Router()', ...router, 'module.exports = r']),
        ]
        expect(prefixOf(await expressMountPrefixes(files, dir, null), 'r.ts'), label).toBe('/api')
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads a method or path with parentheses around its type wrappers', () => {
    const source = [
      "fastify.route({ method: ('GET' as const)!, url: '/a', handler: h })",
      "fastify.route({ method: ('PUT' as A) satisfies B, url: ('/b' as const), handler: h })",
    ].join('\n')
    expect(serverRoutesFromSource(source, ts, false, true, false).map((r) => `${r.method} ${r.pathTemplate}`)).toEqual(['GET /a', 'PUT /b'])
  })

  it('reads routes on a decorated abstract controller class, as the JavaScript grammar did', () => {
    const source = ["import { Controller, Get } from '@nestjs/common'", "@Controller('cats')", 'export abstract class Base {', "  @Get(':id')", '  one() {}', '}'].join('\n')
    expect(nestjsRoutesFromSource(source, ts).map((r) => `${r.method} ${r.pathTemplate}`)).toEqual(['GET /cats/:id'])
    expect(nestjsRoutesFromSource(source, javascript).map((r) => `${r.method} ${r.pathTemplate}`)).toEqual(['GET /cats/:id'])
  })

  it('composes the mounts the JavaScript grammar left bare, the ones whose route ids change (release note)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neat-gained-mount-'))
    try {
      const write = (name: string, lines: string[]) => {
        fs.writeFileSync(path.join(dir, name), lines.join('\n'))
        return { path: path.join(dir, name), content: lines.join('\n') }
      }
      const cases: Array<[string, string[], string[]]> = [
        ['typed binding', ['const app: express.Express = express()', "app.use('/api', r)"], ['const r = express.Router()', "r.get('/t', h)", 'export default r']],
        ['express() as Application', ['const app = express() as Application', "app.use('/api', r)"], ['const r = express.Router()', "r.get('/t', h)", 'export default r']],
        ['router cast as any', ['const app = express()', "app.use('/api', r as any)"], ['const r = express.Router()', "r.get('/t', h)", 'export default r']],
        ['typed route call', ['const app = express()', "app.use('/api', r)"], ['const r = express.Router()', "r.get<{ id: string }>('/t', h)", 'export default r']],
        ['export default as Router', ['const app = express()', "app.use('/api', r)"], ['const r = express.Router()', "r.get('/t', h)", 'export default r as Router']],
        ['export =', ['const app = express()', "app.use('/api', r)"], ['const r = express.Router()', "r.get('/t', h)", 'export = r']],
      ]
      for (const [label, app, router] of cases) {
        const files = [
          write('app.ts', ["import express from 'express'", "import r from './r'", ...app]),
          write('r.ts', ["import express from 'express'", ...router]),
        ]
        expect(prefixOf(await expressMountPrefixes(files, dir, null), 'r.ts'), `${label}, TypeScript grammar`).toBe('/api')
        expect(prefixOf(await expressMountPrefixes(files, dir, null, () => javascript), 'r.ts'), `${label}, JavaScript grammar`).toBeUndefined()
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
