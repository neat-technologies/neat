import type Parser from 'tree-sitter'

// Which names a JavaScript or TypeScript module exports, and what each of its top-level
// declarations uses (static-extraction.md, "Which services reach a table"). Whatever can't be
// read is left out, so a reader never takes a guess for a use.

/** A name taken from another module; `*` is all of it. */
export interface ModuleName {
  from: string
  name: string
}

export interface Declaration {
  names: string[]
  startLine: number
  endLine: number
  /** The module's own names and imports its code mentions; `schema.orders` when only a member of one is. */
  uses: string[]
}

export interface ModuleNames {
  imports: Map<string, ModuleName>
  /** Exported name to the local one, or to the module it is re-exported from. */
  exports: Map<string, string | ModuleName>
  /** The modules of `export * from`. */
  stars: string[]
  /** Every module this one loads, whether or not it takes a name from it. */
  loads: string[]
  /** Top-level declarations, and the other top-level statements under no name. */
  declarations: Declaration[]
}

const kids = (n: Parser.SyntaxNode): Parser.SyntaxNode[] => n.namedChildren
const has = (n: Parser.SyntaxNode, type: string): boolean => n.children.some((c) => c.type === type)
const text = (n: Parser.SyntaxNode | null): string | null => (n?.type === 'string' ? n.text.slice(1, -1) : null)

// A schema declaration names the tables it is keyed to, which isn't a use of them: importing
// `orders` doesn't query the `users` its foreign key points at, and a client built over a whole
// schema doesn't say which of its tables are queried.
const SCHEMA_CALLS = new Set(['pgTable', 'mysqlTable', 'sqliteTable', 'relations', 'drizzle'])

// `typeof orders` in a type reads nothing when the code runs.
const TYPES = new Set(['type_annotation', 'type_arguments', 'type_parameters', 'type_query', 'type_alias_declaration', 'interface_declaration'])

/** The names a pattern binds: `a`, `{ a, b: c, ...d }`, `[a]`. */
function bound(pattern: Parser.SyntaxNode | null): string[] {
  if (!pattern) return []
  if (pattern.type === 'identifier' || pattern.type === 'shorthand_property_identifier_pattern') return [pattern.text]
  if (pattern.type === 'pair_pattern') return bound(pattern.childForFieldName('value'))
  if (pattern.type === 'assignment_pattern' || pattern.type === 'object_assignment_pattern') return bound(pattern.childForFieldName('left'))
  if (pattern.type === 'required_parameter' || pattern.type === 'optional_parameter') return bound(pattern.childForFieldName('pattern'))
  return ['object_pattern', 'array_pattern', 'rest_pattern', 'formal_parameters'].includes(pattern.type) ? kids(pattern).flatMap(bound) : []
}

/** The module a `require('x')` or `await import('x')` names. */
function moduleOf(value: Parser.SyntaxNode | null): string | null {
  const call = value?.type === 'await_expression' ? value.namedChild(0) : value
  if (call?.type !== 'call_expression') return null
  const fn = call.childForFieldName('function')
  if (fn?.type !== 'import' && !(fn?.type === 'identifier' && fn.text === 'require')) return null
  return text(call.childForFieldName('arguments')?.namedChild(0) ?? null)
}

/** What `const … = require('x')` takes: each name of a flat pattern, or the whole module. */
function taken(pattern: Parser.SyntaxNode, from: string): Array<[string, ModuleName]> {
  if (pattern.type !== 'object_pattern') return bound(pattern).map((local) => [local, { from, name: '*' }])
  return kids(pattern).flatMap((p): Array<[string, ModuleName]> => {
    if (p.type === 'shorthand_property_identifier_pattern') return [[p.text, { from, name: p.text }]]
    const key = p.type === 'pair_pattern' ? p.childForFieldName('key') : null
    return key?.type === 'property_identifier' ? bound(p.childForFieldName('value')).map((local) => [local, { from, name: key.text }]) : []
  })
}

function usesOf(node: Parser.SyntaxNode, out: ModuleNames): string[] {
  const used = new Set<string>()
  const locals = new Set<string>()
  const walk = (n: Parser.SyntaxNode, top: boolean): void => {
    if (TYPES.has(n.type)) return
    if (n.type === 'call_expression' && SCHEMA_CALLS.has(n.childForFieldName('function')?.text ?? '')) return
    const from = moduleOf(n)
    if (from) {
      // A module loaded where it is used: `require('./orders')(app)`, `const { a } = await import('./a')`.
      const holder = n.parent?.type === 'await_expression' ? n.parent : n
      const outer = holder.parent?.type === 'parenthesized_expression' ? holder.parent.parent : holder.parent
      const member = outer?.type === 'member_expression' ? outer.childForFieldName('property')?.text : undefined
      const pattern = outer?.type === 'variable_declarator' ? outer.childForFieldName('name') : null
      const names = pattern ? taken(pattern, from).map(([, name]) => name) : [{ from, name: member ?? '*' }]
      out.loads.push(from)
      for (const [i, name] of names.entries()) {
        const key = `${n.startIndex}:${i}`
        out.imports.set(key, name)
        used.add(key)
      }
      return
    }
    if (!top && n.type === 'variable_declarator') {
      for (const name of bound(n.childForFieldName('name'))) locals.add(name)
    } else if (n.type === 'formal_parameters') for (const name of bound(n)) locals.add(name)
    else if (n.type === 'arrow_function') for (const name of bound(n.childForFieldName('parameter'))) locals.add(name)
    else if (n.type === 'catch_clause') for (const name of bound(n.childForFieldName('parameter'))) locals.add(name)
    if (n.type === 'member_expression' && n.childForFieldName('object')?.type === 'identifier') {
      used.add(`${n.childForFieldName('object')!.text}.${n.childForFieldName('property')!.text}`)
      return
    }
    if (n.type === 'identifier' || n.type === 'shorthand_property_identifier') used.add(n.text)
    for (const c of kids(n)) walk(c, false)
  }
  walk(node, true)
  // A name bound inside the declaration may hide the module's own. Not knowing which is meant, it isn't a use.
  return [...used].filter((name) => !locals.has(name.split('.')[0]!))
}

