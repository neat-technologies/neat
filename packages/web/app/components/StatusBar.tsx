'use client'

import { useEffect, useState } from 'react'
import type { GraphData } from './AppShell'
import {
  CORE_URL_PUBLIC,
  connectionBus,
  sseEventBus,
  type ConnectionEvent,
  type SseEvent,
} from '../../lib/proxy-client'
import { authedFetch, authedEventSourceUrl } from '../../lib/authed-fetch'
import { useDaemonAuthConfig } from '../../lib/public-read-mode'
import {
  getActiveProfile,
  readProfileToken,
  clearProfileToken,
  readInitialProfileName,
} from '../../lib/active-profile'

const ENV_TOOLTIP =
  "Each NEAT instance has its own graph. Local sees your dev environment; remote sees what you've deployed it to."

const PUBLIC_READ_TOOLTIP =
  'This NEAT instance is publicly readable. Sign in to make changes.'

// ADR-073 §3 amendment — small chip alongside the env indicator on reference
// deployments. Distinct steel-blue so the operator can tell at a glance that
// the dashboard is wired for reads only.
export function PublicReadIndicator() {
  const { config, ready } = useDaemonAuthConfig()
  if (!ready || !config.publicRead) return null

  return (
    <div className="st-item" data-public-read="true">
      <span
        className="public-read-chip"
        data-testid="public-read-chip"
        title={PUBLIC_READ_TOOLTIP}
        aria-label={PUBLIC_READ_TOOLTIP}
        style={{
          background: 'rgba(125,165,210,0.20)',
          color: '#9bb7d8',
          border: '1px solid rgba(125,165,210,0.40)',
          borderRadius: 999,
          padding: '1px 8px',
          fontSize: 10.5,
          letterSpacing: 0.2,
        }}
      >
        public read-only
      </span>
    </div>
  )
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

export function EnvironmentIndicator() {
  const [hostname, setHostname] = useState<string | null>(null)

  useEffect(() => {
    setHostname(window.location.hostname)
  }, [])

  if (hostname === null) return null

  const local = isLocalHost(hostname)
  const label = local ? 'local' : `remote · ${hostname}`
  // Local is the one live accent (green); remote stays monochrome on the
  // black surface — a hollow white-ruled chip rather than amber-gold.
  const bg = local ? 'rgba(95,207,158,0.16)' : 'transparent'
  const fg = local ? 'var(--prov-observed)' : 'var(--fg)'
  const border = local ? 'rgba(95,207,158,0.4)' : 'var(--rule)'

  return (
    <div className="st-item" data-env-state={local ? 'local' : 'remote'}>
      <span
        className="env-chip"
        data-testid="env-chip"
        style={{
          background: bg,
          color: fg,
          border: `1px solid ${border}`,
          borderRadius: 999,
          padding: '1px 8px',
          fontSize: 10.5,
          letterSpacing: 0.2,
        }}
      >
        {label}
      </span>
      <span
        className="env-info"
        role="img"
        aria-label={ENV_TOOLTIP}
        title={ENV_TOOLTIP}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          opacity: 0.6,
          cursor: 'help',
        }}
      >
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
          <circle cx="12" cy="12" r="9" />
          <path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 1.5-2.5 2-2.5 3.5" />
          <circle cx="12" cy="16.5" r="0.6" fill="currentColor" />
        </svg>
      </span>
    </div>
  )
}

interface StatusBarProps {
  // null until AppShell's resolution chain lands on a real project (#461).
  project: string | null
  graphData: GraphData | null
}

