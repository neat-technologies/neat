'use client'

import { Badge } from '@/components/ui/badge'
import { ALL_NAV, type NavId } from '../../lib/nav'

// A page whose capability is not built yet. web-completeness #26: this is
// not a stub pretending to work. It says plainly that the surface is not
// built, and what it will show when it is. No live-looking controls.

interface StubPageProps {
  id: NavId
}

const COPY: Partial<Record<NavId, { lede: string; detail: string }>> = {
  prs: {
    lede: 'The gate verdict on a change, check by check.',
    detail:
      'This page will show the latest gate verdict: every condition with its status, the findings with their locus, and the sandbox, proof and agent-session results. Nothing is shown here until the daemon serves a verdict.',
  },
  agents: {
    lede: 'Agent sessions linked to the files they changed.',
    detail:
      'This page will list the agent sessions NEAT recorded and the files each one changed. Nothing is shown here until the daemon serves sessions.',
  },
}

export function StubPage({ id }: StubPageProps) {
  const item = ALL_NAV.find((n) => n.id === id)
  const copy = COPY[id]
  return (
    <div className="page-scroll">
      <header className="page-head">
        <div className="flex items-center gap-3">
          <h1 className="page-title">{item?.label ?? id}</h1>
          <Badge variant="outline">not built yet</Badge>
        </div>
        <p className="page-sub">{copy?.lede ?? item?.hint}</p>
      </header>
      <section className="page-section">
        <div className="stub-note">
          <p>{copy?.detail}</p>
          <p className="stub-foot">Nothing on this page is live yet.</p>
        </div>
      </section>
    </div>
  )
}
