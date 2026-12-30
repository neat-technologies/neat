import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadOpenApiSpec, type OpenApiSpec } from '../src/openapi.js'
import type { AppResponse } from '../src/sandbox/app.js'
import { mediaKeyFor, OpenApiResponseJudge, responseKeyFor } from '../src/sandbox/openapi-validate.js'

// Judging an answer against an operation's declared response (sandbox-qa.md section 5): the
// status picks the response, the media type its content, and a JSON body is validated by Ajv
// with the dialect of the spec's version.

let root: string
function write(rel: string, text: string): void {
  const abs = path.join(root, rel)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, text, 'utf8')
}
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'openapi-validate-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

async function specOf(version: '3.0.3' | '3.1.0', schemas: string, extra = ''): Promise<OpenApiSpec> {
  write(
    'openapi.yaml',
    `openapi: ${version}
info: { title: t, version: "1" }
paths:
  /thing:
    get:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Thing' }
        4XX:
          description: client
          content:
            application/problem+json:
              schema: { type: object, required: [title] }
        default: { description: other }
    head:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Thing' }
${extra}components:
  schemas:
${schemas}`,
  )
  const r = await loadOpenApiSpec(root, 'openapi.yaml', { shapes: true })
  expect(r.spec).not.toBeNull()
  return r.spec!
}

const json = (status: number, value: unknown, contentType = 'application/json'): AppResponse => ({ status, contains: null, contentType, body: { value } })
const get = (spec: OpenApiSpec) => spec.operations.find((o) => o.method === 'GET')!

describe('picking the declared response', () => {
  it('takes the exact code, then the range, then default', () => {
    expect(responseKeyFor(['200', '4XX', 'default'], 200)).toBe('200')
    expect(responseKeyFor(['200', '4xx', 'default'], 404)).toBe('4xx')
    expect(responseKeyFor(['200', '4XX', 'default'], 500)).toBe('default')
    expect(responseKeyFor(['200'], 500)).toBeUndefined()
    expect(responseKeyFor(['4XX', 'default', '404'], 404)).toBe('404')
  })

  it('matches a media type exactly, then by type, then */*', () => {
    expect(mediaKeyFor(['text/*', 'application/json; charset=utf-8'], 'application/json')).toBe('application/json; charset=utf-8')
    expect(mediaKeyFor(['*/*', 'text/*'], 'text/plain')).toBe('text/*')
    expect(mediaKeyFor(['*/*'], 'image/png')).toBe('*/*')
    expect(mediaKeyFor(['application/json'], 'text/html')).toBeUndefined()
  })
})

