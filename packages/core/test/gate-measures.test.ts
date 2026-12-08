import { describe, it, expect } from 'vitest'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, Provenance, fileId, serviceId, symbolId } from '@neat.is/types'
import type { GraphEdge, GraphNode, SecurityDiff } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import { coverageNote } from '../src/extract/scan-guard.js'
import {
  SECURITY_SCOPE,
  blastReach,
  buildGateVerdict,
  observedEdgesAt,
  unlinkedImportsNote,
  unlinkedWorkspaceImports,
  type GateVerdictInput,
} from '../src/pr-verdict.js'

// ADR-291, decided by Deniz on 2026-12-07 (no-regression-gate.md section 3a): the gate
// says what it measures. security covers dependency advisories only; blast radius is
// the changed files plus one hop of EXTRACTED dependents; OBSERVED edges are findings
// that never fail the verdict; an unlinked workspace import is a coverage note.

function graph(): NeatGraph {
  return new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
}
function node(g: NeatGraph, id: string, attrs: Record<string, unknown>): void {
  if (!g.hasNode(id)) g.addNode(id, { id, ...attrs } as unknown as GraphNode)
}
function edge(g: NeatGraph, source: string, target: string, type: string, provenance: string = Provenance.EXTRACTED): string {
  const id = `${type}:${provenance}:${source}->${target}`
  g.addEdgeWithKey(id, source, target, { id, source, target, type, provenance } as unknown as GraphEdge)
  return id
}
function file(g: NeatGraph, service: string, rel: string): string {
  const id = fileId(service, rel)
  node(g, serviceId(service), { type: NodeType.ServiceNode, name: service })
  node(g, id, { type: NodeType.FileNode, service, path: rel })
  edge(g, serviceId(service), id, EdgeType.CONTAINS)
  return id
}
function symbol(g: NeatGraph, service: string, rel: string, qualname: string): string {
  const id = symbolId(service, rel, qualname)
  node(g, id, { type: NodeType.SymbolNode, service, relPath: rel, qualname, kind: 'function' })
  edge(g, fileId(service, rel), id, EdgeType.CONTAINS)
  return id
}

const sdiff = { advisories: 'mirror', asOf: '2026-12-01T00:00:00Z', stale: 0, errors: [], base: { ref: 'b', inventory: 0 }, head: { ref: 'h', inventory: 0 }, introduced: [], removed: [], stillPresent: [], context: { introduced: [], removed: [] } } as unknown as SecurityDiff
const input = (over: Partial<GateVerdictInput> = {}): GateVerdictInput => ({
  introducedDivergences: [],
  securityDiff: sdiff,
  observedBreaks: [],
  affectedFiles: 1,
  affectedServices: 1,
  gate: { tests: 'pass' },
  ...over,
})

describe('blast radius: changed files plus one hop of EXTRACTED dependents', () => {
  it('counts files importing a changed file or calling into one of its symbols, once each', () => {
    const g = graph()
    const changed = file(g, 'api', 'src/db.ts')
    const save = symbol(g, 'api', 'src/db.ts', 'save')
    const importer = file(g, 'api', 'src/orders.ts')
    const caller = file(g, 'web', 'src/client.ts')
    const callerFn = symbol(g, 'web', 'src/client.ts', 'submit')
    const twoHops = file(g, 'api', 'src/routes.ts')
    edge(g, importer, changed, EdgeType.IMPORTS)
    edge(g, callerFn, save, EdgeType.CALLS)
    edge(g, twoHops, importer, EdgeType.IMPORTS)
    // OBSERVED reach doesn't count toward the radius.
    const observed = file(g, 'jobs', 'src/worker.ts')
    edge(g, observed, changed, EdgeType.CALLS, Provenance.OBSERVED)
    // Another changed file importing a changed file isn't a dependent.
    const alsoChanged = file(g, 'api', 'src/model.ts')
    edge(g, alsoChanged, changed, EdgeType.IMPORTS)

    const reach = blastReach(g, [changed, alsoChanged])
    expect(reach.dependents).toEqual([caller, importer].sort())
    expect(reach.services).toEqual(['api', 'web'])
  })

  it('applies the file ceiling to changed plus dependents, and the detail gives both', () => {
    const under = buildGateVerdict(input({ affectedFiles: 3, dependentFiles: 4, affectedServices: 2, gate: { tests: 'pass', blastRadius: { maxFiles: 7, maxServices: 10 } } }))
    const b = under.conditions.find((c) => c.name === 'blast-radius')!
    expect(b.status).toBe('pass')
    expect(b.detail).toBe('7 file(s) (3 changed, 4 depend on them), 2 service(s) (ceiling 7/10)')
    const over = buildGateVerdict(input({ affectedFiles: 3, dependentFiles: 5, affectedServices: 2, gate: { tests: 'pass', blastRadius: { maxFiles: 7, maxServices: 10 } } }))
    expect(over.conditions.find((c) => c.name === 'blast-radius')!.status).toBe('fail')
    expect(over.passed).toBe(false)
  })
})

