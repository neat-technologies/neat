import type Parser from 'tree-sitter'
import type { CallOptions, CallOptionValue } from '@neat.is/types'

// The options a first-party call passes into a package (#1840, ADR-292), recorded on
// the CALLS edge so a security card can check an advisory's option guard against
// them without reading source (security-card.md §1: composition is pure).
//
// Readable only when there is no doubt what the options are. Which argument is the
// options comes from the called function's own parameters in the installed package
// (optionParamIndex): the first parameter named like options, or a destructured
// object parameter.
// - With that position known, only the argument there counts. Absent, `null` or
//   `undefined` means no options. An object literal, or an identifier bound in its
//   own scope to `const NAME = { ... }` that nothing else can reach (onlyReadHere: no
//   write, alias, export or use other than as the same call's options), is read key
//   by key. A `const` array in an option value is followed under the same rule. Anything else there (a parameter, a `let`, a call, a function) makes
//   the site unreadable, as does a spread argument at or before it.
// - With no position known, the site is readable only when every argument is a
//   literal, a function, or an object read as above; their keys are merged. Any
//   other argument could be the options, so the site is unreadable.
// A spread or a computed key in the options object makes it unreadable too.

const LITERAL_ARG = new Set(['string', 'template_string', 'number', 'true', 'false', 'null', 'undefined', 'regex'])
const FUNCTION_ARG = new Set(['arrow_function', 'function', 'function_expression'])
const FUNCTION_NODES = new Set([
  'function_declaration',
  'function',
  'function_expression',
  'arrow_function',
  'method_definition',
  'generator_function_declaration',
])
const SCOPE_NODES = new Set([...FUNCTION_NODES, 'program', 'statement_block', 'class_body', 'for_statement', 'for_in_statement', 'catch_clause'])
const OPTION_PARAM = /^(?:options|opts|option|config|cfg|conf|settings)$/i

const unwrap = (n: Parser.SyntaxNode | null): Parser.SyntaxNode | null => {
  while (n && (n.type === 'as_expression' || n.type === 'satisfies_expression' || n.type === 'parenthesized_expression')) n = n.namedChildren[0] ?? null
  return n
}

// What a name means at a point: the nearest binding of it in an enclosing scope.
type Binding = { kind: 'const'; value: Parser.SyntaxNode; scope: Parser.SyntaxNode } | { kind: 'other' } | { kind: 'none' }

function patternBinds(p: Parser.SyntaxNode, name: string): boolean {
  if (p.type === 'identifier' || p.type === 'shorthand_property_identifier_pattern') return p.text === name
  if (p.type === 'pair_pattern') {
    const v = p.childForFieldName('value')
    return v ? patternBinds(v, name) : false
  }
  return p.namedChildren.some((c) => c.type !== 'type_annotation' && patternBinds(c, name))
}

// The binding a scope node declares directly (not in nested scopes), if any.
function bindingIn(scope: Parser.SyntaxNode, name: string): Binding {
  if (FUNCTION_NODES.has(scope.type)) {
    const params = scope.childForFieldName('parameters') ?? scope.childForFieldName('parameter')
    if (params && patternBinds(params, name)) return { kind: 'other' }
    if (scope.type !== 'function_declaration' && scope.childForFieldName('name')?.text === name) return { kind: 'other' }
  }
  if (scope.type === 'catch_clause') {
    const p = scope.childForFieldName('parameter')
    if (p && patternBinds(p, name)) return { kind: 'other' }
  }
  for (const raw of scope.namedChildren) {
    const st = raw.type === 'export_statement' ? (raw.namedChildren.find((c) => c.type !== 'comment') ?? raw) : raw
    if (st.type === 'lexical_declaration' || st.type === 'variable_declaration') {
      const isConst = st.type === 'lexical_declaration' && st.text.startsWith('const')
      for (const d of st.namedChildren) {
        if (d.type !== 'variable_declarator') continue
        const n = d.childForFieldName('name')
        if (!n || !patternBinds(n, name)) continue
        const v = unwrap(d.childForFieldName('value'))
        if (isConst && n.type === 'identifier' && v) return { kind: 'const', value: v, scope }
        return { kind: 'other' }
      }
    } else if (
      (st.type === 'function_declaration' || st.type === 'class_declaration' || st.type === 'generator_function_declaration') &&
      st.childForFieldName('name')?.text === name
    ) {
      return { kind: 'other' }
    } else if (st.type === 'import_statement' && patternBinds(st, name)) {
      return { kind: 'other' }
    }
  }
  return { kind: 'none' }
}

