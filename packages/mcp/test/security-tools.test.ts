import { describe, it, expect } from 'vitest'
import type { ReachabilityAnswer, SecurityCard, SecurityDiff, SecurityScanResult } from '@neat.is/types'
import { HttpError, type HttpClient } from '../src/client.js'
import { getReachableCves, isReachableTool, scanDiff, securityFixPlan } from '../src/tools.js'

// get_reachable_cves / is_reachable over the REST surface (security-card.md §6).

function clientFor(map: Record<string, unknown>): { client: HttpClient; paths: string[] } {
  const paths: string[] = []
  return {
    paths,
    client: {
      async get<T>(p: string): Promise<T> {
        paths.push(p)
        if (p in map) return map[p] as T
        throw new HttpError(404, `404 on ${p}`)
      },
    },
  }
}

const card = (over: Partial<SecurityCard['reachability']> = {}, scope: 'direct' | 'transitive' = 'direct'): SecurityCard => ({
  kind: 'security',
  id: 'sec:GHSA-35jh-r3h4-6jhm:dep:npm:lodash@4.17.15:service:shop',
  service: 'shop',
  advisory: {
    id: 'GHSA-35jh-r3h4-6jhm',
    aliases: ['CVE-2021-23337'],
    summary: 'Command Injection in lodash',
    severity: { label: 'high' },
    cwe: ['CWE-77'],
    modified: '2024-01-01T00:00:00Z',
    asOf: '2026-11-09T00:00:00Z',
  },
  dependency: {
    id: 'dep:npm:lodash@4.17.15',
    ecosystem: 'npm',
    name: 'lodash',
    version: '4.17.15',
    scope,
    dev: false,
    introducedBy: scope === 'transitive' ? ['express'] : [],
    manifest: { file: 'package-lock.json' },
  },
  fix: {
    fixedIn: ['4.17.21'],
    action: { kind: 'bump-to-fixedIn', to: '4.17.21', via: scope === 'transitive' ? ['express'] : [] },
  },
  reachability: {
    level: 'imported',
    grain: 'package',
    grainSource: 'package',
    changedInFix: [],
    importers: [{ file: 'src/render.ts', line: 2, bindings: ['template'], provenance: 'EXTRACTED' }],
    path: null,
    observed: [],
    supporting: [],
    method: 'call-graph, no dataflow',
    limits: ['The call graph into and inside the package is not built yet, so reachability past the import is unknown.'],
    ...over,
  },
  coverage: { instrumented: 'no' },
  headline: 'lodash 4.17.15 (GHSA-35jh-r3h4-6jhm, high) is imported by 1 file in shop; whether the vulnerable code is called is not yet analysed. Fixed in 4.17.21.',
})

const scan = (findings: SecurityCard[], context: SecurityCard[] = []): SecurityScanResult => ({
  advisories: 'osv',
  asOf: '2026-11-09T00:00:00Z',
  stale: 0,
  errors: [],
  inventory: 120,
  findings,
  context,
})

