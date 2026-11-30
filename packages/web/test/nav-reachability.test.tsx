import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// #697 — the maintainer's nav-reachability decision: Incidents is a real,
// shipped page (no longer flagged `todo`), and todo-marked sibling pages are
// normal clickable nav entries that route through to StubPage's honest
// "coming soon" copy, instead of being disabled outright.
//
// next/navigation needs a real Next router context to resolve `useRouter()`;
// stub it the same way test/login-surface.test.tsx does so PageSidebar can
// call router.push() in jsdom without one.
const pushMock = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), prefetch: vi.fn() }),
}))

import { SidebarProvider } from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PageSidebar } from '../app/components/PageSidebar'
import { CommandPalette } from '../app/components/CommandPalette'
import { ALL_NAV, NAV_GROUPS } from '../lib/nav'
import { StubPage } from '../app/components/StubPage'

function renderSidebar() {
  const onNavigate = vi.fn()
  render(
    <TooltipProvider delay={0}>
      <SidebarProvider defaultOpen>
        <PageSidebar active="graph" onNavigate={onNavigate} />
      </SidebarProvider>
    </TooltipProvider>,
  )
  return { onNavigate }
}

afterEach(() => {
  pushMock.mockClear()
})

describe('#697 — nav.ts: incidents is promoted off the todo list', () => {
  it('the incidents entry is kind "page", not "todo"', () => {
    const incidents = ALL_NAV.find((n) => n.id === 'incidents')
    expect(incidents?.kind).toBe('page')
  })

  // Gate 2 (truthful frontend): Divergences and Find graduated from StubPage
  // todos to real in-shell pages, so they're kind "page" now too.
  it('Divergences and Find are kind "page" (real surfaces, not todos)', () => {
    expect(ALL_NAV.find((n) => n.id === 'divergences')?.kind).toBe('page')
    expect(ALL_NAV.find((n) => n.id === 'find')?.kind).toBe('page')
  })

  // ADR-284: Settings is a real page. The only entries still marked todo are
  // the two pages whose capability is not served yet.
  it('Settings is kind "page"; only Pull requests and Agents are marked todo', () => {
    expect(ALL_NAV.find((n) => n.id === 'settings')?.kind).toBe('page')
    expect(ALL_NAV.filter((n) => n.kind === 'todo').map((n) => n.id)).toEqual(['prs', 'agents'])
  })
})

// ADR-284: the sidebar is the design's page set. Divergences, Logs and Find
// left the menu but keep their code, and the palette still reaches them.
describe('ADR-284: the page set', () => {
  it('the sidebar lists News, Incidents, Pull requests, Guardrails, Instrumentation, Agents, Settings, in that order', () => {
    expect(NAV_GROUPS.flatMap((g) => g.items.map((i) => i.label))).toEqual([
      'News',
      'Incidents',
      'Pull requests',
      'Guardrails',
      'Instrumentation',
      'Agents',
      'Settings',
    ])
  })

  it('Divergences, Logs and Find are not in the sidebar', () => {
    renderSidebar()
    for (const label of ['Divergences', 'Logs', 'Find', 'Graph', 'Policies', 'Connectors']) {
      expect(screen.queryByRole('button', { name: new RegExp(`^${label}$`) })).toBeNull()
    }
  })

  it('the palette still jumps to Divergences, Logs and Find', async () => {
    const onNavigate = vi.fn()
    render(
      <CommandPalette open onOpenChange={vi.fn()} project="brief" onNavigate={onNavigate} onNodeSelect={vi.fn()} />,
    )
    expect(await screen.findByText('Logs')).toBeInTheDocument()
    expect(screen.getByText('Find')).toBeInTheDocument()
    await userEvent.setup().click(screen.getByText('Divergences'))
    expect(onNavigate).toHaveBeenCalledWith('divergences')
  })

  it('Pull requests is clickable, marked not built, and lands on a page that says so', async () => {
    const { onNavigate } = renderSidebar()
    const button = screen.getByRole('button', { name: /Pull requests/ })
    expect(button).not.toHaveAttribute('disabled')
    expect(button.textContent).toMatch(/not built/i)
    await userEvent.setup().click(button)
    expect(onNavigate).toHaveBeenCalledWith('prs')

    render(<StubPage id="prs" />)
    expect(screen.getByText('not built yet')).toBeInTheDocument()
    expect(screen.getByText(/Nothing is shown here until the daemon serves a verdict/)).toBeInTheDocument()
  })

  it('Agents lands on a page that says it is not built', () => {
    render(<StubPage id="agents" />)
    expect(screen.getByText('not built yet')).toBeInTheDocument()
    expect(screen.getByText(/Nothing is shown here until the daemon serves sessions/)).toBeInTheDocument()
  })
})

describe('#697 — PageSidebar: every entry is clickable, not disabled', () => {
  it('Settings renders enabled (no "soon" affordance) and routes through onNavigate', async () => {
    const { onNavigate } = renderSidebar()
    const user = userEvent.setup()
    const button = screen.getByRole('button', { name: /^Settings$/ })

    expect(button).not.toHaveAttribute('disabled')
    expect(button.getAttribute('aria-disabled')).not.toBe('true')
    expect(button.textContent).not.toMatch(/soon/i)

    await user.click(button)
    expect(onNavigate).toHaveBeenCalledWith('settings')
  })

  it('Incidents renders as a plain enabled entry (no "soon" affordance) and navigates to the real /incidents route', async () => {
    const { onNavigate } = renderSidebar()
    const user = userEvent.setup()
    const button = screen.getByRole('button', { name: /^Incidents$/ })

    expect(button).not.toHaveAttribute('disabled')
    expect(button.getAttribute('aria-disabled')).not.toBe('true')
    expect(button.textContent).not.toMatch(/soon/i)

    await user.click(button)
    expect(pushMock).toHaveBeenCalledWith('/incidents')
    expect(onNavigate).not.toHaveBeenCalled()
  })
})

// #804 — the CommandPalette (⌘K) has to honor the same standalone-route map the
// sidebar does. It didn't: it sent every page through onNavigate, so selecting
// Incidents there hit a nonexistent AppShell branch and rendered StubPage's
// "not built yet" — a shipped page looking unbuilt, reachable from ⌘K while the
// sidebar routed it correctly. These guard that the two nav surfaces agree.
describe('#804 — CommandPalette agrees with the sidebar on standalone routes', () => {
  it('selecting Incidents in the palette navigates to /incidents, never onNavigate → StubPage', async () => {
    const onNavigate = vi.fn()
    render(
      <CommandPalette
        open
        onOpenChange={vi.fn()}
        project="brief"
        onNavigate={onNavigate}
        onNodeSelect={vi.fn()}
      />,
    )
    const user = userEvent.setup()
    await user.click(await screen.findByText('Incidents'))

    expect(pushMock).toHaveBeenCalledWith('/incidents')
    expect(onNavigate).not.toHaveBeenCalledWith('incidents')
  })

  it('selecting an in-shell page (News) still uses onNavigate, not a route push', async () => {
    const onNavigate = vi.fn()
    render(
      <CommandPalette
        open
        onOpenChange={vi.fn()}
        project="brief"
        onNavigate={onNavigate}
        onNodeSelect={vi.fn()}
      />,
    )
    const user = userEvent.setup()
    await user.click(await screen.findByText('News'))

    expect(onNavigate).toHaveBeenCalledWith('graph')
    expect(pushMock).not.toHaveBeenCalled()
  })
})
