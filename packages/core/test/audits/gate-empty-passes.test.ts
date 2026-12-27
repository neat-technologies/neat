// Every pass a sandbox check can return is classified here (no-regression-gate.md section 5,
// neat-infra#757): either it checked nothing and carries `coverage.empty`, or it ran something,
// with why. A new pass site that isn't listed fails this test, so the next pass that checked
// nothing can't ship looking like a real one.

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { uiReplayVerdict } from '../../src/sandbox/ui-flows.js'

const SANDBOX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/sandbox')
const PASS_SITE = /status: 'pass'(?! \|)|result\('pass'/

type Site = { file: string; line: string } & ({ kind: 'flagged' } | { kind: 'ran'; why: string })

const SITES: Site[] = [
  // Checked nothing: each carries `empty`.
  { file: 'routes-provider.ts', line: "outcome: 'no-routes'", kind: 'flagged' },
  { file: 'openapi-provider.ts', line: "outcome: 'no-operations'", kind: 'flagged' },
  { file: 'steps-provider.ts', line: "outcome: 'all-denied'", kind: 'flagged' },
  { file: 'steps-provider.ts', line: "outcome: 'no-selected-flows'", kind: 'flagged' },
  { file: 'cases-provider.ts', line: "'no cases declared'", kind: 'flagged' },
  { file: 'recon-repro.ts', line: 'so there was nothing to replay', kind: 'flagged' },
  { file: 'ui-replay-run.ts', line: 'no recorded flow is in the change radius', kind: 'flagged' },
  { file: 'ui-flows.ts', line: "'no flow was replayed'", kind: 'flagged' },
  { file: 'ui-verdict.ts', line: "'no pages to visit'", kind: 'flagged' },
  { file: 'ui-verdict.ts', line: "'no pages to compare'", kind: 'flagged' },
  { file: 'recon-oracles.ts', line: 'detail: NO_PRODUCTION', kind: 'flagged' },
  { file: 'recon-oracles.ts', line: "detail: note, coverage: { note, empty: 'no-production-graph' }", kind: 'flagged' },
  // Ran something.
  { file: 'routes-provider.ts', line: 'in the sandbox, none errored', kind: 'ran', why: 'called at least one route' },
  { file: 'routes-provider.ts', line: 'error on base and head alike', kind: 'ran', why: 'called at least one route' },
  { file: 'openapi-provider.ts', line: 'none violates its spec', kind: 'ran', why: 'called at least one operation' },
  { file: 'openapi-provider.ts', line: 'violate their spec on base', kind: 'ran', why: 'called at least one operation' },
  { file: 'openapi-provider.ts', line: 'newly violate their spec, each covered', kind: 'ran', why: 'called at least one operation' },
  { file: 'steps-provider.ts', line: 'return { ...base, status:', kind: 'ran', why: "one step's own grade, not a condition" },
  { file: 'steps-provider.ts', line: "outcome: 'passed' })", kind: 'ran', why: 'ran at least one step' },
  { file: 'steps-provider.ts', line: "steps: graded, bootMs, outcome: 'passed'", kind: 'ran', why: 'ran at least one step' },
  { file: 'cases-provider.ts', line: "status: 'pass', detail, coverage, evidence", kind: 'ran', why: 'ran at least one case' },
  { file: 'cases-grade.ts', line: 'held under', kind: 'ran', why: "one case's own grade, after it ran" },
  { file: 'tests-provider.ts', line: 'tests passed in the sandbox', kind: 'ran', why: "ran the repo's tests" },
  { file: 'replay-provider.ts', line: 'head answered each as base did', kind: 'ran', why: 'replayed at least one request' },
  { file: 'recon-repro.ts', line: 'none regressed', kind: 'ran', why: 'replayed at least one finding' },
  { file: 'recon-repro.ts', line: "'the QA agent reported no findings' }", kind: 'ran', why: 'the agent explored and found nothing' },
  { file: 'ui-flows.ts', line: 'flows replayed with no regression', kind: 'ran', why: 'replayed at least one flow' },
  { file: 'ui-verdict.ts', line: 'page visits, none broke on head', kind: 'ran', why: 'visited at least one page' },
  { file: 'ui-verdict.ts', line: 'broke on base and head alike', kind: 'ran', why: 'visited at least one page' },
  { file: 'ui-verdict.ts', line: 'pages within', kind: 'ran', why: 'compared at least one page' },
  { file: 'n8n-plan.ts', line: "return { name, status: 'pass', detail, coverage, evidence }", kind: 'ran', why: 'compared at least one workflow' },
  { file: 'recon-oracles.ts', line: 'no error the base run did not raise', kind: 'ran', why: "read both runs' spans" },
  { file: 'recon-oracles.ts', line: 'no counted divergence introduced', kind: 'ran', why: "read both runs' graphs" },
  { file: 'recon-oracles.ts', line: 'no production edge the run exercised broke', kind: 'ran', why: 'judged at least one production edge' },
]

async function passSites(): Promise<Array<{ file: string; at: number; text: string; around: string }>> {
  const out: Array<{ file: string; at: number; text: string; around: string }> = []
  for (const file of (await fs.readdir(SANDBOX)).filter((f) => f.endsWith('.ts')).sort()) {
    const lines = (await fs.readFile(path.join(SANDBOX, file), 'utf8')).split('\n')
    lines.forEach((text, i) => {
      if (PASS_SITE.test(text)) out.push({ file, at: i + 1, text, around: lines.slice(Math.max(0, i - 3), i + 4).join('\n') })
    })
  }
  return out
}

describe('every pass a sandbox check returns is classified (neat-infra#757)', () => {
  it('lists each pass site once, and carries empty on every one that checked nothing', async () => {
    const sites = await passSites()
    const unlisted: string[] = []
    for (const s of sites) {
      const matches = SITES.filter((e) => e.file === s.file && s.text.includes(e.line))
      if (matches.length !== 1) {
        unlisted.push(`${s.file}:${s.at} matches ${matches.length} entries: ${s.text.trim()}`)
        continue
      }
      if (matches[0]!.kind === 'flagged') expect(s.around, `${s.file}:${s.at}`).toMatch(/empty: '(nothing-to-check|no-production-graph)'/)
    }
    expect(unlisted, 'a pass site is new or ambiguous: classify it in SITES').toEqual([])
    const stale = SITES.filter((e) => !sites.some((s) => s.file === e.file && s.text.includes(e.line)))
    expect(stale, 'an entry no longer matches any pass site').toEqual([])
  })

  it('a ui-replay verdict with no flow replayed is a flagged pass', () => {
    expect(uiReplayVerdict([])).toMatchObject({ status: 'pass', coverage: { covered: 0, total: 0, empty: 'nothing-to-check' } })
  })
})
