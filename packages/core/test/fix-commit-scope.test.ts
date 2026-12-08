import { describe, expect, it } from 'vitest'
import { parseCommitPatch, scopeToFixCommits, type FixDiff } from '../src/advisories/fixdiff.js'
import { githubCommitUrl, normalizeOsv } from '../src/advisories/normalize.js'

// Scoping a fix-diff to the advisory's own fix commit (#1796, advisory-cache.md
// §4, security-card.md §2c). A fix release also ships changes that have nothing to
// do with the advisory; a referenced fix commit takes them out of the changed set.

const release: FixDiff = {
  from: '3.1.4',
  to: '3.1.5',
  changed: [
    { symbol: 'urlize', file: 'jinja2/utils.py', kind: 'function', status: 'modified', namedInAdvisory: false },
    { symbol: 'SandboxedFormatter.get_field', file: 'jinja2/sandbox.py', kind: 'method', status: 'modified', namedInAdvisory: false },
    { symbol: 'SandboxedEnvironment.call', file: 'jinja2/sandbox.py', kind: 'method', status: 'modified', namedInAdvisory: false },
  ],
}
const patch = (body: string[]) =>
  ['From abc Mon Sep 17 00:00:00 2001', 'Subject: [PATCH] fix urlize too, says the message', '', ...body].join('\n')

describe('scopeToFixCommits', () => {
  it('keeps only the changed symbols the commit touches, through a src/ layout and hunk headers', () => {
    const p = patch([
      'diff --git a/src/jinja2/sandbox.py b/src/jinja2/sandbox.py',
      'index 1111111..2222222 100644',
      '--- a/src/jinja2/sandbox.py',
      '+++ b/src/jinja2/sandbox.py',
      '@@ -348,6 +341,9 @@ def get_field(self, field_name, args, kwargs):',
      '     context',
      '+    added',
      'diff --git a/tests/test_security.py b/tests/test_security.py',
      '@@ -1,1 +1,2 @@ def test_urlize():',
      '+urlize()',
    ])
    const d = scopeToFixCommits(release, [{ url: 'https://github.com/pallets/jinja/commit/48b0687', patch: p }])
    expect(d.fixScope).toBe('fix-commit')
    expect(d.fixCommits).toEqual(['https://github.com/pallets/jinja/commit/48b0687'])
    expect(Object.fromEntries(d.changed.map((c) => [c.symbol, c.inFixCommit]))).toEqual({
      urlize: false,
      'SandboxedFormatter.get_field': true,
      'SandboxedEnvironment.call': false,
    })
  })

  it("falls back to every changed symbol of a touched file when its hunks name none of them", () => {
    const p = patch(['diff --git a/src/jinja2/sandbox.py b/src/jinja2/sandbox.py', '@@ -8,6 +8,7 @@', ' import x', '+import y'])
    const d = scopeToFixCommits(release, [{ url: 'u', patch: p }])
    expect(d.changed.filter((c) => c.inFixCommit).map((c) => c.symbol)).toEqual([
      'SandboxedFormatter.get_field',
      'SandboxedEnvironment.call',
    ])
  })

  it('stays at release scope when no patch lands on a changed file, or there is none', () => {
    const p = patch(['diff --git a/CHANGES.rst b/CHANGES.rst', '@@ -1 +1 @@', '+urlize get_field call'])
    const d = scopeToFixCommits(release, [{ url: 'u', patch: p }])
    expect(d.fixScope).toBe('release')
    expect(d.fixCommits).toBeUndefined()
    expect(d.changed.every((c) => c.inFixCommit === undefined)).toBe(true)
    expect(scopeToFixCommits(release, []).fixScope).toBe('release')
  })

  it('never adds a symbol the release diff does not hold', () => {
    const p = patch(['diff --git a/src/jinja2/nodes.py b/src/jinja2/nodes.py', '@@ -1 +1 @@ def urlize():', '+x'])
    expect(scopeToFixCommits(release, [{ url: 'u', patch: p }]).fixScope).toBe('release')
  })

  it('reads a patch file by file and skips the mail header and message', () => {
    expect(parseCommitPatch(patch(['diff --git a/a.py b/a.py', '--- a/a.py', '+++ b/a.py', '@@ -1 +1 @@ def f():', '-x', '+y', '-- ', '2.40.0']))).toEqual([
      { path: 'a.py', hunks: '@@ -1 +1 @@ def f():\n-x\n+y' },
    ])
  })
})

