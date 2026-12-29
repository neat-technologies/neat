// OpenAPI specs as policy sources (ADR-297 decisions 1 and 2, policy-schema.md
// "Policy sources: OpenAPI files"). A spec is read as data, the way
// extract/proto.ts reads a .proto file, and never becomes a node: what comes out
// is a list of operations, each `(METHOD, template)` with where it is declared
// and the response codes it declares. The specs an `openapi` policy rule names
// are read through loadOpenApiSpec (policy.ts loadPolicySources); extraction
// discovers the rest through readDiscoveredSpec (extract/openapi.ts walks the
// tree), and only the named ones are ever evaluated.
//
// OpenAPI 3.0 and 3.1 only, YAML or JSON, both parsed by `yaml` with a line
// counter so each operation keeps its 1-based line. Local `#/...` refs and
// relative-file refs inside the scan root resolve; a remote ref, or one that
// resolves outside the scan root, is an error naming the file and the part it
// points at is skipped. Nothing is fetched.
//
// With `shapes` (the sandbox `openapi` check, sandbox-qa.md section 5), each
// operation also says where its parameters, request body and responses sit, each
// ref followed, and the spec carries every file it read as plain data, so a
// request can be built from the examples and a body validated against the
// schemas. Every ref under those objects is resolved by the same rules, so a
// schema that reaches outside the root is marked, never read.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  LineCounter,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseYamlDocument,
  TextLimitError,
  type Document,
  type Node as YamlNode,
  type Pair,
  type YAMLMap,
} from './safe-parse.js'
import { leavesRepository, notReadText } from './copy-links.js'
import { canonicalizeTemplate } from './identity/route.js'

/** The path-item fields that are operations, per OpenAPI 3.0 and 3.1. */
export const OPENAPI_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const

export interface OpenApiOperation {
  /** Upper-cased HTTP method. */
  method: string
  /** The template under the first server prefix in force: what the operation is named by. */
  template: string
  /** One template per distinct server prefix in force; the operation matches under any of them. */
  templates: string[]
  operationId?: string
  /** Where the operation is declared: the repo-relative file (a referenced file for a `$ref`'d path item) and the 1-based line of its method key. */
  file: string
  line: number
  /** Declared response keys as written: exact codes (`200`), ranges (`4XX`), `default`. */
  responses: string[]
  /** Where the operation's parameters, request body and responses sit. Only with `shapes`. */
  shapes?: OpenApiOperationShapes
}

/**
 * Where an object sits once its refs are followed: the repo-relative file and a
 * JSON pointer into it (`''` for the whole file). `unresolved` marks one with a ref
 * somewhere beneath it that couldn't be resolved (remote, outside the root, naming
 * nothing), so nothing under it is trusted.
 */
export interface SpecLocation {
  file: string
  pointer: string
  unresolved?: true
}

export interface OpenApiOperationShapes {
  /** The parameters in force: the path item's, each replaced by an operation one with the same name and `in`, then the operation's own. */
  parameters: SpecLocation[]
  requestBody?: SpecLocation
  /** Each declared response key to where its Response object sits. */
  responses: Record<string, SpecLocation>
}

export interface OpenApiSpec {
  /** The repo-relative path the policy names, normalised (normalizeSpecPath). */
  file: string
  /** The 1-based line of the top-level `paths` key, or 1 when the spec has none. */
  pathsLine: number
  operations: OpenApiOperation[]
  /** `3.0` or `3.1`, which decides the schema dialect. Only with `shapes`. */
  version?: '3.0' | '3.1'
  /** Every file read for the spec, the root included, as plain data by repo-relative path. Only with `shapes`. */
  documents?: Record<string, unknown>
}

export interface OpenApiSpecError {
  /** The repo-relative file the error is in. */
  file: string
  message: string
  /** The repo-relative file nested past the reading limit, when that is the error (safe-parse.ts). */
  refusedFile?: string
}

