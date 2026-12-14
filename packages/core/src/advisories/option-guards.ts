import path from 'node:path'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import TypeScript from 'tree-sitter-typescript'

// The option guards an advisory's fix sits under (#1840, ADR-292 tier 1).
//
// Many advisories only trigger when the caller turned on an option: qs needs
// `comma: true`, csv-parse needs `group_columns_by_name: true`. The fix commit says
// where: the changed code sits inside a branch that tests that option. This reads
// those branches from the vulnerable release, the code the installed version runs,
// so a call site's options can later be checked against them.
//
// Tier 1: a condition on an option property (`options.comma`, `this.options.name`),
// or on a local assigned from one in the same function (`const { group_columns_by_name }
// = options`, `const x = options.x`). Tier 2 (sanitize-html's GHSA-jxwj shape):
// - a call to a local one-expression helper is read through its body, so
//   `tagAllowed(tag)` with `tagAllowed = n => options.allowedTags === false ||
//   (options.allowedTags || []).indexOf(n) > -1` reads as that disjunction;
// - a sibling `tag === 'textarea' || tag === 'xmp'` pins the helper's argument, one
//   alternative per literal, so the test becomes `allowedTags` includes "textarea";
// - an `||` of option tests is kept as alternatives rather than dropped.
// A condition is read as an OR of conjunctions; anything it can't read counts as
// true, which only widens when the code runs. Numeric limits and argument values are
// not read. A hunk with no guard leaves the advisory ungated.

// One file of a fix commit's patch (fixdiff.ts parseCommitPatch's shape, kept
// structural here so fixdiff.ts can carry FixPreconditions without a cycle).
export interface PatchFile {
  path: string
  hunks: string
}

export type OptionLiteral = string | number | boolean | null

export type OptionTest =
  | { kind: 'truthy' }
  | { kind: 'falsy' }
  | { kind: 'equals'; value: OptionLiteral }
  | { kind: 'notEquals'; value: OptionLiteral }
  // The option is a list holding `value` (`(options.k || []).indexOf(v) > -1`, `options.k.includes(v)`).
  | { kind: 'includes'; value: OptionLiteral }
  | { kind: 'notIncludes'; value: OptionLiteral }

export interface OptionGuard {
  key: string
  test: OptionTest
}

// A library default: a literal, a list of literals, or '?' when it isn't one.
export type OptionDefault = OptionLiteral | OptionLiteral[] | '?'

export interface FixPreconditions {
  // Conjunctions, one or more per changed hunk of package source: a hunk's code runs
  // only when one of its conjunctions holds (every guard in it), and the advisory's
  // changed code runs when any conjunction holds. An empty conjunction means a hunk
  // is ungated.
  hunks: OptionGuard[][]
  // The library's defaults for the guarded keys, read from the vulnerable release:
  // a literal or a list of literals, '?' when the default isn't one, absent when none
  // was found.
  defaults: Record<string, OptionDefault>
}

const GRAMMARS: Record<string, unknown> = {
  '.js': JavaScript,
  '.mjs': JavaScript,
  '.cjs': JavaScript,
  '.jsx': JavaScript,
  '.ts': TypeScript.typescript,
  '.tsx': TypeScript.tsx,
}

// Names that hold a caller's options object inside a library.
const OPTION_OBJECTS = /^(?:options|opts|option|config|cfg|settings|o|_options|_opts)$/
const MAX_HUNKS = 40
// Alternatives one condition may expand to. Past this it reads as true (ungated).
const MAX_ALTERNATIVES = 16

function parse(file: string, content: string): Parser.SyntaxNode | null {
  const grammar = GRAMMARS[path.extname(file)]
  if (!grammar) return null
  const p = new Parser()
  p.setLanguage(grammar as Parameters<Parser['setLanguage']>[0])
  return p.parse((i: number) => (i < content.length ? content.slice(i, i + 8192) : null)).rootNode
}

function literalOf(node: Parser.SyntaxNode | null): OptionLiteral | '?' {
  if (!node) return '?'
  switch (node.type) {
    case 'true':
      return true
    case 'false':
      return false
    case 'null':
      return null
    case 'undefined':
      return null
    case 'number': {
      // A spelling Number() can't read (`1_000`, `10n`) is not a literal we can compare.
      const n = Number(node.text)
      return Number.isFinite(n) ? n : '?'
    }
    case 'string': {
      // Only a plain string is a literal here. One with an escape sequence
      // (`'te\x78tarea'`) has a value its fragments don't spell, so it isn't read:
      // a guard or pin on it would compare against the wrong text.
      const parts = node.namedChildren.filter((c) => c.type !== 'comment')
      if (parts.some((c) => c.type !== 'string_fragment') || parts.length > 1) return '?'
      return parts[0]?.text ?? ''
    }
    default:
      return node.type === 'identifier' && node.text === 'undefined' ? null : '?'
  }
}

// The option key a member expression reads: `options.x`, `this.options.x`.
function optionKeyOf(node: Parser.SyntaxNode): string | null {
  if (node.type !== 'member_expression') return null
  const obj = node.childForFieldName('object')
  const prop = node.childForFieldName('property')
  if (!obj || !prop || prop.type !== 'property_identifier') return null
  if (obj.type === 'identifier' && OPTION_OBJECTS.test(obj.text)) return prop.text
  if (obj.type === 'member_expression') {
    const inner = obj.childForFieldName('object')
    const innerProp = obj.childForFieldName('property')
    if (inner?.type === 'this' && innerProp && OPTION_OBJECTS.test(innerProp.text)) return prop.text
  }
  return null
}

