import Ajv04 from 'ajv-draft-04'
import { Ajv2020 } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import type { ErrorObject, ValidateFunction } from 'ajv'
import { escapePointerSegment, type OpenApiOperation, type OpenApiSpec, type SpecLocation } from '../openapi.js'
import type { AppResponse } from './app.js'

// Judges one answer against the operation's declared response, for the sandbox `openapi`
// check (sandbox-qa.md section 5, ADR-297 decision 4). The status picks the declared response,
// the answer's media type picks its content, and a JSON body is validated against that
// content's schema.
//
// The validator is Ajv 8, a proven JSON Schema dependency (Deniz, ADR-297: "a proven dependency
// with OpenAPI 3.0 and 3.1 support (Ajv or equivalent)"):
// - OpenAPI 3.1 schemas are JSON Schema 2020-12, so they go to `Ajv2020` (`ajv/dist/2020`).
//   `nullable` isn't a 3.1 keyword and is dropped before compiling, since Ajv would honour it.
// - OpenAPI 3.0 schemas are the draft-04 family (Wright draft 00), where `exclusiveMinimum` and
//   `exclusiveMaximum` are booleans, so they go to `ajv-draft-04`, Ajv's own draft-04 class.
//   Ajv reads 3.0's `nullable: true` beside a `type` as adding null, as 3.0.3 says. Beside no
//   `type` it has no effect in 3.0.3, where Ajv refuses to compile, so it is dropped there.
// - `ajv-formats` checks the standard formats and OpenAPI's (`int32`, `int64`, `float`,
//   `double`, `byte`; `password` and `binary` accept anything). Only its formats are added,
//   not its keywords.
// - `strict: false`, so OpenAPI's own keywords (`discriminator`, `example`, `xml`,
//   `externalDocs`, `x-` extensions) are annotations and never stop a compile; `allErrors`,
//   so every failing keyword is seen; `verbose`, so each error carries the schema object it
//   came from, which is how its location in the spec is found.
//
// Every file the spec read is registered with Ajv under a made-up `https://neat.invalid/` URI,
// so local and relative-file refs resolve between them and nothing is ever fetched. A schema
// with a ref that didn't resolve when the spec was read is never compiled (`unresolved`).
//
// What comes back names schema locations in the spec, never the instance path (it can carry
// a body's keys), the validator's message or a value: the verdict is posted on public PRs.

export type OpenApiProblem = 'no-answer' | 'status-undeclared' | 'media-type-undeclared' | 'body-not-json' | 'schema'

export type OpenApiJudgement =
  | {
      violates: false
      // True when a body was validated against a schema.
      validated: boolean
      // Why the body wasn't judged, when it should have been.
      unjudged?: 'too-large' | 'not-read' | 'schema-unusable'
    }
  | { violates: true; problem: OpenApiProblem; schemaPaths?: string[] }

// At most this many schema paths per operation.
export const SCHEMA_PATH_CAP = 5

const BASE = 'https://neat.invalid/'
const uriOf = (file: string): string => BASE + file.split('/').map(encodeURIComponent).join('/')

const DATA_KEYS = new Set(['example', 'examples', 'default', 'enum', 'const'])
const NAME_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'schemas'])

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

// Drops `nullable` where it means nothing to the spec's version (see the header), walking every
// schema position and leaving data (examples, defaults, enums, extensions) alone.
function normalize(value: unknown, version: '3.0' | '3.1', named: boolean, seen: Set<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) normalize(item, version, false, seen)
    return
  }
  const obj = value as Json
  if (!named && 'nullable' in obj && (version === '3.1' || !('type' in obj))) delete obj.nullable
  for (const [k, v] of Object.entries(obj)) {
    if (named) normalize(v, version, false, seen)
    else if (!DATA_KEYS.has(k) && !k.startsWith('x-')) normalize(v, version, NAME_MAPS.has(k), seen)
  }
}

// Every object in a file, to its `file#pointer`, so an error's schema object names its place.
function locate(value: unknown, at: string, out: Map<object, string>): void {
  if (typeof value !== 'object' || value === null || out.has(value)) return
  out.set(value, at)
  const entries: Array<[string, unknown]> = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value)
  for (const [k, v] of entries) locate(v, `${at}/${escapePointerSegment(k)}`, out)
}

/** A JSON pointer read into plain data, or undefined when it names nothing. */
export function readPointer(doc: unknown, pointer: string): unknown {
  let cur = doc
  for (const raw of pointer.split('/').slice(1)) {
    const seg = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(cur) && /^\d+$/.test(seg)) cur = cur[Number(seg)]
    else if (isObject(cur)) cur = cur[seg]
    else return undefined
    if (cur === undefined) return undefined
  }
  return cur
}

/** The declared response key a status picks: the exact code, else its range (`4XX`), else `default`. */
export function responseKeyFor(responses: readonly string[], status: number): string | undefined {
  const code = String(status)
  return (
    responses.find((r) => r === code) ??
    responses.find((r) => /^[1-5]xx$/i.test(r) && r[0] === code[0]) ??
    responses.find((r) => r === 'default')
  )
}

const mediaOf = (key: string): string => key.split(';')[0]!.trim().toLowerCase()