/**
 * A spec that could not be read at all (`spec` null, the error in `errors`), or one
 * that was read with `errors` naming each part that was skipped.
 */
export interface OpenApiLoadResult {
  spec: OpenApiSpec | null
  errors: OpenApiSpecError[]
}

/** A policy's `spec` path as one key: posix separators, no leading `./`, normalised. */
export function normalizeSpecPath(p: string): string {
  const posix = path.posix.normalize(p.replace(/\\/g, '/'))
  return posix.replace(/^(\.\/)+/, '')
}

interface LoadedDoc {
  abs: string
  rel: string
  doc: Document.Parsed
  lines: LineCounter
}

class SpecError extends Error {
  // The file nested past the reading limit (safe-parse.ts), when that is why.
  refusedFile?: string
}

const specError = (file: string, err: SpecError): OpenApiSpecError => ({
  file,
  message: err.message,
  ...(err.refusedFile !== undefined ? { refusedFile: err.refusedFile } : {}),
})

const toPosix = (p: string): string => p.split(path.sep).join('/')

function insideRoot(root: string, abs: string): string | null {
  const rel = path.relative(root, abs)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return toPosix(rel)
}

function lineOf(d: LoadedDoc, node: unknown): number {
  const range = (node as YamlNode | null | undefined)?.range
  return range ? d.lines.linePos(range[0]).line : 1
}

function keyText(key: unknown): string {
  if (isScalar(key)) return String(key.value)
  return String(key)
}

function deref(d: LoadedDoc, node: unknown): unknown {
  return isAlias(node) ? node.resolve(d.doc) : node
}

function pairOf(d: LoadedDoc, map: unknown, key: string): Pair | undefined {
  const m = deref(d, map)
  if (!isMap(m)) return undefined
  return (m as YAMLMap).items.find((p) => keyText(p.key) === key) as Pair | undefined
}

function valueOf(d: LoadedDoc, map: unknown, key: string): unknown {
  return deref(d, pairOf(d, map, key)?.value)
}

function stringOf(d: LoadedDoc, map: unknown, key: string): string | undefined {
  const v = valueOf(d, map, key)
  return isScalar(v) && typeof v.value === 'string' ? v.value : undefined
}

// A ref that names a scheme (`https:`, `file:`) or a network path (`//host`) is
// remote. Only a same-document pointer or a relative file path resolves.
function isRemoteRef(ref: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//')
}

/** A key as one JSON pointer segment. */
export function escapePointerSegment(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1')
}

function decodePointerSegment(seg: string): string {
  let s = seg
  try {
    s = decodeURIComponent(seg)
  } catch {
    // A malformed escape is read as written.
  }
  return s.replace(/~1/g, '/').replace(/~0/g, '~')
}

class SpecReader {
  private readonly docs = new Map<string, LoadedDoc>()
  readonly errors: OpenApiSpecError[] = []

  constructor(private readonly root: string) {}

