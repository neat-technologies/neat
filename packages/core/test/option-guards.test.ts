import { describe, it, expect } from 'vitest'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import { parseCommitPatch } from '../src/advisories/fixdiff.js'
import { readFixPreconditions } from '../src/advisories/option-guards.js'
import { callOptionsOf, optionParamIndexAt } from '../src/extract/dependency-symbols/call-options.js'

// ADR-292 tier 1: the option guards a fix commit's changed code runs under, read from
// the patch placed in the release, and the options a call site passes.

const isSource = (f: string) => f.endsWith('.js')

const vulnerable = [
  'var defaults = {',
  '  comma: false,',
  '  depth: 5',
  '};',
  'var parseValues = function (str, options) {',
  '  var val = str;',
  "  if (options.comma && val.indexOf(',') > -1) {",
  "    val = val.split(',');",
  '  }',
  '  return val;',
  '};',
  'var parseKeys = function (key, options) {',
  '  return key.slice(0, options.depth);',
  '};',
  'module.exports = function (str, opts) {',
  '  var options = Object.assign({}, defaults, opts);',
  '  return parseKeys(parseValues(str, options), options);',
  '};',
  '',
].join('\n')

const patch = (body: string) => `diff --git a/lib/parse.js b/lib/parse.js\n--- a/lib/parse.js\n+++ b/lib/parse.js\n${body}\n`

describe('readFixPreconditions', () => {
  it('reads the option guard over a changed line and the library default', () => {
    const p = parseCommitPatch(
      patch(
        [
          '@@ -7,3 +7,3 @@ var parseValues = function (str, options) {',
          "   if (options.comma && val.indexOf(',') > -1) {",
          "-    val = val.split(',');",
          "+    val = val.split(',').slice(0, 20);",
          '   }',
        ].join('\n'),
      ),
    )
    const fixed = vulnerable.replace("val.split(',');", "val.split(',').slice(0, 20);")
    const pre = readFixPreconditions(new Map([['lib/parse.js', vulnerable]]), new Map([['lib/parse.js', fixed]]), p, isSource)
    expect(pre?.hunks).toEqual([[{ key: 'comma', test: { kind: 'truthy' } }]])
    expect(pre?.defaults.comma).toBe(false)
  })

  it('reads an unguarded change as a hunk with no guard', () => {
    const p = parseCommitPatch(
      patch(['@@ -12,3 +12,3 @@', ' var parseKeys = function (key, options) {', '-  return key.slice(0, options.depth);', '+  return key.slice(0, Math.min(options.depth, 20));', ' };'].join('\n')),
    )
    const fixed = vulnerable.replace('key.slice(0, options.depth)', 'key.slice(0, Math.min(options.depth, 20))')
    const pre = readFixPreconditions(new Map([['lib/parse.js', vulnerable]]), new Map([['lib/parse.js', fixed]]), p, isSource)
    expect(pre?.hunks).toEqual([[]])
  })

  // A changed `} else if (...)` line runs when the branch it closes didn't, so it is
  // read under its own `if`, never under the block its `}` closes.
  it('reads a changed else-if header under its own branch', () => {
    const src = [
      'function parse(str, options) {',
      '  if (options.comma) {',
      '    return 1;',
      '  } else if (str.length > 10) {',
      '    return 2;',
      '  }',
      '}',
      '',
    ].join('\n')
    const fixed = src.replace('str.length > 10', 'str.length > 5')
    const p = parseCommitPatch(patch(['@@ -3,3 +3,3 @@', '     return 1;', '-  } else if (str.length > 10) {', '+  } else if (str.length > 5) {', '     return 2;'].join('\n')))
    const pre = readFixPreconditions(new Map([['lib/parse.js', src]]), new Map([['lib/parse.js', fixed]]), p, isSource)
    expect(pre?.hunks).toEqual([[{ key: 'comma', test: { kind: 'falsy' } }]])
  })

  it('returns undefined when no hunk lands in package source', () => {
    const p = parseCommitPatch(patch('@@ -1,1 +1,1 @@\n-a\n+b').replace(/lib\/parse\.js/g, 'README.md'))
    expect(readFixPreconditions(new Map([['lib/parse.js', vulnerable]]), new Map(), p, isSource)).toBeUndefined()
  })
  // #1912: tier 1 shapes that would call a site unmet that runs the changed code.
  describe('when in doubt, not gated (#1912)', () => {
    const readBody = (fn: string[], line: number, body: string) =>
      readFixPreconditions(new Map([['lib/x.js', fn.join('\n') + '\n']]), new Map(), [{ path: 'lib/x.js', hunks: `@@ -${line},1 +${line},1 @@\n-${body}\n+${body.replace('run()', 'runSafely()')}\n` }], isSource)?.hunks
    const under = (decl: string[], cond: string) => {
      const fn = ['function f(str, options) {', ...decl, `  if (${cond}) {`, '    run()', '  }', '}']
      return readBody(fn, decl.length + 3, '    run()')
    }

    it('does not read a local destructured with a default', () => {
      expect(under(['  const { comma = true } = options'], 'comma')).toEqual([[]])
      expect(under(['  const { comma: c = true } = options'], 'c')).toEqual([[]])
      expect(under(['  const { comma } = options'], 'comma')).toEqual([[{ key: 'comma', test: { kind: 'truthy' } }]])
    })

    it('does not read a local that is assigned again', () => {
      expect(under(['  let comma = options.comma', '  if (str) comma = true'], 'comma')).toEqual([[]])
    })

    it('does not read a string literal with an escape sequence', () => {
      expect(under([], "options.mode === 'c\\x6fmma'")).toEqual([[]])
      expect(under([], "options.mode === 'comma'")).toEqual([[{ key: 'mode', test: { kind: 'equals', value: 'comma' } }]])
    })

    it('reads loose equality only against null, and strict equality never against null or undefined', () => {
      expect(under([], 'options.depth == 1')).toEqual([[]])
      expect(under([], 'options.strict != true')).toEqual([[]])
      expect(under([], 'options.depth != null')).toEqual([[{ key: 'depth', test: { kind: 'notEquals', value: null } }]])
      expect(under([], 'options.depth !== null')).toEqual([[]])
      expect(under([], 'options.depth === undefined')).toEqual([[]])
    })

    it('does not read a number Number() cannot spell', () => {
      expect(under([], 'options.depth === 1_000')).toEqual([[]])
    })
  })
})