describe('security says it covers dependency advisories only', () => {
  it('names its scope in the pass and fail details', () => {
    const pass = buildGateVerdict(input()).conditions.find((c) => c.name === 'security')!
    expect(pass.detail).toBe(`no known-vulnerable dependency introduced (${SECURITY_SCOPE}; the change's own code is not analysed)`)
    expect(SECURITY_SCOPE).toBe('dependency advisories only')
  })
})

describe('runtime evidence: OBSERVED edges are findings, never a fail', () => {
  it('lists the OBSERVED edges at the changed nodes, once per edge', () => {
    const g = graph()
    const changed = file(g, 'api', 'src/db.ts')
    const caller = file(g, 'web', 'src/client.ts')
    const seen = edge(g, caller, changed, EdgeType.CALLS, Provenance.OBSERVED)
    edge(g, caller, changed, EdgeType.IMPORTS)
    const svcEdge = edge(g, serviceId('web'), serviceId('api'), EdgeType.CALLS, Provenance.OBSERVED)
    // An edge out of a changed node is not runtime evidence about it (ruling 3: "into").
    const db = file(g, 'db', 'schema.sql')
    edge(g, changed, db, EdgeType.CONNECTS_TO, Provenance.OBSERVED)
    expect(observedEdgesAt(g, [changed, serviceId('api')])).toEqual([
      { id: seen, node: changed },
      { id: svcEdge, node: serviceId('api') },
    ])
  })

  it('rides the findings as observed-edge and leaves passed alone', () => {
    const v = buildGateVerdict(input({ observedEdges: [{ id: 'CALLS:OBSERVED:a->b', node: 'file:api:src/db.ts' }] }))
    const f = v.findings.find((x) => x.kind === 'observed-edge')!
    expect(f).toMatchObject({ affectedNode: 'file:api:src/db.ts', locus: null, provenance: Provenance.OBSERVED })
    expect(f.findingId).toMatch(/^[0-9a-f]{64}$/)
    expect(v.passed).toBe(true)
    expect(v.conditions.every((c) => c.status === 'pass')).toBe(true)
  })
})

describe('an unlinked workspace import is a coverage note, not unknown', () => {
  it('names a workspace dependency no import reaches, and not one that is linked', () => {
    const g = graph()
    const changed = file(g, 'backend', 'src/app.ts')
    node(g, serviceId('backend'), { type: NodeType.ServiceNode, name: 'backend' })
    g.mergeNodeAttributes(serviceId('backend'), { dependencies: { shared: 'workspace:*', ui: 'workspace:^', lodash: '^4.17.21' } } as never)
    const sharedFile = file(g, 'shared', 'src/dialects.ts')
    const uiFile = file(g, 'ui', 'src/button.ts')
    edge(g, changed, uiFile, EdgeType.IMPORTS)
    void sharedFile
    expect(unlinkedWorkspaceImports(g, [changed])).toEqual(['shared'])
    expect(unlinkedImportsNote(['shared'])).toBe("1 imports couldn't be linked; radius may be larger (shared)")
    expect(unlinkedImportsNote([])).toBeNull()
  })

  it("doesn't count another service's imports as this service linking a workspace package", () => {
    const g = graph()
    const changed = file(g, 'backend', 'src/app.ts')
    g.mergeNodeAttributes(serviceId('backend'), { dependencies: { shared: 'workspace:*' } } as never)
    // backend imports ui's file; ui's file (not backend's) imports shared. backend itself
    // never reaches shared, so shared is still unlinked from backend.
    const uiFile = file(g, 'ui', 'src/button.ts')
    const sharedFile = file(g, 'shared', 'src/dialects.ts')
    edge(g, changed, uiFile, EdgeType.IMPORTS)
    edge(g, uiFile, sharedFile, EdgeType.IMPORTS)
    expect(unlinkedWorkspaceImports(g, [changed])).toEqual(['shared'])
    // A call from one of backend's own symbols does link it.
    const fn = symbol(g, 'backend', 'src/app.ts', 'boot')
    const dialect = symbol(g, 'shared', 'src/dialects.ts', 'dialect')
    edge(g, fn, dialect, EdgeType.CALLS)
    expect(unlinkedWorkspaceImports(g, [changed])).toEqual([])
  })

  it('keeps blast radius judged on what NEAT counted, with the note on coverage', () => {
    const note = coverageNote({ complete: true, notes: ["1 imports couldn't be linked; radius may be larger (shared)"] })
    expect(note).toBe("1 imports couldn't be linked; radius may be larger (shared)")
    expect(coverageNote({ complete: true })).toBeNull()
    expect(coverageNote({ complete: false, budget: { limitMs: 5000, stoppedInPhase: 'calls' }, notes: ['n'] })).toBe('coverage incomplete: the 5s budget ran out in calls; n')
  })
})