function resolveBinding(at: Parser.SyntaxNode, name: string): Binding {
  for (let n: Parser.SyntaxNode | null = at.parent; n; n = n.parent) {
    if (!SCOPE_NODES.has(n.type)) continue
    const b = bindingIn(n, name)
    if (b.kind !== 'none') return b
  }
  return { kind: 'none' }
}

// Whether `name` is written to anywhere in `scope`: a property or element assignment,
// an update, a delete, or Object.assign / defineProperty on it. A nested scope that
// rebinds the name is searched too, which can only make a site unreadable.
function mutated(scope: Parser.SyntaxNode, name: string): boolean {
  const rootedAt = (n: Parser.SyntaxNode | null): boolean => {
    n = unwrap(n)
    while (n && (n.type === 'member_expression' || n.type === 'subscript_expression')) n = unwrap(n.childForFieldName('object'))
    return n?.type === 'identifier' && n.text === name
  }
  const stack: Parser.SyntaxNode[] = [scope]
  while (stack.length) {
    const n = stack.pop()!
    if (n.type === 'assignment_expression' || n.type === 'augmented_assignment_expression') {
      if (rootedAt(n.childForFieldName('left'))) return true
    } else if (n.type === 'update_expression' || (n.type === 'unary_expression' && n.text.startsWith('delete'))) {
      if (rootedAt(n.childForFieldName('argument'))) return true
    } else if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function')?.text
      if (fn === 'Object.assign' || fn === 'Object.defineProperty' || fn === 'Object.defineProperties' || fn === 'Object.setPrototypeOf') {
        const first = n.childForFieldName('arguments')?.namedChildren.find((c) => c.type !== 'comment')
        if (first && rootedAt(first)) return true
      }
    }
    for (const c of n.namedChildren) stack.push(c)
  }
  return false
}

// Where a reference sits as an option read: the callee of the call it is a direct
// argument of, or a property value of an object literal that is one. Null anywhere
// else.
function readSiteOf(ref: Parser.SyntaxNode): string | null {
  let n: Parser.SyntaxNode = ref
  while (n.parent && (n.parent.type === 'parenthesized_expression' || n.parent.type === 'as_expression' || n.parent.type === 'satisfies_expression')) n = n.parent
  if (n.type === 'shorthand_property_identifier' || n.parent?.type === 'pair') {
    const pair = n.type === 'shorthand_property_identifier' ? n : n.parent!
    if (pair.type === 'pair' && pair.childForFieldName('value')?.id !== n.id) return null
    const obj = pair.parent
    if (obj?.type !== 'object') return null
    n = obj
  }
  const args = n.parent
  if (args?.type !== 'arguments') return null
  const call = args.parent
  if (call?.type !== 'call_expression' && call?.type !== 'new_expression') return null
  return (call.childForFieldName('function') ?? call.childForFieldName('constructor'))?.text ?? null
}

/**
 * Whether a const object or array bound in `scope` can only be read, never changed,
 * so what it holds where `ref` reads it is what its literal says. Every other reference
 * to its name in the scope must be the same kind of read: an argument (or a property
 * value of an object argument) of a call to the same callee. Anything else (an alias
 * `const A = O`, a place in another object or array, a property read or write, a call
 * of its own, an export) lets something else change it, here or in another module, so
 * it isn't followed. A same-named binding in a nested scope counts too, which only
 * makes a site unreadable.
 */
