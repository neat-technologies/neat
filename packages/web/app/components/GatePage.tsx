'use client'

import { useEffect, useState } from 'react'
import { authedFetch } from '../../lib/authed-fetch'
import { readGateView, type GatePart, type GateStatus, type GateView } from '../../lib/gate'
import { Badge } from '@/components/ui/badge'

// ---------------------------------------------------------------------------
// Gate page: the latest gate verdict for the selected project, read from the
// daemon's `GET /gate/verdict`. Read-only. Nothing here runs or overrules a
// gate.
//
// The one rule the page holds everywhere: only a `pass` the daemon stated is
// drawn as a pass. An unknown condition is drawn as unknown, and a part the
// daemon did not return (sandbox QA, proofs, agent sessions) is drawn as
// "not run".
// ---------------------------------------------------------------------------

interface GatePageProps {
  project: string | null
  onNodeSelect: (id: string) => void
  onNavigateGraph: () => void
}

type Load =
  | { state: 'loading' }
  | { state: 'none' }
  | { state: 'error'; message: string }
  | { state: 'ready'; view: GateView }

const STATUS_LABEL: Record<GateStatus, string> = {
  pass: 'pass',
  fail: 'fail',
  unknown: 'unknown',
}

const STATUS_VARIANT: Record<GateStatus, 'secondary' | 'destructive' | 'outline'> = {
  pass: 'secondary',
  fail: 'destructive',
  unknown: 'outline',
}

// The conditions every verdict carries, in the order the gate states them. Any
// other condition a run adds keeps the name the daemon gave it.
const CONDITION_LABEL: Record<string, string> = {
  'blast-radius': 'Blast radius',
  tests: 'Tests',
  'no-new-divergence': 'No new divergence',
  security: 'Security',
}

function label(name: string): string {
  return CONDITION_LABEL[name] ?? name
}

function shortSha(sha: string): string {
  return /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 7) : sha
}

function summary(view: GateView): string {
  if (view.conditions.length === 0) return 'The verdict lists no conditions, so nothing was checked.'
  const failed = view.conditions.filter((c) => c.status === 'fail').length
  const unknown = view.conditions.filter((c) => c.status === 'unknown').length
  if (failed === 0 && unknown === 0) {
    return view.passed
      ? `All ${view.conditions.length} conditions passed.`
      : 'Every condition reads as a pass, but the verdict itself does not say passed.'
  }
  const parts: string[] = []
  if (failed > 0) parts.push(`${failed} failed`)
  if (unknown > 0) parts.push(`${unknown} could not be checked`)
  return `${parts.join(', ')} of ${view.conditions.length} conditions. A condition that could not be checked counts as not passed.`
}