// Locals in a function that hold an option's value: `const { k } = options`,
// `const { k: local } = options`, `const local = options.k`, and the same with
// `this.options`. One assignment hop, nothing further.
function optionLocals(fn: Parser.SyntaxNode): Map<string, string> {
  const out = new Map<string, string>()
  const visit = (n: Parser.SyntaxNode): void => {
    if (n !== fn && /function|arrow_function|method_definition/.test(n.type)) return
    if (n.type === 'variable_declarator') {
      const name = n.childForFieldName('name')
      const value = n.childForFieldName('value')
      if (name && value) {
        const isOptionObject =
          (value.type === 'identifier' && OPTION_OBJECTS.test(value.text)) ||
          (value.type === 'member_expression' && value.childForFieldName('object')?.type === 'this' &&
            OPTION_OBJECTS.test(value.childForFieldName('property')?.text ?? ''))
        if (name.type === 'object_pattern' && isOptionObject) {
          for (const p of name.namedChildren) {
            if (p.type === 'shorthand_property_identifier_pattern') out.set(p.text, p.text)
            else if (p.type === 'pair_pattern') {
              const k = p.childForFieldName('key')
              const v = p.childForFieldName('value')
              if (k && v?.type === 'identifier') out.set(v.text, k.text)
            }
            // A destructuring default (`const { k = true } = options`, or `{ k: local = d }`)
            // is not mapped: the local holds the default when the caller leaves the option
            // out, so a test on the local is not a test on the option.
          }
        } else if (name.type === 'identifier') {
          const key = optionKeyOf(value)
          if (key) out.set(name.text, key)
        }
      }
    }
    for (const c of n.namedChildren) visit(c)
  }
  visit(fn)
  // A local stands for its option only while its declaration is its one binding in the
  // function: one that is reassigned (`let comma = options.comma; if (x) comma = true`)
  // or declared twice can hold something else where it is tested, so it isn't read.
  for (const local of [...out.keys()]) if (bindingCount(fn, local) !== 1) out.delete(local)
  return out
}

// The guard one conjunct expresses, or null when it isn't about an option.
function guardOf(cond: Parser.SyntaxNode, locals: Map<string, string>): OptionGuard | null {
  const keyOf = (n: Parser.SyntaxNode | null): string | null => {
    if (!n) return null
    if (n.type === 'parenthesized_expression') return keyOf(n.namedChildren[0] ?? null)
    if (n.type === 'identifier') return locals.get(n.text) ?? null
    return optionKeyOf(n)
  }
  if (cond.type === 'parenthesized_expression' && cond.namedChildren.length === 1) return guardOf(cond.namedChildren[0]!, locals)
  if (cond.type === 'unary_expression' && cond.childForFieldName('operator')?.text === '!') {
    const key = keyOf(cond.childForFieldName('argument'))
    return key ? { key, test: { kind: 'falsy' } } : null
  }
  if (cond.type === 'binary_expression') {
    const op = cond.childForFieldName('operator')?.text
    const l = cond.childForFieldName('left')
    const r = cond.childForFieldName('right')
    if (op === '===' || op === '==' || op === '!==' || op === '!=') {
      let key = keyOf(l)
      let lit = literalOf(r)
      if (!key) {
        key = keyOf(r)
        lit = literalOf(l)
      }
      if (!key || lit === '?') return null
      // Loose equality is read only against null, where `== null` means exactly "null or
      // undefined" and the call-site check reads an absent option as null. Against any
      // other literal it coerces (`1 == true`, `'1' == 1`), and a strict comparison at the
      // call site would call a site unmet that runs the code, so it isn't read.
      if ((op === '==' || op === '!=') && lit !== null) return null
      // The other way round for null and undefined: both read as null here, and the
      // call-site check reads an absent option as null too, so a strict `!== null` or
      // `=== undefined` can't be told from its twin. Only the loose form, which treats
      // them alike, is read.
      if ((op === '===' || op === '!==') && lit === null) return null
      return { key, test: op.startsWith('!') ? { kind: 'notEquals', value: lit } : { kind: 'equals', value: lit } }
    }
    return null
  }
  const key = keyOf(cond)
  return key ? { key, test: { kind: 'truthy' } } : null
}

// The positive `&&` conjuncts of a condition. A disjunction requires none of its
// sides on its own, so it contributes nothing.
function conjuncts(cond: Parser.SyntaxNode): Parser.SyntaxNode[] {
  if (cond.type === 'parenthesized_expression' && cond.namedChildren.length === 1) return conjuncts(cond.namedChildren[0]!)
  if (cond.type === 'binary_expression' && cond.childForFieldName('operator')?.text === '&&') {
    return [...conjuncts(cond.childForFieldName('left')!), ...conjuncts(cond.childForFieldName('right')!)]
  }
  return [cond]
}

function negate(g: OptionGuard): OptionGuard | null {
  switch (g.test.kind) {
    case 'truthy':
      return { key: g.key, test: { kind: 'falsy' } }
    case 'falsy':
      return { key: g.key, test: { kind: 'truthy' } }
    case 'equals':
      return { key: g.key, test: { kind: 'notEquals', value: g.test.value } }
    case 'notEquals':
      return { key: g.key, test: { kind: 'equals', value: g.test.value } }
    case 'includes':
      return { key: g.key, test: { kind: 'notIncludes', value: g.test.value } }
    case 'notIncludes':
      return { key: g.key, test: { kind: 'includes', value: g.test.value } }
  }
}