// ADR-073 §3 — the operator can drop the bearer they pasted at /login and
// land back on the login surface without poking devtools. Hidden when no
// token is in storage (e.g. operator behind a reverse proxy terminating
// auth — NEXT_PUBLIC_NEAT_AUTH_PROXY=true).
export function SignOutButton() {
  const [hasToken, setHasToken] = useState(false)

  useEffect(() => {
    // ADR-101 — the bearer is per-profile; surface sign-out only when the
    // active profile carries one.
    const name = getActiveProfile()?.project ?? readInitialProfileName()
    setHasToken(!!readProfileToken(name))
  }, [])

  if (!hasToken) return null

  function onSignOut(): void {
    clearProfileToken(getActiveProfile()?.project ?? readInitialProfileName())
    window.location.href = '/login'
  }

  return (
    <div className="st-item">
      <button
        type="button"
        onClick={onSignOut}
        data-testid="sign-out"
        title="Clear the bearer token and return to the login screen"
        style={{
          background: 'rgba(255,255,255,0.04)',
          color: 'var(--fg-muted)',
          border: '1px solid var(--rule)',
          borderRadius: 999,
          padding: '1px 8px',
          fontSize: 10.5,
          letterSpacing: 0.2,
          cursor: 'pointer',
          fontFamily: 'inherit',
        }}
      >
        sign out
      </button>
    </div>
  )
}

type ConnState = 'ok' | 'slow' | 'down'
type SseState = 'connected' | 'reconnecting' | 'disconnected'

function formatTime(d: Date): string {
  return d.toTimeString().slice(0, 8) + ' ' + d.toTimeString().slice(9, 12)
}