function PartSection({ title, part, notRun }: { title: string; part: GatePart; notRun: string }) {
  return (
    <section className="page-section gate-card">
      <div className="gate-ch">
        <span className={`gate-dot ${part.state === 'not-run' ? 'gate-dot-unknown' : 'gate-dot-neutral'}`} aria-hidden="true" />
        <h2>{title}</h2>
        {part.state === 'not-run' && (
          <Badge variant="outline" className="gate-ch-end">
            not run
          </Badge>
        )}
      </div>
      {part.state === 'not-run' && <div className="gate-cb gate-quiet">{notRun}</div>}
      {part.state === 'present' &&
        part.providers.map((block) => (
          <div key={block.provider} className="gate-cb gate-provider">
            <h3>{block.provider}</h3>
            {block.facts.length === 0 && block.tables.length === 0 && (
              <div className="page-empty">This check returned nothing.</div>
            )}
            {block.facts.length > 0 && (
              <dl className="gate-facts">
                {block.facts.map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
            )}
            {block.tables.map((t) =>
              t.rows.length === 0 ? (
                <div key={t.name} className="page-empty">
                  {t.name ? `${t.name}: none` : 'none'}
                </div>
              ) : (
                <table key={t.name} className="page-table gate-part-table">
                  {t.name && <caption>{t.name}</caption>}
                  <thead>
                    <tr>
                      {t.columns.map((c) => (
                        <th key={c}>{c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {t.rows.map((row, i) => (
                      <tr key={i}>
                        {row.map((v, j) => (
                          <td key={j} className="td-mono">
                            {v}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              ),
            )}
          </div>
        ))}
    </section>
  )
}

export function GatePage({ project, onNodeSelect, onNavigateGraph }: GatePageProps) {
  const [load, setLoad] = useState<Load>({ state: 'loading' })

  // Idle until a project resolves (#461, web-multi-project §2).
  useEffect(() => {
    if (!project) {
      setLoad({ state: 'loading' })
      return
    }
    let stale = false
    setLoad({ state: 'loading' })
    authedFetch(`/api/gate/verdict?project=${encodeURIComponent(project)}`)
      .then(async (r) => {
        if (stale) return
        if (r.status === 404) {
          setLoad({ state: 'none' })
          return
        }
        if (!r.ok) {
          setLoad({ state: 'error', message: `could not load the gate verdict (${r.status})` })
          return
        }
        const view = readGateView(await r.json())
        setLoad(view ? { state: 'ready', view } : { state: 'error', message: 'the daemon answered, but not with a gate verdict' })
      })
      .catch(() => {
        if (!stale) setLoad({ state: 'error', message: 'could not load the gate verdict' })
      })
    return () => {
      stale = true
    }
  }, [project])

  const focus = (id: string) => {
    onNodeSelect(id)
    onNavigateGraph()
  }

  const view = load.state === 'ready' ? load.view : null

  return (
    <div className="page-scroll">
      <header className="page-head">
        <h1 className="page-title">Gate</h1>
        <p className="page-sub">
          The latest verdict on a change: what was checked, what each check found, and where. A
          check that did not run is shown as not run.
        </p>
      </header>

      {load.state === 'loading' && <div className="page-empty">loading the gate verdict…</div>}
      {load.state === 'error' && <div className="page-empty">{load.message}</div>}
      {load.state === 'none' && (
        <div className="page-empty">
          No gate has run for this project yet. Run the gate on a change and its verdict appears
          here.
        </div>
      )}

      {view && (
        <>
          <section className={`page-section gate-card gate-verdict ${view.passed ? 'is-pass' : 'is-stop'}`} role="status">
            <div className="gate-cb">
              <div className="gate-verdict-label">Verdict</div>
              <div className="gate-verdict-word">{view.passed ? 'Passed' : 'Not passed'}</div>
              <p className="gate-verdict-why">{summary(view)}</p>
            </div>
            {(view.headSha || view.baseSha || view.computedAt) && (
              <dl className="gate-kv gate-cb">
                {view.baseSha && (
                  <>
                    <dt>Base</dt>
                    <dd>{shortSha(view.baseSha)}</dd>
                  </>
                )}
                {view.headSha && (
                  <>
                    <dt>Head</dt>
                    <dd>{shortSha(view.headSha)}</dd>
                  </>
                )}
                {view.computedAt && (
                  <>
                    <dt>Checked</dt>
                    <dd>{view.computedAt}</dd>
                  </>
                )}
              </dl>
            )}
          </section>

          <section className="page-section gate-card">
            <div className="gate-ch">
              <h2>Conditions</h2>
              <span className="gate-ch-end gate-sub">{view.conditions.length} checked</span>
            </div>
            {view.conditions.length === 0 ? (
              <div className="gate-cb gate-quiet">The verdict lists no conditions.</div>
            ) : (
              <ul className="gate-list">
                {view.conditions.map((c) => (
                  <li key={c.name} className="gate-li">
                    <span className={`gate-dot gate-dot-${c.status}`} aria-hidden="true" />
                    <div className="gate-li-main">
                      <div className="gate-li-t">{label(c.name)}</div>
                      <div className="gate-li-m">{c.detail || 'no detail given'}</div>
                    </div>
                    <Badge variant={STATUS_VARIANT[c.status]} className="gate-li-end">
                      {STATUS_LABEL[c.status]}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="page-section gate-card">
            <div className="gate-ch">
              <h2>Findings</h2>
              <span className="gate-ch-end gate-sub">{view.findings.length} found</span>
            </div>
            {view.findings.length === 0 ? (
              <div className="gate-cb gate-quiet">The verdict carries no findings.</div>
            ) : (
              <ul className="gate-list">
                {view.findings.map((f) => (
                  <li key={f.findingId} className="gate-li">
                    <span className="gate-dot gate-dot-fail" aria-hidden="true" />
                    <div className="gate-li-main">
                      <div className="gate-li-t">
                        <button
                          className="gate-link"
                          onClick={() => focus(f.affectedNode)}
                          title="Focus this node on the graph"
                        >
                          {f.affectedNode}
                        </button>
                      </div>
                      <div className="gate-li-m">
                        <span className="gate-mono">{f.locus ?? 'no locus known'}</span>
                        {f.advisoryId && <span className="gate-mono">{f.advisoryId}</span>}
                        {f.fixedIn && <span>fixed in {f.fixedIn}</span>}
                        <span className="gate-prov">{f.provenance}</span>
                      </div>
                    </div>
                    <Badge variant="outline" className="gate-li-end">
                      {f.kind}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <PartSection
            title="Sandbox QA"
            part={view.sandbox}
            notRun="This run did not include sandbox QA, so the change was not exercised in a sandbox."
          />
          <PartSection
            title="Proofs"
            part={view.proofs}
            notRun="This run did not include proofs, so nothing about the change was proven."
          />
          <PartSection
            title="Agent sessions"
            part={view.sessions}
            notRun="This run did not link agent sessions to the changed files."
          />
        </>
      )}
    </div>
  )
}
