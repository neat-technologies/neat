import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// The Gate page shows a decision, so the tests hold the one thing it must never
// get wrong: only a `pass` the daemon stated is drawn as a pass. They drive the
// real component and the real reader against `/api/gate/verdict` answers.

import { GatePage } from '../app/components/GatePage'
import { readGateView } from '../lib/gate'
import { FIXTURE_GATE } from '../lib/fixtures'

function mockFetch(body: unknown, status = 200) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function renderPage(project: string | null = 'demo') {
  const onNodeSelect = vi.fn()
  const onNavigateGraph = vi.fn()
  render(<GatePage project={project} onNodeSelect={onNodeSelect} onNavigateGraph={onNavigateGraph} />)
  return { onNodeSelect, onNavigateGraph }
}

const ALL_PASS = {
  verdict: {
    conditions: [
      { name: 'blast-radius', status: 'pass', detail: '2 files, 1 service within ceiling 50/10' },
      { name: 'tests', status: 'pass', detail: 'suite green' },
      { name: 'no-new-divergence', status: 'pass', detail: 'no new divergences' },
      { name: 'security', status: 'pass', detail: 'no new reachable advisories' },
    ],
    findings: [],
    passed: true,
  },
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Gate page: conditions and findings', () => {
  it('lists every condition with its status and detail, and does not say passed', async () => {
    mockFetch(FIXTURE_GATE)
    renderPage()

    expect(await screen.findByText('Not passed')).toBeInTheDocument()
    for (const c of FIXTURE_GATE.verdict.conditions) {
      expect(screen.getByText(c.detail)).toBeInTheDocument()
    }
    const testsRow = screen.getByText('Tests').closest('li')!
    expect(within(testsRow).getByText('unknown')).toBeInTheDocument()
    expect(screen.getByText(/1 failed, 1 could not be checked of 4 conditions/)).toBeInTheDocument()
  })

  it('shows a finding with its locus and provenance, and focuses its node on click', async () => {
    mockFetch(FIXTURE_GATE)
    const { onNodeSelect, onNavigateGraph } = renderPage()
    const finding = FIXTURE_GATE.verdict.findings[0]

    expect(await screen.findByText('src/notify.ts:22')).toBeInTheDocument()
    expect(screen.getByText('EXTRACTED')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: finding.affectedNode }))
    expect(onNodeSelect).toHaveBeenCalledWith(finding.affectedNode)
    expect(onNavigateGraph).toHaveBeenCalled()
  })

  it('says passed when the verdict passed and every condition is a pass', async () => {
    mockFetch(ALL_PASS)
    renderPage()
    expect(await screen.findByText('Passed')).toBeInTheDocument()
    expect(screen.getByText('All 4 conditions passed.')).toBeInTheDocument()
    expect(screen.getByText('aaaaaaa')).toBeInTheDocument()
    expect(screen.getByText('bbbbbbb')).toBeInTheDocument()
  })
})

describe('Gate page: a missing part is not run, never a pass', () => {
  it('shows sandbox QA, proofs and agent sessions as not run when the answer leaves them out', async () => {
    mockFetch(ALL_PASS)
    renderPage()
    await screen.findByText('Passed')
    for (const title of ['Sandbox QA', 'Proofs', 'Agent sessions']) {
      const section = screen.getByRole('heading', { name: title }).closest('section')!
      expect(within(section).getByText('not run')).toBeInTheDocument()
      expect(within(section).queryByText('pass')).toBeNull()
    }
  })

  it('draws a part the run attached from what it carries', async () => {
    mockFetch({
      ...ALL_PASS,
      sandbox: {
        docker: {
          status: 'fail',
          results: [{ driver: 'repo-tests', status: 'fail', detail: '2 of 40 failed' }],
        },
      },
    })
    renderPage()
    const section = (await screen.findByRole('heading', { name: 'Sandbox QA' })).closest('section')!
    expect(within(section).queryByText('not run')).toBeNull()
    expect(within(section).getByRole('heading', { name: 'docker' })).toBeInTheDocument()
    expect(within(section).getByText('repo-tests')).toBeInTheDocument()
    expect(within(section).getByText('2 of 40 failed')).toBeInTheDocument()
  })

  it('shows the empty state on a 404 and draws no verdict', async () => {
    mockFetch({ error: 'no gate has run' }, 404)
    renderPage()
    expect(await screen.findByText(/No gate has run for this project yet/)).toBeInTheDocument()
    expect(screen.queryByText('Passed')).toBeNull()
    expect(screen.queryByText('Not passed')).toBeNull()
  })

  it('fires no request while the project is unresolved', () => {
    const fetchMock = mockFetch(ALL_PASS)
    renderPage(null)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('readGateView: fail closed', () => {
  it('reads a status it does not recognise as unknown', () => {
    const view = readGateView({
      verdict: { conditions: [{ name: 'proofs', status: 'proven', detail: 'x' }], findings: [], passed: true },
    })!
    expect(view.conditions[0].status).toBe('unknown')
    expect(view.passed).toBe(false)
  })

  it('does not pass a verdict that says passed over a failing condition', () => {
    const view = readGateView({
      verdict: { conditions: [{ name: 'tests', status: 'fail', detail: 'red' }], findings: [], passed: true },
    })!
    expect(view.passed).toBe(false)
  })

  it('does not pass a verdict with no conditions, or one whose passed is not true', () => {
    expect(readGateView({ verdict: { conditions: [], findings: [], passed: true } })!.passed).toBe(false)
    const conditions = [{ name: 'tests', status: 'pass', detail: 'green' }]
    expect(readGateView({ verdict: { conditions, findings: [] } })!.passed).toBe(false)
    expect(readGateView({ verdict: { conditions, findings: [], passed: 'true' } })!.passed).toBe(false)
  })

  it('keeps a condition a later check adds, under the name the daemon gave it', () => {
    const view = readGateView({
      verdict: { conditions: [{ name: 'sandbox-qa', status: 'pass', detail: 'ok' }], findings: [], passed: true },
    })!
    expect(view.conditions.map((c) => c.name)).toEqual(['sandbox-qa'])
  })

  it('reads a part with no provider entry in it as not run', () => {
    const verdict = { conditions: [], findings: [], passed: false }
    expect(readGateView({ verdict, proofs: {} })!.proofs.state).toBe('not-run')
    expect(readGateView({ verdict, proofs: { lean: null } })!.proofs.state).toBe('not-run')
    expect(readGateView({ verdict, proofs: 'pass' })!.proofs.state).toBe('not-run')
  })

  it('returns null for a body with no verdict in it', () => {
    expect(readGateView({ error: 'nope' })).toBeNull()
    expect(readGateView(null)).toBeNull()
  })

  it('reads a null locus as none known', () => {
    const view = readGateView({
      verdict: {
        conditions: [],
        findings: [{ findingId: 'f'.repeat(64), kind: 'vulnerability', affectedNode: 'service:api', locus: null, provenance: 'EXTRACTED' }],
        passed: false,
      },
    })!
    expect(view.findings[0].locus).toBeNull()
  })
})