export function moduleNames(root: Parser.SyntaxNode): ModuleNames {
  const out: ModuleNames = { imports: new Map(), exports: new Map(), stars: [], loads: [], declarations: [] }
  const add = (node: Parser.SyntaxNode, names: string[]): void => {
    out.declarations.push({ names, startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1, uses: usesOf(node, out) })
  }

  const declare = (node: Parser.SyntaxNode): string[] => {
    if (TYPES.has(node.type)) return []
    if (node.type !== 'lexical_declaration' && node.type !== 'variable_declaration') {
      const name = node.childForFieldName('name')?.text
      add(node, name ? [name] : [])
      return name ? [name] : []
    }
    return kids(node).flatMap((d) => {
      if (d.type !== 'variable_declarator') return []
      const pattern = d.childForFieldName('name')
      const from = moduleOf(d.childForFieldName('value'))
      if (pattern && from) {
        out.loads.push(from)
        for (const [local, name] of taken(pattern, from)) out.imports.set(local, name)
      } else add(d, bound(pattern))
      return bound(pattern)
    })
  }

  const importFrom = (node: Parser.SyntaxNode): void => {
    const from = text(node.childForFieldName('source'))
    if (!from || has(node, 'type')) return
    out.loads.push(from)
    const clause = kids(node).find((c) => c.type === 'import_clause')
    for (const part of clause ? kids(clause) : []) {
      if (part.type === 'identifier') out.imports.set(part.text, { from, name: 'default' })
      if (part.type === 'namespace_import' && part.namedChild(0)) out.imports.set(part.namedChild(0)!.text, { from, name: '*' })
      if (part.type !== 'named_imports') continue
      for (const spec of kids(part)) {
        const name = spec.childForFieldName('name')?.text
        if (name && !has(spec, 'type')) out.imports.set(spec.childForFieldName('alias')?.text ?? name, { from, name })
      }
    }
  }

  const exportFrom = (node: Parser.SyntaxNode): void => {
    if (has(node, 'type')) return
    const source = node.childForFieldName('source')
    const from = text(source)
    if (from) out.loads.push(from)
    const clause = kids(node).find((c) => c.type === 'export_clause')
    const namespace = kids(node).find((c) => c.type === 'namespace_export')
    if (clause) {
      for (const spec of kids(clause)) {
        const name = spec.childForFieldName('name')?.text
        if (name && !has(spec, 'type')) out.exports.set(spec.childForFieldName('alias')?.text ?? name, from ? { from, name } : name)
      }
    } else if (namespace && from) {
      if (namespace.namedChild(0)) out.exports.set(namespace.namedChild(0)!.text, { from, name: '*' })
    } else if (from) {
      out.stars.push(from)
    } else {
      const declaration = node.childForFieldName('declaration')
      const names = declaration ? declare(declaration) : []
      // A decorator sits beside the class it is on.
      for (const d of kids(node)) if (d.type === 'decorator') out.declarations.at(-1)?.uses.push(...usesOf(d, out))
      if (!has(node, 'default')) for (const name of names) out.exports.set(name, name)
      else if (names[0]) out.exports.set('default', names[0])
      else {
        if (!declaration) add(node, ['default'])
        else out.declarations.at(-1)!.names.push('default')
        out.exports.set('default', 'default')
      }
    }
  }

  // `exports.a = …`, `module.exports.a = …` and `module.exports = { a, b: c }`.
  const commonJs = (node: Parser.SyntaxNode): boolean => {
    const assign = node.type === 'expression_statement' ? node.namedChild(0) : null
    if (assign?.type !== 'assignment_expression') return false
    const to = assign.childForFieldName('left')!.text
    const value = assign.childForFieldName('right')!
    const member = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(to)?.[1]
    if (member) {
      add(node, [`exports:${member}`])
      out.exports.set(member, value.type === 'identifier' ? value.text : `exports:${member}`)
      return true
    }
    if (to !== 'module.exports' || value.type !== 'object') return false
    for (const p of kids(value)) {
      const key = p.type === 'shorthand_property_identifier' ? p.text : p.type === 'pair' ? p.childForFieldName('key')?.text : undefined
      if (!key) continue
      const v = p.childForFieldName('value')
      if (!v || v.type === 'identifier') out.exports.set(key, v?.text ?? key)
      else {
        add(p, [`exports:${key}`])
        out.exports.set(key, `exports:${key}`)
      }
    }
    return true
  }

  for (const node of kids(root)) {
    if (node.type === 'import_statement') importFrom(node)
    else if (node.type === 'export_statement') exportFrom(node)
    else if (/_declaration$/.test(node.type)) declare(node)
    else if (node.type !== 'comment' && !commonJs(node)) add(node, [])
  }
  return out
}
