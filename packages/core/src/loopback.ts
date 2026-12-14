// Whether a host names this machine. One definition for every caller: the
// bind check that lets a daemon run without a token on loopback only (auth.ts,
// ADR-073 §3), the ingest rule that a loopback peer is this host talking to
// itself rather than another service (ingest/span.ts, #590, #577), and the MCP
// footer's note that a local daemon moved off the default ports (#1975).
// Null-safe and case-insensitive. Covers the names and addresses a loopback
// host goes by: localhost, ip6-localhost, ::1 (bare or bracketed as in a URL),
// the IPv4-mapped ::ffff:127.0.0.1, and all of 127.0.0.0/8.
export function isLoopbackHost(host: string | undefined | null): boolean {
  if (!host) return false
  const h = host.toLowerCase()
  return (
    h === 'localhost' ||
    h === 'ip6-localhost' ||
    h === '::1' ||
    h === '[::1]' ||
    h === '::ffff:127.0.0.1' ||
    /^127(?:\.\d{1,3}){3}$/.test(h)
  )
}
