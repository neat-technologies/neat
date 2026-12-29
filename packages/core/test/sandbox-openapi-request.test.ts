import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadOpenApiSpec, type OpenApiSpec } from '../src/openapi.js'
import { buildOpenApiRequest, standInFor } from '../src/sandbox/openapi-request.js'

// The request the sandbox `openapi` check sends for an operation (sandbox-qa.md section 5):
// the spec's examples first, then what the schema names, then stand-ins.

let root: string
function write(rel: string, text: string): void {
  const abs = path.join(root, rel)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, text, 'utf8')
}
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'openapi-request-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

async function load(text: string): Promise<OpenApiSpec> {
  write('openapi.yaml', text)
  const r = await loadOpenApiSpec(root, 'openapi.yaml', { shapes: true })
  return r.spec!
}
const opOf = (spec: OpenApiSpec, method: string, template: string) => spec.operations.find((o) => o.method === method && o.template === template)!

describe('building a request from the spec', () => {
  it('fills path parameters from examples, then the schema, then the stand-in 1', async () => {
    const spec = await load(`openapi: 3.0.3
info: { title: t, version: "1" }
servers: [{ url: 'https://api.example.com/v1' }]
paths:
  /a/{id}/{kind}/{sort}/{slug}/{n}/{undeclared}:
    get:
      parameters:
        - { name: id, in: path, required: true, example: 'a b' }
        - name: kind
          in: path
          required: true
          examples: { first: { $ref: '#/components/examples/Kind' } }
        - { name: sort, in: path, required: true, schema: { type: string, enum: [asc, desc] } }
        - { name: slug, in: path, required: true, schema: { type: string, example: hello } }
        - { name: n, in: path, required: true, schema: { type: integer } }
      responses: { '200': { description: ok } }
components:
  examples:
    Kind: { value: cat }
`)
    const r = buildOpenApiRequest(spec, spec.operations[0]!)
    expect(r.request).toEqual({ method: 'GET', path: '/v1/a/a%20b/cat/asc/hello/1/1', json: true })
    expect(r.standIn).toBe(true)
  })

  it('flags a declared path parameter the spec gives no value as a stand-in', async () => {
    const spec = await load(`openapi: 3.0.3
info: { title: t, version: "1" }
paths:
  /a/{n}:
    get:
      parameters: [{ name: n, in: path, required: true, schema: { type: integer } }]
      responses: { '200': { description: ok } }
`)
    expect(buildOpenApiRequest(spec, spec.operations[0]!)).toEqual({ request: { method: 'GET', path: '/a/1', json: true }, standIn: true })
  })

  it('uses no stand-in when the spec gives every value', async () => {
    const spec = await load(`openapi: 3.0.3
info: { title: t, version: "1" }
paths:
  /a/{id}:
    get:
      parameters: [{ name: id, in: path, required: true, schema: { type: integer, default: 3 } }]
      responses: { '200': { description: ok } }
`)
    expect(buildOpenApiRequest(spec, spec.operations[0]!)).toEqual({ request: { method: 'GET', path: '/a/3', json: true }, standIn: false })
  })

  it('sends a query, header or cookie parameter when required or exampled, never the ignored headers', async () => {
    const spec = await load(`openapi: 3.0.3
info: { title: t, version: "1" }
paths:
  /search:
    get:
      parameters:
        - { name: q, in: query, required: true, schema: { type: string, format: email } }
        - { name: page, in: query, schema: { type: integer }, example: 2 }
        - { name: tags, in: query, example: [a, b] }
        - { name: limit, in: query, schema: { type: integer, default: 10 } }
        - { name: X-Tenant, in: header, required: true, schema: { type: string, enum: [acme] } }
        - { name: Authorization, in: header, required: true, example: 'Bearer real' }
        - { name: Accept, in: header, required: true, example: text/html }
        - { name: session, in: cookie, required: true, schema: { type: integer } }
      responses: { '200': { description: ok } }
`)
    const r = buildOpenApiRequest(spec, spec.operations[0]!)
    expect(r.request).toEqual({
      method: 'GET',
      path: '/search?q=user%40example.com&page=2&tags=a&tags=b',
      json: true,
      headers: { 'X-Tenant': 'acme', Cookie: 'session=1' },
    })
    expect(r.standIn).toBe(true)
  })

  it('sends a JSON body for a method that carries one: the example, else a stand-in from the schema', async () => {
    write('schemas.yaml', `Pet:
  type: object
  required: [name, born, tags, owner, size]
  properties:
    name: { type: string, minLength: 3 }
    born: { type: string, format: date }
    tags: { type: array, minItems: 1, items: { type: string } }
    owner: { allOf: [{ type: object, required: [id], properties: { id: { type: integer, minimum: 5 } } }] }
    size: { oneOf: [{ type: number }, { type: string }] }
    optional: { type: string }
`)
    const spec = await load(`openapi: 3.0.3
info: { title: t, version: "1" }
paths:
  /pets:
    post:
      requestBody:
        content:
          application/json:
            example: { name: rex }
      responses: { '201': { description: ok } }
    put:
      requestBody:
        content:
          application/json; charset=utf-8:
            schema: { $ref: 'schemas.yaml#/Pet' }
      responses: { '200': { description: ok } }
    get:
      requestBody:
        content: { application/json: { example: { no: body } } }
      responses: { '200': { description: ok } }
`)
    const post = buildOpenApiRequest(spec, opOf(spec, 'POST', '/pets'))
    expect(post).toEqual({ request: { method: 'POST', path: '/pets', json: true, body: '{"name":"rex"}', headers: { 'Content-Type': 'application/json' } }, standIn: false })
    const put = buildOpenApiRequest(spec, opOf(spec, 'PUT', '/pets'))
    expect(put.standIn).toBe(true)
    expect(JSON.parse(put.request.body!)).toEqual({ name: 'xxx', born: '2020-01-01', tags: ['x'], owner: { id: 5 }, size: 1 })
    expect(put.request.headers).toEqual({ 'Content-Type': 'application/json' })
    // GET never carries a body.
    expect(buildOpenApiRequest(spec, opOf(spec, 'GET', '/pets')).request.body).toBeUndefined()
  })

  it('gives no stand-in for a ref the spec did not read, and never leaves the files it read', async () => {
    const spec = await load(`openapi: 3.0.3
info: { title: t, version: "1" }
paths: {}
`)
    const docs = spec.documents!
    expect(standInFor(docs, { file: 'openapi.yaml', value: { $ref: 'https://example.com/schema.json' } })).toBeUndefined()
    expect(standInFor(docs, { file: 'openapi.yaml', value: { $ref: '../../etc/passwd' } })).toBeUndefined()
    expect(standInFor(docs, { file: 'openapi.yaml', value: { type: 'boolean' } })).toBe(true)
  })
})
