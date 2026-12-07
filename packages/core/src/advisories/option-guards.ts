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
// Tier 1 only: a condition on an option property (`options.comma`,
// `this.options.name`), or on a local assigned from one in the same function
// (`const { group_columns_by_name } = options`, `const x = options.x`). Helper calls
// (`tagAllowed(tag)`), numeric limits and argument values are not read here. A hunk
// with no such guard leaves the advisory ungated: it can trigger with any options.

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

export interface OptionGuard {
  key: string
  test: OptionTest
}

export interface FixPreconditions {
  // One conjunction per changed hunk of package source: every guard in it must hold
  // for that hunk's code to run. The advisory's changed code runs when any hunk's
  // conjunction holds. An empty conjunction means that hunk is ungated.
  hunks: OptionGuard[][]
  // The library's defaults for the guarded keys, read from the vulnerable release:
  // a literal, '?' when the default isn't a literal, absent when none was found.
  defaults: Record<string, OptionLiteral | '?'>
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
      // a guard on it would compare against the wrong text.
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

// Whether an identifier sits where it writes or binds its name: an assignment's or
// update's target (destructuring too), a declaration, a loop variable, a catch or
// function parameter, or a function or class name.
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

// How many places under `scope` bind or write `name`.
function bindingCount(scope: Parser.SyntaxNode, name: string): number {
  let count = 0
  const stack = [scope]
  while (stack.length) {
    const n = stack.pop()!
    if ((n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern') && n.text === name && writesOrBinds(n)) count++
    for (const c of n.namedChildren) stack.push(c)
  }
  return count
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

// Every option guard the code at `row` sits under, walking out to the top.
function guardsAt(root: Parser.SyntaxNode, row: number): OptionGuard[] {
  let node: Parser.SyntaxNode | null = nodeAtRow(root, row)
  const out: OptionGuard[] = []
  let localsCache: Map<string, string> | null = null
  const localsFor = (n: Parser.SyntaxNode): Map<string, string> => {
    if (localsCache) return localsCache
    let fn: Parser.SyntaxNode | null = n
    while (fn && !/^(function_declaration|function_expression|function|arrow_function|method_definition|generator_function_declaration)$/.test(fn.type)) fn = fn.parent
    localsCache = fn ? optionLocals(fn) : new Map()
    return localsCache
  }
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
    if (inCond) {
      // A changed line inside the condition runs only after the `&&` conjuncts to
      // its left held (short-circuit), so those still guard it.
      const locals = localsFor(node)
      for (const c of conjuncts(cond)) {
        if (c.endPosition.row >= row) break
        const g = guardOf(c, locals)
        if (g) out.push(g)
      }
      continue
    }
    if (!inCons && !inAlt) continue
    const locals = localsFor(node)
    const parts = conjuncts(cond).map((c) => guardOf(c, locals))
    if (inCons) {
      for (const g of parts) if (g) out.push(g)
    } else if (parts.length === 1 && parts[0]) {
      // In the else branch, only a single-option condition says anything: its negation.
      const n = negate(parts[0])
      if (n) out.push(n)
    }
  }
  return out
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

// The guard of a hunk: what every changed line sits under. A changed `if` line whose
// body holds other changed lines is a new or rewritten branch header; its body's
// lines carry the guard, so it doesn't count on its own.
function hunkGuard(root: Parser.SyntaxNode, rows: number[]): OptionGuard[] {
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
  let common: Map<string, OptionGuard> | null = null
  for (const row of effective.length > 0 ? effective : behavioural.length > 0 ? behavioural : rows) {
    const here = new Map(guardsAt(root, row).map((g) => [guardKey(g), g]))
    if (common === null) common = here
    else for (const k of [...common.keys()]) if (!here.has(k)) common.delete(k)
  }
  return [...(common ?? new Map()).values()]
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

// Defaults for `keys` in the vulnerable release: a property of an object literal
// bound to a name that says default (`defaults`, `DEFAULT_OPTIONS`, `defaultOpts`).
function defaultsFor(files: Map<string, string>, keys: Set<string>, isSource: (relPath: string) => boolean): Record<string, OptionLiteral | '?'> {
  const out: Record<string, OptionLiteral | '?'> = {}
  if (keys.size === 0) return out
  // A literal default wins over a non-literal one found elsewhere ('?').
  const set = (key: string, v: OptionLiteral | '?') => {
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
            set(keyText, literalOf(p.childForFieldName('value')))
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
      hunks.push(hunkGuard(placed.root, placed.rows))
    }
  }
  if (!placedAny) return undefined
  const keys = new Set(hunks.flat().map((g) => g.key))
  return { hunks, defaults: defaultsFor(vulnerable, keys, isSource) }
}
