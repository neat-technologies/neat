// Who keeps asking whether an app is up: load balancers, orchestrators and uptime monitors, by the user agent they
// send. Such a request is not use (production-comparison.md section 1, ADR-349). The preload takes the user agent off
// a span and leaves `neat.check`, so the daemon can still tell; a span from another SDK keeps its user agent.

/** Set on a server span whose request was a check. Says nothing else about the caller. */
export const CHECK_ATTRIBUTE = 'neat.check'

export const USER_AGENT_KEYS = ['user_agent.original', 'http.user_agent'] as const

const CHECKERS =
  /health.?(?:check|probe)|^neat[-/]|kube-probe|googlehc|alwayson|load balancer agent|cloudflare-traffic-manager|uptime|pingdom|statuscake|checkly|datadogsynthetics|newrelicpinger|site24x7|updown\.io|hetrixtools/i

export function isCheckAgent(userAgent: unknown): boolean {
  // Node's http instrumentation reports a string; a header sent twice arrives as a list.
  const ua = Array.isArray(userAgent) ? userAgent[0] : userAgent
  return typeof ua === 'string' && CHECKERS.test(ua)
}

/** Whether a server span's request was a check: marked by the preload, or by the user agent it still carries. */
export function isCheckRequest(attrs: Record<string, unknown>): boolean {
  return attrs[CHECK_ATTRIBUTE] === true || USER_AGENT_KEYS.some((k) => isCheckAgent(attrs[k]))
}
