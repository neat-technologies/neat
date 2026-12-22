import { afterEach, describe, expect, it } from 'vitest'
import nodeFs, { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import git from 'isomorphic-git'
import { MultiDirectedGraph } from 'graphology'
import { EdgeType, NodeType, dependencyId, serviceId, symbolId, type GraphEdge, type GraphNode, type SecurityCard, type SecurityDiff, type SecurityScanResult } from '@neat.is/types'
import type { NeatGraph } from '../src/graph.js'
import type { Advisory, AdvisorySnapshot } from '../src/advisories/index.js'
import { extractFromDirectory } from '../src/extract.js'
import { PRECONDITIONS_UNCHECKED, buildSecurityCard, isImportedDependency } from '../src/security-card.js'
import { MAX_WORKFLOW_STEPS } from '../src/security/workflow-steps.js'
import { vulnerabilityCandidates, vulnerabilityTarget } from '../src/findings-ledger.js'
import { gateFromCheckouts } from '../src/pr-verdict.js'
import { diffSecurityCards } from '../src/security-diff.js'
import { runSecurityCommand } from '../src/security-cli.js'

// An n8n advisory carried down to the workflow steps that use its node (security-card.md
// §2f, ADR-293 decision 10).

const GIT = 'GHSA-g3r5-9h93-4j2c' // Git node, Clone operation
const MYSQL_V1 = 'GHSA-hwmj-qg4v-cvg9'
const UNMAPPED = 'GHSA-v98v-ff95-f3cp' // the expression engine

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

interface Step {
  name: string
  type: string
  typeVersion?: number
  disabled?: boolean
}
const workflow = (name: string, steps: Step[]) =>
  JSON.stringify({ name, nodes: steps.map((s) => ({ typeVersion: 1, parameters: {}, ...s })), connections: {} }, null, 2)

async function project(workflows: Record<string, string>, extra: Record<string, string> = {}): Promise<string> {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8nadv-'))
  dirs.push(parent)
  const root = path.join(parent, 'repo')
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'flows', version: '1.0.0', dependencies: { n8n: '1.50.0' } }),
    'package-lock.json': JSON.stringify({
      name: 'flows',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: { '': { name: 'flows', version: '1.0.0', dependencies: { n8n: '1.50.0' } }, 'node_modules/n8n': { version: '1.50.0' } },
    }),
    ...Object.fromEntries(Object.entries(workflows).map(([f, body]) => [`workflows/${f}`, body])),
    ...extra,
  }
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), body)
  }
  return root
}

async function graphOf(root: string, scope: 'full' | 'security' = 'full'): Promise<NeatGraph> {
  const g = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
  await extractFromDirectory(g, root, { announce: false, scope })
  return g
}

const N8N = dependencyId('npm', 'n8n', '1.50.0')

