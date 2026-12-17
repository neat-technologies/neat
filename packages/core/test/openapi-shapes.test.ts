import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadOpenApiSpec } from '../src/openapi.js'

// What the sandbox `openapi` check reads from a spec (sandbox-qa.md section 5): with `shapes`,
// where each operation's parameters, request body and responses sit once their refs are
// followed, and every file the spec read as plain data.

let root: string

function write(rel: string, text: string): void {
  const abs = path.join(root, rel)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, text, 'utf8')
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'openapi-shapes-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const SPEC = `openapi: 3.0.3
info: { title: t, version: "1" }
paths:
  /pets/{id}:
    parameters:
      - $ref: '#/components/parameters/Id'
      - { name: trace, in: header, schema: { type: string } }
    get:
      parameters:
        - { name: id, in: path, required: true, schema: { type: integer }, example: 7 }
        - { name: verbose, in: query, schema: { type: boolean } }
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema: { $ref: 'schemas/pet.yaml#/Pet' }
        '404': { $ref: '#/components/responses/NotFound' }
  /pets:
    $ref: 'paths/pets.yaml'
components:
  parameters:
    Id: { name: id, in: path, required: true, schema: { type: string } }
  responses:
    NotFound:
      description: gone
      content:
        application/json:
          schema: { type: object }
`

describe('loadOpenApiSpec with shapes', () => {
  beforeEach(() => {
    write('openapi.yaml', SPEC)
    write('schemas/pet.yaml', 'Pet:\n  type: object\n  properties:\n    tag: { $ref: "#/Tag" }\nTag: { type: string }\n')
    write(
      'paths/pets.yaml',
      "post:\n  requestBody:\n    content:\n      application/json:\n        schema: { $ref: '../schemas/pet.yaml#/Pet' }\n  responses:\n    '201': { description: made }\n",
    )
  })

  it('says where each parameter, request body and response sits, refs followed, an operation parameter replacing the path item one', async () => {
    const r = await loadOpenApiSpec(root, 'openapi.yaml', { shapes: true })
    expect(r.errors).toEqual([])
    const [get, post] = r.spec!.operations
    expect(get!.shapes).toEqual({
      parameters: [
        { file: 'openapi.yaml', pointer: '/paths/~1pets~1{id}/parameters/1' },
        { file: 'openapi.yaml', pointer: '/paths/~1pets~1{id}/get/parameters/0' },
        { file: 'openapi.yaml', pointer: '/paths/~1pets~1{id}/get/parameters/1' },
      ],
      responses: {
        '200': { file: 'openapi.yaml', pointer: '/paths/~1pets~1{id}/get/responses/200' },
        '404': { file: 'openapi.yaml', pointer: '/components/responses/NotFound' },
      },
    })
    // A `$ref`'d path item: its operations sit in the file it names.
    expect(post!.shapes).toEqual({
      parameters: [],
      requestBody: { file: 'paths/pets.yaml', pointer: '/post/requestBody' },
      responses: { '201': { file: 'paths/pets.yaml', pointer: '/post/responses/201' } },
    })
  })

  it('carries the version and every file it read, as plain data', async () => {
    const r = await loadOpenApiSpec(root, 'openapi.yaml', { shapes: true })
    expect(r.spec!.version).toBe('3.0')
    expect(Object.keys(r.spec!.documents!).sort()).toEqual(['openapi.yaml', 'paths/pets.yaml', 'schemas/pet.yaml'])
    expect((r.spec!.documents!['schemas/pet.yaml'] as { Tag: unknown }).Tag).toEqual({ type: 'string' })
  })

  it('reads 3.1 as 3.1', async () => {
    write('v31.yaml', 'openapi: 3.1.0\ninfo: { title: t, version: "1" }\npaths: {}\n')
    expect((await loadOpenApiSpec(root, 'v31.yaml', { shapes: true })).spec!.version).toBe('3.1')
  })

  it('marks a response with a ref beneath it that leaves the root, or names nothing, and reports each once', async () => {
    write(
      'bad.yaml',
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
              schema:
                type: object
                properties:
                  out: { $ref: '../../outside.yaml#/X' }
        '201':
          description: ok
          content:
            application/json:
              schema: { $ref: '#/components/schemas/Missing' }
        '202':
          description: ok
          content:
            application/json:
              schema:
                example: { $ref: 'nowhere.yaml' }
                type: object
`,
    )
    const r = await loadOpenApiSpec(root, 'bad.yaml', { shapes: true })
    const op = r.spec!.operations[0]!
    expect(op.shapes!.responses['200']).toEqual({ file: 'bad.yaml', pointer: '/paths/~1a/get/responses/200', unresolved: true })
    expect(op.shapes!.responses['201']).toEqual({ file: 'bad.yaml', pointer: '/paths/~1a/get/responses/201', unresolved: true })
    // A `$ref` key inside an example is data, never followed.
    expect(op.shapes!.responses['202']).toEqual({ file: 'bad.yaml', pointer: '/paths/~1a/get/responses/202' })
    expect(r.errors.map((e) => e.message)).toEqual([
      'bad.yaml: $ref "../../outside.yaml#/X" resolves outside the scan root',
      'bad.yaml: $ref "#/components/schemas/Missing" names nothing in bad.yaml',
    ])
  })

  it('treats every key under properties as a name, so a property called $ref or example is still searched', async () => {
    write(
      'names.yaml',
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
              schema:
                properties:
                  example: { $ref: '#/components/schemas/Gone' }
`,
    )
    const r = await loadOpenApiSpec(root, 'names.yaml', { shapes: true })
    expect(r.spec!.operations[0]!.shapes!.responses['200']!.unresolved).toBe(true)
  })

  it('adds nothing without shapes', async () => {
    const r = await loadOpenApiSpec(root, 'openapi.yaml')
    expect(r.spec!.version).toBeUndefined()
    expect(r.spec!.documents).toBeUndefined()
    expect(r.spec!.operations.every((o) => o.shapes === undefined)).toBe(true)
  })
})
