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
