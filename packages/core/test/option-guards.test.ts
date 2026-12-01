import { describe, it, expect } from 'vitest'
import Parser from 'tree-sitter'
import JavaScript from 'tree-sitter-javascript'
import { parseCommitPatch } from '../src/advisories/fixdiff.js'
import { readFixPreconditions } from '../src/advisories/option-guards.js'
import { callOptionsOf, moduleConsts } from '../src/extract/dependency-symbols/call-options.js'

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

  it('returns undefined when no hunk lands in package source', () => {
    const p = parseCommitPatch(patch('@@ -1,1 +1,1 @@\n-a\n+b').replace(/lib\/parse\.js/g, 'README.md'))
    expect(readFixPreconditions(new Map([['lib/parse.js', vulnerable]]), new Map(), p, isSource)).toBeUndefined()
  })
})

function optionsAt(src: string) {
  const parser = new Parser()
  parser.setLanguage(JavaScript as never)
  const root = parser.parse(src).rootNode
  const calls = root.descendantsOfType('call_expression').filter((c) => c.childForFieldName('function')?.text === 'qs.parse')
  return callOptionsOf(calls[0]!, moduleConsts(root))
}

describe('callOptionsOf', () => {
  it('reads an object literal', () => {
    expect(optionsAt("qs.parse(str, { comma: true, depth: 3, name: 'x' })")).toEqual({ readable: true, values: { comma: true, depth: 3, name: 'x' } })
  })
  it('follows a same-module const object', () => {
    expect(optionsAt('const OPTS = { comma: false }\nqs.parse(str, OPTS)')).toEqual({ readable: true, values: { comma: false } })
  })
  it('treats a first-position non-literal as data', () => {
    expect(optionsAt('qs.parse(str)')).toEqual({ readable: true, values: {} })
  })
  it('is unreadable for options passed through or spread', () => {
    expect(optionsAt('qs.parse(str, opts)').readable).toBe(false)
    expect(optionsAt('qs.parse(str, { ...base, comma: false })').readable).toBe(false)
  })
})
