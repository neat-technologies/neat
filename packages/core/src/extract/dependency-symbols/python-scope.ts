import type Parser from 'tree-sitter'

// Function-local name binding, for the never-guess discipline (ADR-158 §3, #1798
// review). A bare call `fn()` or a `mod.fn()` resolves to a package symbol only
// when the name is NOT rebound in the enclosing function: a parameter, an
// assignment or loop or with or except target, a local import, a walrus, or a
// nested def or class all make the name local, so the call names the local, not
// the module-level or imported symbol, and a resolved edge would be a guess.

// Identifiers bound by a pattern: a bare name, or any name inside a tuple, list
// or starred target.
function collectPatternNames(node: Parser.SyntaxNode | null | undefined, out: Set<string>): void {
  if (!node) return
  if (node.type === 'identifier') {
    out.add(node.text)
    return
  }
  for (const c of node.namedChildren) collectPatternNames(c, out)
}

// The names a parameter list binds (positional, typed, default, `*args`, `**kwargs`).
function collectParamNames(params: Parser.SyntaxNode, out: Set<string>): void {
  for (const p of params.namedChildren) {
    if (p.type === 'identifier') {
      out.add(p.text)
      continue
    }
    const named = p.childForFieldName('name')
    if (named?.type === 'identifier') out.add(named.text)
    else {
      const id = p.namedChildren.find((c) => c.type === 'identifier')
      if (id) out.add(id.text)
    }
  }
}

// Names an import binds locally: `import a.b` binds `a`, `import a as x` binds
// `x`, `from m import y` binds `y`, `from m import y as z` binds `z`.
function collectImportBoundNames(node: Parser.SyntaxNode, out: Set<string>): void {
  if (node.type === 'import_statement') {
    for (const c of node.namedChildren) {
      if (c.type === 'dotted_name') {
        const top = c.text.split('.')[0]
        if (top) out.add(top)
      } else if (c.type === 'aliased_import') {
        const a = c.childForFieldName('alias')
        if (a?.type === 'identifier') out.add(a.text)
      }
    }
    return
  }
  // import_from_statement: the imported items, after the `import` keyword.
  let pastImport = false
  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i)
    if (!c) continue
    if (!pastImport) {
      if (c.type === 'import') pastImport = true
      continue
    }
    if (c.type === 'dotted_name' || c.type === 'identifier') {
      const nm = c.text.split('.').pop()
      if (nm) out.add(nm)
    } else if (c.type === 'aliased_import') {
      const a = c.childForFieldName('alias')
      if (a?.type === 'identifier') out.add(a.text)
    }
  }
}

/**
 * The start lines of a file's module-level function and class definitions. A bare
 * `fn()` resolves to a module-level callable, never to a method or a def nested in
 * a function, so a nested def neither resolves a bare call nor blocks a
 * module-level name that shares its spelling. A decorated def counts; a class's
 * methods and a function's nested defs do not.
 */
export function moduleLevelDefLines(root: Parser.SyntaxNode): Set<number> {
  const out = new Set<number>()
  const walk = (n: Parser.SyntaxNode, inScope: boolean): void => {
    const isDefOrClass = n.type === 'function_definition' || n.type === 'class_definition'
    if (isDefOrClass && !inScope) out.add(n.startPosition.row + 1)
    const childInScope = inScope || isDefOrClass || n.type === 'lambda'
    for (const c of n.namedChildren) walk(c, childInScope)
  }
  walk(root, false)
  return out
}

/**
 * The names bound directly in a function's own scope: its parameters, and the
 * assignment, loop, with, except, import and walrus targets and nested def or
 * class names in its body. It does not descend into a nested function or lambda
 * body (that is a separate scope), but it does bind a nested def or class by its
 * name. Used to skip a call whose name a local shadows.
 */
export function functionScopeNames(funcNode: Parser.SyntaxNode): Set<string> {
  const out = new Set<string>()
  const params = funcNode.childForFieldName('parameters')
  if (params) collectParamNames(params, out)
  const body = funcNode.childForFieldName('body')
  const walk = (n: Parser.SyntaxNode): void => {
    switch (n.type) {
      case 'function_definition':
      case 'class_definition': {
        const nm = n.childForFieldName('name')
        if (nm?.type === 'identifier') out.add(nm.text)
        return
      }
      case 'lambda':
        return
      case 'assignment':
      case 'augmented_assignment':
        collectPatternNames(n.childForFieldName('left'), out)
        break
      case 'named_expression': {
        const nm = n.childForFieldName('name')
        if (nm?.type === 'identifier') out.add(nm.text)
        break
      }
      case 'for_statement':
      case 'for_in_clause':
        collectPatternNames(n.childForFieldName('left'), out)
        break
      case 'as_pattern':
        collectPatternNames(n.childForFieldName('alias') ?? n.lastNamedChild, out)
        break
      case 'except_clause':
        for (let i = 0; i < n.childCount; i++) {
          if (n.child(i)?.type === 'as') collectPatternNames(n.child(i + 1), out)
        }
        break
      case 'import_statement':
      case 'import_from_statement':
        collectImportBoundNames(n, out)
        break
      case 'global_statement':
      case 'nonlocal_statement':
        for (const c of n.namedChildren) if (c.type === 'identifier') out.add(c.text)
        break
    }
    for (const c of n.namedChildren) walk(c)
  }
  if (body) walk(body)
  return out
}
