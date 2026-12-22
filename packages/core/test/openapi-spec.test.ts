import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadOpenApiSpec, normalizeSpecPath, serverPathPrefix } from '../src/openapi.js'

// The OpenAPI reader (ADR-297 decisions 1 and 2, policy-schema.md "Policy
// sources"). Every case writes real files under a temp scan root.

let root: string

function write(rel: string, text: string): void {
  const abs = path.join(root, rel)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, text, 'utf8')
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'openapi-spec-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('reading a spec', () => {
  it('reads OpenAPI 3.0 YAML: one operation per method, with operationId, line and response codes', async () => {
    write(
      'api/openapi.yaml',
      [
        'openapi: 3.0.3', // 1
        'info: { title: t, version: "1" }', // 2
        'paths:', // 3
        '  /users/{id}:', // 4
        '    get:', // 5
        '      operationId: getUser', // 6
        '      responses:', // 7
        "        '200': { description: ok }", // 8
        '        4XX: { description: client }', // 9
        '        default: { description: other }', // 10
        '    delete:', // 11
        '      responses:', // 12
        '        204: { description: gone }', // 13
        '  /users:', // 14
        '    post:', // 15
        '      responses:', // 16
        "        '201': { description: made }", // 17
        '  x-internal: {}', // 18
      ].join('\n'),
    )
    const r = await loadOpenApiSpec(root, 'api/openapi.yaml')
    expect(r.errors).toEqual([])
    expect(r.spec?.file).toBe('api/openapi.yaml')
    expect(r.spec?.pathsLine).toBe(3)
    expect(r.spec?.operations).toEqual([
      {
        method: 'GET',
        template: '/users/{id}',
        templates: ['/users/{id}'],
        operationId: 'getUser',
        file: 'api/openapi.yaml',
        line: 5,
        responses: ['200', '4XX', 'default'],
      },
      { method: 'DELETE', template: '/users/{id}', templates: ['/users/{id}'], file: 'api/openapi.yaml', line: 11, responses: ['204'] },
      { method: 'POST', template: '/users', templates: ['/users'], file: 'api/openapi.yaml', line: 15, responses: ['201'] },
    ])
  })

  it('reads OpenAPI 3.1 JSON with lines', async () => {
    write(
      'openapi.json',
      JSON.stringify(
        {
          openapi: '3.1.0',
          info: { title: 't', version: '1' },
          paths: { '/orders': { get: { operationId: 'listOrders', responses: { '200': { description: 'ok' } } } } },
        },
        null,
        2,
      ),
    )
    const r = await loadOpenApiSpec(root, './openapi.json')
    expect(r.errors).toEqual([])
    expect(r.spec?.file).toBe('openapi.json')
    expect(r.spec?.pathsLine).toBe(7)
    expect(r.spec?.operations).toEqual([
      {
        method: 'GET',
        template: '/orders',
        templates: ['/orders'],
        operationId: 'listOrders',
        file: 'openapi.json',
        line: 9,
        responses: ['200'],
      },
    ])
  })

  it('reads every one of the eight methods and nothing else on a path item', async () => {
    const methods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']
    write(
      'openapi.yaml',
      ['openapi: 3.0.0', 'paths:', '  /x:', '    summary: s', '    parameters: []', ...methods.map((m) => `    ${m}: { responses: {} }`)].join('\n'),
    )
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec?.operations.map((o) => o.method)).toEqual(methods.map((m) => m.toUpperCase()))
  })
})