describe('fix commits on the normalized advisory', () => {
  it('takes any reference shaped like a GitHub commit, whatever its type', () => {
    const adv = normalizeOsv({
      id: 'GHSA-q2x7-8rv6-6q7h',
      modified: '2025-01-01T00:00:00Z',
      references: [
        { type: 'WEB', url: 'https://github.com/pallets/jinja/commit/48B0687E05A5466A91CD5812D604FA37AD0943B4' },
        { type: 'FIX', url: 'https://github.com/pallets/jinja/commit/48b0687e05a5466a91cd5812d604fa37ad0943b4#diff-1' },
        { type: 'WEB', url: 'https://github.com/pallets/jinja/pull/1343' },
        { type: 'WEB', url: 'https://github.com/pallets/jinja/releases/tag/3.1.5' },
      ],
    })
    expect(adv.fixCommits).toEqual(['https://github.com/pallets/jinja/commit/48b0687e05a5466a91cd5812d604fa37ad0943b4'])
  })

  it('normalizes a commit URL and refuses anything else', () => {
    expect(githubCommitUrl('https://github.com/a/b/commit/abc1234')).toBe('https://github.com/a/b/commit/abc1234')
    expect(githubCommitUrl('http://github.com/a/b/commit/abc1234')).toBeNull()
    expect(githubCommitUrl('https://github.com/a/b/blob/abc1234/x.py')).toBeNull()
    expect(githubCommitUrl('https://gitlab.com/a/b/commit/abc1234')).toBeNull()
  })
})