describe('get_reachable_cves', () => {
  it('lists each finding with advisory, package@version, fix and importing files, and names the source', async () => {
    const { client, paths } = clientFor({
      '/projects/shop/graph/security/reachable-cves?service=shop': scan([card()], [card({ level: 'present', importers: [], limits: [] }, 'transitive')]),
    })
    const text = (await getReachableCves(client, { project: 'shop', service: 'shop' })).content[0]!.text
    expect(paths).toEqual(['/projects/shop/graph/security/reachable-cves?service=shop'])
    expect(text).toContain('1 known vulnerability across 1 dependency imported by first-party code (1 high)')
    // One line per vulnerable dependency, carrying the advisory count and the reconciled fix.
    expect(text).toContain('[imported] lodash@4.17.15 in shop (direct); 1 advisory (GHSA-35jh-r3h4-6jhm); fix: bump lodash to 4.17.21')
    // importers / limits / summary move to the package or advisory drill-in, not the rollup.
    expect(text).not.toContain('imported at:')
    expect(text).toContain('1 more matched advisory is in dependencies nothing imports')
    expect(text).toContain('osv.dev (package names and versions were sent there)')
    expect(text).toContain('provenance: EXTRACTED')
  })

  it('groups several advisories on one dependency into one line with the reconciled fix', async () => {
    const base = card()
    const two = [
      base,
      { ...base, id: 'sec:GHSA-other:dep:npm:lodash@4.17.15:service:shop', advisory: { ...base.advisory, id: 'GHSA-other', aliases: ['CVE-2020-8203'] } },
    ]
    const { client } = clientFor({ '/graph/security/reachable-cves': scan(two) })
    const text = (await getReachableCves(client, {})).content[0]!.text
    expect(text).toContain('2 known vulnerabilities across 1 dependency')
    expect(text).toContain('lodash@4.17.15 in shop (direct); 2 advisories (GHSA-35jh-r3h4-6jhm, GHSA-other); fix: bump lodash to 4.17.21')
  })

  it('with an advisory id or alias returns that one finding\'s full card', async () => {
    const { client } = clientFor({ '/projects/shop/graph/security/reachable-cves?service=shop': scan([card()]) })
    const text = (await getReachableCves(client, { project: 'shop', service: 'shop', advisory: 'CVE-2021-23337' })).content[0]!.text
    expect(text).toContain('fixed in: 4.17.21')
    expect(text).toContain('imported at: src/render.ts:2 {template}')
    expect(text).toContain('summary: Command Injection in lodash')
    expect(text).toContain('limit:')
  })

  it('with a package returns every advisory on that one dependency as full cards', async () => {
    const { client } = clientFor({ '/projects/shop/graph/security/reachable-cves?service=shop': scan([card()]) })
    const text = (await getReachableCves(client, { project: 'shop', service: 'shop', package: 'lodash' })).content[0]!.text
    expect(text).toContain('1 advisory on lodash')
    expect(text).toContain('imported at: src/render.ts:2 {template}')
  })

  it('pages every vulnerable dependency, leaving none unseen at 100+ findings', async () => {
    const findings = Array.from({ length: 100 }, (_, i) => {
      const c = card()
      return {
        ...c,
        id: `sec:GHSA-${i}:dep:npm:pkg${i}@1.0.0:service:shop`,
        advisory: { ...c.advisory, id: `GHSA-${i}`, aliases: [] },
        dependency: { ...c.dependency, id: `dep:npm:pkg${i}@1.0.0`, name: `pkg${i}`, version: '1.0.0' },
      }
    })
    const { client } = clientFor({ '/graph/security/reachable-cves': scan(findings) })
    const seen = new Set<string>()
    let offset = 0
    let pages = 0
    for (;;) {
      const text = (await getReachableCves(client, offset === 0 ? {} : { offset })).content[0]!.text
      for (const m of text.matchAll(/\bpkg(\d+)@1\.0\.0\b/g)) seen.add(m[1]!)
      const next = /offset=(\d+)/.exec(text)
      pages++
      if (!next || pages > 10) break
      offset = Number(next[1])
    }
    expect(seen.size).toBe(100)
    for (let i = 0; i < 100; i++) expect(seen.has(String(i))).toBe(true)
  })

  it('names an n8n version the repo does not pin, instead of letting "none found" cover it', async () => {
    const r = {
      ...scan([]),
      unknownVersions: [
        { service: 'flows', package: 'n8n', reason: 'env-interpolated' as const, side: 'repo' as const, file: 'docker-compose.yml', line: 3, image: 'docker.n8n.io/n8nio/n8n:${N8N_VERSION}' },
      ],
    }
    const text = (await getReachableCves(clientFor({ '/graph/security/reachable-cves': r }).client, {})).content[0]!.text
    expect(text).toContain("Version unknown, so advisories for it can't be matched: n8n in flows: its image tag is a variable (docker-compose.yml:3).")
  })

  it('says when nothing imported is vulnerable, and never calls disabled advisories clean', async () => {
    const none = clientFor({ '/graph/security/reachable-cves': scan([]) })
    expect((await getReachableCves(none.client, {})).content[0]!.text).toContain('No known-vulnerable dependency is imported by first-party code across 120 resolved packages')
    const off = clientFor({ '/graph/security/reachable-cves': { ...scan([]), advisories: 'disabled', asOf: null } })
    const text = (await getReachableCves(off.client, {})).content[0]!.text
    expect(text).toContain('Advisories are disabled')
    expect(text).toContain('not a clean result')
  })
})