describe('server prefixes', () => {
  it('takes the path of a server URL, with variables at their default; no path or / adds none', () => {
    expect(serverPathPrefix('https://api.example.com/v1')).toBe('/v1')
    expect(serverPathPrefix('https://api.example.com')).toBe('')
    expect(serverPathPrefix('https://api.example.com/')).toBe('')
    expect(serverPathPrefix('/')).toBe('')
    expect(serverPathPrefix('/api/')).toBe('/api')
    expect(serverPathPrefix('//cdn.example.com/base')).toBe('/base')
    expect(serverPathPrefix('{scheme}://{host}/{base}/v2', { scheme: 'https', host: 'h', base: 'svc' })).toBe('/svc/v2')
    expect(serverPathPrefix('http://localhost:8080/api?x=1')).toBe('/api')
  })

  it('joins the top-level server prefix to every path key', async () => {
    write(
      'openapi.yaml',
      [
        'openapi: 3.0.1',
        'servers:',
        '  - url: https://{region}.example.com/{version}',
        '    variables:',
        '      region: { default: eu }',
        '      version: { default: v1, enum: [v1, v2] }',
        'paths:',
        '  /pets: { get: { responses: {} } }',
      ].join('\n'),
    )
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec?.operations[0]?.template).toBe('/v1/pets')
    expect(r.spec?.operations[0]?.templates).toEqual(['/v1/pets'])
  })

  it('keeps one template per distinct prefix when there are several servers', async () => {
    write(
      'openapi.yaml',
      [
        'openapi: 3.0.1',
        'servers:',
        '  - url: https://a.example.com/api',
        '  - url: http://localhost:3000',
        '  - url: https://b.example.com/api',
        'paths:',
        '  /pets: { get: { responses: {} } }',
      ].join('\n'),
    )
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec?.operations[0]?.template).toBe('/api/pets')
    expect(r.spec?.operations[0]?.templates).toEqual(['/api/pets', '/pets'])
  })

  it('uses operation servers over path servers over top-level servers', async () => {
    write(
      'openapi.yaml',
      [
        'openapi: 3.1.0',
        'servers: [{ url: /top }]',
        'paths:',
        '  /a:',
        '    servers: [{ url: /path }]',
        '    get: { responses: {} }',
        '    post:',
        '      servers: [{ url: https://x.example.com/op }]',
        '      responses: {}',
        '  /b:',
        '    get: { responses: {} }',
      ].join('\n'),
    )
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec?.operations.map((o) => `${o.method} ${o.template}`)).toEqual(['GET /path/a', 'POST /op/a', 'GET /top/b'])
  })
})