  async load(abs: string, rel: string): Promise<LoadedDoc> {
    const cached = this.docs.get(abs)
    if (cached) return cached
    if (await leavesRepository(this.root, abs)) throw new SpecError(notReadText(rel))
    let text: string
    try {
      text = await fs.readFile(abs, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      throw new SpecError(code === 'ENOENT' ? `${rel}: file not found` : `${rel}: ${(err as Error).message}`)
    }
    const lines = new LineCounter()
    let doc
    try {
      doc = parseYamlDocument(text, { lineCounter: lines, prettyErrors: false })
    } catch (err) {
      if (!(err instanceof TextLimitError)) throw err
      throw Object.assign(new SpecError(`${rel}: ${err.message}`), { refusedFile: rel })
    }
    if (doc.errors.length > 0) {
      const first = doc.errors[0]!
      const at = lines.linePos(first.pos[0]).line
      throw new SpecError(`${rel}: line ${at}: ${first.message.split('\n')[0]}`)
    }
    const loaded: LoadedDoc = { abs, rel, doc, lines }
    this.docs.set(abs, loaded)
    return loaded
  }

  // Follows a chain of `$ref`s from `node` to the object it names, within the scan
  // root. Returns the node, the document it sits in and its JSON pointer there
  // (`at`, the pointer of `node` in `from`, when no ref was followed), or throws a
  // SpecError naming the file the bad ref is written in.
  async resolve(from: LoadedDoc, node: unknown, at = ''): Promise<{ doc: LoadedDoc; node: unknown; pointer: string }> {
    let d = from
    let n = deref(d, node)
    let ptr = at
    const seen = new Set<string>()
    for (;;) {
      const ref = stringOf(d, n, '$ref')
      if (ref === undefined) return { doc: d, node: n, pointer: ptr }
      if (isRemoteRef(ref)) {
        throw new SpecError(`${d.rel}: remote $ref "${ref}" is not read; only local and relative-file refs resolve`)
      }
      const hash = ref.indexOf('#')
      const filePart = hash === -1 ? ref : ref.slice(0, hash)
      const pointer = hash === -1 ? '' : ref.slice(hash + 1)
      let target = d
      if (filePart !== '') {
        let decoded = filePart
        try {
          decoded = decodeURI(filePart)
        } catch {
          // Read as written.
        }
        const abs = path.resolve(path.dirname(d.abs), decoded)
        const rel = insideRoot(this.root, abs)
        if (rel === null) {
          throw new SpecError(`${d.rel}: $ref "${ref}" resolves outside the scan root`)
        }
        target = await this.load(abs, rel)
      }
      const key = `${target.abs}#${pointer}`
      if (seen.has(key)) throw new SpecError(`${d.rel}: $ref "${ref}" is part of a ref cycle`)
      seen.add(key)
      let cur: unknown = target.doc.contents
      ptr = ''
      for (const raw of pointer.split('/').slice(1)) {
        const seg = decodePointerSegment(raw)
        ptr += `/${escapePointerSegment(seg)}`
        cur = deref(target, cur)
        if (isMap(cur)) cur = valueOf(target, cur, seg)
        else if (isSeq(cur) && /^\d+$/.test(seg)) cur = deref(target, cur.items[Number(seg)])
        else cur = undefined
        if (cur === undefined || cur === null) {
          throw new SpecError(`${d.rel}: $ref "${ref}" names nothing in ${target.rel}`)
        }
      }
      d = target
      n = deref(d, cur)
    }
  }

  // Resolves a ref only to check it: the error is recorded and the caller goes on.
  async check(from: LoadedDoc, node: unknown): Promise<void> {
    try {
      await this.resolve(from, node)
    } catch (err) {
      if (!(err instanceof SpecError)) throw err
      this.errors.push(specError(from.rel, err))
    }
  }

  // Resolves every ref beneath `node`, loading the files they reach, and says
  // whether all of them resolved. Data (`example`, `examples`, `default`, `enum`,
  // `const`, `x-` extensions) is not searched, except that each Example object a
  // ref names is loaded. Under a map whose keys are names (`properties` and the
  // like) every key is a name, never a keyword.
  async resolveBeneath(d: LoadedDoc, node: unknown, seen: Set<string>, named = false, depth = 0): Promise<boolean> {
    if (depth > MAX_WALK_DEPTH) return true
    const n = deref(d, node)
    if (isSeq(n)) {
      let ok = true
      for (const item of n.items) ok = (await this.resolveBeneath(d, item, seen, false, depth + 1)) && ok
      return ok
    }
    if (!isMap(n)) return true
    if (!named && stringOf(d, n, '$ref') !== undefined) {
      let r: { doc: LoadedDoc; node: unknown; pointer: string }
      try {
        r = await this.resolve(d, n)
      } catch (err) {
        if (!(err instanceof SpecError)) throw err
        this.errors.push(specError(d.rel, err))
        return false
      }
      const key = `${r.doc.abs}#${r.pointer}`
      if (seen.has(key)) return true
      seen.add(key)
      return this.resolveBeneath(r.doc, r.node, seen, false, depth + 1)
    }
    let ok = true
    for (const pair of n.items) {
      const k = keyText(pair.key)
      if (named) {
        ok = (await this.resolveBeneath(d, pair.value, seen, false, depth + 1)) && ok
      } else if (k === 'examples' && isMap(deref(d, pair.value))) {
        for (const ex of (deref(d, pair.value) as YAMLMap).items) await this.check(d, ex.value)
      } else if (!DATA_KEYS.has(k) && !k.startsWith('x-')) {
        ok = (await this.resolveBeneath(d, pair.value, seen, NAME_MAPS.has(k), depth + 1)) && ok
      }
    }
    return ok
  }

  // Every file read, as plain data. A file whose aliases can't be expanded within
  // yaml's limit is left out, so nothing that refers into it compiles.
  documents(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const d of this.docs.values()) {
      try {
        out[d.rel] = d.doc.toJS()
      } catch {
        // Left out.
      }
    }
    return out
  }
}

