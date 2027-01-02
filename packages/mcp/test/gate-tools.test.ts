import { describe, it, expect } from 'vitest'
import type { GateRunRecord } from '@neat.is/types'
import { HttpError, type HttpClient } from '../src/client.js'
import { evidenceTier, gateVerdict } from '../src/tools.js'

// gate_verdict (mcp-tools.md, ADR-282 decision 8): the stored neat gate run, read-only.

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

const run = (over: Partial<GateRunRecord> = {}): GateRunRecord => ({
  verdict: {
    conditions: [
      { name: 'blast-radius', status: 'pass', detail: '2 file(s), 1 service(s) (ceiling 50/10)' },
      { name: 'tests', status: 'pass', detail: 'test suite: pass (attested by caller, not run by NEAT)' },
      { name: 'no-new-divergence', status: 'pass', detail: 'no new divergence' },
      { name: 'security', status: 'pass', detail: 'no known vulnerability introduced' },
    ],
    findings: [],
    passed: true,
  },
  baseSha: 'abcdef1234567890abcdef1234567890abcdef12',
  computedAt: '2026-11-30T12:00:00.000Z',
  testsSource: 'attested',
  ...over,
})

describe('gate_verdict', () => {
  it('reads the project-scoped stored run and says it passed', async () => {
    const { client, paths } = clientFor({ '/projects/shop/gate/verdict': run() })
    const text = (await gateVerdict(client, { project: 'shop' })).content[0]!.text
    expect(paths).toEqual(['/projects/shop/gate/verdict'])
    expect(text).toMatch(/last neat gate run passed \(base abcdef1, head the working tree, at 2026-11-30T12:00:00.000Z\)/)
    expect(text).toContain('attested by the caller')
    // ADR-291: the wire name stays `security`; what the agent reads says its scope.
    expect(text).toContain('security (dependency advisories only): no known vulnerability introduced')
  })

  it('says that only the code was checked when nothing was run (ADR-348)', async () => {
    const said = async (over: Partial<GateRunRecord>) => (await gateVerdict(clientFor({ '/gate/verdict': run(over) }).client, {})).content[0]!.text.includes('Only the code was checked. No app was run.')
    expect(await said({ testsSource: undefined })).toBe(true)
    expect(await said({})).toBe(false)
    expect(await said({ testsSource: undefined, sandbox: { routes: { called: 1 } } })).toBe(false)
  })

  it('leads with not shipping when the run did not pass, and lists conditions not run', async () => {
    const failing = run({
      verdict: {
        conditions: [
          { name: 'tests', status: 'unknown', detail: 'no test outcome provided' },
          { name: 'security', status: 'fail', detail: '1 known vulnerability introduced' },
        ],
        findings: [],
        passed: false,
      },
      testsSource: undefined,
      sandbox: { boots: { image: 'x' } },
    })
    const { client } = clientFor({ '/gate/verdict': failing })
    const text = (await gateVerdict(client, {})).content[0]!.text
    expect(text).toMatch(/did not pass: 2 condition\(s\) not passing/)
    expect(text).toContain("Do not ship or merge until `neat gate` passes")
    expect(text).toContain('not run  tests: no test outcome provided')
    expect(text).toContain('Evidence recorded: sandbox.')
    expect(text).not.toContain('"image"')
  })

  // ADR-325: a blast radius over NEAT's default limit, with no limit set, warns and never blocks.
  it('says an advisory blast radius only warns, and leaves it out of the not-passing count', async () => {
    const blast = { name: 'blast-radius', status: 'fail' as const, detail: '63 file(s), 4 service(s) (ceiling 50/10)' }
    const warned = run({ verdict: { conditions: [blast, { name: 'tests', status: 'pass', detail: 'ok' }], findings: [], passed: true, advisory: ['blast-radius'] } })
    const passText = (await gateVerdict(clientFor({ '/gate/verdict': warned }).client, {})).content[0]!.text
    expect(passText).toMatch(/last neat gate run passed/)
    expect(passText).toContain("fail  blast-radius: 63 file(s), 4 service(s) (ceiling 50/10) Over NEAT's default limit, which only warns. Set your own limit to make it block.")
    const alsoFailing = run({
      verdict: { conditions: [blast, { name: 'tests', status: 'fail', detail: 'red' }], findings: [], passed: false, advisory: ['blast-radius'] },
    })
    const failText = (await gateVerdict(clientFor({ '/gate/verdict': alsoFailing }).client, {})).content[0]!.text
    expect(failText).toMatch(/did not pass: 1 condition\(s\) not passing/)
  })

  it('says when a passing condition checked nothing (neat-infra#757)', async () => {
    const base = run()
    const withUi = run({ verdict: { ...base.verdict, conditions: [...base.verdict.conditions, { name: 'ui', status: 'pass', detail: 'no pages to visit', coverage: { note: 'pages visited', covered: 0, total: 0, empty: 'nothing-to-check' } }] } })
    const { client } = clientFor({ '/projects/shop/gate/verdict': withUi })
    const text = (await gateVerdict(client, { project: 'shop' })).content[0]!.text
    expect(text).toContain('pass, no pages were opened  ui: no pages to visit')
    expect(text).toContain('pass  no-new-divergence: no new divergence')
  })

  it('opens with what nothing tested, and never calls that clear to ship (ADR-347)', async () => {
    const base = run()
    const r = run({ verdict: { ...base.verdict, conditions: [...base.verdict.conditions, { name: 'routes', status: 'pass', detail: 'x', coverage: { note: 'y', untested: "1 write wasn't tested: POST /loans" } }] } })
    const text = (await gateVerdict(clientFor({ '/gate/verdict': r }).client, {})).content[0]!.text
    expect(text.startsWith("1 write wasn't tested: POST /loans. The rest of the last neat gate run passed")).toBe(true)
    expect(text).not.toContain('clear to ship')
  })

  it('answers "no gate has run" on a 404 instead of an error', async () => {
    const { client } = clientFor({})
    const res = await gateVerdict(client, {})
    expect(res.isError).toBeFalsy()
    expect(res.content[0]!.text).toMatch(/No gate has run for this project yet/)
  })
})

