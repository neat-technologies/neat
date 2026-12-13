import { describe, it, expect } from 'vitest'
import type { GateRunRecord } from '@neat.is/types'
import { HttpError, type HttpClient } from '../src/client.js'
import { gateVerdict } from '../src/tools.js'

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

  it('answers "no gate has run" on a 404 instead of an error', async () => {
    const { client } = clientFor({})
    const res = await gateVerdict(client, {})
    expect(res.isError).toBeFalsy()
    expect(res.content[0]!.text).toMatch(/No gate has run for this project yet/)
  })
})

describe('gate_verdict and staged proposals (ADR-309)', () => {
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
