import { isAlias, isMap, isScalar, LineCounter, parseDocument, visit } from 'yaml'

// Reading a CI file from a repo NEAT doesn't trust (sandbox-qa.md section 3, ADR-326). The
// parser is the one core already uses. What it is given is limited: bytes, aliases and nesting,
// no tag beyond YAML's own, and no key that could reach an object's prototype.

export const CI_FILE_MAX_BYTES = 256 * 1024
export const CI_MAX_ALIASES = 100
/** Lines and commas: the parser's time grows faster than the count of what it has to place. */
export const CI_FILE_MAX_ENTRIES = 6000
const MAX_DEPTH = 40
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** The file's content as plain values, or null when it breaks a limit or isn't valid YAML. */
export function parseCiYaml(text: string): unknown {
  if (text.length > CI_FILE_MAX_BYTES || Buffer.byteLength(text, 'utf8') > CI_FILE_MAX_BYTES || yamlEntries(text) > CI_FILE_MAX_ENTRIES) return null
  // Nesting is counted before the parser recurses over it.
  if (tooDeep(text)) return null
  try {
    const doc = parseDocument(text, { schema: 'core', uniqueKeys: false, logLevel: 'silent', prettyErrors: false, lineCounter: new LineCounter() })
    // A tag the core schema doesn't know is a warning, not an error: both are refused.
    if (doc.errors.length > 0 || doc.warnings.length > 0) return null
    let refused = false
    let aliases = 0
    visit(doc, (key, node, path) => {
      if (path.length > MAX_DEPTH * 2) refused = true
      if (isAlias(node) && ++aliases > CI_MAX_ALIASES) refused = true
      if (isMap(node)) {
        // The parser's own check for a key given twice compares every key with every other.
        const seen = new Set<string>()
        for (const pair of node.items) {
          const key = isScalar(pair.key) ? String(pair.key.value) : null
          if (key === null || PROTOTYPE_KEYS.has(key) || seen.has(key)) refused = true
          else seen.add(key)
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

/** How much a file has for the parser to place, at most: one thing a line, and one a comma. */
export function yamlEntries(text: string): number {
  let n = 1
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 10 || c === 13 || c === 44) n++
  }
  return n
}

const MAX_INDENT = 400

/**
 * Flow or block nesting past what any real CI file has, read from the text alone. One pass, each
 * character looked at once: it runs on a pull request's own text, before anything limits it.
 */
function tooDeep(text: string): boolean {
  let open = 0
  // Block markers (`- - - x`, `? ? x`) and the blanks before anything else on the line.
  let marks = 0
  let indent = 0
  let leading = true
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\n' || ch === '\r') {
      marks = 0
      indent = 0
      leading = true
      continue
    }
    if (ch === '[' || ch === '{') {
      if (++open > MAX_DEPTH) return true
    } else if (ch !== ' ') open = 0
    if (!leading) continue
    if (ch === ' ' || ch === '\t') {
      indent++
      continue
    }
    if (indent >= MAX_INDENT) return true
    // A marker has a blank after it; a row of dashes in a script is only text.
    if ((ch === '-' || ch === '?' || ch === ':') && /[ \t\r\n]/.test(text[i + 1] ?? '\n')) {
      if (++marks >= MAX_DEPTH) return true
    } else leading = false
  }
  return false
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