describe('gate_verdict and staged proposals (ADR-310)', () => {
  it('names only the count of staged edges, never a run or a PR', async () => {
    const r = run()
    const { client } = clientFor({ '/gate/verdict': { ...r, verdict: { ...r.verdict, stagedCount: 3 } } })
    const text = (await gateVerdict(client, {})).content[0]!.text
    expect(text).toContain('3 edge(s) this change proposed are staged, not settled')
    expect(text).not.toMatch(/run_|#\d/)
  })

  it('says nothing about staging when the verdict has no count', async () => {
    const { client } = clientFor({ '/gate/verdict': run() })
    expect((await gateVerdict(client, {})).content[0]!.text).not.toContain('staged')
  })
})

describe('gate_verdict evidence line (evidence-line.md, action-hosted-seam.md tiers)', () => {
  const base = { conditions: [], findings: [], passed: true }
  const line = (over: Record<string, unknown>) => ({ productionEdges: 4, otherEnvEdges: 0, hiddenRuntimeEdges: 0, building: null, staticOnly: false, ...over })

  it('is checked against production only when the counted environment is production with edges in scope', () => {
    expect(evidenceTier({ ...base, evidence: line({ env: 'production', production: true }) })).toEqual({ production: true, line: 'Checked against production traffic: 4 production edge(s) in scope (production).' })
  })

  it('is static-only with no production edges, or a count from another environment, which it names', () => {
    expect(evidenceTier({ ...base, evidence: line({ env: 'production', production: true, productionEdges: 0, staticOnly: true }) }).line).toMatch(/^Static-only: no production traffic was in scope/)
    const staging = evidenceTier({ ...base, evidence: line({ env: 'staging', production: false }) })
    expect(staging).toEqual({ production: false, line: expect.stringContaining("from staging, which isn't the production environment") })
    expect(evidenceTier({ ...base, evidence: line({ env: 'production' }) }).production).toBe(false)
  })

  it('is unknown with no line, never static-only, and the pass says it is not an all-clear', async () => {
    expect(evidenceTier({ ...base, evidenceAbsent: 'environment-required' }).line).toBe(
      'Production evidence unknown: the project has runtime evidence in several environments and none is production. That is not static-only; it is unverified.',
    )
    const client = { async get<T>(): Promise<T> { return { verdict: { ...base, evidence: line({ env: 'staging', production: false }) } } as T } }
    const text = (await gateVerdict(client, {})).content[0]!.text
    expect(text).toMatch(/passed .*not an all-clear against production/)
  })
})
