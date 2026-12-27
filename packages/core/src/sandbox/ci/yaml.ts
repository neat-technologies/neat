import { isAlias, isMap, isScalar, LineCounter, parseDocument, visit } from 'yaml'

// Reading a CI file from a repo NEAT doesn't trust (sandbox-qa.md section 3, ADR-326). The
// parser is the one core already uses. What it is given is limited: bytes, aliases and nesting,
// no tag beyond YAML's own, and no key that could reach an object's prototype.

export const CI_FILE_MAX_BYTES = 256 * 1024
export const CI_MAX_ALIASES = 100
const MAX_DEPTH = 40
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** The file's content as plain values, or null when it breaks a limit or isn't valid YAML. */
export function parseCiYaml(text: string): unknown {
  if (Buffer.byteLength(text, 'utf8') > CI_FILE_MAX_BYTES) return null
  // Nesting is counted before the parser recurses over it.
  if (tooDeep(text)) return null
  try {
    const doc = parseDocument(text, { schema: 'core', uniqueKeys: true, logLevel: 'silent', prettyErrors: false, lineCounter: new LineCounter() })
    // A tag the core schema doesn't know is a warning, not an error: both are refused.
    if (doc.errors.length > 0 || doc.warnings.length > 0) return null
    let refused = false
    let aliases = 0
    visit(doc, (key, node, path) => {
      if (path.length > MAX_DEPTH * 2) refused = true
      if (isAlias(node) && ++aliases > CI_MAX_ALIASES) refused = true
      if (isMap(node)) {
        for (const pair of node.items) {
          if (!isScalar(pair.key) || PROTOTYPE_KEYS.has(String(pair.key.value))) refused = true
        }
      }
      return refused ? visit.BREAK : undefined
    })
    if (refused) return null
    return doc.toJS({ maxAliasCount: CI_MAX_ALIASES })
  } catch {
    return null
  }
}

/** Flow or block nesting past what any real CI file has, read from the text alone. */
function tooDeep(text: string): boolean {
  let run = 0
  for (const ch of text) {
    if (ch === '[' || ch === '{') {
      if (++run > MAX_DEPTH) return true
    } else if (ch !== ' ' && ch !== '\n') run = 0
  }
  return /^(?:[ \t]*- ?){40}/m.test(text) || /^ {400}\S/m.test(text)
}

export type Rec = Record<string, unknown>

export const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v)

/** A key's own value, never one inherited from a prototype. */
export const own = (r: Rec, key: string): unknown => (Object.prototype.hasOwnProperty.call(r, key) ? r[key] : undefined)

/** A scalar as the text CI would see. */
export function scalarText(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return null
}
