import { describe, it, expect } from 'vitest'
import { scrubParsedSession } from '../src/sessions/scrub.js'
import type { ParsedSession } from '../src/sessions/model.js'

// scrubParsedSession is the one scrub every stored session string passes
// (agent-sessions.md §5), shared by the Claude Code parser and the MCP submit
// path so a session is stored identically scrubbed whatever its source.

const dirty: ParsedSession = {
  agent: 'mcp',
  sessionId: 'id-password=exampleSecretPw99',
  gitBranch: 'branch-password=exampleSecretPw99',
  title: 'opened /Users/alice/app.ts (password=exampleSecretPw99)',
  startedAt: '2026-11-30T10:00:00.000Z',
  endedAt: '2026-11-30T10:05:00.000Z',
  messageCount: 2,
  touches: [{ absPath: '/repo/app/src/order.ts', counts: { read: 1 } }],
}

describe('scrubParsedSession', () => {
  it('redacts a credential-shaped value in the id, the branch, and the title', () => {
    const s = scrubParsedSession(dirty)
    for (const v of [s.sessionId, s.gitBranch, s.title]) {
      expect(v).toContain('[REDACTED]')
      expect(v).not.toContain('exampleSecretPw99')
    }
  })

  it('relativizes an absolute home path in the title', () => {
    const s = scrubParsedSession(dirty)
    expect(s.title).toContain('~/app.ts')
    expect(s.title).not.toContain('/Users/alice')
  })

  it('leaves the structural touches untouched', () => {
    const s = scrubParsedSession(dirty)
    expect(s.touches).toEqual(dirty.touches)
  })

  it('carries through the timestamps and message count unchanged', () => {
    const s = scrubParsedSession(dirty)
    expect(s.startedAt).toBe(dirty.startedAt)
    expect(s.endedAt).toBe(dirty.endedAt)
    expect(s.messageCount).toBe(dirty.messageCount)
  })

  it('is idempotent', () => {
    const once = scrubParsedSession(dirty)
    expect(scrubParsedSession(once)).toEqual(once)
  })

  it('leaves optional fields absent rather than inventing them', () => {
    const s = scrubParsedSession({ agent: 'mcp', sessionId: 'plain', touches: [] })
    expect(s.gitBranch).toBeUndefined()
    expect(s.title).toBeUndefined()
  })
})