describe('is_reachable', () => {
  const answer = (over: Partial<ReachabilityAnswer>): ReachabilityAnswer => ({
    ...scan([card()]),
    package: 'lodash',
    grain: 'dependency',
    reachable: true,
    level: 'imported',
    ...over,
  })

  it('answers at dependency grain, true when an affected version is imported', async () => {
    const { client, paths } = clientFor({ '/graph/security/is-reachable?package=lodash': answer({}) })
    const text = (await isReachableTool(client, { package: 'lodash' })).content[0]!.text
    expect(paths).toEqual(['/graph/security/is-reachable?package=lodash'])
    expect(text).toMatch(/^reachable: true \(dependency grain\)/)
    expect(text).toContain('whether the vulnerable function itself is called is not analysed yet')
    // Supporting cards are compact lines; the full card is in get_reachable_cves.
    expect(text).toContain('[imported] GHSA-35jh-r3h4-6jhm (CVE-2021-23337) high: lodash@4.17.15 in shop (direct); fix: bump lodash to 4.17.21')
  })

  it('is false for a lockfile-only package, an unmatched version, or one not in the project', async () => {
    const lockOnly = clientFor({
      '/graph/security/is-reachable?package=lodash': answer({ reachable: false, level: 'present', findings: [], context: [card({ level: 'present', importers: [] })] }),
    })
    expect((await isReachableTool(lockOnly.client, { package: 'lodash' })).content[0]!.text).toMatch(/^reachable: false \(dependency grain\).*no first-party file imports it/)
    const fixed = clientFor({
      '/graph/security/is-reachable?package=lodash&version=4.17.21': answer({ reachable: false, level: null, findings: [], inventory: 1 }),
    })
    expect((await isReachableTool(fixed.client, { package: 'lodash', version: '4.17.21' })).content[0]!.text).toContain('No known advisory matches')
    const absent = clientFor({
      '/graph/security/is-reachable?package=express': answer({ package: 'express', reachable: false, level: null, findings: [], inventory: 0 }),
    })
    expect((await isReachableTool(absent.client, { package: 'express' })).content[0]!.text).toContain("not among this project's resolved dependencies")
  })

  it('answers at symbol grain with the call path, or why not', async () => {
    const yes = clientFor({
      '/graph/security/is-reachable?package=lodash&symbol=template': answer({
        grain: 'symbol',
        symbol: 'template',
        reachable: true,
        path: [
          { from: 'symbol:shop:src/render.ts#render', to: 'symbol:dep:npm:lodash@4.17.15:template.js#template', provenance: 'EXTRACTED' },
        ],
      }),
    })
    const text = (await isReachableTool(yes.client, { package: 'lodash', symbol: 'template' })).content[0]!.text
    expect(text).toMatch(/^reachable: true \(symbol grain\)/)
    expect(text).toContain('not a dataflow claim')
    expect(text).toContain('symbol:shop:src/render.ts#render → symbol:dep:npm:lodash@4.17.15:template.js#template')
    const no = clientFor({
      '/graph/security/is-reachable?package=lodash&symbol=template': answer({
        grain: 'symbol',
        symbol: 'template',
        reachable: false,
        limits: ['No EXTRACTED call path from first-party code reaches it.'],
      }),
    })
    expect((await isReachableTool(no.client, { package: 'lodash', symbol: 'template' })).content[0]!.text).toContain(
      'reachable: false (symbol grain) for lodash template. No EXTRACTED call path',
    )
  })
})