function onlyReadHere(scope: Parser.SyntaxNode, ref: Parser.SyntaxNode): boolean {
  const name = ref.text
  const site = readSiteOf(ref)
  if (site === null || mutated(scope, name)) return false
  const stack: Parser.SyntaxNode[] = [scope]
  while (stack.length) {
    const n = stack.pop()!
    if ((n.type === 'identifier' || n.type === 'shorthand_property_identifier') && n.text === name && n.id !== ref.id) {
      const decl = n.parent
      const declaresIt = decl?.type === 'variable_declarator' && decl.childForFieldName('name')?.id === n.id
      if (declaresIt) {
        // An exported declaration can be written from any module that imports it.
        if (decl.parent?.parent?.type === 'export_statement') return false
      } else if (readSiteOf(n) !== site) return false
    }
    for (const c of n.namedChildren) stack.push(c)
  }
  return true
}

// The const object an identifier names where it is used, or null for anything else.
function constObjectAt(ident: Parser.SyntaxNode): Parser.SyntaxNode | null {
  const b = resolveBinding(ident, ident.text)
  if (b.kind !== 'const' || b.value.type !== 'object') return null
  return onlyReadHere(b.scope, ident) ? b.value : null
}

function literal(node: Parser.SyntaxNode, depth = 0): CallOptionValue {
  const n = unwrap(node) ?? node
  switch (n.type) {
    case 'true':
      return true
    case 'false':
      return false
    case 'null':
    case 'undefined':
      return null
    case 'number':
      return Number(n.text)
    case 'string': {
      const frag = n.namedChildren.find((c) => c.type === 'string_fragment')
      return frag ? frag.text : ''
    }
    case 'array':
      return n.namedChildren.map((c) => literal(c, depth))
    case 'arrow_function':
    case 'function':
    case 'function_expression':
      return { nonLiteral: 'function' }
    case 'identifier':
    case 'shorthand_property_identifier': {
      if (n.text === 'undefined') return null
      if (depth > 0) return { nonLiteral: 'expression' }
      // A same-scope const primitive or array is followed once.
      const b = resolveBinding(n, n.text)
      if (b.kind === 'const' && LITERAL_ARG.has(b.value.type)) return literal(b.value, depth + 1)
      // A const array is followed only when nothing else can reach what it holds.
      if (b.kind === 'const' && b.value.type === 'array' && onlyReadHere(b.scope, n)) return literal(b.value, depth + 1)
      return { nonLiteral: 'expression' }
    }
    default:
      return { nonLiteral: 'expression' }
  }
}

