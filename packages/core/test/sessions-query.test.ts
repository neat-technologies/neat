import { describe, it, expect } from 'vitest'
import { NodeType, fileId, serviceId, agentSessionId, type GraphNode } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { ingestSession } from '../src/sessions/ingest.js'
import { sessionsTouchingFile, filesTouchedBySession } from '../src/sessions/query.js'
import type { ParsedSession } from '../src/sessions/model.js'

const SVC = 'app'
const services = [{ name: SVC, dir: '/repo/app' }]

function graphWithFile(rel: string) {
  const g = makeGraph()
  const svcId = serviceId(SVC)
  g.addNode(svcId, { id: svcId, type: NodeType.ServiceNode, name: SVC, language: 'typescript' } as GraphNode)
  const fid = fileId(SVC, rel)
  g.addNode(fid, { id: fid, type: NodeType.FileNode, service: SVC, path: rel } as GraphNode)
  return { g, fid }
}

const session: ParsedSession = {
  agent: 'claude-code',
  sessionId: 's1',
  cwd: '/repo/app',
  title: 'fix the parser',
  endedAt: '2026-11-30T10:05:00.000Z',
  touches: [{ absPath: '/repo/app/src/order.ts', counts: { read: 2, edited: 1 } }],
}

describe('sessionsTouchingFile', () => {
  it('returns the sessions that touched a file with their actions', () => {
    const { g, fid } = graphWithFile('src/order.ts')
    ingestSession(g, session, services)
    const res = sessionsTouchingFile(g, fid)
    expect(res).toHaveLength(1)
    expect(res[0]!.agent).toBe('claude-code')
    expect(res[0]!.sessionId).toBe('s1')
    expect(res[0]!.title).toBe('fix the parser')
    expect(res[0]!.actions).toEqual([{ action: 'read', count: 2 }, { action: 'edited', count: 1 }])
  })

  it('returns empty for a file nothing touched', () => {
    const { g } = graphWithFile('src/order.ts')
    expect(sessionsTouchingFile(g, fileId(SVC, 'src/order.ts'))).toEqual([])
  })

  it('orders sessions most recent first', () => {
    const { g, fid } = graphWithFile('src/order.ts')
    ingestSession(g, { ...session, sessionId: 'old', endedAt: '2026-11-01T00:00:00.000Z' }, services)
    ingestSession(g, { ...session, sessionId: 'newer', endedAt: '2026-11-29T00:00:00.000Z' }, services)
    expect(sessionsTouchingFile(g, fid).map((r) => r.sessionId)).toEqual(['newer', 'old'])
  })
})

describe('filesTouchedBySession', () => {
  it('returns the files a session touched and what it did', () => {
    const { g } = graphWithFile('src/order.ts')
    ingestSession(g, session, services)
    const res = filesTouchedBySession(g, agentSessionId('claude-code', 's1'))
    expect(res).toHaveLength(1)
    expect(res[0]!.path).toBe('src/order.ts')
    expect(res[0]!.actions).toEqual([{ action: 'read', count: 2 }, { action: 'edited', count: 1 }])
  })
})