// The node a line starts with: its first column past whitespace, closing brackets
// and a leading `else`, so an indented line lands on its statement and `} else if
// (...)` on its own `if` rather than the block it closes. A line of nothing but
// closers keeps its first one.
function nodeAtRow(root: Parser.SyntaxNode, row: number): Parser.SyntaxNode {
  const line = root.text.split('\n')[row] ?? ''
  const lead = /^[\s})\]]*(?:else\b\s*)?/.exec(line)![0].length
  const column = lead < line.length ? lead : Math.max(0, line.search(/\S/))
  return root.descendantForPosition({ row, column })
}

const guardKey = (g: OptionGuard) => `${g.key}\u0000${JSON.stringify(g.test)}`

// A condition read as an OR of alternatives. Each alternative is a conjunction of
// option guards, plus pins: locals a sibling conjunct fixes to a literal
// (`tag === 'textarea'`). An `includes` test on a local (`tagAllowed(tag)`) waits for
// its pin, and is dropped when none comes. `TRUE` is an alternative with nothing in
// it: the code runs whatever the options are.
type PendingGuard = { key: string; test: { kind: 'includes' | 'notIncludes'; local: string } }
interface Alternative {
  guards: (OptionGuard | PendingGuard)[]
  pins: Record<string, OptionLiteral>
}
type Dnf = Alternative[]
const TRUE = (): Dnf => [{ guards: [], pins: {} }]
const isTrue = (d: Dnf) => d.some((a) => a.guards.length === 0 && Object.keys(a.pins).length === 0)
const one = (g: OptionGuard | PendingGuard): Dnf => [{ guards: [g], pins: {} }]

function and(a: Dnf, b: Dnf): Dnf {
  const out: Dnf = []
  for (const x of a) {
    for (const y of b) {
      const pins = { ...x.pins }
      let clash = false
      for (const [k, v] of Object.entries(y.pins)) {
        if (k in pins && pins[k] !== v) clash = true
        pins[k] = v
      }
      // Two different literals pinned on one local can't both hold.
      if (!clash) out.push({ guards: [...x.guards, ...y.guards], pins })
    }
  }
  if (out.length > MAX_ALTERNATIVES) return TRUE()
  return out
}

function or(a: Dnf, b: Dnf): Dnf {
  if (isTrue(a) || isTrue(b)) return TRUE()
  const out = [...a, ...b]
  return out.length > MAX_ALTERNATIVES ? TRUE() : out
}

const FUNCTION_TYPES = /^(function_declaration|function_expression|function|arrow_function|method_definition|generator_function_declaration)$/

// What a helper's parameter stands for at one call: a literal, or a caller's local.
type Arg = { literal: OptionLiteral } | { local: string }

interface ReadContext {
  locals: Map<string, string>
  // Inside a helper's body: its parameters, mapped to the call's arguments.
  params: Map<string, Arg | null> | null
  // The node a helper is looked up from.
  at: Parser.SyntaxNode
  // Whether a local may be pinned here: only inside the changed row's own function,
  // and only a local nothing rebinds or writes after the outermost condition read.
  pinnable: (local: string) => boolean
}

// A value standing in for a list member or a compared value: a literal or a local.
function argOf(n: Parser.SyntaxNode | null, ctx: ReadContext): Arg | null {
  if (!n) return null
  if (n.type === 'parenthesized_expression' && n.namedChildren.length === 1) return argOf(n.namedChildren[0]!, ctx)
  if (n.type === 'identifier' && n.text !== 'undefined') {
    if (ctx.params) return ctx.params.get(n.text) ?? null
    return ctx.locals.has(n.text) ? null : { local: n.text }
  }
  const lit = literalOf(n)
  return lit === '?' ? null : { literal: lit }
}

// The option list a `.indexOf` / `.includes` is called on: `options.k`, `(options.k || [])`.
function listKeyOf(n: Parser.SyntaxNode | null, ctx: ReadContext): string | null {
  if (!n) return null
  if (n.type === 'parenthesized_expression' && n.namedChildren.length === 1) return listKeyOf(n.namedChildren[0]!, ctx)
  if (n.type === 'binary_expression' && n.childForFieldName('operator')?.text === '||') {
    const r = n.childForFieldName('right')
    if (r?.type !== 'array' || r.namedChildren.length !== 0) return null
    return listKeyOf(n.childForFieldName('left'), ctx)
  }
  if (n.type === 'identifier' && !ctx.params) return ctx.locals.get(n.text) ?? null
  return optionKeyOf(n)
}

