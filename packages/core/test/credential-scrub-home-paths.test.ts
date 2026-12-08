import { describe, expect, it } from 'vitest'
import { redactEmails, relativizeHomePaths } from '../src/credential-scrub.js'

// relativizeHomePaths strips the user-identifying prefix of an absolute home path
// to `~`, so a session title that quotes one carries no username (ADR-287,
// agent-sessions.md §5). It is anchored on both sides: it catches a bare prefix
// with no trailing slash, is case-insensitive, handles the Windows and `/root`
// forms, leaves a non-home path that merely contains `/Users/` alone, and is
// idempotent.

describe('relativizeHomePaths', () => {
  const cases: Array<[string, string, string]> = [
    // Unix /Users with a tail.
    ['Users with a tail', 'edited /Users/alice/app/server.ts', 'edited ~/app/server.ts'],
    // Unix /Users bare: the gap the trailing-slash-only form missed.
    ['Users bare, end of string', 'cwd was /Users/alice', 'cwd was ~'],
    ['Users bare, trailing space', 'at /Users/alice then built', 'at ~ then built'],
    ['Users trailing slash only', '/Users/alice/', '~/'],
    // Linux /home.
    ['home with a tail', 'see /home/deniz/project/main.go', 'see ~/project/main.go'],
    ['home bare', '/home/deniz', '~'],
    // The /root home.
    ['root with a tail', 'ran in /root/work/x.py', 'ran in ~/work/x.py'],
    ['root bare', 'cwd /root', 'cwd ~'],
    // Windows.
    ['Windows with a tail', 'opened C:\\Users\\Bob\\src\\index.ts', 'opened ~\\src\\index.ts'],
    ['Windows bare', 'C:\\Users\\Bob', '~'],
    ['Windows lower drive', 'd:\\Users\\bob\\x', '~\\x'],
    // Case-insensitive.
    ['lowercase users', '/users/alice/app.ts', '~/app.ts'],
    ['uppercase USERS', '/USERS/ALICE/APP.TS', '~/APP.TS'],
    // Quoted and bracketed boundaries.
    ['double-quoted path', 'the file "/Users/alice/a.ts" moved', 'the file "~/a.ts" moved'],
    ['parenthesised bare path', 'build (/Users/alice) failed', 'build (~) failed'],
    ['after an equals sign', 'cwd=/Users/alice/app', 'cwd=~/app'],
    // The path is the whole string.
    ['whole string is the path', '/Users/alice/notes.md', '~/notes.md'],
    // Several occurrences in one string.
    ['two paths', 'moved /Users/alice/a to /home/alice/b', 'moved ~/a to ~/b'],
    // Non-home paths that merely contain a home-like segment are NOT corrupted.
    ['Users nested under another dir', 'mounted /var/Users/shared/config', 'mounted /var/Users/shared/config'],
    ['home nested under another dir', 'path /mnt/home/data/x', 'path /mnt/home/data/x'],
    ['rootfs is not /root', 'in /rootfs/etc/hosts', 'in /rootfs/etc/hosts'],
    // No home path at all.
    ['plain text', 'Refactor the token refresh loop', 'Refactor the token refresh loop'],
    ['relative path untouched', 'edited src/server.ts', 'edited src/server.ts'],
    // Home paths inside URLs.
    ['file URL, Unix', 'open file:///Users/alice/app.ts', 'open file://~/app.ts'],
    ['file URL, Windows forward slashes', 'open file:///C:/Users/bob/app.ts', 'open file:///~/app.ts'],
    ['file URL, encoded drive colon', 'file:///c%3A/Users/bob/x', 'file:///~/x'],
    ['editor URL with an authority', 'vscode://file/Users/alice/repo/a.ts:12', 'vscode://file~/repo/a.ts:12'],
    ['editor URL, /home', 'cursor://file/home/deniz/x.go', 'cursor://file~/x.go'],
    ['editor URL, /root', 'vscode://file/root/x.py', 'vscode://file~/x.py'],
    ['percent-encoded query path', 'https://h.example/open?path=%2FUsers%2Falice%2Fapp.ts', 'https://h.example/open?path=~%2Fapp.ts'],
    ['percent-encoded Windows path', '?p=C%3A%5CUsers%5Cbob%5Cx', '?p=~%5Cx'],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => {
      expect(relativizeHomePaths(input)).toBe(expected)
    })
  }

  it('is idempotent', () => {
    for (const [, input] of cases) {
      const once = relativizeHomePaths(input)
      expect(relativizeHomePaths(once)).toBe(once)
    }
  })

  it('leaves a tail that itself names ~ untouched on a second pass', () => {
    // A produced `~/root/...` must not then be re-read as a `/root` home.
    const once = relativizeHomePaths('/Users/alice/root/keep.txt')
    expect(once).toBe('~/root/keep.txt')
    expect(relativizeHomePaths(once)).toBe('~/root/keep.txt')
  })
})

describe('redactEmails', () => {
  it('replaces an address wherever it sits, and is idempotent', () => {
    const cases: Array<[string, string]> = [
      ['jane.doe@example.com', '[email]'],
      ['feature/jane+ci@corp.example.org/fix', 'feature/[email]/fix'],
      ['Co-Authored-By: Bob <bob@example.co.uk>', 'Co-Authored-By: Bob <[email]>'],
      ['no address here @ all', 'no address here @ all'],
    ]
    for (const [input, expected] of cases) {
      expect(redactEmails(input)).toBe(expected)
      expect(redactEmails(expected)).toBe(expected)
    }
  })
})