describe('judging an answer', () => {
  const thing30 = `    Thing:
      type: object
      required: [id, name]
      properties:
        id: { type: integer, minimum: 0, exclusiveMinimum: true }
        name: { type: string, nullable: true }
        nick: { nullable: true, allOf: [{ type: string }] }
        kind: { type: string, enum: [cat], nullable: true }
        at: { type: string, format: date-time }
        addr: { $ref: 'common.yaml#/Address' }
`

  beforeEach(() => {
    write('common.yaml', 'Address:\n  type: object\n  properties:\n    zip: { type: string, maxLength: 3 }\n')
  })

  it('passes a body that meets its 3.0 schema, null allowed where nullable sits beside a type', async () => {
    const judge = new OpenApiResponseJudge(await specOf('3.0.3', thing30))
    expect(judge.judge(get(await specOf('3.0.3', thing30)), json(200, { id: 1, name: null, at: '2020-01-01T00:00:00Z', addr: { zip: '123' } }))).toEqual({
      violates: false,
      validated: true,
    })
  })

  it('reads 3.0 by its own rules: nullable with no type adds nothing, an enum still refuses null, a boolean exclusiveMinimum holds', async () => {
    const spec = await specOf('3.0.3', thing30)
    const judge = new OpenApiResponseJudge(spec)
    const r = judge.judge(get(spec), json(200, { id: 0, name: 'a', nick: null, kind: null }))
    expect(r).toEqual({
      violates: true,
      problem: 'schema',
      schemaPaths: [
        'openapi.yaml#/components/schemas/Thing/properties/id/minimum',
        'openapi.yaml#/components/schemas/Thing/properties/nick/allOf/0/type',
        'openapi.yaml#/components/schemas/Thing/properties/kind/enum',
      ],
    })
  })

  it('names a failing keyword in a referenced file by that file, and a format by its keyword', async () => {
    const spec = await specOf('3.0.3', thing30)
    const r = new OpenApiResponseJudge(spec).judge(get(spec), json(200, { id: 1, name: 'a', at: 'yesterday', addr: { zip: '12345' } }))
    expect(r).toEqual({
      violates: true,
      problem: 'schema',
      schemaPaths: ['openapi.yaml#/components/schemas/Thing/properties/at/format', 'common.yaml#/Address/properties/zip/maxLength'],
    })
  })

  it('validates 3.1 as JSON Schema 2020-12: a null type in the list, nullable ignored, a numeric exclusiveMinimum', async () => {
    const thing31 = `    Thing:
      type: object
      required: [id]
      properties:
        id: { type: integer, exclusiveMinimum: 0 }
        name: { type: [string, 'null'] }
        legacy: { type: string, nullable: true }
        tags: { type: array, prefixItems: [{ type: string }], items: false }
`
    const spec = await specOf('3.1.0', thing31)
    const judge = new OpenApiResponseJudge(spec)
    expect(judge.judge(get(spec), json(200, { id: 1, name: null, tags: ['a'] }))).toEqual({ violates: false, validated: true })
    const r = judge.judge(get(spec), json(200, { id: 0, legacy: null, tags: ['a', 'b'] }))
    expect(r.violates).toBe(true)
    expect(r.violates && r.schemaPaths).toEqual([
      'openapi.yaml#/components/schemas/Thing/properties/id/exclusiveMinimum',
      'openapi.yaml#/components/schemas/Thing/properties/legacy/type',
      'openapi.yaml#/components/schemas/Thing/properties/tags/items',
    ])
  })

  it('never names a body key or value, even one a schema keys a map by', async () => {
    const spec = await specOf('3.0.3', '    Thing:\n      type: object\n      additionalProperties: { type: integer }\n')
    const r = new OpenApiResponseJudge(spec).judge(get(spec), json(200, { 'alice@example.com': 'secret-value' }))
    expect(r).toEqual({ violates: true, problem: 'schema', schemaPaths: ['openapi.yaml#/components/schemas/Thing/additionalProperties/type'] })
    expect(JSON.stringify(r)).not.toMatch(/alice|secret/)
  })

  it('caps the schema paths at five', async () => {
    const props = Array.from({ length: 8 }, (_, i) => `        p${i}: { type: integer }`).join('\n')
    const spec = await specOf('3.0.3', `    Thing:\n      type: object\n      properties:\n${props}\n`)
    const body = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`p${i}`, 'x']))
    const r = new OpenApiResponseJudge(spec).judge(get(spec), json(200, body))
    expect(r.violates && r.schemaPaths?.length).toBe(5)
  })

  it('judges status, media type and the body read', async () => {
    const spec = await specOf('3.0.3', thing30)
    const judge = new OpenApiResponseJudge(spec)
    const op = get(spec)
    expect(judge.judge(op, { status: null, contains: null })).toEqual({ violates: true, problem: 'no-answer' })
    // The 4XX response, its own media type and schema.
    expect(judge.judge(op, json(404, {}, 'application/problem+json'))).toMatchObject({ violates: true, problem: 'schema' })
    expect(judge.judge(op, json(404, { title: 'x' }, 'application/problem+json'))).toEqual({ violates: false, validated: true })
    expect(judge.judge(op, json(404, { title: 'x' }))).toEqual({ violates: true, problem: 'media-type-undeclared' })
    expect(judge.judge(op, { status: 200, contains: null, contentType: null })).toEqual({ violates: true, problem: 'media-type-undeclared' })
    expect(judge.judge(op, { status: 200, contains: null, contentType: 'application/json', body: { error: 'not-json' } })).toEqual({ violates: true, problem: 'body-not-json' })
    expect(judge.judge(op, { status: 200, contains: null, contentType: 'application/json', body: { error: 'empty' } })).toEqual({ violates: true, problem: 'body-not-json' })
    expect(judge.judge(op, { status: 200, contains: null, contentType: 'application/json', body: { error: 'too-large' } })).toEqual({ violates: false, validated: false, unjudged: 'too-large' })
    // `default` declares no content: status alone.
    expect(judge.judge(op, { status: 503, contains: null, contentType: 'text/html' })).toEqual({ violates: false, validated: false })
    const head = spec.operations.find((o) => o.method === 'HEAD')!
    // HEAD has no body, whatever the response declares.
    expect(judge.judge(head, { status: 200, contains: null, contentType: 'application/json' })).toEqual({ violates: false, validated: false })
    expect(judge.judge(head, { status: 404, contains: null })).toEqual({ violates: true, problem: 'status-undeclared' })
  })

  it('does not judge a body whose schema has a ref that did not resolve, or one Ajv cannot compile', async () => {
    const spec = await specOf('3.0.3', "    Thing: { $ref: '../escape.yaml#/X' }\n")
    expect(new OpenApiResponseJudge(spec).judge(get(spec), json(200, {}))).toEqual({ violates: false, validated: false, unjudged: 'schema-unusable' })
    const bad = await specOf('3.0.3', "    Thing: { type: string, pattern: '(' }\n")
    expect(new OpenApiResponseJudge(bad).judge(get(bad), json(200, 'x'))).toEqual({ violates: false, validated: false, unjudged: 'schema-unusable' })
  })

  it('never compiles a schema whose ref left the root, even where the made-up URI would land on a file the spec read', async () => {
    write('common.yaml', 'Ok: { type: object }\n')
    write(
      'api/openapi.yaml',
      `openapi: 3.0.3
info: { title: t, version: "1" }
paths:
  /a:
    get:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { $ref: '../../common.yaml#/Ok' }
        '201':
          description: ok
          content:
            application/json:
              schema: { $ref: '../common.yaml#/Ok' }
`,
    )
    const spec = (await loadOpenApiSpec(root, 'api/openapi.yaml', { shapes: true })).spec!
    const judge = new OpenApiResponseJudge(spec)
    expect(judge.judge(spec.operations[0]!, json(200, 'not an object'))).toEqual({ violates: false, validated: false, unjudged: 'schema-unusable' })
    expect(judge.judge(spec.operations[0]!, json(201, 'not an object'))).toMatchObject({ violates: true, schemaPaths: ['common.yaml#/Ok/type'] })
  })

  it('leaves out a file Ajv refuses, judging nothing that refers into it, instead of throwing', async () => {
    write('one.yaml', '$id: "https://example.com/shared"\ntype: object\n')
    write('two.yaml', '$id: "https://example.com/shared"\ntype: object\n')
    const spec = await specOf('3.1.0', "    Thing: { allOf: [{ $ref: 'one.yaml' }, { $ref: 'two.yaml' }] }\n")
    expect(Object.keys(spec.documents!).sort()).toEqual(['one.yaml', 'openapi.yaml', 'two.yaml'])
    const judge = new OpenApiResponseJudge(spec)
    expect(judge.judge(get(spec), json(200, {}))).toEqual({ violates: false, validated: false, unjudged: 'schema-unusable' })
  })

  it('leaves the caller\'s spec as it was', async () => {
    const spec = await specOf('3.0.3', thing30)
    const before = JSON.stringify(spec.documents)
    new OpenApiResponseJudge(spec).judge(get(spec), json(200, { id: 1, name: 'a' }))
    expect(JSON.stringify(spec.documents)).toBe(before)
  })
})
