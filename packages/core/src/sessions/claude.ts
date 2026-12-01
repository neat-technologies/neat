import path from 'node:path'
import { redactSecretValues, relativizeHomePaths } from '../credential-scrub.js'
import type { FileTouch, ParsedSession, TouchAction } from './model.js'

// Parse one Claude Code session transcript (ADR-287). Claude Code writes one
// JSONL file per session under ~/.claude/projects/<slug>/<sessionId>.jsonl, one
// JSON object per line. File touches come from `tool_use` entries named Read,
// Edit and Write, whose `input.file_path` names the file; the line's `cwd`,
// `gitBranch`, `sessionId` and `timestamp` give the session its context.
//
// Pure: it takes the file's content and never reads the filesystem, so the
// read-time opt-in gate lives entirely in the ingest. The only transcript prose
// it keeps is the session title, which it scrubs; file paths are structural
// identifiers, resolved to FileNodes at ingest and then discarded.

const ACTION_BY_TOOL: Record<string, TouchAction> = {
  Read: 'read',
  Edit: 'edited',
  Write: 'wrote',
}

interface RawLine {
  type?: unknown
  sessionId?: unknown
  cwd?: unknown
  gitBranch?: unknown
  aiTitle?: unknown
  timestamp?: unknown
  message?: { content?: unknown }
}

export function parseClaudeSession(content: string, fallbackSessionId: string): ParsedSession | null {
  let sessionId = ''
  let cwd: string | undefined
  let gitBranch: string | undefined
  let title: string | undefined
  let minTs: string | undefined
  let maxTs: string | undefined
  let messageCount = 0
  // Keyed by the raw file_path as written; resolved to absolute after the walk,
  // once the session's cwd is known (a tool_use can precede the line that names
  // the cwd).
  const byRawPath = new Map<string, Partial<Record<TouchAction, number>>>()

  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let o: RawLine
    try {
      o = JSON.parse(trimmed) as RawLine
    } catch {
      continue
    }
    if (o === null || typeof o !== 'object') continue

    if (typeof o.sessionId === 'string' && o.sessionId && !sessionId) sessionId = o.sessionId
    if (typeof o.cwd === 'string' && o.cwd && !cwd) cwd = o.cwd
    if (typeof o.gitBranch === 'string' && o.gitBranch && !gitBranch) gitBranch = o.gitBranch
    if (typeof o.aiTitle === 'string' && o.aiTitle) title = o.aiTitle
    if (typeof o.timestamp === 'string' && o.timestamp) {
      if (minTs === undefined || o.timestamp < minTs) minTs = o.timestamp
      if (maxTs === undefined || o.timestamp > maxTs) maxTs = o.timestamp
    }

    if (o.type !== 'assistant' && o.type !== 'user') continue
    const items = o.message?.content
    if (!Array.isArray(items)) continue
    messageCount++
    for (const c of items) {
      if (!c || typeof c !== 'object') continue
      const item = c as { type?: unknown; name?: unknown; input?: { file_path?: unknown } }
      if (item.type !== 'tool_use' || typeof item.name !== 'string') continue
      const action = ACTION_BY_TOOL[item.name]
      const fp = item.input?.file_path
      if (!action || typeof fp !== 'string' || !fp) continue
      const counts = byRawPath.get(fp) ?? {}
      counts[action] = (counts[action] ?? 0) + 1
      byRawPath.set(fp, counts)
    }
  }

  const id = redactSecretValues(sessionId || fallbackSessionId)
  if (!id) return null

  // Resolve each raw path to absolute against the session's cwd, then merge any
  // that collide on the resolved path.
  const byAbs = new Map<string, Partial<Record<TouchAction, number>>>()
  for (const [raw, counts] of byRawPath) {
    let abs: string
    if (path.isAbsolute(raw)) abs = raw
    else if (cwd) abs = path.resolve(cwd, raw)
    // A relative path with no session cwd: drop it rather than resolve it against
    // the daemon's own cwd, which would link the wrong file.
    else continue
    const merged = byAbs.get(abs) ?? {}
    for (const [action, n] of Object.entries(counts)) {
      merged[action as TouchAction] = (merged[action as TouchAction] ?? 0) + (n ?? 0)
    }
    byAbs.set(abs, merged)
  }
  const touches: FileTouch[] = [...byAbs].map(([absPath, counts]) => ({ absPath, counts }))

  return {
    agent: 'claude-code',
    sessionId: id,
    ...(gitBranch ? { gitBranch: redactSecretValues(gitBranch) } : {}),
    ...(title ? { title: relativizeHomePaths(redactSecretValues(title)) } : {}),
    ...(minTs ? { startedAt: minTs } : {}),
    ...(maxTs ? { endedAt: maxTs } : {}),
    messageCount,
    touches,
  }
}