const MAX_WALK_DEPTH = 256
const DATA_KEYS = new Set(['example', 'examples', 'default', 'enum', 'const'])
// Maps whose keys are names a spec author chose, not keywords.
const NAME_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'schemas'])

// The path a server URL adds in front of every path key: the URL's path with the
// server variables at their `default`. A URL with no path, or `/`, adds none.
export function serverPathPrefix(url: string, defaults: Record<string, string> = {}): string {
  let p = url.replace(/\{([^}]+)\}/g, (whole, name: string) => defaults[name] ?? whole)
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(p)
  if (scheme) p = p.slice(scheme[0].length)
  else if (p.startsWith('//')) p = p.replace(/^\/\/[^/?#]*/, '')
  p = p.split('?')[0]!.split('#')[0]!
  p = p.replace(/^\.(?=\/|$)/, '')
  if (p !== '' && !p.startsWith('/')) p = '/' + p
  p = p.replace(/\/+$/, '')
  return p
}

// The prefixes a `servers` array puts in force, or undefined when the array is
// absent or empty (so the enclosing level's servers apply).
function serverPrefixes(d: LoadedDoc, servers: unknown): string[] | undefined {
  const seq = deref(d, servers)
  if (!isSeq(seq) || seq.items.length === 0) return undefined
  const out: string[] = []
  for (const item of seq.items) {
    const url = stringOf(d, item, 'url')
    if (url === undefined) continue
    const defaults: Record<string, string> = {}
    const vars = valueOf(d, item, 'variables')
    if (isMap(vars)) {
      for (const pair of vars.items) {
        const dflt = valueOf(d, pair.value, 'default')
        if (isScalar(dflt) && dflt.value !== null && dflt.value !== undefined) defaults[keyText(pair.key)] = String(dflt.value)
      }
    }
    const prefix = serverPathPrefix(url, defaults)
    if (!out.includes(prefix)) out.push(prefix)
  }
  return out.length > 0 ? out : undefined
}

/**
 * Read one spec a policy names. `root` is the scan root (the project root that
 * holds policy.json); `specPath` is the rule's repo-relative `spec`. A spec that
 * can't be read at all (missing, unparseable, `swagger: "2.0"`, not OpenAPI 3.0 or
 * 3.1, outside the root) comes back with `spec: null` and the error. A spec with a
 * ref that can't resolve comes back read, with each skipped part in `errors`.
 * With `shapes`, each operation also says where its parameters, request body and
 * responses sit, and the spec carries its files as data (see the header).
 */
export async function loadOpenApiSpec(root: string, specPath: string, options: { shapes?: boolean } = {}): Promise<OpenApiLoadResult> {
  const rel = normalizeSpecPath(specPath)
  const absRoot = path.resolve(root)
  const abs = path.resolve(absRoot, rel)
  if (insideRoot(absRoot, abs) === null) {
    return { spec: null, errors: [{ file: rel, message: `${rel}: the spec path is outside the scan root` }] }
  }
  const reader = new SpecReader(absRoot)
  let top: LoadedDoc
  try {
    top = await reader.load(abs, rel)
  } catch (err) {
    if (!(err instanceof SpecError)) throw err
    return { spec: null, errors: [specError(rel, err)] }
  }
  const contents = top.doc.contents
  if (!isMap(contents)) {
    return { spec: null, errors: [{ file: rel, message: `${rel}: not an OpenAPI document (the top level is not a map)` }] }
  }
  const swagger = valueOf(top, contents, 'swagger')
  if (swagger !== undefined) {
    const v = isScalar(swagger) ? String(swagger.value) : 'unknown'
    return {
      spec: null,
      errors: [{ file: rel, message: `${rel}: swagger ${v} is not read; only OpenAPI 3.0 and 3.1 are read` }],
    }
  }
  const version = valueOf(top, contents, 'openapi')
  const versionText = isScalar(version) ? String(version.value) : undefined
  if (versionText === undefined || !/^3\.[01](\.|$)/.test(versionText)) {
    return {
      spec: null,
      errors: [
        {
          file: rel,
          message: `${rel}: ${versionText === undefined ? 'no openapi version' : `openapi ${versionText} is not read`}; only OpenAPI 3.0 and 3.1 are read`,
        },
      ],
    }
  }

  const topServers = serverPrefixes(top, valueOf(top, contents, 'servers')) ?? ['']
  const pathsPair = pairOf(top, contents, 'paths')
  const paths = deref(top, pathsPair?.value)
  const operations: OpenApiOperation[] = []
  if (isMap(paths)) {
    for (const pathPair of paths.items) {
      const pathKey = keyText(pathPair.key)
      if (!pathKey.startsWith('/')) continue
      let itemDoc: LoadedDoc
      let item: unknown
      let itemPtr: string
      try {
        const r = await reader.resolve(top, pathPair.value, `/paths/${escapePointerSegment(pathKey)}`)
        itemDoc = r.doc
        item = r.node
        itemPtr = r.pointer
      } catch (err) {
        if (!(err instanceof SpecError)) throw err
        reader.errors.push({ file: top.rel, message: `${err.message} (path ${pathKey} skipped)` })
        continue
      }
      if (!isMap(item)) continue
      const itemServers = serverPrefixes(itemDoc, valueOf(itemDoc, item, 'servers')) ?? topServers
      await checkParameters(reader, itemDoc, valueOf(itemDoc, item, 'parameters'))
      for (const method of OPENAPI_METHODS) {
        const opPair = pairOf(itemDoc, item, method)
        if (!opPair) continue
        const op = deref(itemDoc, opPair.value)
        if (!isMap(op)) continue
        const prefixes = serverPrefixes(itemDoc, valueOf(itemDoc, op, 'servers')) ?? itemServers
        const templates: string[] = []
        for (const prefix of prefixes) {
          const t = canonicalizeTemplate(prefix + pathKey)
          if (!templates.includes(t)) templates.push(t)
        }
        await checkParameters(reader, itemDoc, valueOf(itemDoc, op, 'parameters'))
        const responses: string[] = []
        const resp = valueOf(itemDoc, op, 'responses')
        if (isMap(resp)) {
          for (const r of resp.items) {
            responses.push(keyText(r.key))
            // The code is declared by its key whatever the ref says; the ref is
            // still checked so a remote or escaping one is reported.
            await reader.check(itemDoc, r.value)
          }
        }
        const operationId = stringOf(itemDoc, op, 'operationId')
        const shapes = options.shapes ? await operationShapes(reader, itemDoc, item, itemPtr, method) : undefined
        operations.push({
          method: method.toUpperCase(),
          template: templates[0]!,
          templates,
          ...(operationId !== undefined ? { operationId } : {}),
          file: itemDoc.rel,
          line: lineOf(itemDoc, opPair.key),
          responses,
          ...(shapes ? { shapes } : {}),
        })
      }
    }
  }
  const spec: OpenApiSpec = { file: rel, pathsLine: pathsPair ? lineOf(top, pathsPair.key) : 1, operations }
  if (!options.shapes) return { spec, errors: reader.errors }
  // The shapes walk resolves refs the operations above already checked, so an error
  // can come up twice; each is reported once.
  const seen = new Set<string>()
  const errors = reader.errors.filter((e) => {
    const key = `${e.file}\n${e.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { spec: { ...spec, version: versionText.startsWith('3.1') ? '3.1' : '3.0', documents: reader.documents() }, errors }
}

// Where an operation's parameters, request body and responses sit (SpecLocation),
// each ref followed and every ref beneath it resolved. An object whose own ref
// can't resolve is left out (the error is recorded); one with a bad ref beneath it
// is kept and marked `unresolved`.
async function operationShapes(reader: SpecReader, itemDoc: LoadedDoc, item: unknown, itemPtr: string, method: string): Promise<OpenApiOperationShapes> {
  const opPtr = `${itemPtr}/${method}`
  const op = valueOf(itemDoc, item, method)
  const locate = async (d: LoadedDoc, node: unknown, at: string): Promise<{ loc: SpecLocation; node: unknown; doc: LoadedDoc } | null> => {
    let r: { doc: LoadedDoc; node: unknown; pointer: string }
    try {
      r = await reader.resolve(d, node, at)
    } catch (err) {
      if (!(err instanceof SpecError)) throw err
      reader.errors.push(specError(d.rel, err))
      return null
    }
    const ok = await reader.resolveBeneath(r.doc, r.node, new Set([`${r.doc.abs}#${r.pointer}`]))
    return { loc: { file: r.doc.rel, pointer: r.pointer, ...(ok ? {} : { unresolved: true as const }) }, node: r.node, doc: r.doc }
  }
  // Parameters: an operation's parameter replaces the path item's with the same name and `in`.
  const params = new Map<string, SpecLocation>()
  for (const [owner, ptr] of [[item, itemPtr], [op, opPtr]] as const) {
    const list = valueOf(itemDoc, owner, 'parameters')
    if (!isSeq(list)) continue
    for (let i = 0; i < list.items.length; i++) {
      const found = await locate(itemDoc, list.items[i], `${ptr}/parameters/${i}`)
      if (!found) continue
      const key = `${stringOf(found.doc, found.node, 'in') ?? ''}\n${stringOf(found.doc, found.node, 'name') ?? `#${params.size}`}`
      params.delete(key)
      params.set(key, found.loc)
    }
  }
  const shapes: OpenApiOperationShapes = { parameters: [...params.values()], responses: {} }
  const body = pairOf(itemDoc, op, 'requestBody')
  if (body) {
    const found = await locate(itemDoc, body.value, `${opPtr}/requestBody`)
    if (found) shapes.requestBody = found.loc
  }
  const resp = valueOf(itemDoc, op, 'responses')
  if (isMap(resp)) {
    for (const r of resp.items) {
      const key = keyText(r.key)
      const found = await locate(itemDoc, r.value, `${opPtr}/responses/${escapePointerSegment(key)}`)
      if (found) shapes.responses[key] = found.loc
    }
  }
  return shapes
}

async function checkParameters(reader: SpecReader, d: LoadedDoc, params: unknown): Promise<void> {
  if (!isSeq(params)) return
  for (const p of params.items) await reader.check(d, p)
}

// ── Discovery (ADR-297 decision 1, policy-schema.md "Discovery") ─────────────
//
// Extraction finds the specs no rule names as well as the ones a rule does. A
// repo holds many YAML and JSON files, so a candidate is decided from a bounded
// prefix rather than parsed in full: a top-level `openapi` key starting 3.0 or
// 3.1 makes it a spec, a top-level `swagger` key makes it a swagger file (an
// error), and anything else is left alone. The walk itself is extract/openapi.ts.

/** How much of a candidate is read to decide whether it is a spec. */
export const SPEC_PREFIX_BYTES = 16 * 1024
/** A file larger than this is not read; a spec this large is an extraction error. */
export const MAX_SPEC_BYTES = 32 * 1024 * 1024

const SPEC_FILE_NAME = /^openapi\.(?:ya?ml|json)$/i
const SPEC_EXTENSION = /\.(?:ya?ml|json)$/i
// Manifests, lockfiles and tool configs: YAML or JSON that is never a spec.
const NEVER_SPEC = /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|composer\.json|tsconfig.*\.json|jsconfig.*\.json|ormconfig\.(?:json|ya?ml))$/i
// The fixed fields of an OpenAPI 3.0 or 3.1 document's top level.
const OPENAPI_TOP_KEYS = new Set([
  'openapi',
  'info',
  'jsonSchemaDialect',
  'servers',
  'paths',
  'webhooks',
  'components',
  'security',
  'tags',
  'externalDocs',
])

/** Whether a file is a spec by its name alone (`openapi.yaml`, `openapi.yml`, `openapi.json`). */
export function isSpecFileName(base: string): boolean {
  return SPEC_FILE_NAME.test(base)
}

/** Whether discovery reads a file of this name at all: YAML or JSON, and not a manifest, lockfile or tool config. */
export function mayBeSpecFile(base: string): boolean {
  return SPEC_EXTENSION.test(base) && !NEVER_SPEC.test(base)
}

export type SpecSniff =
  | { kind: 'spec' }
  | { kind: 'swagger'; version: string }
  // The prefix ran out before a decision, and every top-level key it saw is one an
  // OpenAPI document has: read the rest to decide.
  | { kind: 'undecided' }
  | { kind: 'none' }

const isOpenApiVersion = (v: string): boolean => /^3\.[01](?:\.|$)/.test(v)

function topKeyVerdict(key: string, value: string | undefined, plausible: { ok: boolean }): SpecSniff | null {
  if (key === 'openapi') return value !== undefined && isOpenApiVersion(value) ? { kind: 'spec' } : { kind: 'none' }
  // A swagger document's `swagger` is its version. A `swagger:` block of settings
  // (springfox's in a Spring application.yml) is not one.
  if (key === 'swagger' && value !== undefined && /^\d+(?:\.\d+)*$/.test(value)) return { kind: 'swagger', version: value }
  if (!OPENAPI_TOP_KEYS.has(key) && !key.startsWith('x-')) plausible.ok = false
  return null
}

function unquote(v: string): string {
  const t = v.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1)
  return t
}

