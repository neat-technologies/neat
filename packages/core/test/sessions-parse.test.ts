import { describe, it, expect } from 'vitest'
import { parseClaudeSession } from '../src/sessions/claude.js'

// Synthetic Claude Code transcripts in the real JSONL shape (hand-written, never
// a copy of a real session). One JSON object per line.
const jsonl = (lines: object[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n'

describe('parseClaudeSession', () => {
  it('builds a session with per-file action counts from Read/Edit/Write', () => {
    const content = jsonl([
      { type: 'ai-title', sessionId: 'sess-1', aiTitle: 'Fix the order parser' },
      { type: 'assistant', sessionId: 'sess-1', cwd: '/repo/app', gitBranch: 'main', timestamp: '2026-11-30T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/repo/app/src/order.ts' } }] } },
      { type: 'assistant', sessionId: 'sess-1', cwd: '/repo/app', gitBranch: 'main', timestamp: '2026-11-30T10:01:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/repo/app/src/order.ts' } }] } },
      { type: 'assistant', sessionId: 'sess-1', cwd: '/repo/app', gitBranch: 'main', timestamp: '2026-11-30T10:02:00.000Z', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/repo/app/src/order.ts', old_string: 'a', new_string: 'b' } }] } },
      { type: 'assistant', sessionId: 'sess-1', cwd: '/repo/app', gitBranch: 'main', timestamp: '2026-11-30T10:03:00.000Z', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/repo/app/src/new.ts', content: 'x' } }] } },
      { type: 'assistant', sessionId: 'sess-1', cwd: '/repo/app', gitBranch: 'main', timestamp: '2026-11-30T10:04:00.000Z', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
    ])
    const s = parseClaudeSession(content, 'fallback')
    expect(s).not.toBeNull()
    expect(s!.agent).toBe('claude-code')
    expect(s!.sessionId).toBe('sess-1')
    expect(s!.gitBranch).toBe('main')
    expect(s!.title).toBe('Fix the order parser')
    expect(s!.startedAt).toBe('2026-11-30T10:00:00.000Z')
    expect(s!.endedAt).toBe('2026-11-30T10:04:00.000Z')
    const order = s!.touches.find((t) => t.absPath === '/repo/app/src/order.ts')
    expect(order!.counts).toEqual({ read: 2, edited: 1 })
    const created = s!.touches.find((t) => t.absPath === '/repo/app/src/new.ts')
    expect(created!.counts).toEqual({ wrote: 1 })
    // Bash is not a file touch.
    expect(s!.touches).toHaveLength(2)
  })

  it('resolves a relative file_path against the session cwd', () => {
    const content = jsonl([
      { type: 'user', sessionId: 's', cwd: '/repo/app', timestamp: '2026-11-30T10:00:00.000Z', message: { content: [] } },
      { type: 'assistant', sessionId: 's', timestamp: '2026-11-30T10:01:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/rel.ts' } }] } },
    ])
    const s = parseClaudeSession(content, 'f')
    expect(s!.touches[0]!.absPath).toBe('/repo/app/src/rel.ts')
  })

  it('scrubs a credential-shaped value out of the title', () => {
    const token = 'ghp_0123456789012345678901234567890123456789'
    const content = jsonl([{ type: 'ai-title', sessionId: 's', aiTitle: `use ${token} please` }])
    const s = parseClaudeSession(content, 'f')
    expect(s!.title).toContain('[REDACTED]')
    expect(s!.title).not.toContain(token)
  })

  it('scrubs a credential-shaped session id and git branch', () => {
    const token = 'ghp_0123456789012345678901234567890123456789'
    const content = jsonl([
      { type: 'assistant', sessionId: token, gitBranch: `feature/${token}`, timestamp: '2026-11-30T10:00:00.000Z', message: { content: [] } },
    ])
    const s = parseClaudeSession(content, 'f')
    expect(s!.sessionId).toContain('[REDACTED]')
    expect(s!.sessionId).not.toContain(token)
    expect(s!.gitBranch).toContain('[REDACTED]')
    expect(s!.gitBranch).not.toContain(token)
  })

  it('relativizes a home path in the title, dropping the username', () => {
    const content = jsonl([{ type: 'ai-title', sessionId: 's', aiTitle: 'edit /Users/alice/proj/src/x.ts' }])
    const s = parseClaudeSession(content, 'f')
    expect(s!.title).toBe('edit ~/proj/src/x.ts')
    expect(s!.title).not.toContain('alice')
  })

  it('drops a relative file_path when the session has no cwd rather than guessing', () => {
    const content = jsonl([
      { type: 'assistant', sessionId: 's', timestamp: '2026-11-30T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/rel.ts' } }] } },
    ])
    const s = parseClaudeSession(content, 'f')
    expect(s!.touches).toEqual([])
  })

  it('records an .env read as a path touch and never its contents', () => {
    // The parser stores only the path and the action; file contents never enter it.
    const content = jsonl([
      { type: 'assistant', sessionId: 's', cwd: '/repo/app', timestamp: '2026-11-30T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/repo/app/.env' } }] } },
    ])
    const s = parseClaudeSession(content, 'f')
    expect(s!.touches).toEqual([{ absPath: '/repo/app/.env', counts: { read: 1 } }])
  })

  it('returns null when no session id is present and no fallback is given', () => {
    expect(parseClaudeSession('{"type":"assistant","message":{"content":[]}}\n', '')).toBeNull()
  })

  it('skips unparseable lines and still parses the rest', () => {
    const content = 'not json at all\n' + jsonl([{ type: 'assistant', sessionId: 's', message: { content: [] } }])
    const s = parseClaudeSession(content, 'f')
    expect(s!.sessionId).toBe('s')
  })
})
