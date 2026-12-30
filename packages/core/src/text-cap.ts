// The size cap on one text field (otel-ingest.md, §Ingest caps the size of a text field
// and the exception events on a span), and how a text over it is cut. The cutters take
// text that has been through redactSecretValues whole, never the text as sent: what they
// keep is then a piece of what the scrub leaves of the full text, so a cut can't keep
// part of a secret, whatever its shape.

/** The most characters one text field keeps, its note included. */
export const MAX_FIELD_CHARS = 65_536
const NOTE_ROOM = 96

/** Attributes ingest names, addresses, places or classifies something by. They are never cut. */
export const IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'service.name', 'k8s.namespace.name', 'deployment.environment.name', 'deployment.environment', 'namespace', 'component',
  'session.id', 'next.span_name', 'next.span_type',
  'http.route', 'http.target', 'http.url', 'url.full', 'url.path', 'http.method', 'http.request.method',
  'http.request.header.upgrade', 'http.status_code', 'http.response.status_code',
  'server.address', 'server.port', 'net.host.name', 'net.peer.name', 'net.peer.port', 'net.transport', 'network.transport',
  'peer.service', 'peer.hostname',
  'db.system', 'db.system.name', 'db.name', 'db.namespace', 'db.sql.table', 'db.collection.name', 'db.mongodb.collection',
  'messaging.system', 'messaging.destination', 'messaging.destination.name', 'messaging.socket.io.event_name',
  'rpc.system', 'rpc.system.name', 'rpc.service', 'rpc.method', 'rpc.grpc.status_code', 'rpc.status_code',
  'graphql.operation.name', 'graphql.operation.type',
  'code.file.path', 'code.filepath', 'code.function.name', 'code.function', 'code.line.number', 'code.lineno',
  'exception.type', 'error.type',
  'feature_flag.key', 'feature_flag.variant', 'feature_flag.result.variant', 'feature_flag.provider.name',
  'feature_flag.provider_name', 'feature_flag.result.reason', 'feature_flag.evaluation.reason',
])

export function cutNote(leftOut: number, total: number): string {
  return `[cut by NEAT: ${leftOut} of ${total} characters left out]`
}

export interface Capped {
  text: string
  /** Set when the text was cut: what it says about that. */
  note?: string
  /** How many characters of the scrubbed text were left out. */
  leftOut: number
}

export const isOver = (v: unknown): v is string => typeof v === 'string' && v.length > MAX_FIELD_CHARS

const isSpace = (c: string | undefined): boolean => c !== undefined && /\s/.test(c)

/** How many characters at the start of a text its scrub leaves as they are. */
export function unchangedStart(text: string, scrubbed: string): number {
  if (text === scrubbed) return text.length
  let same = 0
  while (same < text.length && text[same] === scrubbed[same]) same++
  return same
}

/** The start of a scrubbed text, to a whole word, and the note. */
export function capText(scrubbed: string, limit = MAX_FIELD_CHARS): Capped {
  if (scrubbed.length <= limit) return { text: scrubbed, leftOut: 0 }
  const start = startOf(scrubbed, limit - NOTE_ROOM, false)
  const leftOut = scrubbed.length - start.length
  const note = cutNote(leftOut, scrubbed.length)
  return { text: start ? `${start} ${note}` : note, note, leftOut }
}

/** The start and the end of a scrubbed stack trace, since the useful frame can be at either, with the note between. */
export function capStack(scrubbed: string, limit = MAX_FIELD_CHARS): Capped {
  if (scrubbed.length <= limit) return { text: scrubbed, leftOut: 0 }
  const half = Math.floor((limit - NOTE_ROOM) / 2)
  const start = startOf(scrubbed, half, true)
  const end = endOf(scrubbed, half)
  const leftOut = scrubbed.length - start.length - end.length
  const note = cutNote(leftOut, scrubbed.length)
  return { text: [start, note, end].filter(Boolean).join('\n'), note, leftOut }
}

function startOf(text: string, limit: number, wholeLines: boolean): string {
  let end = limit
  while (end > 0 && !isSpace(text[end])) end--
  if (wholeLines) {
    const line = text.lastIndexOf('\n', limit)
    if (line > 0) end = line
  }
  return text.slice(0, end).trimEnd()
}

const FRAME_LINE = /^[ \t]*(?:at\s|File "|\S+\.\w+:\d+)/

/** The end of a stack trace, at most `limit` characters, from its first frame line. */
function endOf(text: string, limit: number): string {
  let line = text.indexOf('\n', text.length - limit - 1) + 1
  while (line > 0) {
    const next = text.indexOf('\n', line)
    if (FRAME_LINE.test(text.slice(line, next === -1 ? undefined : next))) return text.slice(line)
    line = next + 1
  }
  return ''
}