// One object literal's options, or null when it has a spread or a computed key.
function readObject(obj: Parser.SyntaxNode): Record<string, CallOptionValue> | null {
  const out: Record<string, CallOptionValue> = {}
  for (const p of obj.namedChildren) {
    if (p.type === 'comment') continue
    if (p.type === 'shorthand_property_identifier') {
      out[p.text] = literal(p)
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
    out[key] = literal(v)
  }
  return out
}

// An argument read as options: its keys, `{}` for none, or null when it can't be read.
function readOptionsArg(a: Parser.SyntaxNode): Record<string, CallOptionValue> | null {
  const n = unwrap(a) ?? a
  if (n.type === 'object') return readObject(n)
  if (n.type === 'null' || n.type === 'undefined') return {}
  if (n.type === 'identifier') {
    if (n.text === 'undefined') return {}
    const obj = constObjectAt(n)
    return obj ? readObject(obj) : null
  }
  return null
}

/**
 * The options one call passes, read from its arguments by the rules above. `optionsIndex` is the
 * position of the called function's options parameter, or null when it isn't known.
 */
export function callOptionsOf(call: Parser.SyntaxNode, optionsIndex: number | null): CallOptions {
  const args = (call.childForFieldName('arguments')?.namedChildren ?? []).filter((c) => c.type !== 'comment')
  if (optionsIndex !== null) {
    for (let i = 0; i <= optionsIndex && i < args.length; i++) if (args[i]!.type === 'spread_element') return { readable: false }
    const at = args[optionsIndex]
    if (!at) return { readable: true, values: {} }
    const values = readOptionsArg(at)
    return values ? { readable: true, values } : { readable: false }
  }
  const values: Record<string, CallOptionValue> = {}
  for (const a of args) {
    const n = unwrap(a) ?? a
    if (LITERAL_ARG.has(n.type) || FUNCTION_ARG.has(n.type)) continue
    const o = readOptionsArg(n)
    if (!o) return { readable: false }
    Object.assign(values, o)
  }
  return { readable: true, values }
}

/**
 * The options parameter's position for the definition starting on `startLine` (1-based) in `root`:
 * the outermost definition-shaped node beginning on that line. Null when none is found.
 */
export function optionParamIndexAt(root: Parser.SyntaxNode, startLine: number): number | null {
  const row = startLine - 1
  const DEF = new Set([...FUNCTION_NODES, 'class_declaration', 'class', 'variable_declarator', 'assignment_expression', 'pair', 'public_field_definition'])
  let best: Parser.SyntaxNode | null = null
  const visit = (n: Parser.SyntaxNode): void => {
    if (best || n.startPosition.row > row || n.endPosition.row < row) return
    if (n.startPosition.row === row && DEF.has(n.type)) {
      best = n
      return
    }
    for (const c of n.namedChildren) visit(c)
  }
  visit(root)
  return best ? optionParamIndex(best) : null
}

/**
 * The options parameter's position in a definition: the first parameter named like options
 * (`options`, `opts`, `config`, ...), else the first destructured object parameter. Null when there is
 * none. For a class, its constructor's; for `const f = function (...)`, the function's.
 */
export function optionParamIndex(def: Parser.SyntaxNode): number | null {
  let fn: Parser.SyntaxNode | null = def
  if (def.type === 'class_declaration' || def.type === 'class') {
    const body = def.childForFieldName('body')
    fn = body?.namedChildren.find((m) => m.type === 'method_definition' && m.childForFieldName('name')?.text === 'constructor') ?? null
  } else if (!FUNCTION_NODES.has(def.type)) {
    fn = [...def.namedChildren, ...def.namedChildren.flatMap((c) => c.namedChildren)].map(unwrap).find((c) => !!c && FUNCTION_NODES.has(c.type)) ?? null
  }
  if (!fn) return null
  const params = (fn.childForFieldName('parameters')?.namedChildren ?? []).filter((p) => p.type !== 'comment')
  const nameOf = (p: Parser.SyntaxNode): Parser.SyntaxNode | null => {
    let n: Parser.SyntaxNode | null = p
    if (n.type === 'required_parameter' || n.type === 'optional_parameter') n = n.childForFieldName('pattern')
    if (n?.type === 'assignment_pattern') n = n.childForFieldName('left')
    return n
  }
  const named = params.findIndex((p) => {
    const n = nameOf(p)
    return n?.type === 'identifier' && OPTION_PARAM.test(n.text)
  })
  const at = named >= 0 ? named : params.findIndex((p) => nameOf(p)?.type === 'object_pattern')
  if (at < 0) return null
  // A function that moves its arguments around (`if (typeof data === 'object') {
  // opts = data }`, or anything reading `arguments`) doesn't take its options by
  // position, so no position is claimed.
  const names = params.map((p) => nameOf(p)).filter((n): n is Parser.SyntaxNode => n?.type === 'identifier').map((n) => n.text)
  return shuffles(fn, names) ? null : at
}

function shuffles(fn: Parser.SyntaxNode, params: string[]): boolean {
  const body = fn.childForFieldName('body')
  if (!body) return false
  const stack: Parser.SyntaxNode[] = [body]
  while (stack.length) {
    const n = stack.pop()!
    if (n.type === 'identifier' && n.text === 'arguments') return true
    if (n.type === 'assignment_expression') {
      const left = n.childForFieldName('left')
      const right = n.childForFieldName('right')
      if (left?.type === 'identifier' && params.includes(left.text) && right) {
        const refs = right.descendantsOfType('identifier').map((i) => i.text)
        if (right.type === 'identifier') refs.push(right.text)
        if (refs.some((r) => r !== left.text && params.includes(r))) return true
      }
    }
    // A nested function has its own `arguments` and parameters.
    for (const c of n.namedChildren) if (!FUNCTION_NODES.has(c.type)) stack.push(c)
  }
  return false
}
