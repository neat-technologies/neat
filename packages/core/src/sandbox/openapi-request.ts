import path from 'node:path'
import type { OpenApiOperation, OpenApiSpec, SpecLocation } from '../openapi.js'
import type { AppRequest } from './app.js'
import { isJsonMedia, readPointer } from './openapi-validate.js'

// The request the sandbox `openapi` check sends for one operation (sandbox-qa.md section 5):
// built from the spec's parameters and examples, with stand-in values for the rest, as the
// `routes` check fills a path. Read from the spec's files as plain data (OpenApiSpec.documents),
// refs followed between them; a ref to anything the spec didn't read gives no value, never a
// fetch.

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

// Header parameters OpenAPI says are ignored: the request's own negotiation and credentials.
const IGNORED_HEADERS = new Set(['accept', 'content-type', 'authorization'])
const MAX_DEPTH = 8

/** A value in the spec's files with the file it sits in, so a ref inside it resolves from there. */
interface Placed {
  file: string
  value: unknown
}

/**
 * Follows a chain of `$ref`s in plain data from `file`. A local pointer stays in the file; a
 * relative file resolves beside it. Anything else (a remote ref, a file outside what the spec
 * read, a pointer that names nothing, a cycle) gives undefined.
 */
export function follow(documents: Record<string, unknown>, at: Placed): Placed | undefined {
  let cur = at
  for (let hops = 0; hops < 32; hops++) {
    if (!isObject(cur.value) || typeof cur.value.$ref !== 'string') return cur
    const ref = cur.value.$ref
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//')) return undefined
    const hash = ref.indexOf('#')
    const filePart = hash === -1 ? ref : ref.slice(0, hash)
    const pointer = hash === -1 ? '' : ref.slice(hash + 1)
    let file = cur.file
    if (filePart !== '') {
      let decoded = filePart
      try {
        decoded = decodeURI(filePart)
      } catch {
        // Read as written.
      }
      file = path.posix.normalize(path.posix.join(path.posix.dirname(cur.file), decoded.replace(/\\/g, '/')))
    }
    if (!(file in documents)) return undefined
    let decodedPointer = pointer
    try {
      decodedPointer = decodeURIComponent(pointer)
    } catch {
      // Read as written.
    }
    const value = readPointer(documents[file], decodedPointer)
    if (value === undefined) return undefined
    cur = { file, value }
  }
  return undefined
}

const at = (documents: Record<string, unknown>, loc: SpecLocation): Placed | undefined => {
  const value = readPointer(documents[loc.file], loc.pointer)
  return value === undefined ? undefined : { file: loc.file, value }
}

// An example written on a Parameter or Media Type object: `example`, else the first entry of
// `examples` that has a `value` (an Example object may be a ref).
function exampleOn(documents: Record<string, unknown>, obj: Placed): { value: unknown } | undefined {
  if (!isObject(obj.value)) return undefined
  if (obj.value.example !== undefined) return { value: obj.value.example }
  const examples = obj.value.examples
  if (isObject(examples)) {
    for (const entry of Object.values(examples)) {
      const ex = follow(documents, { file: obj.file, value: entry })
      if (ex && isObject(ex.value) && ex.value.value !== undefined) return { value: ex.value.value }
    }
  }
  return undefined
}

// An example on a schema: 3.0's `example`, or the first of 3.1's `examples` array.
function exampleOfSchema(schema: unknown): { value: unknown } | undefined {
  if (!isObject(schema)) return undefined
  if (schema.example !== undefined) return { value: schema.example }
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return { value: schema.examples[0] }
  return undefined
}

// A value the schema itself names: `default`, else the first `enum` value, else `const`.
function namedBySchema(schema: unknown): { value: unknown } | undefined {
  if (!isObject(schema)) return undefined
  if (schema.default !== undefined) return { value: schema.default }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return { value: schema.enum[0] }
  if (schema.const !== undefined) return { value: schema.const }
  return undefined
}

const STRING_FORMATS: Record<string, string> = {
  'date-time': '2020-01-01T00:00:00Z',
  date: '2020-01-01',
  time: '00:00:00Z',
  email: 'user@example.com',
  uuid: '00000000-0000-4000-8000-000000000000',
  uri: 'https://example.com/',
  url: 'https://example.com/',
  hostname: 'example.com',
  ipv4: '192.0.2.1',
  ipv6: '2001:db8::1',
}

/**
 * A stand-in value for a schema: its example, `default`, first `enum` value or `const` when it
 * has one, else the simplest value of its type (an object with its required properties, an
 * empty array, a string fitting a known format, the minimum or 1, true). Undefined when the
 * schema can't be read.
 */
