// The page set for the web shell (web-shell.md section 4, ADR-284).
//
// `kind: 'page'` is a real, shipped surface. `kind: 'todo'` is a page whose
// capability is not built yet. It is still a normal, clickable entry (#697):
// it lands on StubPage, which says so plainly. web-completeness #26 is
// satisfied by that placeholder being real and wired, not by disabling it.

export type NavId =
  | 'graph'
  | 'incidents'
  | 'prs'
  | 'policies'
  | 'connectors'
  | 'agents'
  | 'settings'
  | 'divergences'
  | 'logs'
  | 'find'

export interface NavItem {
  id: NavId
  label: string
  /** one-line description shown in the command palette */
  hint: string
  /** 'page' = a real surface; 'todo' = reachable, and says plainly it is not built yet (StubPage) */
  kind: 'page' | 'todo'
}

// The sidebar (web-shell.md section 4, ADR-284): News, Incidents, Pull
// requests, Guardrails, Instrumentation, Agents, Settings.
//
// The ids are the ones the shell already switches on, so three entries carry
// an id from the page that now sits behind the label: `graph` is News (the
// graph canvas), `policies` is Guardrails, `connectors` is Instrumentation.
export const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Monitor',
    items: [
      {
        id: 'graph',
        label: 'News',
        hint: 'The live graph of your system: code and observed runtime in one view',
        kind: 'page',
      },
      {
        id: 'incidents',
        label: 'Incidents',
        hint: 'OTel error events',
        kind: 'page',
      },
      {
        id: 'prs',
        label: 'Pull requests',
        hint: 'The gate verdict on a change, check by check',
        kind: 'todo',
      },
    ],
  },
  {
    label: 'Govern',
    items: [
      {
        id: 'policies',
        label: 'Guardrails',
        hint: 'Rules that currently flag nodes/edges (enforcement is preview)',
        kind: 'page',
      },
      {
        id: 'connectors',
        label: 'Instrumentation',
        hint: 'Configured connectors and their poll health (credentials never shown)',
        kind: 'page',
      },
    ],
  },
  {
    label: 'Work',
    items: [
      {
        id: 'agents',
        label: 'Agents',
        hint: 'Agent sessions linked to the files they changed',
        kind: 'todo',
      },
      {
        id: 'settings',
        label: 'Settings',
        hint: 'Project, daemon connection, token',
        kind: 'page',
      },
    ],
  },
]

// Pages that left the sidebar under ADR-284 and are not folded into another
// page. Their code is kept and the command palette still jumps to them, so
// none is unreachable while their removal is undecided.
export const OFF_MENU: NavItem[] = [
  {
    id: 'divergences',
    label: 'Divergences',
    hint: 'Where a declared relationship and its observed twin diverge',
    kind: 'page',
  },
  {
    id: 'logs',
    label: 'Logs',
    hint: 'Native OTLP logs and connector-sourced records, one filterable surface',
    kind: 'page',
  },
  {
    id: 'find',
    label: 'Find',
    hint: 'Jump to a node, file, or page · ⌘K',
    kind: 'page',
  },
]

export const ALL_NAV: NavItem[] = [...NAV_GROUPS.flatMap((g) => g.items), ...OFF_MENU]

// Most nav ids are views AppShell switches between in place (graph, divergences,
// …) via its `onNavigate` callback. A few are standalone Next routes instead
// (app/incidents/page.tsx), so they need a real navigation, not the in-shell
// switch. Both the sidebar AND the command palette read this one map — if only
// one of them knows a page is a standalone route, the other sends it through
// `onNavigate` to a nonexistent AppShell branch and it lands on StubPage's
// "not built yet" copy, i.e. a shipped page looking unbuilt (#804).
export const NAV_ROUTES: Partial<Record<NavId, string>> = {
  incidents: '/incidents',
}