// A YAML block mapping's top-level keys sit at column 0. Comments, directives and
// document markers are skipped; a flow mapping (`{`) is read like JSON.
function sniffYaml(text: string, complete: boolean): SpecSniff {
  const lines = text.split(/\r?\n/)
  // A prefix that stops mid-line can't be trusted for its last line.
  if (!complete) lines.pop()
  const plausible = { ok: true }
  let seen = 0
  for (const line of lines) {
    if (line === '' || /^\s/.test(line) || line.startsWith('#') || line.startsWith('%') || line.startsWith('---') || line.startsWith('...')) continue
    if (line.startsWith('-')) return { kind: 'none' }
    const m = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s:#'"][^:#]*?)\s*:(?:\s+(.*?))?\s*(?:#.*)?$/.exec(line)
    if (!m) continue
    seen++
    const verdict = topKeyVerdict(unquote(m[1]!), m[2] === undefined ? undefined : unquote(m[2]), plausible)
    if (verdict) return verdict
  }
  return !complete && seen > 0 && plausible.ok ? { kind: 'undecided' } : { kind: 'none' }
}

// The keys of a JSON document's top-level object: strings followed by `:` at
// depth 1. A scan, not a parse, so a prefix that ends mid-document is fine.
function sniffJson(text: string, complete: boolean): SpecSniff {
  const plausible = { ok: true }
  let seen = 0
  let depth = 0
  let i = 0
  const n = text.length
  const readString = (from: number): { value: string; end: number } | null => {
    let j = from + 1
    let out = ''
    while (j < n) {
      const c = text[j]!
      if (c === '\\') {
        out += text[j + 1] ?? ''
        j += 2
        continue
      }
      if (c === '"') return { value: out, end: j }
      out += c
      j++
    }
    return null
  }
  const skipWs = (from: number): number => {
    let j = from
    while (j < n && /\s/.test(text[j]!)) j++
    return j
  }
  i = skipWs(0)
  if (text[i] !== '{') return { kind: 'none' }
  while (i < n) {
    const c = text[i]!
    if (c === '"') {
      const s = readString(i)
      if (!s) break
      i = s.end + 1
      if (depth !== 1) continue
      const colon = skipWs(i)
      if (text[colon] !== ':') continue
      seen++
      const at = skipWs(colon + 1)
      let value: string | undefined
      if (text[at] === '"') value = readString(at)?.value
      else {
        const num = /^[\d.]+/.exec(text.slice(at, at + 16))
        if (num) value = num[0]
      }
      const verdict = topKeyVerdict(s.value, value, plausible)
      if (verdict) return verdict
      i = colon + 1
      continue
    }
    if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      depth--
      if (depth === 0) return { kind: 'none' }
    }
    i++
  }
  return !complete && seen > 0 && plausible.ok ? { kind: 'undecided' } : { kind: 'none' }
}