describe('scan_diff', () => {
  const diff = (over: Partial<SecurityDiff>): SecurityDiff => ({
    advisories: 'osv',
    asOf: '2026-11-09T00:00:00Z',
    stale: 0,
    errors: [],
    base: { ref: 'main', inventory: 120 },
    head: { ref: 'working tree', inventory: 120 },
    introduced: [],
    removed: [],
    stillPresent: [],
    context: { introduced: [], removed: [] },
    ...over,
  })
  const e = (before: SecurityCard | null, after: SecurityCard | null) => ({
    advisoryId: 'GHSA-35jh-r3h4-6jhm', ecosystem: 'npm', package: 'lodash', service: 'shop', before, after,
  })
  const at = (v: string) => ({ ...card(), dependency: { ...card().dependency, version: v } })

  it('names a version the head does not pin, so "introduces none" is never the whole answer (#2305)', async () => {
    const { client } = clientFor({
      '/graph/security/scan-diff?base=main': diff({
        unknownVersions: [{ package: 'n8n', reason: 'env-interpolated', side: 'repo', file: 'docker-compose.yml', line: 7, service: 'n8n' }],
      }),
    })
    const text = (await scanDiff(client, { base: 'main' })).content[0]!.text
    expect(text).toContain("Version unknown, so advisories for it can't be matched: n8n in n8n: its image tag is a variable (docker-compose.yml:7).")
  })

  it('says first when it could not tell which packages head uses', async () => {
    const { client } = clientFor({ '/graph/security/scan-diff?base=main': diff({ packagesUnknown: 'yarn.lock could not be read.' }) })
    const text = (await scanDiff(client, { base: 'main' })).content[0]!.text
    expect(text.startsWith('Not everything could be checked: yarn.lock could not be read.')).toBe(true)
  })

  it('leads with what the change introduced, then lists each bucket with versions on both sides', async () => {
    const { client, paths } = clientFor({
      '/graph/security/scan-diff?base=main': diff({ removed: [e(at('4.17.15'), null)], stillPresent: [e(at('4.17.15'), at('4.17.20'))] }),
    })
    const text = (await scanDiff(client, { base: 'main' })).content[0]!.text
    expect(paths).toEqual(['/graph/security/scan-diff?base=main'])
    expect(text).toMatch(/^working tree introduces no known vulnerability in imported dependencies, removes 1 and leaves 1 in place, against main\./)
    expect(text).toContain('Both sides were judged against the same advisories.')
    expect(text).toContain('Removed:')
    expect(text).toContain('Still present:')
    expect(text).toContain('lodash@4.17.20 (4.17.15 → 4.17.20)')
  })

  it('counts introductions, and says disabled advisories are not a clean result', async () => {
    const worse = clientFor({ '/graph/security/scan-diff?base=main&head=feature': diff({ head: { ref: 'feature', inventory: 121 }, introduced: [e(null, card())] }) })
    expect((await scanDiff(worse.client, { base: 'main', head: 'feature' })).content[0]!.text).toMatch(/^feature introduces 1 known vulnerability in imported dependencies/)
    const off = clientFor({ '/graph/security/scan-diff?base=main': diff({ advisories: 'disabled', asOf: null }) })
    expect((await scanDiff(off.client, { base: 'main' })).content[0]!.text).toContain('not a clean result')
  })
})

// An n8n advisory reached by a workflow step (security-card.md §2f): nothing imports n8n, so
// no tool may say it is imported.
describe('a finding a workflow step carries', () => {
  const stepCard = (more = 0): SecurityCard => {
    const c = card({
      level: 'reachable-static',
      importers: [],
      workflowSteps: {
        steps: [{ workflow: 'Deploy', step: 'Clone\nrepo', symbol: 's', file: 'flows/deploy.json', line: 13, type: 'n8n-nodes-base.git', typeVersion: 1, provenance: 'EXTRACTED' }],
        more,
        disabled: 0,
      },
    })
    return { ...c, dependency: { ...c.dependency, name: 'n8n', version: '1.50.0' }, headline: 'n8n 1.50.0 headline.' }
  }

  it('names the steps on the full card, and how many more there are', async () => {
    const { client } = clientFor({ '/graph/security/reachable-cves': scan([stepCard(4)]) })
    const text = (await getReachableCves(client, { package: 'n8n' })).content[0]!.text
    expect(text).toContain('workflow steps using the affected node: "Clone\\nrepo" in workflow "Deploy" (n8n-nodes-base.git, flows/deploy.json:13); and 4 more')
    expect(text).not.toContain('imported at:')
  })

  it('says a step uses it, in the list, the reachability answer and the diff', async () => {
    const list = clientFor({ '/graph/security/reachable-cves': scan([stepCard()]) })
    expect((await getReachableCves(list.client, {})).content[0]!.text).toContain('across 1 dependency imported by first-party code or used by an n8n workflow step (1 high)')
    const one = clientFor({ '/graph/security/is-reachable?package=n8n': { ...scan([stepCard()]), package: 'n8n', grain: 'dependency', reachable: true, level: 'reachable-static' } })
    const answer = (await isReachableTool(one.client, { package: 'n8n' })).content[0]!.text
    expect(answer).toMatch(/^reachable: true \(dependency grain\)\. A workflow step uses a node that a known advisory/)
    expect(answer).not.toContain('is imported by first-party code')
    const d = clientFor({
      '/graph/security/scan-diff?base=main': {
        advisories: 'osv', asOf: '2026-11-09T00:00:00Z', stale: 0, errors: [], base: { ref: 'main', inventory: 1 }, head: { ref: 'pr', inventory: 1 },
        introduced: [{ advisoryId: 'GHSA-35jh-r3h4-6jhm', ecosystem: 'npm', package: 'n8n', service: 'shop', before: null, after: stepCard() }],
        removed: [], stillPresent: [], context: { introduced: [], removed: [] },
      },
    })
    expect((await scanDiff(d.client, { base: 'main' })).content[0]!.text).toMatch(/^pr introduces 1 known vulnerability in imported dependencies or n8n nodes a workflow step uses/)
  })
})