// `<list>.indexOf(x) > -1` and its spellings, or `<list>.includes(x)`: the list's key
// and x. `positive` is false for `=== -1` and `< 0`.
function membershipOf(n: Parser.SyntaxNode, ctx: ReadContext): { key: string; arg: Arg; positive: boolean } | null {
  const callOf = (c: Parser.SyntaxNode | null, method: string) => {
    if (c?.type !== 'call_expression') return null
    const fn = c.childForFieldName('function')
    if (fn?.type !== 'member_expression' || fn.childForFieldName('property')?.text !== method) return null
    const args = c.childForFieldName('arguments')?.namedChildren.filter((x) => x.type !== 'comment') ?? []
    if (args.length !== 1) return null
    const key = listKeyOf(fn.childForFieldName('object'), ctx)
    const arg = argOf(args[0]!, ctx)
    return key && arg ? { key, arg } : null
  }
  const inc = callOf(n, 'includes')
  if (inc) return { ...inc, positive: true }
  if (n.type !== 'binary_expression') return null
  const op = n.childForFieldName('operator')?.text
  const idx = callOf(n.childForFieldName('left'), 'indexOf')
  const r = n.childForFieldName('right')?.text.replace(/\s+/g, '')
  if (!idx || !op || r === undefined) return null
  if ((op === '>' && r === '-1') || (op === '!==' && r === '-1') || (op === '!=' && r === '-1') || (op === '>=' && r === '0')) return { ...idx, positive: true }
  if ((op === '===' && r === '-1') || (op === '==' && r === '-1') || (op === '<' && r === '0')) return { ...idx, positive: false }
  return null
}

// A local one-expression helper the name is bound to where it's called: `const f =
// function (a) { return EXPR }`, `const f = (a) => EXPR`, or `function f(a) { return
// EXPR }`. Its parameters and that expression, or null.
function helperAt(at: Parser.SyntaxNode, name: string): { params: string[]; body: Parser.SyntaxNode } | null {
  const shape = (fn: Parser.SyntaxNode | null) => {
    if (!fn || !FUNCTION_TYPES.test(fn.type)) return null
    // An async helper returns a promise and a generator an iterator, both truthy
    // whatever the body says, so neither is read through its body.
    if (/generator/.test(fn.type) || fn.children.some((c) => c.type === 'async' || c.type === '*')) return null
    const ps = fn.childForFieldName('parameters') ?? fn.childForFieldName('parameter')
    if (!ps) return null
    const params = ps.type === 'identifier' ? [ps.text] : ps.namedChildren.filter((c) => c.type !== 'comment').map((c) => (c.type === 'identifier' ? c.text : ''))
    // A parameter named like options would read as the caller's options: not read.
    if (params.some((p) => !p || OPTION_OBJECTS.test(p))) return null
    const body = fn.childForFieldName('body')
    if (!body) return null
    if (body.type !== 'statement_block') return { params, body }
    const stmts = body.namedChildren.filter((c) => c.type !== 'comment')
    const ret = stmts.length === 1 && stmts[0]!.type === 'return_statement' ? stmts[0]!.namedChildren[0] : null
    return ret ? { params, body: ret } : null
  }
  const binds = (p: Parser.SyntaxNode | null): boolean =>
    !!p && ((p.type === 'identifier' || p.type === 'shorthand_property_identifier_pattern') ? p.text === name : p.namedChildren.some((c) => c.type !== 'type_annotation' && binds(c)))
  // A `var` of the name anywhere in a function or program body (not in nested
  // functions) is hoisted to it.
  const hoistedVar = (body: Parser.SyntaxNode): boolean => {
    const stack = [...body.namedChildren]
    while (stack.length) {
      const n = stack.pop()!
      if (FUNCTION_TYPES.test(n.type) || n.type === 'class_declaration' || n.type === 'class') continue
      if (n.type === 'variable_declaration' && n.namedChildren.some((d) => d.type === 'variable_declarator' && binds(d.childForFieldName('name')))) return true
      stack.push(...n.namedChildren)
    }
    return false
  }
  // A helper is read only when the file declares its name exactly once. A second
  // declaration anywhere (a redeclared function, a parameter or local of the same name
  // in another function, an assignment to it) means a reader could pick the wrong one,
  // so none is read.
  let root: Parser.SyntaxNode = at
  while (root.parent) root = root.parent
  if (bindingCount(root, name) !== 1) return null
  // The nearest binding of the name, whatever its kind, decides: only a const
  // one-expression function or a function declaration is read; anything else
  // (`let`, `var`, a parameter, a class, an import, a loop or catch variable) is not.
  for (let scope: Parser.SyntaxNode | null = at.parent; scope; scope = scope.parent) {
    if (FUNCTION_TYPES.test(scope.type)) {
      const ps = scope.childForFieldName('parameters') ?? scope.childForFieldName('parameter')
      if (binds(ps)) return null
      const body = scope.childForFieldName('body')
      if (body && hoistedVar(body)) return null
      continue
    }
    if (scope.type === 'for_statement' || scope.type === 'for_in_statement') {
      if (binds(scope.childForFieldName('initializer')) || binds(scope.childForFieldName('left'))) return null
      continue
    }
    if (scope.type === 'catch_clause') {
      if (binds(scope.childForFieldName('parameter'))) return null
      continue
    }
    if (scope.type !== 'statement_block' && scope.type !== 'program') continue
    if (scope.type === 'program' && hoistedVar(scope)) return null
    for (const raw of scope.namedChildren) {
      const st = raw.type === 'export_statement' ? (raw.namedChildren.find((c) => c.type !== 'comment') ?? raw) : raw
      if (st.type === 'function_declaration' && st.childForFieldName('name')?.text === name) return shape(st)
      if ((st.type === 'class_declaration' || st.type === 'generator_function_declaration') && st.childForFieldName('name')?.text === name) return null
      if (st.type === 'import_statement' && binds(st)) return null
      if (st.type !== 'lexical_declaration') continue
      for (const d of st.namedChildren) {
        if (d.type !== 'variable_declarator' || !binds(d.childForFieldName('name'))) continue
        const plain = d.childForFieldName('name')?.type === 'identifier'
        return st.text.startsWith('const') && plain ? shape(d.childForFieldName('value')) : null
      }
    }
  }
  return null
}