// #1852: with both releases' files, a commit's changed lines are placed in the
// symbols they change. Modelled on qs GHSA-4mjr (a change inside isBuffer, with
// combine as trailing context) and GHSA-6pq8 (new module-level helpers after decode,
// and a trailing comma added to the export table's `merge: merge`).
describe('scopeToFixCommits with the releases', () => {
  const utilsV = [
    "'use strict';",
    'var decode = function (str) {',
    '    return str;',
    '};',
    '',
    'var limit = 1024;',
    '',
    'var encode = function encode(str) {',
    '    var string = String(str);',
    '    return string;',
    '};',
    '',
    'var isBuffer = function isBuffer(obj) {',
    '    if (!obj) {',
    '        return false;',
    '    }',
    '',
    '    return !!(obj.constructor && obj.constructor.isBuffer && obj.constructor.isBuffer(obj));',
    '};',
    '',
    'var combine = function combine(a, b) {',
    '    return [].concat(a, b);',
    '};',
    '',
    'var merge = function merge(a, b) {',
    '    return Object.assign(a, b);',
    '};',
    '',
    'module.exports = {',
    '    combine: combine,',
    '    decode: decode,',
    '    encode: encode,',
    '    isBuffer: isBuffer,',
    '    merge: merge',
    '};',
    '',
  ].join('\n')
  const changedIn = (names: string[]): FixDiff => ({
    from: '6.15.4',
    to: '6.16.0',
    changed: names.map((symbol) => ({ symbol, file: 'lib/utils.js', kind: 'function', status: 'modified' as const, namedInAdvisory: false })),
  })
  const marked = (d: FixDiff) => d.changed.filter((c) => c.inFixCommit).map((c) => c.symbol).sort()
  const filePatch = (hunks: string[]) => patch(['diff --git a/lib/utils.js b/lib/utils.js', '--- a/lib/utils.js', '+++ b/lib/utils.js', ...hunks])
  const url = 'https://github.com/ljharb/qs/commit/e83d321'

  it('credits the function a changed line is in, not a neighbour in the context', () => {
    const fixed = utilsV.replace('obj.constructor.isBuffer && obj', "typeof obj.constructor.isBuffer === 'function' && obj")
    const p = filePatch([
      '@@ -15,7 +15,7 @@ var isBuffer = function isBuffer(obj) {',
      '         return false;',
      '     }',
      ' ',
      '-    return !!(obj.constructor && obj.constructor.isBuffer && obj.constructor.isBuffer(obj));',
      "+    return !!(obj.constructor && typeof obj.constructor.isBuffer === 'function' && obj.constructor.isBuffer(obj));",
      ' };',
      ' ',
      ' var combine = function combine(a, b) {',
    ])
    const releases = { vulnerable: new Map([['lib/utils.js', utilsV]]), fixed: new Map([['lib/utils.js', fixed]]) }
    expect(marked(scopeToFixCommits(changedIn(['isBuffer', 'combine', 'merge']), [{ url, patch: p }], releases))).toEqual(['isBuffer'])
    // Without the releases, the name rule still credits combine from the context line.
    expect(marked(scopeToFixCommits(changedIn(['isBuffer', 'combine', 'merge']), [{ url, patch: p }]))).toEqual(['combine', 'isBuffer'])
  })

  it('credits the function a moved closing brace is in', () => {
    // The fix moves an if's closing brace, so a statement now runs inside the guard.
    // Its only changed lines are lone braces, which used to credit nothing.
    const fixed = utilsV.replace(
      '        return false;\n    }\n\n    return !!(obj.constructor && obj.constructor.isBuffer && obj.constructor.isBuffer(obj));\n',
      '        return false;\n\n    return !!(obj.constructor && obj.constructor.isBuffer && obj.constructor.isBuffer(obj));\n    }\n',
    )
    expect(fixed).not.toBe(utilsV)
    const p = filePatch([
      '@@ -17,5 +17,5 @@ var isBuffer = function isBuffer(obj) {',
      '         return false;',
      '-    }',
      ' ',
      '     return !!(obj.constructor && obj.constructor.isBuffer && obj.constructor.isBuffer(obj));',
      '+    }',
      ' };',
    ])
    const releases = { vulnerable: new Map([['lib/utils.js', utilsV]]), fixed: new Map([['lib/utils.js', fixed]]) }
    expect(marked(scopeToFixCommits(changedIn(['isBuffer', 'combine', 'merge']), [{ url, patch: p }], releases))).toEqual(['isBuffer'])
  })

  it('still credits nothing for a brace that only changed its formatting', () => {
    const fixed = utilsV.replace('    return str;\n};', '    return str;\n} ;')
    const p = filePatch(['@@ -2,3 +2,3 @@ var decode = function (str) {', '     return str;', '-};', '+} ;', ' '])
    const releases = { vulnerable: new Map([['lib/utils.js', utilsV]]), fixed: new Map([['lib/utils.js', fixed]]) }
    expect(marked(scopeToFixCommits(changedIn(['decode', 'merge']), [{ url, patch: p }], releases))).toEqual([])
  })

  it('falls back to the name rule when a hunk matches two look-alike blocks', () => {
    // A prototype-pollution fix adds the same guard to two loops with the same body.
    const loop = (name: string, guarded: boolean) => [
      `var ${name} = function ${name}(target, source) {`,
      '    for (var key in source) {',
      ...(guarded ? ["        if (key === '__proto__') {", '            continue;', '        }'] : []),
      '        target[key] = source[key];',
      '    }',
      '    return target;',
      '};',
      '',
    ]
    const v = ["'use strict';", '', ...loop('merge', false), ...loop('assign', false), 'module.exports = { assign: assign, merge: merge };', ''].join('\n')
    const f = ["'use strict';", '', ...loop('merge', true), ...loop('assign', true), 'module.exports = { assign: assign, merge: merge };', ''].join('\n')
    const hunk = (at: number) => [
      `@@ -${at},4 +${at},7 @@`,
      '     for (var key in source) {',
      "+        if (key === '__proto__') {",
      '+            continue;',
      '+        }',
      '         target[key] = source[key];',
      '     }',
      '     return target;',
    ]
    const p = filePatch([...hunk(3), ...hunk(11)])
    const d: FixDiff = {
      from: '1.0.0',
      to: '1.0.1',
      changed: ['merge', 'assign'].map((symbol) => ({ symbol, file: 'lib/utils.js', kind: 'function', status: 'modified' as const, namedInAdvisory: false })),
    }
    const releases = { vulnerable: new Map([['lib/utils.js', v]]), fixed: new Map([['lib/utils.js', f]]) }
    expect(marked(scopeToFixCommits(d, [{ url, patch: p }], releases))).toEqual(['assign', 'merge'])
  })

  it('credits nothing for a hunk header, an export trailing comma or a new module-level declaration', () => {
    const fixed = utilsV
      .replace("'use strict';\nvar decode", "'use strict';\nvar decode")
      .replace('};\n\nvar limit = 1024;', "};\n\nvar arrayJoin = Array.prototype.join;\nvar toCoercible = function toCoercible(value) {\n    return arrayJoin.call([value], '');\n};\nvar limit = 1024;")
      .replace('    var string = String(str);', '    var string = toCoercible(str);')
      .replace('    merge: merge\n};', '    merge: merge,\n    toCoercible: toCoercible\n};')
    const p = filePatch([
      '@@ -2,6 +2,10 @@ var decode = function (str) {',
      '     return str;',
      ' };',
      ' ',
      '+var arrayJoin = Array.prototype.join;',
      '+var toCoercible = function toCoercible(value) {',
      "+    return arrayJoin.call([value], '');",
      '+};',
      ' var limit = 1024;',
      ' ',
      ' var encode = function encode(str) {',
      '@@ -9,3 +13,3 @@ var encode = function encode(str) {',
      '-    var string = String(str);',
      '+    var string = toCoercible(str);',
      '     return string;',
      '@@ -33,3 +37,4 @@ module.exports = {',
      '     isBuffer: isBuffer,',
      '-    merge: merge',
      '+    merge: merge,',
      '+    toCoercible: toCoercible',
      ' };',
    ])
    const releases = { vulnerable: new Map([['lib/utils.js', utilsV]]), fixed: new Map([['lib/utils.js', fixed]]) }
    const d: FixDiff = {
      ...changedIn(['decode', 'encode', 'merge']),
      changed: [...changedIn(['decode', 'encode', 'merge']).changed, { symbol: 'toCoercible', file: 'lib/utils.js', kind: 'function', status: 'new', namedInAdvisory: false }],
    }
    expect(marked(scopeToFixCommits(d, [{ url, patch: p }], releases))).toEqual(['encode', 'toCoercible'])
  })

  it('credits every changed symbol of the file for a behavioural module-level line that names none', () => {
    const fixed = utilsV.replace('var limit = 1024;', 'var limit = 2048;')
    const p = filePatch(['@@ -5,3 +5,3 @@', ' ', '-var limit = 1024;', '+var limit = 2048;', ' '])
    const releases = { vulnerable: new Map([['lib/utils.js', utilsV]]), fixed: new Map([['lib/utils.js', fixed]]) }
    expect(marked(scopeToFixCommits(changedIn(['encode', 'merge']), [{ url, patch: p }], releases))).toEqual(['encode', 'merge'])
  })

  it('falls back to the name rule for a hunk that cannot be placed in the releases', () => {
    const p = filePatch(['@@ -90,3 +90,3 @@ var combine = function combine(a, b) {', ' not in either release', '-    old();', '+    fresh();'])
    const releases = { vulnerable: new Map([['lib/utils.js', utilsV]]), fixed: new Map([['lib/utils.js', utilsV]]) }
    expect(marked(scopeToFixCommits(changedIn(['combine', 'merge']), [{ url, patch: p }], releases))).toEqual(['combine'])
  })
})

