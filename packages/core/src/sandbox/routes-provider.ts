import { NodeType, type RouteNode } from '@neat.is/types'
import type { GateConditionProvider, GateProviderResult } from '../gate-providers.js'
import type { NeatGraph } from '../graph.js'
import { withSandboxedApp, type AppRequest, type BootFailure } from './app.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'

// The gate's `routes` condition (#1777): boot the head checkout's app in the sandbox and call
// every route NEAT extracted from it. A route that answers 5xx, or does not answer, fails the
// condition. A 4xx is an answer: most routes called with no credentials and a made-up id say
// 401 or 404, and that is the app working.
//
// Only safe methods are called unless the caller opts in to more, and only ever against the
// app inside the sandbox. There is no URL to configure, so there is no live system to hit.

export const SAFE_METHODS = ['GET', 'HEAD'] as const

export interface SandboxRoutesOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  // Upper-case HTTP methods to call. Defaults to GET and HEAD.
  methods?: readonly string[]
}

export interface RouteCall extends AppRequest {
  pathTemplate: string
}

export interface SandboxRoutesEvidence {
  outcome: 'passed' | 'failed' | 'no-routes' | 'calls-failed' | BootFailure
  called: number
  // The routes that errored, by template. Capped, so one broken app cannot fill a verdict.
  errored: Array<{ method: string; pathTemplate: string; status: number | null }>
  bootMs: number | null
}

const ERRORED_CAP = 50

// Stand-in values for path parameters, across the template styles the extractors emit:
// `:id`, `{id}`, `[id]`, `<int:id>` and `*`.
export function fillPathTemplate(template: string): string {
  const filled = template
    .replace(/\[\.\.\.[^\]]+\]|\*+/g, 'x')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*\??|\{[^}]+\}|\[[^\]]+\]|<[^>]+>/g, '1')
  return filled.startsWith('/') ? filled : `/${filled}`
}

/** The calls to make for a graph: one per distinct method and path, for the allowed methods. */
export function routeCalls(graph: NeatGraph, methods: readonly string[] = SAFE_METHODS): RouteCall[] {
  const allowed = new Set(methods.map((m) => m.toUpperCase()))
  const seen = new Set<string>()
  const calls: RouteCall[] = []
  graph.forEachNode((_id, attrs) => {
    if (attrs.type !== NodeType.RouteNode) return
    const route = attrs as RouteNode
    const method = route.method.toUpperCase()
    if (!allowed.has(method)) return
    const path = fillPathTemplate(route.pathTemplate)
    const key = `${method} ${path}`
    if (seen.has(key)) return
    seen.add(key)
    calls.push({ method, path, pathTemplate: route.pathTemplate })
  })
  return calls.sort((a, b) => (a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)))
}

export function sandboxRoutesProvider(options: SandboxRoutesOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const result = (
    status: GateProviderResult['status'],
    detail: string,
    evidence: SandboxRoutesEvidence,
  ): GateProviderResult => ({ name: 'routes', status, detail, evidence })

  return {
    name: 'routes',
    required: true,
    section: 'sandbox',
    async run(ctx) {
      const calls = routeCalls(ctx.headGraph, options.methods)
      const none = { called: 0, errored: [], bootMs: null }
      if (calls.length === 0) {
        return result('unknown', 'no routes were extracted, so there was nothing to call', { ...none, outcome: 'no-routes' })
      }
      const ran = await withSandboxedApp(
        ctx.headDir,
        { exec, limits, installScripts: options.installScripts },
        async (app) => ({ statuses: await app.call(calls), bootMs: app.bootMs }),
      )
      if (!ran.ok) {
        return result('unknown', `the app could not be booted in the sandbox: ${ran.detail}`, { ...none, outcome: ran.failure })
      }
      const { statuses, bootMs } = ran.value
      if (statuses === null) {
        return result('unknown', 'the app booted, but the route calls could not be made', {
          ...none,
          bootMs,
          outcome: 'calls-failed',
        })
      }
      const errored = calls
        .map((call, i) => ({ method: call.method, pathTemplate: call.pathTemplate, status: statuses[i] ?? null }))
        .filter((call) => call.status === null || call.status >= 500)
      const evidence = { called: calls.length, errored: errored.slice(0, ERRORED_CAP), bootMs }
      if (errored.length === 0) {
        const noun = calls.length === 1 ? 'route' : 'routes'
        return result('pass', `called ${calls.length} ${noun} in the sandbox, none errored`, { ...evidence, outcome: 'passed' })
      }
      return result('fail', `${errored.length} of ${calls.length} routes errored in the sandbox (5xx or no answer)`, {
        ...evidence,
        outcome: 'failed',
      })
    },
  }
}