function parse(src: string) {
  const parser = new Parser()
  parser.setLanguage(JavaScript as never)
  return parser.parse(src).rootNode
}
// The options at the first `qs.parse(...)` in `src`, with the options parameter at `index`.
function optionsAt(src: string, index: number | null = 1) {
  const calls = parse(src).descendantsOfType('call_expression').filter((c) => c.childForFieldName('function')?.text === 'qs.parse')
  return callOptionsOf(calls[0]!, index)
}
const paramIndex = (src: string) => optionParamIndexAt(parse(src), 1)

describe('callOptionsOf', () => {
  it('reads an object literal at the options position', () => {
    expect(optionsAt("qs.parse(str, { comma: true, depth: 3, name: 'x' })")).toEqual({ readable: true, values: { comma: true, depth: 3, name: 'x' } })
  })
  it('reads no options when the options argument is absent, and ignores data before it', () => {
    expect(optionsAt('function f(q) { return qs.parse(q) }')).toEqual({ readable: true, values: {} })
    expect(optionsAt('qs.parse(buildQuery(), undefined)')).toEqual({ readable: true, values: {} })
  })
  it('follows a const object bound in its own scope', () => {
    expect(optionsAt('const OPTS = { comma: false }\nqs.parse(str, OPTS)')).toEqual({ readable: true, values: { comma: false } })
  })
  // #1863 review, point 3: the binding in the call's own scope wins.
  it('resolves a shadowed name to the nearest binding', () => {
    const src = 'const opts = { comma: false }\nfunction f(s) {\n  const opts = { comma: true }\n  return qs.parse(s, opts)\n}'
    expect(optionsAt(src)).toEqual({ readable: true, values: { comma: true } })
    expect(optionsAt('const opts = { comma: false }\nfunction f(s, opts) { return qs.parse(s, opts) }').readable).toBe(false)
  })
  // Point 2: a const object written to after it is bound is not what the literal says.
  it('is unreadable for a const object that is written to', () => {
    expect(optionsAt('const opts = {}\nopts.comma = true\nqs.parse(s, opts)').readable).toBe(false)
    expect(optionsAt('const opts = {}\nObject.assign(opts, extra)\nqs.parse(s, opts)').readable).toBe(false)
  })
  // #1875 review: a const is followed only when nothing else can reach what it holds.
  it('is unreadable for a const object something else can reach', () => {
    for (const src of [
      'const O = {}\nconst A = O\nA.comma = true\nqs.parse(s, O)',
      'const O = {}\nconst holder = { o: O }\nholder.o.comma = true\nqs.parse(s, O)',
      'const O = {}\nconst list = [O]\nqs.parse(s, O)',
      'const O = {}\nsetUp(O)\nqs.parse(s, O)',
      'export const O = {}\nqs.parse(s, O)',
      'const O = {}\nexport { O }\nqs.parse(s, O)',
      'const O = {}\nmodule.exports = { O }\nqs.parse(s, O)',
      'const O = {}\nexports.O = O\nqs.parse(s, O)',
      'const O = {}\nif (O.comma) go()\nqs.parse(s, O)',
    ]) {
      expect(optionsAt(src).readable, src).toBe(false)
    }
  })
  it('still follows a const object read only by calls to the same function', () => {
    expect(optionsAt('const O = { comma: false }\nqs.parse(a, O)\nqs.parse(b, O)')).toEqual({ readable: true, values: { comma: false } })
  })
  it('does not follow a const list something else can reach', () => {
    const notFollowed = { nonLiteral: 'expression' }
    for (const src of [
      "const T = ['b']\nconst A = T\nA.push('x')\nqs.parse(s, { list: T })",
      "const T = ['b']\nconst holder = { tags: T }\nholder.tags.push('x')\nqs.parse(s, { list: T })",
      "const T = ['b']\nT.push('x')\nqs.parse(s, { list: T })",
      "export const T = ['b']\nqs.parse(s, { list: T })",
    ]) {
      expect(optionsAt(src).values?.list, src).toEqual(notFollowed)
    }
    expect(optionsAt("const T = ['b']\nqs.parse(s, { list: T })").values?.list).toEqual(['b'])
  })
  // Point 1: anything at the options position that isn't a literal is unreadable.
  it('is unreadable for a parameter, a let, or a call at the options position', () => {
    expect(optionsAt('function f(s, opts) { return qs.parse(s, opts) }').readable).toBe(false)
    expect(optionsAt('let opts = { comma: false }\nqs.parse(s, opts)').readable).toBe(false)
    expect(optionsAt('qs.parse(s, buildOpts())').readable).toBe(false)
    expect(optionsAt('qs.parse(...args)').readable).toBe(false)
  })
  it('with no options position known, is unreadable for any argument that could be the options', () => {
    expect(optionsAt('function f(opts) { return qs.parse(opts) }', null).readable).toBe(false)
    expect(optionsAt('qs.parse(buildOpts())', null).readable).toBe(false)
    expect(optionsAt("qs.parse('a=b', { comma: false })", null)).toEqual({ readable: true, values: { comma: false } })
  })
  it('is unreadable for a spread or computed key in the options object', () => {
    expect(optionsAt('qs.parse(str, { ...base, comma: false })').readable).toBe(false)
  })
})

describe('optionParamIndexAt', () => {
  it('finds the options parameter by name, or a destructured object', () => {
    expect(paramIndex('module.exports = function (str, opts) { return str }')).toBe(1)
    expect(paramIndex('function parse(input, { columns } = {}) { return input }')).toBe(1)
    expect(paramIndex('function parse(input) { return input }')).toBeNull()
  })
  it('claims no position for a function that moves its arguments around', () => {
    expect(paramIndex('function parse() { const [data, options] = arguments; return data }')).toBeNull()
    expect(paramIndex("function parse(data, options) { if (typeof data === 'object') { options = data } return options }")).toBeNull()
  })
})