// #1912: placement narrows only where the evidence is exact. Shapes from Go and
// Python where a reading by text alone would credit nothing and drop a real target.
describe('scopeToFixCommits with the releases, Go and Python lines', () => {
  const url = 'https://github.com/acme/lib/commit/abc1234'
  const marked = (d: FixDiff) => d.changed.filter((c) => c.inFixCommit).map((c) => c.symbol).sort()
  const diffOf = (file: string, names: Array<[string, 'function' | 'method']>): FixDiff => ({
    from: '1.0.0',
    to: '1.0.1',
    changed: names.map(([symbol, kind]) => ({ symbol, file, kind, status: 'modified' as const, namedInAdvisory: false })),
  })
  const scope = (file: string, v: string, f: string, hunk: string[], names: Array<[string, 'function' | 'method']>) =>
    marked(
      scopeToFixCommits(diffOf(file, names), [{ url, patch: [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, ...hunk, ''].join('\n') }], {
        vulnerable: new Map([[file, v]]),
        fixed: new Map([[file, f]]),
      }),
    )

  it('credits the Go function a pointer write is in', () => {
    const v = ['package yaml', '', 'func parse(p *int) {', '\t*p = 1', '}', '', 'func other() {}', ''].join('\n')
    const f = v.replace('\t*p = 1', '\t*p = 2')
    expect(scope('parser.go', v, f, ['@@ -3,3 +3,3 @@', ' func parse(p *int) {', '-\t*p = 1', '+\t*p = 2', ' }'], [['parse', 'function'], ['other', 'function']])).toEqual(['parse'])
  })

  it('credits the Python function an unpacking line is in', () => {
    const v = ['def render(*args):', '    return call(', '        *args,', '    )', '', 'def other():', '    pass', ''].join('\n')
    const f = v.replace('        *args,', '        *escape(args),')
    expect(scope('pkg/r.py', v, f, ['@@ -2,3 +2,3 @@', '     return call(', '-        *args,', '+        *escape(args),', '     )'], [['render', 'function'], ['other', 'function']])).toEqual(['render'])
  })

  it('reads a Python indentation change as behaviour, not formatting', () => {
    const v = ['def check(x):', '    if x:', '        guard()', '    run()', '', 'def other():', '    pass', ''].join('\n')
    const f = v.replace('    run()', '        run()')
    expect(scope('pkg/c.py', v, f, ['@@ -3,2 +3,2 @@', '         guard()', '-    run()', '+        run()'], [['check', 'function'], ['other', 'function']])).toEqual(['check'])
  })

  it('reads whitespace inside a string as behaviour', () => {
    const v = ['def strip(s):', "    return s.replace('<script', '')", '', 'def other():', '    pass', ''].join('\n')
    const f = v.replace("'<script'", "'< script'")
    expect(scope('pkg/s.py', v, f, ['@@ -1,2 +1,2 @@', ' def strip(s):', "-    return s.replace('<script', '')", "+    return s.replace('< script', '')"], [['strip', 'function'], ['other', 'function']])).toEqual(['strip'])
  })

  it('reads a Python trailing comma as behaviour', () => {
    const v = ['def pair(a):', '    x = a', '    return x', '', 'def other():', '    pass', ''].join('\n')
    const f = v.replace('    x = a\n', '    x = a,\n')
    expect(scope('pkg/p.py', v, f, ['@@ -1,3 +1,3 @@', ' def pair(a):', '-    x = a', '+    x = a,', '     return x'], [['pair', 'function'], ['other', 'function']])).toEqual(['pair'])
  })

  it('treats a class attribute line like module-level code instead of crediting nothing', () => {
    const v = ['class Sandbox:', "    unsafe = {'format'}", '', '    def call(self, name):', '        return name in self.unsafe', '', 'def other():', '    pass', ''].join('\n')
    const f = v.replace("{'format'}", "{'format', 'format_map'}")
    const marks = scope('pkg/sb.py', v, f, ['@@ -1,3 +1,3 @@', ' class Sandbox:', "-    unsafe = {'format'}", "+    unsafe = {'format', 'format_map'}", ' '], [['Sandbox.call', 'method'], ['other', 'function']])
    expect(marks).toEqual(['Sandbox.call', 'other'])
  })

  it('still credits nothing for a changed JSDoc line', () => {
    const v = ['/**', ' * Old words.', ' */', 'function enc(s) {', '  return s', '}', 'function other() {}', ''].join('\n')
    const f = v.replace(' * Old words.', ' * New words.')
    const d = scopeToFixCommits(diffOf('lib/e.js', [['enc', 'function'], ['other', 'function']]), [{ url, patch: ['diff --git a/lib/e.js b/lib/e.js', '@@ -1,3 +1,3 @@', ' /**', '- * Old words.', '+ * New words.', '  */', ''].join('\n') }], {
      vulnerable: new Map([['lib/e.js', v]]),
      fixed: new Map([['lib/e.js', f]]),
    })
    expect(d.fixScope).toBe('release')
  })
})