// A condition as an OR of conjunctions. What isn't read counts as true.
function dnfOf(n: Parser.SyntaxNode, ctx: ReadContext, depth = 0): Dnf {
  if (n.type === 'parenthesized_expression' && n.namedChildren.length === 1) return dnfOf(n.namedChildren[0]!, ctx, depth)
  if (n.type === 'binary_expression') {
    const op = n.childForFieldName('operator')?.text
    const l = n.childForFieldName('left')
    const r = n.childForFieldName('right')
    if (op === '&&' && l && r) return and(dnfOf(l, ctx, depth), dnfOf(r, ctx, depth))
    if (op === '||' && l && r) return or(dnfOf(l, ctx, depth), dnfOf(r, ctx, depth))
  }
  const member = membershipOf(n, ctx)
  if (member) {
    const kind = member.positive ? ('includes' as const) : ('notIncludes' as const)
    if ('literal' in member.arg) {
      const value = member.arg.literal
      return one({ key: member.key, test: member.positive ? { kind: 'includes', value } : { kind: 'notIncludes', value } })
    }
    return ctx.pinnable(member.arg.local) ? one({ key: member.key, test: { kind, local: member.arg.local } }) : TRUE()
  }
  // A pin: a local (or a helper parameter standing for one) compared to a literal with
  // `===`. A loose `==` coerces (`tag == 0` holds for '' and '0'), so it pins nothing and
  // reads as true below.
  if (n.type === 'binary_expression' && n.childForFieldName('operator')?.text === '===') {
    const l = n.childForFieldName('left')
    const r = n.childForFieldName('right')
    for (const [a, b] of [[l, r], [r, l]] as const) {
      if (a?.type !== 'identifier') continue
      const arg = argOf(a, ctx)
      const lit = literalOf(b)
      // A null or undefined literal pins nothing: a literal null, `undefined` and an
      // absent option all reach the call-site check as null, so it can't tell them apart.
      if (arg && 'local' in arg && lit !== '?' && lit !== null && ctx.pinnable(arg.local)) return [{ guards: [], pins: { [arg.local]: lit } }]
    }
  }
  // A local helper's body, one level deep, with its parameters bound to the arguments.
  if (n.type === 'call_expression' && depth === 0 && !ctx.params) {
    const fn = n.childForFieldName('function')
    const helper = fn?.type === 'identifier' ? helperAt(ctx.at, fn.text) : null
    if (helper) {
      const args = n.childForFieldName('arguments')?.namedChildren.filter((c) => c.type !== 'comment') ?? []
      const params = new Map(helper.params.map((p, i) => [p, args[i] ? argOf(args[i]!, ctx) : { literal: null }] as const))
      return dnfOf(helper.body, { ...ctx, params, locals: new Map() }, depth + 1)
    }
  }
  const g = ctx.params && n.type === 'identifier' ? null : guardOf(n, ctx.locals)
  return g ? one(g) : TRUE()
}

// Whether an identifier named like a local sits where it writes or binds that name:
// an assignment's or update's target (destructuring too), a declaration, a loop
// variable, a catch or function parameter, or a function or class name.
function writesOrBinds(id: Parser.SyntaxNode): boolean {
  if (id.type === 'shorthand_property_identifier_pattern') return true
  const p = id.parent
  if (!p) return false
  const within = (field: string) => {
    const f = p.childForFieldName(field)
    return !!f && id.startIndex >= f.startIndex && id.endIndex <= f.endIndex
  }
  switch (p.type) {
    case 'assignment_expression':
    case 'augmented_assignment_expression':
      return within('left')
    case 'update_expression':
    case 'array_pattern':
    case 'object_pattern':
    case 'pair_pattern':
    case 'rest_pattern':
    case 'assignment_pattern':
    case 'object_assignment_pattern':
    case 'formal_parameters':
    case 'required_parameter':
    case 'optional_parameter':
      return true
    case 'variable_declarator':
      return within('name')
    case 'for_in_statement':
      return within('left')
    case 'catch_clause':
      return within('parameter')
    case 'arrow_function':
      return within('parameter')
    case 'function_declaration':
    case 'function_expression':
    case 'function':
    case 'generator_function_declaration':
    case 'class_declaration':
    case 'class':
      return within('name')
    default:
      return false
  }
}