export function standInFor(documents: Record<string, unknown>, schema: Placed, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined
  const s = follow(documents, schema)
  if (!s || !isObject(s.value)) return undefined
  const v = s.value
  const known = exampleOfSchema(v) ?? namedBySchema(v)
  if (known) return known.value
  const sub = (value: unknown): unknown => standInFor(documents, { file: s.file, value }, depth + 1)
  if (Array.isArray(v.allOf) && v.allOf.length > 0) {
    const parts = v.allOf.map(sub)
    if (parts.every(isObject)) return Object.assign({}, ...parts)
    return parts.find((p) => p !== undefined)
  }
  for (const key of ['oneOf', 'anyOf'] as const) {
    const list = v[key]
    if (Array.isArray(list) && list.length > 0) return sub(list[0])
  }
  const types = Array.isArray(v.type) ? v.type : [v.type]
  const type = types.find((t) => t !== 'null') ?? (isObject(v.properties) ? 'object' : undefined)
  switch (type) {
    case 'object': {
      const out: Json = {}
      const props = isObject(v.properties) ? v.properties : {}
      for (const name of Array.isArray(v.required) ? v.required : []) {
        if (typeof name !== 'string') continue
        const value = name in props ? sub(props[name]) : 'x'
        if (value !== undefined) out[name] = value
      }
      return out
    }
    case 'array': {
      const min = typeof v.minItems === 'number' ? v.minItems : 0
      if (min === 0) return []
      const item = sub(v.items)
      return Array.from({ length: min }, () => item)
    }
    case 'string': {
      if (typeof v.format === 'string' && STRING_FORMATS[v.format]) return STRING_FORMATS[v.format]
      const min = typeof v.minLength === 'number' ? v.minLength : 1
      return 'x'.repeat(Math.max(1, min))
    }
    case 'integer':
    case 'number':
      return typeof v.minimum === 'number' ? v.minimum : typeof v.exclusiveMinimum === 'number' ? v.exclusiveMinimum + 1 : 1
    case 'boolean':
      return true
    case 'null':
      return null
    default:
      return undefined
  }
}

const scalar = (v: unknown): string | undefined =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined

export interface OpenApiRequest {
  request: AppRequest
  // True when any value came from neither an example nor the schema's own named value.
  standIn: boolean
}

/** The request for one operation, with stand-ins where the spec gives no value. */
export function buildOpenApiRequest(spec: OpenApiSpec, op: OpenApiOperation): OpenApiRequest {
  const documents = spec.documents ?? {}
  let standIn = false
  const pathValues = new Map<string, string>()
  const query = new URLSearchParams()
  const headers: Record<string, string> = {}
  const cookies: string[] = []

  for (const loc of op.shapes?.parameters ?? []) {
    const param = at(documents, loc)
    if (!param || !isObject(param.value)) continue
    const { name, in: where, required } = param.value
    if (typeof name !== 'string' || typeof where !== 'string') continue
    const schema = param.value.schema !== undefined ? follow(documents, { file: param.file, value: param.value.schema }) : undefined
    const example = exampleOn(documents, param) ?? exampleOfSchema(schema?.value)
    if (where === 'path') {
      const given = example ?? namedBySchema(schema?.value)
      const value = given ? scalar(given.value) ?? (Array.isArray(given.value) ? given.value.map(scalar).join(',') : undefined) : undefined
      if (value === undefined) standIn = true
      pathValues.set(name, value ?? '1')
      continue
    }
    if (!example && required !== true) continue
    let value = example?.value ?? namedBySchema(schema?.value)?.value
    if (value === undefined) {
      value = schema ? standInFor(documents, schema) : undefined
      standIn = true
    }
    if (where === 'query') {
      if (Array.isArray(value)) for (const item of value) query.append(name, scalar(item) ?? '1')
      else if (isObject(value)) for (const [k, item] of Object.entries(value)) query.append(k, scalar(item) ?? '1')
      else query.append(name, scalar(value) ?? '1')
    } else if (where === 'header') {
      if (IGNORED_HEADERS.has(name.toLowerCase())) continue
      headers[name] = scalar(value) ?? (Array.isArray(value) ? value.map(scalar).join(',') : '1')
    } else if (where === 'cookie') {
      cookies.push(`${name}=${encodeURIComponent(scalar(value) ?? '1')}`)
    }
  }
  if (cookies.length > 0) headers.Cookie = cookies.join('; ')

  // The template under the first server prefix, each `{name}` filled. A parameter the spec
  // forgot to declare still gets the stand-in, as `routes` would give it.
  let filled = op.template.replace(/\{([^{}]+)\}/g, (_whole, name: string) => {
    const value = pathValues.get(name)
    if (value === undefined) standIn = true
    return encodeURIComponent(value ?? '1')
  })
  if (!filled.startsWith('/')) filled = `/${filled}`
  const qs = query.toString()
  const request: AppRequest = { method: op.method, path: qs ? `${filled}?${qs}` : filled, json: true }

  // A JSON request body, for a method that carries one.
  if (op.shapes?.requestBody && op.method !== 'GET' && op.method !== 'HEAD') {
    const body = at(documents, op.shapes.requestBody)
    const content = body && isObject(body.value) && isObject(body.value.content) ? body.value.content : undefined
    const key = content ? Object.keys(content).find((k) => isJsonMedia(k.split(';')[0]!.trim().toLowerCase())) : undefined
    if (content && key && body) {
      const media: Placed = { file: body.file, value: content[key] }
      const schema = isObject(media.value) && media.value.schema !== undefined ? follow(documents, { file: media.file, value: media.value.schema }) : undefined
      let value = exampleOn(documents, media)?.value ?? exampleOfSchema(schema?.value)?.value ?? namedBySchema(schema?.value)?.value
      if (value === undefined && schema) {
        value = standInFor(documents, schema)
        standIn = true
      }
      if (value !== undefined) {
        request.body = JSON.stringify(value)
        headers['Content-Type'] = key.split(';')[0]!.trim()
      }
    }
  }
  if (Object.keys(headers).length > 0) request.headers = headers
  return { request, standIn }
}
