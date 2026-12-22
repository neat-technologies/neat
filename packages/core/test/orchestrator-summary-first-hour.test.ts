import { describe, expect, it } from 'vitest'
import { NodeType, type GraphNode } from '@neat.is/types'
import { changedInRepo, exampleQuestion, foundLine, shellQuote, type OrchestratorResult } from '../src/orchestrator.js'

// The first-run summary in words (#2271): what NEAT found, what it changed in the
// repo, and an example question about this project rather than a "checkout" it may
// not have.

const n = (id: string, type: string, extra: Record<string, unknown> = {}): GraphNode =>
  ({ id, type, name: id.split(':').pop(), ...extra }) as unknown as GraphNode

describe('foundLine', () => {
  it('names what was found and says when there is no database', () => {
    const counts = new Map<string, number>([
      [NodeType.ServiceNode, 1],
      [NodeType.RouteNode, 20],
      [NodeType.FileNode, 40],
      [NodeType.DependencyNode, 731],
      [NodeType.SymbolNode, 36],
    ])
    expect(foundLine(counts)).toBe('found 1 service, 20 routes, 40 source files and 731 packages; no database yet')
    counts.set(NodeType.DatabaseNode, 2)
    expect(foundLine(counts)).toBe('found 1 service, 20 routes, 40 source files and 731 packages; 2 databases')
  })

  it('leaves out kinds it found none of, except services, files and databases', () => {
    expect(foundLine(new Map([[NodeType.ServiceNode, 2], [NodeType.FileNode, 1]]))).toBe('found 2 services and 1 source file; no database yet')
  })
})

describe('changedInRepo', () => {
  const result = (over: Partial<OrchestratorResult['steps']> = {}, apply: Partial<OrchestratorResult['steps']['apply']> = {}): OrchestratorResult => ({
    exitCode: 0,
    steps: {
      discovery: { services: 1, languages: ['javascript'] },
      extraction: { nodesAdded: 0, edgesAdded: 0 },
      gitignore: 'added',
      apply: { instrumented: 1, alreadyInstrumented: 0, libOnly: 0, skipped: false, attached: true, packageManagerInstalls: [{ pm: 'npm', cwd: '/app', args: ['install'], exitCode: 0, stderr: '' }], ...apply },
      daemon: 'spawned',
      identity: { projectId: 'prj_1', created: true },
      ...over,
    },
  }) as OrchestratorResult

  it('lists every file the first run wrote', () => {
    expect(changedInRepo(result())).toEqual(['package.json', 'the lockfile (npm install)', '.env.neat', '.gitignore (neat-out/)', '.neat/project.json'])
  })

  it('lists nothing for a re-run that changed nothing', () => {
    expect(
      changedInRepo(result({ gitignore: 'unchanged', identity: { projectId: 'prj_1', created: false } }, { instrumented: 0, alreadyInstrumented: 1, attached: false, packageManagerInstalls: [] })),
    ).toEqual([])
  })

  it('does not claim a lockfile change when the install failed', () => {
    expect(changedInRepo(result({}, { packageManagerInstalls: [{ pm: 'npm', cwd: '/app', args: ['install'], exitCode: 1, stderr: 'boom' }] }))).not.toContain('the lockfile (npm install)')
  })
})

describe('exampleQuestion', () => {
  it('asks about a route that changes something when there is one', () => {
    const nodes = [
      n('service:api', NodeType.ServiceNode),
      n('route:api:GET /api/tags', NodeType.RouteNode, { method: 'GET', pathTemplate: '/api/tags' }),
      n('route:api:DELETE /api/articles/:slug', NodeType.RouteNode, { method: 'DELETE', pathTemplate: '/api/articles/:slug' }),
      n('route:api:POST /api/users/login', NodeType.RouteNode, { method: 'POST', pathTemplate: '/api/users/login' }),
    ]
    expect(exampleQuestion(nodes)).toBe('what does POST /api/users/login depend on?')
  })

  it('falls back to any route, then the service, then the project', () => {
    expect(exampleQuestion([n('route:api:GET /api/tags', NodeType.RouteNode, { method: 'GET', pathTemplate: '/api/tags' })])).toBe('what does GET /api/tags depend on?')
    expect(exampleQuestion([n('service:billing', NodeType.ServiceNode)])).toBe('what does billing depend on?')
    expect(exampleQuestion([])).toBe('what does this project depend on?')
  })
})

describe('shellQuote', () => {
  it('keeps a template and backticks literal when the command is copied', () => {
    expect(shellQuote('what does GET /users/$id depend on?')).toBe("'what does GET /users/$id depend on?'")
    expect(shellQuote('what does `x` depend on?')).toBe("'what does `x` depend on?'")
    expect(shellQuote("what's in it")).toBe("'what'\\''s in it'")
  })
})
