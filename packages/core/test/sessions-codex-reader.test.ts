import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { listCodexSessions, readThreadItemsViaNodeSqlite, type CodexFsDeps } from '../src/sessions/codex-reader.js'
import { codexThreadDataFromItems, type CodexThreadItem } from '../src/sessions/codex.js'

// listCodexSessions composes the SQLite thread store and the archived rollout
// files into ParsedSessions. The SQLite read is injected (readThreadItems), so the
// test never needs a real database or ~/.codex.

const dirent = (name: string, kind: 'file' | 'dir') => ({
  name,
  isFile: () => kind === 'file',
  isDirectory: () => kind === 'dir',
})

function fileChangeJson(p: string, kind: string): string {
  return JSON.stringify({ type: 'fileChange', id: 'exec-1', changes: [{ path: p, kind: { type: kind, move_path: null }, diff: '' }], status: 'completed' })
}

const INDEX = '{"id":"t-sql","thread_name":"From SQLite"}\n'

const THREAD_ROWS: CodexThreadItem[] = [
  { thread_id: 't-sql', rollout_ordinal: 0, created_at_ms: 1_000, item_type: 'userMessage', item_json: '{}' },
  { thread_id: 't-sql', rollout_ordinal: 1, created_at_ms: 2_000, item_type: 'fileChange', item_json: fileChangeJson('/repo/a.ts', 'update') },
]

const ROLLOUT = [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-10-25T19:00:00.000Z', payload: { id: 't-arch', thread_name: 'From rollout', cwd: '/repo', git_branch: 'main' } }),
  JSON.stringify({ timestamp: '2026-10-25T19:01:00.000Z', payload: { type: 'function_call', name: 'apply_patch', arguments: '*** Begin Patch\n*** Update File: b.ts\n@@\n-x\n+y\n*** End Patch\n' } }),
].join('\n')

function makeDeps(over: Partial<CodexFsDeps> = {}): CodexFsDeps {
  return {
    readdir: vi.fn(async (p: string) => {
      if (p.endsWith('/.codex')) return [dirent('thread_history_1.sqlite', 'file'), dirent('session_index.jsonl', 'file'), dirent('archived_sessions', 'dir')]
      if (p.endsWith('/archived_sessions')) return [dirent('rollout-2026-10-25T19-00-00-t-arch.jsonl', 'file')]
      return []
    }),
    readFile: vi.fn(async (p: string) => {
      if (p.endsWith('session_index.jsonl')) return INDEX
      if (p.endsWith('.jsonl') && p.includes('archived_sessions')) return ROLLOUT
      throw new Error(`no file ${p}`)
    }),
    readThreadItems: vi.fn(async () => codexThreadDataFromItems(THREAD_ROWS)),
    ...over,
  }
}

describe('listCodexSessions', () => {
  it('reads both the SQLite store and the archived rollouts', async () => {
    const sessions = await listCodexSessions({ home: '/home/u', deps: makeDeps() })
    const byId = new Map(sessions.map((s) => [s.sessionId, s]))
    expect([...byId.keys()].sort()).toEqual(['t-arch', 't-sql'])
    expect(byId.get('t-sql')!.title).toBe('From SQLite')
    expect(byId.get('t-sql')!.touches[0]!.absPath).toBe('/repo/a.ts')
    expect(byId.get('t-arch')!.title).toBe('From rollout')
    expect(byId.get('t-arch')!.touches[0]!.absPath).toBe('/repo/b.ts')
    expect(byId.get('t-arch')!.gitBranch).toBe('main')
  })

  it('falls back to rollouts when SQLite is unreadable on this runtime (node:sqlite absent)', async () => {
    const sessions = await listCodexSessions({ home: '/home/u', deps: makeDeps({ readThreadItems: vi.fn(async () => null) }) })
    expect(sessions.map((s) => s.sessionId)).toEqual(['t-arch'])
  })

  it('prefers the SQLite form when a session is in both stores', async () => {
    const deps = makeDeps({
      readdir: vi.fn(async (p: string) => {
        if (p.endsWith('/.codex')) return [dirent('thread_history_1.sqlite', 'file'), dirent('session_index.jsonl', 'file'), dirent('archived_sessions', 'dir')]
        if (p.endsWith('/archived_sessions')) return [dirent('rollout-x-t-sql.jsonl', 'file')]
        return []
      }),
      readFile: vi.fn(async (p: string) => {
        if (p.endsWith('session_index.jsonl')) return INDEX
        // An archived rollout for the SAME id the SQLite store has.
        return JSON.stringify({ type: 'session_meta', payload: { id: 't-sql', thread_name: 'stale archived copy' } })
      }),
    })
    const sessions = await listCodexSessions({ home: '/home/u', deps })
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.title).toBe('From SQLite')
  })

  it('returns [] when ~/.codex is absent', async () => {
    const deps = makeDeps({ readdir: vi.fn(async () => { throw new Error('ENOENT') }) })
    expect(await listCodexSessions({ home: '/nope', deps })).toEqual([])
  })
})

// The recorder reads the store every 5 minutes, so it must not pull message bodies:
// per-thread times and counts come from SQL, item_json only from fileChange rows. Runs
// where node:sqlite exists (Node 22.5+); the Node 20 reader returns null anyway.
const sqlite = (() => {
  try {
    return createRequire(import.meta.url)('node:sqlite') as unknown
  } catch {
    return null
  }
})()
describe.skipIf(!sqlite)('readThreadItemsViaNodeSqlite (a real SQLite file)', () => {
  it('reads summaries and fileChange rows only, never a message body', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'neat-codex-sqlite-'))
    const file = path.join(dir, 'thread_history_1.sqlite')
    try {
      const { DatabaseSync } = sqlite as { DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void } }
      const db = new DatabaseSync(file)
      db.exec('CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_type TEXT, item_json TEXT)')
      const insert = db.prepare('INSERT INTO thread_items VALUES (?, ?, ?, ?, ?)')
      insert.run('t1', 0, 1_000, 'userMessage', JSON.stringify({ text: 'message-body-marker-41' }))
      insert.run('t1', 1, 2_000, 'agentMessage', JSON.stringify({ text: 'message-body-marker-42' }))
      insert.run('t1', 2, 3_000, 'commandExecution', JSON.stringify({ output: 'command-output-marker-43' }))
      insert.run('t1', 3, 4_000, 'fileChange', fileChangeJson('/repo/a.ts', 'update'))
      db.close()

      const data = await readThreadItemsViaNodeSqlite(file)
      expect(data).not.toBeNull()
      const text = JSON.stringify(data)
      expect(text).not.toContain('marker-4')
      expect(data!.fileChanges.map((r) => r.item_type)).toEqual(['fileChange'])
      expect(data!.threads).toEqual([{ thread_id: 't1', first_ms: 1_000, last_ms: 4_000, message_count: 2 }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