/** The declared media type an answer's media type picks: exact, else `type/*`, else `*\/*`. */
export function mediaKeyFor(declared: readonly string[], answered: string): string | undefined {
  const type = answered.split('/')[0]
  return (
    declared.find((k) => mediaOf(k) === answered) ??
    declared.find((k) => mediaOf(k) === `${type}/*`) ??
    declared.find((k) => mediaOf(k) === '*/*')
  )
}

/** Whether a media type is JSON: `application/json` or any `+json` suffix. */
export function isJsonMedia(media: string): boolean {
  return media === 'application/json' || media.endsWith('+json')
}

/** Judges answers against one spec's declared responses. One per side of a run. */
export class OpenApiResponseJudge {
  private readonly ajv: Ajv2020 | InstanceType<typeof Ajv04.default>
  private readonly docs: Record<string, unknown>
  private readonly places = new Map<object, string>()
  private readonly compiled = new Map<string, ValidateFunction | null>()

  constructor(spec: OpenApiSpec) {
    const version = spec.version ?? '3.0'
    // A copy, so the spec a caller holds is never changed.
    this.docs = structuredClone(spec.documents ?? {})
    const options = { strict: false, allErrors: true, validateSchema: false, logger: false as const, verbose: true, messages: false }
    this.ajv = version === '3.1' ? new Ajv2020(options) : new Ajv04.default(options)
    addFormats.default(this.ajv, { keywords: false })
    for (const [file, doc] of Object.entries(this.docs)) {
      normalize(doc, version, false, new Set())
      locate(doc, `${file}#`, this.places)
      try {
        if (isObject(doc)) this.ajv.addSchema(doc, uriOf(file))
      } catch {
        // A file Ajv refuses (two schemas claiming one `$id`) is left out: nothing that refers
        // into it compiles, so those bodies aren't judged.
      }
    }
  }

  private validator(file: string, pointer: string): ValidateFunction | null {
    const key = `${file}#${pointer}`
    if (this.compiled.has(key)) return this.compiled.get(key)!
    let v: ValidateFunction | null = null
    try {
      const fragment = pointer.split('/').map((seg, i) => (i === 0 ? seg : encodeURIComponent(seg))).join('/')
      v = (this.ajv.getSchema(`${uriOf(file)}#${fragment}`) as ValidateFunction | undefined) ?? null
    } catch {
      // A schema Ajv can't compile (a ref naming nothing, a pattern it can't read) isn't judged.
      v = null
    }
    this.compiled.set(key, v)
    return v
  }

  // Where each failing keyword sits in the spec, as `file#pointer/keyword`.
  private pathsOf(errors: readonly ErrorObject[], file: string, pointer: string): string[] {
    const out: string[] = []
    for (const e of errors) {
      const parent = e.parentSchema
      const place = typeof parent === 'object' && parent !== null ? this.places.get(parent) : undefined
      const p = place !== undefined ? `${place}/${escapePointerSegment(e.keyword)}` : `${file}#${pointer}${e.schemaPath.replace(/^#/, '')}`
      if (!out.includes(p)) out.push(p)
      if (out.length === SCHEMA_PATH_CAP) break
    }
    return out
  }

  judge(op: OpenApiOperation, answer: AppResponse): OpenApiJudgement {
    if (answer.status === null) return { violates: true, problem: 'no-answer' }
    const key = responseKeyFor(op.responses, answer.status)
    if (key === undefined) return { violates: true, problem: 'status-undeclared' }
    // HEAD has no body to judge.
    if (op.method === 'HEAD') return { violates: false, validated: false }
    const loc: SpecLocation | undefined = op.shapes?.responses[key]
    if (!loc) return { violates: false, validated: false }
    const response = readPointer(this.docs[loc.file], loc.pointer)
    const content = isObject(response) && isObject(response.content) ? response.content : undefined
    if (!content || Object.keys(content).length === 0) return { violates: false, validated: false }
    const answered = answer.contentType ?? null
    const mediaKey = answered === null ? undefined : mediaKeyFor(Object.keys(content), answered)
    if (mediaKey === undefined) return { violates: true, problem: 'media-type-undeclared' }
    const media = content[mediaKey]
    if (!isObject(media) || media.schema === undefined || !isJsonMedia(answered!)) return { violates: false, validated: false }
    const body = answer.body
    if (body === undefined) return { violates: false, validated: false, unjudged: 'not-read' }
    if ('error' in body && body.error === 'too-large') return { violates: false, validated: false, unjudged: 'too-large' }
    if ('error' in body) return { violates: true, problem: 'body-not-json' }
    if (loc.unresolved) return { violates: false, validated: false, unjudged: 'schema-unusable' }
    const pointer = `${loc.pointer}/content/${escapePointerSegment(mediaKey)}/schema`
    const validate = this.validator(loc.file, pointer)
    if (!validate) return { violates: false, validated: false, unjudged: 'schema-unusable' }
    if (validate(body.value)) return { violates: false, validated: true }
    return { violates: true, problem: 'schema', schemaPaths: this.pathsOf(validate.errors ?? [], loc.file, pointer) }
  }
}
