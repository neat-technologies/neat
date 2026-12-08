import { describe, it, expect } from 'vitest'
import {
  parseCodexThreadItems,
  parseCodexSessionIndex,
  parseCodexRollout,
  type CodexThreadItem,
} from '../src/sessions/codex.js'

// Codex adapter (ADR-287, agent-sessions.md §7). Fixtures are synthetic and
// hand-written in the real shapes; a real session is never copied into the repo.

function fileChangeJson(changes: Array<{ path: string; kind: string; move_path?: string }>): string {
  return JSON.stringify({
    type: 'fileChange',
    id: 'exec-0001',
    changes: changes.map((c) => ({
      path: c.path,
      kind: { type: c.kind, move_path: c.move_path ?? null },
      diff: '@@ -1 +1 @@\n-a\n+b\n',
    })),
    status: 'completed',
  })
}

function row(over: Partial<CodexThreadItem>): CodexThreadItem {
  return {
    thread_id: 't1',
    rollout_ordinal: 0,
    created_at_ms: 1_764_500_000_000,
    item_type: 'agentMessage',
    item_json: '{}',
    ...over,
  }
}

describe('parseCodexThreadItems', () => {
  it('builds one codex session per thread with touches, timestamps and a message count', () => {
    const items: CodexThreadItem[] = [
      row({ thread_id: 't1', rollout_ordinal: 0, created_at_ms: 1_000, item_type: 'userMessage' }),
      row({
        thread_id: 't1',
        rollout_ordinal: 1,
        created_at_ms: 2_000,
        item_type: 'fileChange',
        item_json: fileChangeJson([
          { path: '/repo/app/src/order.ts', kind: 'update' },
          { path: '/repo/app/src/new.ts', kind: 'add' },
        ]),
      }),
      row({ thread_id: 't1', rollout_ordinal: 2, created_at_ms: 5_000, item_type: 'agentMessage' }),
      // A second edit to order.ts, so its count accumulates.
      row({
        thread_id: 't1',
        rollout_ordinal: 3,
        created_at_ms: 6_000,
        item_type: 'fileChange',
        item_json: fileChangeJson([{ path: '/repo/app/src/order.ts', kind: 'update' }]),
      }),
    ]
    const [session, ...rest] = parseCodexThreadItems(items, new Map([['t1', 'Fix the order bug']]))
    expect(rest).toHaveLength(0)
    expect(session!.agent).toBe('codex')
    expect(session!.sessionId).toBe('t1')
    expect(session!.title).toBe('Fix the order bug')
    expect(session!.messageCount).toBe(2)
    expect(session!.startedAt).toBe(new Date(1_000).toISOString())
    expect(session!.endedAt).toBe(new Date(6_000).toISOString())
    const order = session!.touches.find((t) => t.absPath === '/repo/app/src/order.ts')
    const created = session!.touches.find((t) => t.absPath === '/repo/app/src/new.ts')
    expect(order!.counts).toEqual({ edited: 2 })
    expect(created!.counts).toEqual({ wrote: 1 })
  })

  it('separates threads and reads them in rollout order regardless of input order', () => {
    const items: CodexThreadItem[] = [
      row({ thread_id: 'b', rollout_ordinal: 1, created_at_ms: 9, item_type: 'fileChange', item_json: fileChangeJson([{ path: '/x/b.ts', kind: 'add' }]) }),
      row({ thread_id: 'a', rollout_ordinal: 0, created_at_ms: 1, item_type: 'fileChange', item_json: fileChangeJson([{ path: '/x/a.ts', kind: 'update' }]) }),
    ]
    const sessions = parseCodexThreadItems(items)
    expect(sessions.map((s) => s.sessionId).sort()).toEqual(['a', 'b'])
    for (const s of sessions) expect(s.title).toBeUndefined()
  })

  it('ignores a non-absolute or malformed fileChange path and never throws', () => {
    const items: CodexThreadItem[] = [
      row({ thread_id: 't', rollout_ordinal: 0, item_type: 'fileChange', item_json: '{ not json' }),
      row({ thread_id: 't', rollout_ordinal: 1, item_type: 'fileChange', item_json: fileChangeJson([{ path: 'relative/only.ts', kind: 'update' }]) }),
    ]
    const [s] = parseCodexThreadItems(items)
    expect(s!.touches).toHaveLength(0)
  })

  it('records a move on the destination path', () => {
    const items: CodexThreadItem[] = [
      row({ thread_id: 't', rollout_ordinal: 0, item_type: 'fileChange', item_json: fileChangeJson([{ path: '/x/old.ts', kind: 'move', move_path: '/x/new.ts' }]) }),
    ]
    const [s] = parseCodexThreadItems(items)
    expect(s!.touches.map((t) => t.absPath).sort()).toEqual(['/x/new.ts', '/x/old.ts'])
  })
})

describe('parseCodexSessionIndex', () => {
  it('maps thread id to the latest name and skips malformed lines', () => {
    const content = [
      '{"id":"a","thread_name":"First","updated_at":"2026-09-12T11:34:34Z"}',
      'not json',
      '{"id":"a","thread_name":"Renamed","updated_at":"2026-09-12T12:00:00Z"}',
      '{"id":"b","thread_name":"Other"}',
    ].join('\n')
    const titles = parseCodexSessionIndex(content)
    expect(titles.get('a')).toBe('Renamed')
    expect(titles.get('b')).toBe('Other')
  })
})

describe('parseCodexRollout (archived, older format)', () => {
  it('reads the session meta and apply_patch touches, resolving relative paths against cwd', () => {
    const content = [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-10-25T19:00:00.000Z', payload: { id: 'thr-9', thread_name: 'Close the bot', cwd: '/repo/app', git_branch: 'main' } }),
      JSON.stringify({ type: 'message', timestamp: '2026-10-25T19:01:00.000Z', payload: { type: 'message' } }),
      JSON.stringify({
        timestamp: '2026-10-25T19:02:00.000Z',
        payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: src/order.ts\n@@\n-a\n+b\n*** Add File: src/new.ts\n+hello\n*** End Patch\n' },
      }),
    ].join('\n')
    const s = parseCodexRollout(content, 'fallback')
    expect(s).not.toBeNull()
    expect(s!.agent).toBe('codex')
    expect(s!.sessionId).toBe('thr-9')
    expect(s!.title).toBe('Close the bot')
    expect(s!.gitBranch).toBe('main')
    expect(s!.startedAt).toBe('2026-10-25T19:00:00.000Z')
    expect(s!.endedAt).toBe('2026-10-25T19:02:00.000Z')
    const paths = s!.touches.map((t) => t.absPath).sort()
    expect(paths).toEqual(['/repo/app/src/new.ts', '/repo/app/src/order.ts'])
  })

  it('falls back to the given session id when the file names none', () => {
    const content = JSON.stringify({ type: 'message', payload: { type: 'message' } })
    const s = parseCodexRollout(content, 'fb-123')
    expect(s!.sessionId).toBe('fb-123')
    expect(s!.touches).toHaveLength(0)
  })
})
