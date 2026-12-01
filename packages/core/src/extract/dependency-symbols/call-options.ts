import type Parser from 'tree-sitter'
import type { CallOptions, CallOptionValue } from '@neat.is/types'

// The options a first-party call passes into a package (#1840, ADR-292), recorded on
// the CALLS edge so a security card can check an advisory's option guard against
// them without reading source (security-card.md §1: composition is pure).
//
// Readable only when there is no doubt what the options are:
// - an object literal argument, or an identifier bound in the same module to
//   `const NAME = { ... }`, is the options; its keys and literal values are read,
//   and a value that is itself a same-module const literal is followed once;
// - a literal string, number, template or function argument is not options;
// - a non-literal argument in first position is data (`qs.parse(str)`);
// - a non-literal argument after the first could be the options passed through
//   (`qs.parse(str, opts)`), so the call site is unreadable.
// A spread or a computed key in the options object also makes it unreadable.

const LITERAL_ARG = new Set(['string', 'template_string', 'number', 'true', 'false', 'null', 'undefined', 'regex'])
const FUNCTION_ARG = new Set(['arrow_function', 'function', 'function_expression'])

export interface ModuleConsts {
  objects: Map<string, Parser.SyntaxNode>
  values: Map<string, Parser.SyntaxNode>
}

/** The module's top-level `const NAME = <literal>` bindings: objects, and arrays or primitives. */
export function moduleConsts(root: Parser.SyntaxNode): ModuleConsts {
  const objects = new Map<string, Parser.SyntaxNode>()
  const values = new Map<string, Parser.SyntaxNode>()
  const take = (decl: Parser.SyntaxNode) => {
    if (decl.type !== 'lexical_declaration' || !decl.text.startsWith('const')) return
    for (const d of decl.namedChildren) {
      if (d.type !== 'variable_declarator') continue
      const name = d.childForFieldName('name')
      let value = d.childForFieldName('value')
      if (!name || name.type !== 'identifier' || !value) continue
      // `const X = {...} as const` / `satisfies T`
      while (value && (value.type === 'as_expression' || value.type === 'satisfies_expression')) value = value.namedChildren[0] ?? null
      if (!value) continue
      if (value.type === 'object') objects.set(name.text, value)
      else if (value.type === 'array' || LITERAL_ARG.has(value.type)) values.set(name.text, value)
    }
  }
  for (const c of root.namedChildren) {
    take(c)
    if (c.type === 'export_statement') for (const e of c.namedChildren) take(e)
  }
  return { objects, values }
}

function literal(node: Parser.SyntaxNode, consts: ModuleConsts, depth = 0): CallOptionValue {
  switch (node.type) {
    case 'true':
      return true
    case 'false':
      return false
    case 'null':
    case 'undefined':
      return null
    case 'number':
      return Number(node.text)
    case 'string': {
      const frag = node.namedChildren.find((c) => c.type === 'string_fragment')
      return frag ? frag.text : ''
    }
    case 'array':
      return node.namedChildren.map((c) => literal(c, consts, depth))
    case 'arrow_function':
    case 'function':
    case 'function_expression':
      return { nonLiteral: 'function' }
    case 'identifier': {
      if (node.text === 'undefined') return null
      const v = depth === 0 ? consts.values.get(node.text) : undefined
      return v ? literal(v, consts, depth + 1) : { nonLiteral: 'expression' }
    }
    case 'as_expression':
    case 'satisfies_expression':
      return node.namedChildren[0] ? literal(node.namedChildren[0], consts, depth) : { nonLiteral: 'expression' }
    default:
      return { nonLiteral: 'expression' }
  }
}

// One object literal's options, or null when it has a spread or a computed key.
function readObject(obj: Parser.SyntaxNode, consts: ModuleConsts): Record<string, CallOptionValue> | null {
  const out: Record<string, CallOptionValue> = {}
  for (const p of obj.namedChildren) {
    if (p.type === 'comment') continue
    if (p.type === 'shorthand_property_identifier') {
      out[p.text] = literal(p, consts)
      continue
    }
    if (p.type === 'method_definition') {
      const n = p.childForFieldName('name')
      if (!n || n.type === 'computed_property_name') return null
      out[n.text] = { nonLiteral: 'function' }
      continue
    }
    if (p.type !== 'pair') return null
    const k = p.childForFieldName('key')
    const v = p.childForFieldName('value')
    if (!k || !v || k.type === 'computed_property_name') return null
    const key = k.type === 'string' ? (k.namedChildren.find((c) => c.type === 'string_fragment')?.text ?? '') : k.text
    out[key] = literal(v, consts)
  }
  return out
}

/** The options one call passes, read from its arguments by the rules above. */
export function callOptionsOf(call: Parser.SyntaxNode, consts: ModuleConsts): CallOptions {
  const args = call.childForFieldName('arguments')
  if (!args) return { readable: true, values: {} }
  const values: Record<string, CallOptionValue> = {}
  let index = 0
  for (const a of args.namedChildren) {
    if (a.type === 'comment') continue
    const i = index++
    if (a.type === 'object') {
      const o = readObject(a, consts)
      if (!o) return { readable: false }
      Object.assign(values, o)
      continue
    }
    if (a.type === 'identifier' && consts.objects.has(a.text)) {
      const o = readObject(consts.objects.get(a.text)!, consts)
      if (!o) return { readable: false }
      Object.assign(values, o)
      continue
    }
    if (LITERAL_ARG.has(a.type) || FUNCTION_ARG.has(a.type)) continue
    if (a.type === 'spread_element') return { readable: false }
    if (i === 0) continue
    return { readable: false }
  }
  return { readable: true, values }
}