describe('security_fix_plan', () => {
  const dep = (name: string, version = '1.0.0') => ({ ecosystem: 'npm', name, version })
  const plan = (over: Record<string, unknown> = {}) => ({
    advisories: 'osv',
    fixable: [{ dependency: dep('lodash', '4.17.15'), to: '4.17.21', advisories: ['GHSA-35jh-r3h4-6jhm', 'CVE-2020-8203'] }],
    skipped: [{ dependency: dep('left-pad', '1.0.0'), reason: 'needs 2.0.0, a breaking bump', breakingTo: '2.0.0' }],
    ...over,
  })

  it('lists the bumps that fix and the ones that do not, says apply is CLI-only, and names the source', async () => {
    const { client, paths } = clientFor({ '/projects/shop/graph/security/fix-plan?service=shop': plan() })
    const text = (await securityFixPlan(client, { project: 'shop', service: 'shop' })).content[0]!.text
    expect(paths).toEqual(['/projects/shop/graph/security/fix-plan?service=shop'])
    expect(text).toContain('1 dependency can be fixed by a bump, 1 needs a decision')
    expect(text).toContain('bump lodash 4.17.15 → 4.17.21')
    expect(text).toContain('(clears 2: GHSA-35jh-r3h4-6jhm, CVE-2020-8203)')
    expect(text).toContain('left-pad 1.0.0: needs 2.0.0, a breaking bump [breaking fix at 2.0.0]')
    expect(text).toContain('neat security fix --apply')
    expect(text).toContain('not over MCP')
    expect(text).toContain('osv.dev')
    expect(text).toContain('provenance: EXTRACTED')
  })

  it('returns nothing-to-fix when there are no findings', async () => {
    const { client } = clientFor({ '/graph/security/fix-plan': plan({ fixable: [], skipped: [] }) })
    expect((await securityFixPlan(client, {})).content[0]!.text).toContain('Nothing to fix')
  })

  it('says advisories are disabled rather than returning a clean plan', async () => {
    const { client } = clientFor({ '/graph/security/fix-plan': { advisories: 'disabled', fixable: [], skipped: [] } })
    expect((await securityFixPlan(client, {})).content[0]!.text).toContain('Advisories are disabled')
  })

  it('with a package drills into just that dependency when it is fixable', async () => {
    const { client } = clientFor({ '/graph/security/fix-plan': plan() })
    const text = (await securityFixPlan(client, { package: 'lodash' })).content[0]!.text
    expect(text).toContain('lodash is fixable: bump 4.17.15 → 4.17.21')
    expect(text).not.toContain('left-pad')
  })

  it('with a package reports why a skipped dependency is not auto-fixable', async () => {
    const { client } = clientFor({ '/graph/security/fix-plan': plan() })
    const text = (await securityFixPlan(client, { package: 'left-pad' })).content[0]!.text
    expect(text).toContain('left-pad is not auto-fixable')
    expect(text).toContain('a breaking fix exists at 2.0.0')
    expect(text).toContain('get_reachable_cves with package=left-pad')
  })

  it('caps the fixable list with an N-more line', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ dependency: dep(`pkg${i}`), to: '2.0.0', advisories: [`GHSA-${i}`] }))
    const { client } = clientFor({ '/graph/security/fix-plan': plan({ fixable: many, skipped: [] }) })
    const text = (await securityFixPlan(client, {})).content[0]!.text
    expect(text).toContain('Fixable by a bump (60)')
    expect(text).toContain('and 20 more fixable')
  })
})