/**
 * Decide from a file's text, or a prefix of it, whether it is an OpenAPI 3.0 or
 * 3.1 spec. `complete` says whether `text` is the whole file.
 */
export function sniffSpecText(text: string, complete: boolean): SpecSniff {
  const body = text.replace(/^\uFEFF/, '')
  const first = /^(?:\s|#[^\n]*\n)*/.exec(body)![0].length
  return body[first] === '{' ? sniffJson(body.slice(first), complete) : sniffYaml(body, complete)
}

async function readPrefix(abs: string, bytes: number): Promise<string> {
  const handle = await fs.open(abs, 'r')
  try {
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buf, 0, bytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

/**
 * Read one discovery candidate under `root`. Null when the file is not a spec
 * (or is gone); otherwise the parsed spec, or null with the error that stopped
 * the read, and an error for each part a bad `$ref` made it skip.
 */
export async function readDiscoveredSpec(root: string, relPath: string): Promise<OpenApiLoadResult | null> {
  const rel = normalizeSpecPath(relPath)
  const abs = path.resolve(root, rel)
  let size: number
  try {
    const stat = await fs.stat(abs)
    if (!stat.isFile()) return null
    size = stat.size
  } catch {
    return null
  }
  const tooLarge: OpenApiLoadResult = {
    spec: null,
    errors: [{ file: rel, message: `${rel}: ${size} bytes is over the ${MAX_SPEC_BYTES}-byte limit for an OpenAPI file; not read` }],
  }
  if (!isSpecFileName(path.basename(rel))) {
    let sniff: SpecSniff
    try {
      sniff = sniffSpecText(await readPrefix(abs, Math.min(size, SPEC_PREFIX_BYTES)), size <= SPEC_PREFIX_BYTES)
      if (sniff.kind === 'undecided') {
        if (size > MAX_SPEC_BYTES) return null
        sniff = sniffSpecText(await fs.readFile(abs, 'utf8'), true)
      }
    } catch {
      return null
    }
    if (sniff.kind === 'none' || sniff.kind === 'undecided') return null
    if (size > MAX_SPEC_BYTES) return tooLarge
    if (sniff.kind === 'swagger') {
      return { spec: null, errors: [{ file: rel, message: `${rel}: swagger ${sniff.version} is not read; only OpenAPI 3.0 and 3.1 are read` }] }
    }
  } else if (size > MAX_SPEC_BYTES) {
    return tooLarge
  }
  return loadOpenApiSpec(root, rel)
}