function snapshotOf(id: string, aliases: string[] = []): AdvisorySnapshot {
  return {
    asOf: '2099-01-02T00:00:00Z',
    advisories: [
      {
        id, aliases, summary: 'n8n issue', details: '', severity: { label: 'high' }, cwe: [],
        modified: '2099-01-01T00:00:00Z',
        affected: [{ ecosystem: 'npm', name: 'n8n', ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.60.0' }] }] }],
        fixRefs: [],
      } as unknown as Advisory,
    ],
  }
}

function cardOf(g: NeatGraph, id: string, aliases: string[] = []): SecurityCard {
  const snapshot = snapshotOf(id, aliases)
  return buildSecurityCard(g, { advisoryId: id, dependencyId: N8N, fixedIn: ['1.60.0'], asOf: snapshot.asOf }, snapshot, serviceId('flows'))!
}

const gitStep = (name = 'Clone repo', over: Partial<Step> = {}): Step => ({ name, type: 'n8n-nodes-base.git', ...over })
const slack: Step = { name: 'Notify', type: 'n8n-nodes-base.slack' }

describe('an advisory about a node a workflow uses', () => {
  it('reaches the step, and names it with its workflow, file and line', async () => {
    const g = await graphOf(await project({ 'deploy.json': workflow('Deploy', [slack, gitStep()]) }))
    // Nothing imports n8n: the step alone carries the card.
    expect(isImportedDependency(g, N8N)).toBe(false)
    const card = cardOf(g, GIT)
    const step = symbolId('flows', 'workflows/deploy.json', 'Clone repo')
    expect(card.reachability).toMatchObject({ level: 'reachable-static', grain: 'symbol', grainSource: 'curated', importers: [], observed: [] })
    expect(card.reachability.path).toEqual([{ from: step, to: N8N, provenance: 'EXTRACTED', callee: 'n8n-nodes-base.git' }])
    expect(card.reachability.workflowSteps).toEqual({
      steps: [
        { workflow: 'Deploy', step: 'Clone repo', symbol: step, file: 'workflows/deploy.json', line: 13, type: 'n8n-nodes-base.git', typeVersion: 1, provenance: 'EXTRACTED' },
      ],
      more: 0,
      disabled: 0,
    })
    expect(card.headline).toContain('workflow "Deploy" uses the affected node in step "Clone repo" (n8n-nodes-base.git, workflows/deploy.json:13)')
    expect(card.headline).toContain("the step's mode and options are not checked")
    expect(card.headline).not.toContain('a function the advisory names')
  })

  it("says the step's mode isn't checked, naming the one the advisory is about, and claims no trigger", async () => {
    const card = cardOf(await graphOf(await project({ 'deploy.json': workflow('Deploy', [gitStep()]) })), GIT)
    expect(card.reachability.limits).toEqual([
      "The advisory is about the Git node's Clone operation. A step's mode, operation and options are not checked, so a step listed here may not use that.",
      PRECONDITIONS_UNCHECKED,
    ])
  })

  it('mints no edge for it', async () => {
    const g = await graphOf(await project({ 'deploy.json': workflow('Deploy', [gitStep()]) }))
    const before = JSON.stringify(g.export())
    cardOf(g, GIT)
    expect(JSON.stringify(g.export())).toBe(before)
    expect(g.edges(symbolId('flows', 'workflows/deploy.json', 'Clone repo'), N8N)).toEqual([])
  })

  it('matches an advisory folded under another id by its alias', async () => {
    const g = await graphOf(await project({ 'deploy.json': workflow('Deploy', [gitStep()]) }))
    expect(cardOf(g, 'GHSA-2222-2222-2222').reachability.level).toBe('present')
    expect(cardOf(g, 'GHSA-2222-2222-2222', ['CVE-2099-1', GIT]).reachability.level).toBe('reachable-static')
  })

  it('matches the version an advisory names, and no other', async () => {
    const on = async (typeVersion: number) =>
      cardOf(await graphOf(await project({ 'db.json': workflow('DB', [{ name: 'Query', type: 'n8n-nodes-base.mySql', typeVersion }]) })), MYSQL_V1)
    expect((await on(1)).reachability.level).toBe('reachable-static')
    const v2 = await on(2.4)
    expect(v2.reachability.level).toBe('present')
    expect(v2.reachability.workflowSteps).toBeUndefined()
    expect(v2.reachability.limits.join(' ')).toContain('n8n-nodes-base.mySql (typeVersion 1)')
  })

  it('lists steps in file and line order, caps them and counts the rest', async () => {
    const many = Array.from({ length: MAX_WORKFLOW_STEPS + 3 }, (_, i) => gitStep(`G${i}`))
    const card = cardOf(await graphOf(await project({ 'z.json': workflow('Z', many), 'a.json': workflow('A', [gitStep('First')]) })), GIT)
    const w = card.reachability.workflowSteps!
    expect(w.steps).toHaveLength(MAX_WORKFLOW_STEPS)
    expect(w.more).toBe(4)
    expect(w.steps.slice(0, 3).map((s) => s.step)).toEqual(['First', 'G0', 'G1'])
    expect(card.reachability.path![0]!.from).toBe(w.steps[0]!.symbol)
    expect(card.headline).toContain('and 23 more steps use it')
  })

  it('gives the same card whatever order the graph holds the steps in', async () => {
    const g = await graphOf(await project({ 'a.json': workflow('A', [gitStep('One'), gitStep('Two')]), 'b.json': workflow('B', [gitStep('Three')]) }))
    const reversed = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    const data = g.export()
    reversed.import({ ...data, nodes: [...data.nodes].reverse(), edges: [...data.edges].reverse() })
    expect(cardOf(reversed, GIT)).toEqual(cardOf(g, GIT))
    expect(cardOf(reversed, GIT).reachability.workflowSteps!.steps.map((s) => s.step)).toEqual(['One', 'Two', 'Three'])
  })

  it('quotes a name from the export, so a line break in it stays inside the headline', async () => {
    const card = cardOf(await graphOf(await project({ 'x.json': workflow('Two\nlines', [gitStep('a\nb')]) })), GIT)
    expect(card.headline).toContain('workflow "Two\\nlines"')
    expect(card.headline).not.toContain('\n')
  })
})

describe('an advisory about a node nothing enabled uses', () => {
  it('does not count a disabled step, and says why', async () => {
    const card = cardOf(await graphOf(await project({ 'deploy.json': workflow('Deploy', [slack, gitStep('Old clone', { disabled: true })]) })), GIT)
    expect(card.reachability).toMatchObject({ level: 'present', grain: 'package', grainSource: 'package', path: null, workflowSteps: { steps: [], more: 0, disabled: 1 } })
    expect(card.reachability.limits.join(' ')).toContain('n8n does not run a disabled step, so it is not counted as reached: "Old clone" in workflow "Deploy" (workflows/deploy.json:13)')
  })

  it('counts the disabled steps beside an enabled one, without listing them', async () => {
    const card = cardOf(await graphOf(await project({ 'deploy.json': workflow('Deploy', [gitStep('Off', { disabled: true }), gitStep('On')]) })), GIT)
    expect(card.reachability.workflowSteps).toMatchObject({ steps: [{ step: 'On' }], more: 0, disabled: 1 })
  })

  it('says no export has such a step, and that the instance may', async () => {
    const card = cardOf(await graphOf(await project({ 'n.json': workflow('N', [slack]) })), GIT)
    expect(card.reachability).toMatchObject({ level: 'present', grain: 'package', path: null })
    expect(card.reachability.workflowSteps).toBeUndefined()
    expect(card.reachability.limits).toEqual([
      'The advisory is about n8n-nodes-base.git, n8n-nodes-base.gitTool. No workflow export in flows outside its tests has a step of that type. A workflow kept only in the n8n instance is not read, so this does not show the node is unused.',
    ])
  })

  it("does not count another service's step", async () => {
    const root = await project({}, {
      'other/package.json': JSON.stringify({ name: 'other', version: '1.0.0' }),
      'other/flow.json': workflow('Other', [gitStep()]),
    })
    const g = await graphOf(root)
    expect(g.hasNode(symbolId('other', 'flow.json', 'Clone repo'))).toBe(true)
    expect(cardOf(g, GIT).reachability.level).toBe('present')
  })
})

describe('an advisory that is not in the map', () => {
  it('gives the card it gave before, byte for byte', async () => {
    const g = await graphOf(await project({ 'deploy.json': workflow('Deploy', [gitStep()]) }))
    expect(JSON.stringify(cardOf(g, UNMAPPED))).toMatchInlineSnapshot(`"{"kind":"security","id":"sec:GHSA-v98v-ff95-f3cp:dep:npm:n8n@1.50.0:service:flows","service":"flows","advisory":{"id":"GHSA-v98v-ff95-f3cp","aliases":[],"summary":"n8n issue","severity":{"label":"high"},"cwe":[],"modified":"2099-01-01T00:00:00Z","asOf":"2099-01-02T00:00:00Z"},"dependency":{"id":"dep:npm:n8n@1.50.0","ecosystem":"npm","name":"n8n","version":"1.50.0","scope":"direct","dev":false,"introducedBy":[],"manifest":{"file":"package-lock.json"}},"fix":{"fixedIn":["1.60.0"],"action":{"kind":"bump-to-fixedIn","to":"1.60.0","via":[]}},"reachability":{"level":"present","grain":"package","grainSource":"package","changedInFix":[],"importers":[],"path":null,"observed":[],"supporting":[],"method":"call-graph, no dataflow","limits":[]},"coverage":{"instrumented":"no"},"headline":"n8n 1.50.0 (GHSA-v98v-ff95-f3cp, high) is in flows's dependencies (direct) but no first-party file imports it. Fixed in 1.60.0. Bump to 1.60.0. After applying, re-scan to confirm the advisory is cleared and run the tests covering n8n's use; a fix can change behavior within the same major, so a cleared scan alone is not done. The service is not instrumented, so runtime use is unknown."}"`)
  })
})

describe('what reads the card', () => {
  it('a security pass reads the same steps as a full one, and nothing they connect to', async () => {
    const root = await project({
      'deploy.json': JSON.stringify({
        name: 'Deploy',
        nodes: [
          { name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, parameters: { path: 'deploy', httpMethod: 'POST' } },
          { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { url: 'https://api.example.com/x' } },
          { name: 'Clone repo', type: 'n8n-nodes-base.git', typeVersion: 1, parameters: {} },
        ],
        connections: { Hook: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] }, Fetch: { main: [[{ node: 'Clone repo', type: 'main', index: 0 }]] } },
      }),
    })
    const full = await graphOf(root)
    const sec = await graphOf(root, 'security')
    const steps = (g: NeatGraph) => g.filterNodes((_n, a) => a.type === NodeType.SymbolNode && a.kind === 'workflow-step').map((n) => g.getNodeAttributes(n))
    expect(steps(sec)).toHaveLength(3)
    expect(steps(sec)).toEqual(steps(full))
    expect(cardOf(sec, GIT)).toEqual(cardOf(full, GIT))
    const count = (g: NeatGraph) => ({
      routes: g.filterNodes((_n, a) => a.type === NodeType.RouteNode).length,
      frontier: g.filterNodes((_n, a) => a.type === NodeType.FrontierNode).length,
      calls: g.filterEdges((_e, a) => a.type === EdgeType.CALLS).length,
    })
    expect(count(full)).toEqual({ routes: 1, frontier: 1, calls: 4 })
    expect(count(sec)).toEqual({ routes: 0, frontier: 0, calls: 0 })
  })

  it('counts as a qualifying finding, pointing at the manifest for a bump and at the step otherwise', async () => {
    const g = await graphOf(await project({ 'deploy.json': workflow('Deploy', [gitStep()]) }))
    const card = cardOf(g, GIT)
    expect(vulnerabilityCandidates({ findings: [card, cardOf(g, UNMAPPED)] }).map((c) => c.advisoryId)).toEqual([GIT])
    expect(card.fix.action?.kind).toBe('bump-to-fixedIn')
    expect(vulnerabilityTarget(card).locus?.file).toBe('package-lock.json')
    const noBump = { ...card, fix: { fixedIn: null, action: { kind: 'remove-or-replace' as const, reason: 'none' } } }
    expect(vulnerabilityTarget(noBump)).toMatchObject({
      affectedNode: symbolId('flows', 'workflows/deploy.json', 'Clone repo'),
      locus: { file: 'workflows/deploy.json', symbol: 'Clone repo' },
    })
  })

  // The verbs the GitHub Action runs, over a real checkout. The advisory cache is seeded, and
  // any fetch fails the test.
  it('`neat security diff` introduces the finding when a commit adds the step, and `scan` lists it', async () => {
    const root = await project({ 'deploy.json': workflow('Deploy', [slack]) })
    const who = { name: 't', email: 't@example.com' }
    const commit = async (message: string) => {
      for (const f of ['package.json', 'package-lock.json', 'workflows/deploy.json']) await git.add({ fs: nodeFs, dir: root, filepath: f })
      return git.commit({ fs: nodeFs, dir: root, message, author: who })
    }
    await git.init({ fs: nodeFs, dir: root, defaultBranch: 'main' })
    const base = await commit('base')
    await fs.writeFile(path.join(root, 'workflows/deploy.json'), workflow('Deploy', [slack, gitStep()]))
    const head = await commit('head')

    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8nadv-home-'))
    dirs.push(home)
    await fs.mkdir(path.join(home, 'advisories', 'npm'), { recursive: true })
    await fs.writeFile(
      path.join(home, 'advisories', 'npm', 'n8n@1.50.0.json'),
      JSON.stringify({ fetchedAt: new Date().toISOString(), advisories: [...snapshotOf(GIT).advisories, ...snapshotOf(UNMAPPED).advisories] }),
    )
    const run = async <T>(args: string[]): Promise<T> => {
      const out: string[] = []
      const err: string[] = []
      const code = await runSecurityCommand([...args, '--json'], {
        env: { NEAT_HOME: home },
        fetchImpl: (async (url: string) => { throw new Error(`unexpected fetch: ${url}`) }) as typeof fetch,
        out: (l) => out.push(l),
        err: (l) => err.push(l),
      })
      expect(code, err.join('\n')).toBe(0)
      return JSON.parse(out[0]!) as T
    }

    const d = await run<SecurityDiff>(['diff', root, '--base', base, '--head', head])
    expect(d.errors).toEqual([])
    expect(d.introduced.map((e) => [e.advisoryId, e.before?.reachability.level ?? null, e.after?.reachability.level])).toEqual([[GIT, 'present', 'reachable-static']])
    expect(d.introduced[0]!.after!.reachability.workflowSteps!.steps[0]).toMatchObject({ workflow: 'Deploy', step: 'Clone repo', file: 'workflows/deploy.json' })
    // Taking the step out again is a removal.
    const back = await run<SecurityDiff>(['diff', root, '--base', head, '--head', base])
    expect(back.introduced).toEqual([])
    expect(back.removed.map((e) => e.advisoryId)).toEqual([GIT])

    const s = await run<SecurityScanResult>(['scan', root])
    expect(s.findings.map((c) => c.advisory.id)).toEqual([GIT])
    expect(s.context.map((c) => c.advisory.id)).toEqual([UNMAPPED])
  })

  it('fails the no-regression gate when a change adds the step, with n8n unchanged', async () => {
    const baseDir = await project({ 'deploy.json': workflow('Deploy', [slack]) })
    const withStep = await project({ 'deploy.json': workflow('Deploy', [slack, gitStep()]) })
    const withDisabled = await project({ 'deploy.json': workflow('Deploy', [slack, gitStep('Clone repo', { disabled: true })]) })
    const scanDiff = async (before: NeatGraph, after: NeatGraph) => {
      const d = diffSecurityCards([cardOf(before, GIT)], [cardOf(after, GIT)])
      return {
        advisories: 'osv' as const, asOf: '2099-01-02T00:00:00Z', stale: 0, errors: [],
        base: { ref: 'base', inventory: 1 }, head: { ref: 'head', inventory: 1 }, ...d,
      }
    }
    const verdictFor = (headDir: string) => gateFromCheckouts({ baseDir, headDir, providers: [], deps: { scanDiff } })
    const bad = await verdictFor(withStep)
    expect(bad.conditions.find((c) => c.name === 'security')).toMatchObject({ status: 'fail', detail: expect.stringContaining('1 known-vulnerable dependency introduced') })
    expect(bad.findings.filter((f) => f.kind === 'vulnerability')).toMatchObject([{ advisoryId: GIT, fixedIn: '1.60.0' }])
    const off = await verdictFor(withDisabled)
    expect(off.conditions.find((c) => c.name === 'security')).toMatchObject({ status: 'pass' })
  })
})