describe('$ref', () => {
  it('resolves a local path-item ref and a relative-file one, with the line where the operation sits', async () => {
    write(
      'specs/openapi.yaml',
      [
        'openapi: 3.0.0',
        'paths:',
        "  /local: { $ref: '#/components/x-items/local' }",
        "  /remote-file: { $ref: './paths/items.yaml#/item' }",
        'components:',
        '  x-items:',
        '    local:',
        '      get:',
        '        responses:',
        "          '200': { $ref: '#/components/responses/Ok' }",
        '  responses:',
        '    Ok: { description: ok }',
      ].join('\n'),
    )
    write('specs/paths/items.yaml', ['item:', '  put:', '    operationId: putIt', '    responses: { 204: { description: x } }'].join('\n'))
    const r = await loadOpenApiSpec(root, 'specs/openapi.yaml')
    expect(r.errors).toEqual([])
    expect(r.spec?.operations).toEqual([
      { method: 'GET', template: '/local', templates: ['/local'], file: 'specs/openapi.yaml', line: 8, responses: ['200'] },
      {
        method: 'PUT',
        template: '/remote-file',
        templates: ['/remote-file'],
        operationId: 'putIt',
        file: 'specs/paths/items.yaml',
        line: 2,
        responses: ['204'],
      },
    ])
  })

  it('reports a remote ref and skips its part, never fetching it', async () => {
    write(
      'openapi.yaml',
      [
        'openapi: 3.0.0',
        'paths:',
        "  /far: { $ref: 'https://example.com/spec.yaml#/paths/~1far' }",
        '  /near: { get: { responses: {} } }',
      ].join('\n'),
    )
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec?.operations.map((o) => o.template)).toEqual(['/near'])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]?.file).toBe('openapi.yaml')
    expect(r.errors[0]?.message).toContain('openapi.yaml')
    expect(r.errors[0]?.message).toContain('remote $ref')
  })

  it('reports a ref that leaves the scan root and skips its part', async () => {
    write('openapi.yaml', ['openapi: 3.0.0', 'paths:', "  /out: { $ref: '../outside.yaml#/x' }"].join('\n'))
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec?.operations).toEqual([])
    expect(r.errors[0]?.message).toMatch(/openapi\.yaml: .*outside the scan root/)
  })

  it('keeps a response code whose ref is remote, and reports the ref', async () => {
    write(
      'openapi.yaml',
      ['openapi: 3.0.0', 'paths:', '  /a:', '    get:', '      responses:', "        '404': { $ref: 'http://example.com/r.yaml' }"].join('\n'),
    )
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec?.operations[0]?.responses).toEqual(['404'])
    expect(r.errors.map((e) => e.message)).toEqual([expect.stringContaining('remote $ref')])
  })

  it('stops at a ref cycle with an error naming the file', async () => {
    write(
      'openapi.yaml',
      [
        'openapi: 3.0.0',
        'paths:',
        "  /a: { $ref: '#/components/x/one' }",
        'components:',
        '  x:',
        "    one: { $ref: '#/components/x/two' }",
        "    two: { $ref: '#/components/x/one' }",
      ].join('\n'),
    )
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec?.operations).toEqual([])
    expect(r.errors[0]?.message).toMatch(/openapi\.yaml: .*ref cycle/)
  })

  it('reports a ref that names nothing', async () => {
    write('openapi.yaml', ['openapi: 3.0.0', 'paths:', "  /a: { $ref: '#/components/missing' }"].join('\n'))
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.errors[0]?.message).toContain('names nothing')
  })
})

describe('specs that are not read', () => {
  it('refuses swagger 2.0 with an error naming the file and the versions read', async () => {
    write('legacy/swagger.yaml', ['swagger: "2.0"', 'paths: {}'].join('\n'))
    const r = await loadOpenApiSpec(root, 'legacy/swagger.yaml')
    expect(r.spec).toBeNull()
    expect(r.errors).toEqual([
      { file: 'legacy/swagger.yaml', message: 'legacy/swagger.yaml: swagger 2.0 is not read; only OpenAPI 3.0 and 3.1 are read' },
    ])
  })

  it('refuses an OpenAPI version outside 3.0 and 3.1', async () => {
    write('openapi.yaml', ['openapi: 3.2.0', 'paths: {}'].join('\n'))
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec).toBeNull()
    expect(r.errors[0]?.message).toContain('only OpenAPI 3.0 and 3.1 are read')
  })

  it('reports a missing file, a parse error with its line, and a spec path outside the root', async () => {
    expect((await loadOpenApiSpec(root, 'nope.yaml')).errors[0]?.message).toBe('nope.yaml: file not found')
    write('bad.yaml', ['openapi: 3.0.0', 'paths:', '  /a: [unclosed'].join('\n'))
    const bad = await loadOpenApiSpec(root, 'bad.yaml')
    expect(bad.spec).toBeNull()
    expect(bad.errors[0]?.message).toMatch(/^bad\.yaml: line \d+: /)
    const out = await loadOpenApiSpec(root, '../elsewhere.yaml')
    expect(out.spec).toBeNull()
    expect(out.errors[0]?.message).toContain('outside the scan root')
  })

  it('normalises the path a policy names', () => {
    expect(normalizeSpecPath('./api/openapi.yaml')).toBe('api/openapi.yaml')
    expect(normalizeSpecPath('api//v1/../openapi.yaml')).toBe('api/openapi.yaml')
    expect(normalizeSpecPath('api\\openapi.yaml')).toBe('api/openapi.yaml')
  })
})
