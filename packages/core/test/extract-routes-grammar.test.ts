import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import { describe, expect, it } from 'vitest'
import { expressMountPrefixes, nestjsRoutesFromSource, nextRoutesFromFile, serverRoutesFromSource } from '../src/extract/routes.js'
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
      expect((await expressMountPrefixes([app(false), users], dir, null)).get('users.ts')).toBe('/api')
      expect((await expressMountPrefixes([app(true), users], dir, null)).get('users.ts')).toBe('/api')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
