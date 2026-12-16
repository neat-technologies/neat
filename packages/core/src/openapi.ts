// OpenAPI specs as policy sources (ADR-297 decisions 1 and 2, policy-schema.md
// "Policy sources: OpenAPI files"). A spec is read as data, the way
// extract/proto.ts reads a .proto file, and never becomes a node: what comes out
// is a list of operations, each `(METHOD, template)` with where it is declared
// and the response codes it declares. Only the specs an `openapi` policy rule
// names are read here (policy.ts loadPolicySources); nothing walks the tree.
//
// OpenAPI 3.0 and 3.1 only, YAML or JSON, both parsed by `yaml` with a line
// counter so each operation keeps its 1-based line. Local `#/...` refs and
// relative-file refs inside the scan root resolve; a remote ref, or one that
// resolves outside the scan root, is an error naming the file and the part it
// points at is skipped. Nothing is fetched.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  LineCounter,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  type Document,
  type Node as YamlNode,
  type Pair,
  type YAMLMap,
} from 'yaml'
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
}

export interface OpenApiSpec {
  /** The repo-relative path the policy names, normalised (normalizeSpecPath). */
  file: string
  /** The 1-based line of the top-level `paths` key, or 1 when the spec has none. */
  pathsLine: number
  operations: OpenApiOperation[]
}

export interface OpenApiSpecError {
  /** The repo-relative file the error is in. */
  file: string
  message: string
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

class SpecError extends Error {}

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
    let text: string
    try {
      text = await fs.readFile(abs, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      throw new SpecError(code === 'ENOENT' ? `${rel}: file not found` : `${rel}: ${(err as Error).message}`)
    }
    const lines = new LineCounter()
    const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false })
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
  // root. Returns the node and the document it sits in, or throws a SpecError
  // naming the file the bad ref is written in.
  async resolve(from: LoadedDoc, node: unknown): Promise<{ doc: LoadedDoc; node: unknown }> {
    let d = from
    let n = deref(d, node)
    const seen = new Set<string>()
    for (;;) {
      const ref = stringOf(d, n, '$ref')
      if (ref === undefined) return { doc: d, node: n }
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
      for (const raw of pointer.split('/').slice(1)) {
        const seg = decodePointerSegment(raw)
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
      this.errors.push({ file: from.rel, message: err.message })
    }
  }
}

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
 */
export async function loadOpenApiSpec(root: string, specPath: string): Promise<OpenApiLoadResult> {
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
    return { spec: null, errors: [{ file: rel, message: err.message }] }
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
      try {
        const r = await reader.resolve(top, pathPair.value)
        itemDoc = r.doc
        item = r.node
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
        operations.push({
          method: method.toUpperCase(),
          template: templates[0]!,
          templates,
          ...(operationId !== undefined ? { operationId } : {}),
          file: itemDoc.rel,
          line: lineOf(itemDoc, opPair.key),
          responses,
        })
      }
    }
  }
  return {
    spec: { file: rel, pathsLine: pathsPair ? lineOf(top, pathsPair.key) : 1, operations },
    errors: reader.errors,
  }
}

async function checkParameters(reader: SpecReader, d: LoadedDoc, params: unknown): Promise<void> {
  if (!isSeq(params)) return
  for (const p of params.items) await reader.check(d, p)
}