export function StatusBar({ project, graphData }: StatusBarProps) {
  const [now, setNow] = useState(() => formatTime(new Date()))
  // ADR-058 #1 — daemon connection state visible. Tracks /health latency
  // and consecutive failures.
  const [connState, setConnState] = useState<ConnState>('down')
  // ADR-058 #2 — SSE state visible.
  const [sseState, setSseState] = useState<SseState>('disconnected')
  const [healthy, setHealthy] = useState<boolean | null>(null)

  useEffect(() => {
    const id = setInterval(() => setNow(formatTime(new Date())), 1000)
    return () => clearInterval(id)
  }, [])

  // ADR-058 #1 — heartbeat every 5s; classify latency. Idle until a project
  // resolves — a heartbeat against a nonexistent project says nothing about
  // the daemon and 404s on every beat (#461).
  useEffect(() => {
    if (!project) return
    const proj = project // narrowed copy for the closures below
    let consecutiveFailures = 0
    const SLOW_MS = 800
    const DOWN_FAILS = 2

    async function check(): Promise<void> {
      const start = performance.now()
      try {
        const r = await authedFetch(`/api/health?project=${encodeURIComponent(proj)}`, { cache: 'no-store' })
        const rtt = Math.round(performance.now() - start)
        const ok = r.ok
        if (!ok) {
          // 404 means the project doesn't exist, not that the core is down.
          // Don't count it as a core failure — only 5xx and network errors do.
          if (r.status === 404) return
          consecutiveFailures += 1
          const next: ConnState = consecutiveFailures >= DOWN_FAILS ? 'down' : 'slow'
          setConnState(next)
          setHealthy(false)
          connectionBus.emit({ state: next, rttMs: rtt, timestamp: Date.now() })
          return
        }
        consecutiveFailures = 0
        const next: ConnState = rtt > SLOW_MS ? 'slow' : 'ok'
        setConnState(next)
        setHealthy(true)
        connectionBus.emit({ state: next, rttMs: rtt, timestamp: Date.now() })
      } catch {
        consecutiveFailures += 1
        const next: ConnState = consecutiveFailures >= DOWN_FAILS ? 'down' : 'slow'
        setConnState(next)
        setHealthy(false)
        connectionBus.emit({ state: next, timestamp: Date.now() })
      }
    }

    void check()
    const id = setInterval(() => void check(), 5_000)
    return () => clearInterval(id)
  }, [project])

  // ADR-058 #2 — track SSE connection state. EventSource auto-reconnects
  // per spec; we surface the state transitions. ADR-057 #5 — scope the
  // stream to the active project so a daemon with no default-project
  // registry entry still serves us events for the project we're viewing.
  useEffect(() => {
    if (!project) return
    const sse = new EventSource(
      authedEventSourceUrl(`/api/events?project=${encodeURIComponent(project)}`),
    )
    setSseState('reconnecting')

    let errorStreak = 0
    const MAX_ERRORS = 5

    sse.onopen = () => {
      errorStreak = 0
      setSseState('connected')
    }
    sse.onerror = () => {
      errorStreak += 1
      if (errorStreak >= MAX_ERRORS) {
        // Permanent failure (e.g. project not found) — stop reconnecting.
        sse.close()
        setSseState('disconnected')
        return
      }
      // EventSource toggles readyState; readyState 0 = CONNECTING (reconnect),
      // 2 = CLOSED.
      setSseState(sse.readyState === EventSource.CLOSED ? 'disconnected' : 'reconnecting')
    }

    function record(type: string): (e: MessageEvent) => void {
      return () => {
        sseEventBus.emit({ type, timestamp: Date.now() })
      }
    }
    sse.addEventListener('node-added', record('node-added'))
    sse.addEventListener('edge-added', record('edge-added'))
    sse.addEventListener('node-removed', record('node-removed'))
    sse.addEventListener('edge-removed', record('edge-removed'))

    return () => sse.close()
  }, [project])

  const nodeCount = graphData?.nodes.length ?? '—'
  const edgeCount = graphData?.edges.length ?? '—'

  // ADR-058 #1 — `data-connection-state` is a stable attribute the contract
  // test asserts. The colour classes follow.
  const connColor: Record<ConnState, string> = {
    ok: 'var(--prov-observed)',
    slow: 'var(--tone-warn)',
    down: 'var(--tone-bad)',
  }
  const sseColor: Record<SseState, string> = {
    connected: 'var(--prov-observed)',
    reconnecting: 'var(--tone-warn)',
    disconnected: 'var(--tone-bad)',
  }

  // Suppress unused-var warnings for buses imported above so we keep the
  // module-side effect (event subscriptions in DebugPanel are wired).
  void connectionBus
  void sseEventBus
  type _typecheck = ConnectionEvent | SseEvent
  void (null as unknown as _typecheck)

  return (
    <footer className="status">
      <div
        className="st-item"
        data-connection-state={connState}
        title={`daemon @ ${CORE_URL_PUBLIC} — ${connState}`}
      >
        <span className="dot" style={{ background: connColor[connState] }} />
        <span className="k">neat</span>
        <span className="v">{project ?? '—'}</span>
      </div>
      <div className="st-item" data-sse-state={sseState} title={`live updates: ${sseState}`}>
        <span className="dot" style={{ background: sseColor[sseState] }} />
        <span className="k">sse</span>
        <span className="v">{sseState}</span>
      </div>
      <EnvironmentIndicator />
      <PublicReadIndicator />
      <SignOutButton />
      {/* #464 — this is the whole-graph total from the API (every node type,
          every edge type), not the file-scoped subset the canvas header draws.
          Label it "graph total" so the two counters read as different measures
          when a visitor sees them side by side. */}
      <div className="st-item" title="Whole-graph totals from the daemon — every node and edge type, not just what the canvas draws">
        <span className="k">graph total</span>
        <span className="v" id="st-nodes">{nodeCount}</span>
        <span className="k">nodes /</span>
        <span className="v" id="st-edges">{edgeCount}</span>
        <span className="k">edges</span>
      </div>
      {healthy === false && (
        <div className="st-item">
          <span className="k" style={{ color: 'var(--tone-bad)' }}>core offline</span>
        </div>
      )}

      <div className="st-spacer" />

      <div className="scrub">
        <span className="k">t</span>
        <div className="bar">
          <div className="fill" />
          <div className="head" />
        </div>
        <span className="now">now ⌐ {now}</span>
      </div>
    </footer>
  )
}