describe('gateFromCheckouts applies all four rulings end to end', async () => {
  const { promises: fs } = await import('node:fs')
  const os = (await import('node:os')).default
  const path = (await import('node:path')).default
  const { gateFromCheckouts } = await import('../src/pr-verdict.js')
  const roots: string[] = []
  const tree = async (files: Record<string, string>): Promise<string> => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-gate-291-'))
    roots.push(root)
    for (const [rel, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await fs.writeFile(path.join(root, rel), body)
    }
    return root
  }
  const app = (db: string): Record<string, string> => ({
    'package.json': JSON.stringify({ name: 'api', dependencies: { shared: 'workspace:*' } }),
    'src/db.js': db,
    'src/orders.js': "const db = require('./db')\nmodule.exports = () => db.save()\n",
    'src/users.js': "const { save } = require('./db')\nmodule.exports = () => save()\n",
    'src/other.js': 'module.exports = 1\n',
  })

  it('counts dependents, adds runtime findings, and notes the unlinked workspace import', async () => {
    const baseDir = await tree(app('exports.save = () => 1\n'))
    const headDir = await tree(app('exports.save = () => 2\n'))
    let asked: string[] = []
    try {
      const verdict = await gateFromCheckouts({
        baseDir,
        headDir,
        gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } },
        providers: [],
        deps: { scanDiff: async () => sdiff },
        observedInto: async (ids) => {
          asked = ids
          return [{ id: 'CALLS:OBSERVED:service:web->file:api:src/db.js', node: ids[0]! }]
        },
      })
      const blast = verdict.conditions.find((c) => c.name === 'blast-radius')!
      expect(blast.detail).toBe('3 file(s) (1 changed, 2 depend on them), 1 service(s) (ceiling 50/10)')
      expect(asked).toEqual([fileId('api', 'src/db.js'), serviceId('api')])
      expect(verdict.findings.map((f) => f.kind)).toEqual(['observed-edge'])
      expect(verdict.passed).toBe(true)
      expect(verdict.coverage?.notes).toEqual(["1 imports couldn't be linked; radius may be larger (shared)"])
    } finally {
      await Promise.all(roots.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
    }
  })

  it('fails open: a daemon lookup that rejects gives the verdict of a run with no lookup', async () => {
    const baseDir = await tree(app('exports.save = () => 1\n'))
    const headDir = await tree(app('exports.save = () => 2\n'))
    const run = (observedInto?: (ids: string[]) => Promise<never>) =>
      gateFromCheckouts({
        baseDir,
        headDir,
        gate: { tests: 'pass', blastRadius: { maxFiles: 50, maxServices: 10 } },
        providers: [],
        deps: { scanDiff: async () => sdiff },
        ...(observedInto ? { observedInto } : {}),
      })
    try {
      const without = await run()
      const failing = await run(async () => {
        throw new Error('daemon unreachable')
      })
      expect(failing).toEqual(without)
      expect(failing.findings.some((f) => f.kind === 'observed-edge')).toBe(false)
    } finally {
      await Promise.all(roots.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
    }
  })
})