// Whether `local` is written or rebound anywhere in `fn` after `from`: a pin taken from
// a condition at or after `from` could then stand for a different value, or a
// different binding of the same name (`for (const tag of kids)`), at the changed row.
function rebound(fn: Parser.SyntaxNode | null, local: string, from: number): boolean {
  if (!fn) return true
  const stack = [fn]
  while (stack.length) {
    const n = stack.pop()!
    if (n.startIndex >= from && (n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern') && n.text === local && writesOrBinds(n)) return true
    for (const c of n.namedChildren) stack.push(c)
  }
  return false
}

// How many places under `scope` bind or write `name`: declarations, parameters,
// assignment targets, imports, function and class names.
function bindingCount(scope: Parser.SyntaxNode, name: string): number {
  let count = 0
  const stack = [scope]
  while (stack.length) {
    const n = stack.pop()!
    if ((n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern') && n.text === name) {
      const p = n.parent?.type ?? ''
      if (writesOrBinds(n) || p === 'import_specifier' || p === 'namespace_import' || p === 'import_clause') count++
    }
    for (const c of n.namedChildren) stack.push(c)
  }
  return count
}

// The function a node sits in, or null at the top level.
function enclosingFunction(n: Parser.SyntaxNode): Parser.SyntaxNode | null {
  for (let p = n.parent; p; p = p.parent) if (FUNCTION_TYPES.test(p.type)) return p
  return null
}

// Whether a pin on `local` can be trusted at the changed row (ADR-292 decision 5, as
// tightened for #1912: when in doubt, not gated). The local must be declared in the
// row's own function, so no call can reach it except through a closure, and:
// - nothing writes or rebinds it from the outermost guarding condition onwards;
// - no function nested in the row's function names it (a closure could write it
//   whenever it is called, including from a call inside the condition);
// - the function uses neither `arguments` (which aliases parameters in sloppy code),
//   nor `eval` (which can write any local), nor a `with` block (which can redirect the
//   name to an object's property).
function stableLocal(own: Parser.SyntaxNode | null, local: string, from: number): boolean {
  if (!own) return false
  let declared = false
  const stack = [own]
  while (stack.length) {
    const n = stack.pop()!
    if (n.type === 'with_statement') return false
    if (n.type === 'identifier' && (n.text === 'arguments' || n.text === 'eval')) return false
    if ((n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern') && n.text === local) {
      const fn = enclosingFunction(n)
      const isOwnName = n.parent === own && own.childForFieldName('name')?.id === n.id
      if (fn !== own && !isOwnName) return false
      if (fn === own && writesOrBinds(n)) declared = true
    }
    for (const c of n.namedChildren) stack.push(c)
  }
  return declared && !rebound(own, local, from)
}

// Every option guard the code at `row` sits under, walking out to the top, as
// alternatives: the code runs only when one of them holds. `[[]]` when it's ungated.
function guardsAt(root: Parser.SyntaxNode, row: number): OptionGuard[][] {
  let node: Parser.SyntaxNode | null = nodeAtRow(root, row)
  let own: Parser.SyntaxNode | null = node
  while (own && !FUNCTION_TYPES.test(own.type)) own = own.parent
  const locals = own ? optionLocals(own) : new Map<string, string>()
  const inOwn = (n: Parser.SyntaxNode) => !!own && n.startIndex >= own.startIndex && n.endIndex <= own.endIndex
  // The outermost condition in the row's own function that guards it: a local is
  // pinned only if nothing writes or rebinds it from there on.
  let earliest = Number.MAX_SAFE_INTEGER
  for (let n: Parser.SyntaxNode | null = node, c: Parser.SyntaxNode | null = null; n; c = n, n = n.parent) {
    if ((n.type === 'if_statement' || n.type === 'ternary_expression') && c && inOwn(n)) {
      const cond = n.childForFieldName('condition')
      if (cond) earliest = Math.min(earliest, cond.startIndex)
    }
  }
  const stable = new Map<string, boolean>()
  const isStable = (local: string) => {
    if (!stable.has(local)) stable.set(local, stableLocal(own, local, earliest))
    return stable.get(local)!
  }
  let acc = TRUE()
  let child: Parser.SyntaxNode | null = null
  for (; node; child = node, node = node.parent) {
    if (node.type !== 'if_statement' && node.type !== 'ternary_expression') continue
    const cond = node.childForFieldName('condition')
    const cons = node.childForFieldName('consequence')
    const alt = node.childForFieldName('alternative')
    if (!cond || !child) continue
    const inCons = cons && child.startIndex >= cons.startIndex && child.endIndex <= cons.endIndex
    const inAlt = alt && child.startIndex >= alt.startIndex && child.endIndex <= alt.endIndex
    const inCond = child.startIndex >= cond.startIndex && child.endIndex <= cond.endIndex
    const ownCondition = inOwn(node)
    const ctx: ReadContext = { locals, params: null, at: node, pinnable: (local) => ownCondition && isStable(local) }
    if (inCond) {
      // A changed line inside the condition runs only after the `&&` conjuncts to
      // its left held (short-circuit), so those still guard it.
      for (const c of conjuncts(cond)) {
        if (c.endPosition.row >= row) break
        acc = and(acc, dnfOf(c, ctx))
      }
      continue
    }
    if (!inCons && !inAlt) continue
    if (inCons) {
      acc = and(acc, dnfOf(cond, ctx))
    } else {
      // In the else branch, only a single-option condition says anything: its negation.
      const parts = conjuncts(cond).map((c) => guardOf(c, locals))
      const n = parts.length === 1 && parts[0] ? negate(parts[0]) : null
      if (n) acc = and(acc, one(n))
    }
  }
  // Resolve pending tests through the pins (only stable locals are pinned, so two pins
  // on one local name the same value or the alternative can't hold); a test left
  // without a pin is dropped.
  const out = new Map<string, OptionGuard[]>()
  for (const a of acc) {
    const guards: OptionGuard[] = []
    for (const g of a.guards) {
      if (!('local' in g.test)) {
        guards.push(g as OptionGuard)
        continue
      }
      const local = g.test.local
      if (!(local in a.pins)) continue
      const value = a.pins[local]!
      guards.push({ key: g.key, test: g.test.kind === 'includes' ? { kind: 'includes', value } : { kind: 'notIncludes', value } })
    }
    if (guards.length === 0) return [[]]
    const uniq = [...new Map(guards.map((g) => [guardKey(g), g])).values()]
    out.set(uniq.map(guardKey).sort().join('\u0001'), uniq)
  }
  // Every alternative clashed: the reading is off somewhere, so claim nothing.
  return out.size === 0 ? [[]] : [...out.values()]
}

// Where a block of lines sits in a file, compared trimmed. -1 when it isn't there.
function locate(content: string, block: string[]): number {
  if (block.length === 0) return -1
  const lines = content.split('\n')
  const norm = (s: string) => s.trim()
  for (let start = 0; start + block.length <= lines.length; start++) {
    let ok = true
    for (let j = 0; j < block.length; j++) {
      if (norm(lines[start + j]!) !== norm(block[j]!)) {
        ok = false
        break
      }
    }
    if (ok) return start
  }
  return -1
}

// The changed rows of one hunk, placed in the vulnerable file by its pre-image
// (context and removed lines; for a pure addition, the context line it follows).
function preImageRows(content: string, hunk: string[]): number[] | null {
  const pre: { text: string; removed: boolean }[] = []
  const additionsAfter: number[] = []
  for (const l of hunk) {
    if (l.startsWith('-')) pre.push({ text: l.slice(1), removed: true })
    else if (l.startsWith(' ')) pre.push({ text: l.slice(1), removed: false })
    else if (l.startsWith('+')) additionsAfter.push(pre.length - 1)
  }
  const start = locate(content, pre.map((p) => p.text))
  if (start < 0) return null
  const rows = new Set<number>()
  pre.forEach((p, j) => {
    if (p.removed) rows.add(start + j)
  })
  for (const after of additionsAfter) rows.add(start + Math.max(0, after))
  return [...rows]
}

// The same in the fixed file by the post-image (context and added lines), for a fix
// committed on top of changes no vulnerable release carries.
function postImageRows(content: string, hunk: string[]): number[] | null {
  const post: { text: string; added: boolean }[] = []
  for (const l of hunk) {
    if (l.startsWith('+')) post.push({ text: l.slice(1), added: true })
    else if (l.startsWith(' ')) post.push({ text: l.slice(1), added: false })
  }
  const start = locate(content, post.map((p) => p.text))
  if (start < 0) return null
  const rows: number[] = []
  post.forEach((p, j) => {
    if (p.added) rows.push(start + j)
  })
  return rows.length > 0 ? rows : null
}

// The guard of a hunk: what its changed lines sit under. A changed `if` line whose
// body holds other changed lines is a new or rewritten branch header; its body's
// lines carry the guard, so it doesn't count on its own. When every line reads as one
// conjunction, the guards common to all of them; otherwise every line's alternatives,
// since the hunk's code runs when any line's does.
function hunkGuard(root: Parser.SyntaxNode, rows: number[]): OptionGuard[][] {
  const rowSet = new Set(rows)
  // A blank line, or one that only closes a block, carries no behaviour.
  const text = root.text.split('\n')
  const behavioural = rows.filter((row) => !/^[\s})\];,]*$/.test(text[row] ?? ''))
  const effective = behavioural.filter((row) => {
    const node = nodeAtRow(root, row)
    for (let n: Parser.SyntaxNode | null = node; n; n = n.parent) {
      if (n.type === 'if_statement' && n.startPosition.row === row) {
        const cons = n.childForFieldName('consequence')
        if (!cons) return true
        for (let r = cons.startPosition.row; r <= cons.endPosition.row; r++) if (r !== row && rowSet.has(r)) return false
        return true
      }
      if (n.startPosition.row !== row) break
    }
    return true
  })
  const perRow = (effective.length > 0 ? effective : behavioural.length > 0 ? behavioural : rows).map((row) => guardsAt(root, row))
  if (perRow.every((alts) => alts.length === 1)) {
    let common: Map<string, OptionGuard> | null = null
    for (const [conj] of perRow) {
      const here = new Map(conj!.map((g) => [guardKey(g), g]))
      if (common === null) common = here
      else for (const k of [...common.keys()]) if (!here.has(k)) common.delete(k)
    }
    return [[...(common ?? new Map()).values()]]
  }
  const all = new Map<string, OptionGuard[]>()
  for (const alts of perRow) {
    for (const conj of alts) {
      if (conj.length === 0) return [[]]
      all.set(conj.map(guardKey).sort().join('\u0001'), conj)
    }
  }
  return [...all.values()]
}

function hunksOf(text: string): string[][] {
  const out: string[][] = []
  let cur: string[] | null = null
  for (const l of text.split('\n')) {
    if (l.startsWith('@@')) {
      cur = []
      out.push(cur)
    } else if (cur) cur.push(l)
  }
  return out
}

function samePath(repoPath: string, file: string): boolean {
  return repoPath === file || repoPath.endsWith(`/${file}`)
}

// A default's value: a literal, or an array of nothing but literals.
function defaultOf(node: Parser.SyntaxNode | null): OptionDefault {
  if (node?.type !== 'array') return literalOf(node)
  const items: OptionLiteral[] = []
  for (const c of node.namedChildren) {
    if (c.type === 'comment') continue
    const v = literalOf(c)
    if (v === '?') return '?'
    items.push(v)
  }
  return items
}

// Defaults for `keys` in the vulnerable release: a property of an object literal
// bound to a name that says default (`defaults`, `DEFAULT_OPTIONS`, `defaultOpts`).
function defaultsFor(files: Map<string, string>, keys: Set<string>, isSource: (relPath: string) => boolean): Record<string, OptionDefault> {
  const out: Record<string, OptionDefault> = {}
  if (keys.size === 0) return out
  // A literal default wins over a non-literal one found elsewhere ('?').
  const set = (key: string, v: OptionDefault) => {
    if (!(key in out) || (out[key] === '?' && v !== '?')) out[key] = v
  }
  for (const [file, content] of files) {
    if (!GRAMMARS[path.extname(file)] || !isSource(file)) continue
    if (![...keys].some((k) => content.includes(k))) continue
    const root = parse(file, content)
    if (!root) continue
    const visit = (n: Parser.SyntaxNode): void => {
      // A normalizer: `options.k = <literal>` inside a branch that tests
      // `options.k === undefined` (or null), which is how a library defaults an option
      // it didn't put in a defaults object.
      if (n.type === 'assignment_expression') {
        const left = n.childForFieldName('left')
        const key = left ? optionKeyOf(left) : null
        if (key && keys.has(key) && (!(key in out) || out[key] === '?')) {
          let guarded = false
          for (let a: Parser.SyntaxNode | null = n.parent; a && !guarded; a = a.parent) {
            if (a.type !== 'if_statement') continue
            const c = a.childForFieldName('condition')?.text ?? ''
            if (new RegExp(`\\.${key}\\s*===?\\s*(undefined|null)`).test(c)) guarded = true
          }
          if (guarded) {
            const lit = literalOf(n.childForFieldName('right'))
            if (lit !== '?') set(key, lit)
          }
        }
      }
      if (n.type === 'variable_declarator' || n.type === 'assignment_expression' || n.type === 'pair') {
        const name = n.childForFieldName('name') ?? n.childForFieldName('left') ?? n.childForFieldName('key')
        const value = n.childForFieldName('value') ?? n.childForFieldName('right')
        if (name && value?.type === 'object' && /default/i.test(name.text)) {
          for (const p of value.namedChildren) {
            if (p.type !== 'pair') continue
            const k = p.childForFieldName('key')
            const keyText = k ? k.text.replace(/^['"]|['"]$/g, '') : ''
            if (!keys.has(keyText)) continue
            set(keyText, defaultOf(p.childForFieldName('value')))
          }
        }
      }
      for (const c of n.namedChildren) visit(c)
    }
    visit(root)
  }
  return out
}

/**
 * The option guards over an advisory's fix, read from the fix commit's patches against the vulnerable
 * release's files. Undefined when no hunk of package source could be placed and parsed. Pure and
 * deterministic.
 */
export function readFixPreconditions(
  vulnerable: Map<string, string>,
  fixed: Map<string, string>,
  patches: PatchFile[],
  isSource: (relPath: string) => boolean,
): FixPreconditions | undefined {
  const hunks: OptionGuard[][] = []
  let read = 0
  let placedAny = false
  const rootMemo = new Map<string, Parser.SyntaxNode | null>()
  const rootOf = (side: 'v' | 'f', file: string, content: string) => {
    const k = `${side}\u0000${file}`
    if (!rootMemo.has(k)) rootMemo.set(k, parse(file, content))
    return rootMemo.get(k)!
  }
  for (const pf of patches) {
    const vFile = [...vulnerable.keys()].find((f) => isSource(f) && samePath(pf.path, f))
    const fFile = [...fixed.keys()].find((f) => isSource(f) && samePath(pf.path, f))
    if (!vFile && !fFile) continue
    for (const hunk of hunksOf(pf.hunks)) {
      // A hunk not read counts as ungated, so the fix's code never has fewer ways to
      // run than the commit gives it: past the cap, and below when it can't be placed.
      if (++read > MAX_HUNKS) {
        hunks.push([])
        break
      }
      // The vulnerable release first: it's the code the installed version runs. A fix
      // committed on top of unreleased changes isn't there, so the fixed release next.
      let placed: { root: Parser.SyntaxNode; rows: number[] } | null = null
      // A pure addition (a new guarded check) is read where it exists: in the fixed
      // release, so the added branch's own condition counts.
      const pureAddition = hunk.some((l) => l.startsWith('+')) && !hunk.some((l) => l.startsWith('-'))
      if (pureAddition && fFile) {
        const content = fixed.get(fFile)!
        const rows = postImageRows(content, hunk)
        const root = rows ? rootOf('f', fFile, content) : null
        if (rows && root) placed = { root, rows }
      }
      if (!placed && vFile) {
        const content = vulnerable.get(vFile)!
        const rows = preImageRows(content, hunk)
        const root = rows ? rootOf('v', vFile, content) : null
        if (rows && root) placed = { root, rows }
      }
      if (!placed && fFile) {
        const content = fixed.get(fFile)!
        const rows = postImageRows(content, hunk)
        const root = rows ? rootOf('f', fFile, content) : null
        if (rows && root) placed = { root, rows }
      }
      if (!placed) {
        // A pure deletion that neither release carries removes code the installed
        // version doesn't run. Anything that adds code could be the fix, unread.
        if (hunk.some((l) => l.startsWith('+'))) hunks.push([])
        continue
      }
      placedAny = true
      hunks.push(...hunkGuard(placed.root, placed.rows))
    }
  }
  if (!placedAny) return undefined
  const keys = new Set(hunks.flat().map((g) => g.key))
  return { hunks, defaults: defaultsFor(vulnerable, keys, isSource) }
}
