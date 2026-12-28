import type { GateConditionProvider } from '../gate-providers.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { compareRoutes } from './routes-compare.js'
import { decideRoutes } from './routes-decide.js'
import { explainRoutes } from './routes-explain.js'
import { planRoutes } from './routes-plan.js'
import { runRoutes } from './routes-run.js'

export { fillPathTemplate, routeCalls, routePlan, routesApplicable, SAFE_METHODS } from './routes-plan.js'
export type { ErroredRoute, LockedRoute, RouteCall, SandboxRoutesEvidence, SkippedRoute, UncertainRoute, UncountedRoute } from './routes-plan.js'

// The gate's `routes` condition (#1777): boot the head checkout's app in the sandbox and call
// every route NEAT extracted from it. A route that answers 5xx, or does not answer, is an
// error. A 4xx is an answer: most routes called with no credentials and a made-up id say
// 401 or 404, and that is the app working.
//
// An erroring route only fails the condition when it is a regression. When head has errors,
// the base checkout is booted the same way and asked the same calls. A route that errors on
// both was already broken and is counted, not failed. If base cannot be booted there is
// nothing to compare against, and the condition is unknown. Before a route that answered on
// base fails the condition, a fresh start of head's app is asked the same calls base was. Only
// a route that errors again fails it; otherwise it is unknown, never a pass (sandbox-qa.md
// section 5, Flakes; neat#2510).
//
// Only safe methods are called unless the caller opts in to more, and only ever against the
// app inside the sandbox. There is no URL to configure, so there is no live system to hit.

export interface SandboxRoutesOptions {
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  // Upper-case HTTP methods to call. Defaults to GET and HEAD.
  methods?: readonly string[]
  // Destructive-GET words added to core's list (a suite's `flows.deny`, recon-suite.md).
  denyWords?: readonly string[]
  // When the run's time is up (epoch ms, NEAT_GATE_DEADLINE): head is started again only when it fits.
  deadline?: number
}

/**
 * The check in four steps, each its own file: run both apps, compare their answers, decide the status
 * and its reason from the comparison alone, and explain it in the detail, the note and the evidence.
 */
export function sandboxRoutesProvider(options: SandboxRoutesOptions = {}): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  return {
    name: 'routes',
    required: true,
    section: 'sandbox',
    async run(ctx) {
      const plan = await planRoutes(ctx, options)
      const ran = plan.calls.length === 0 ? null : await runRoutes(ctx, plan, { exec, limits, installScripts: options.installScripts, deadline: options.deadline })
      const compared = compareRoutes(plan, ran)
      return explainRoutes(plan, compared, decideRoutes(plan, compared), ran?.notes ?? [])
    },
  }
}
