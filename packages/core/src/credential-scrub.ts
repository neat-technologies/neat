import type { ErrorEvent } from '@neat.is/types'
import { capStack, capText, IDENTITY_KEYS, isOver } from './text-cap.js'

// The credential scrub for incident records (#1182, #1184, #1187). One
// definition, applied where a record is written (appendRuntimeIncident, which
// every runtime incident goes through: OTel spans and connector incidents
// alike) and again where one is read, so neither a new producer nor a record
// written before the scrub existed can put a credential header into
// errors.ndjson or in front of an agent. The same value redaction covers the
// free text on graph edges, evidence snippets and last-error messages (#1759).

// Header attributes that carry credentials. Some auto-instrumentation copies
// request/response headers into span attributes wholesale — a `...req.headers`
// spread — which would otherwise persist a caller's session cookie or bearer
// token into the incident record at rest. NEAT's own instrumentation never
// emits these; the exposure rides in from a target's over-broad SDK, and NEAT
// is the store, so it drops them here (#1182).
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-amz-security-token',
  'x-csrf-token',
])

// The header name an attribute key carries — the segment after `.header.` for the
// OTel `http.request.header.<name>` / `http.response.header.<name>` forms, or the
// bare key itself for an SDK that names the header without a prefix.
function attrHeaderName(key: string): string {
  const lower = key.toLowerCase()
  const marker = '.header.'
  const at = lower.lastIndexOf(marker)
  return at >= 0 ? lower.slice(at + marker.length) : lower
}

// Attributes that name the person or the session behind a request, by OTel semantic
// convention: `session.*` ids, `enduser.*` ids, and `user.*` identity. An app's SDK may set
// them on every span, and the OTel demo's frontend copies `session.id` and `enduser.id` from
// baggage onto each one, so a failing span would carry them into the incident record. A
// debugging session never needs them, and NEAT is the store, so they are dropped like
// credential headers. Matched on the exact key, case-insensitively.
const USER_IDENTITY_ATTRIBUTES = new Set([
  'session.id',
  'session.previous_id',
  'enduser.id',
  'enduser.pseudo.id',
  'user.id',
  'user.email',
  'user.name',
  'user.full_name',
  'user.hash',
])

function isSensitiveAttrKey(key: string): boolean {
  return SENSITIVE_HEADER_NAMES.has(attrHeaderName(key)) || USER_IDENTITY_ATTRIBUTES.has(key.toLowerCase())
}

// Span attributes pass through so consumers can read source attribution
// (`code.filepath`, `code.lineno`, `code.function`) and other SDK-emitted
// context without ingest enumerating every key it cares about, with two
// exceptions: credential-bearing header attributes and user-identity attributes
// are dropped (see above), so a span that arrived carrying a cookie, a bearer
// token or a session id doesn't persist it.
// Coerce the survivors to a JSON-safe shape — bigint values from the parsed
// span (long ids, high-cardinality counters) become strings so the record can
// be serialised to the ErrorEvent shape and round-tripped through
// ErrorEventSchema. All other types pass through unchanged.
export function sanitizeAttributes(
  attrs: Record<string, unknown>,
): Record<string, string | number | boolean | null | string[] | number[] | boolean[]> {
  const out: Record<string, string | number | boolean | null | string[] | number[] | boolean[]> = {}
  for (const [k, v] of Object.entries(attrs)) {
    if (isSensitiveAttrKey(k)) continue
    if (typeof v === 'bigint') out[k] = v.toString()
    else out[k] = v as string | number | boolean | null | string[] | number[] | boolean[]
  }
  return out
}

// Credentials that ride inside a value rather than under a header name: a
// signed URL in a log line, a bearer token echoed into an exception message, a
// `NPM_TOKEN=...` line in an EAS build log. Each pattern keeps the name or the
// scheme and replaces only the secret, so the record still says what failed.
// Every pattern is idempotent (a redacted value never matches again), which
// the at-rest rewrite (ledger-scrub.ts) relies on to tell a clean ledger from
// one that needs rewriting.
export const REDACTED = '[REDACTED]'

// A credential name in any case and style: password, dbPassword, DB_PASSWORD,
// apiKey, api_key, SECRET_KEY, secretAccessKey, authToken. The name must end in
// the credential word (with an optional `key` after `secret`), so `tokenizer`
// or `password_reset_url` is not a credential name.
const CRED_NAME =
  '[A-Za-z0-9_$]*?(?:passwords?|passwd|pwd|(?:pg_|(?:db|database|postgres|mysql|redis|user|admin|root|smtp|mail|ftp|ssh)_?)pass|secret(?:_?key)?|token|api_?key|access_?key|client_?secret|private_?key|auth_?token|credentials?)'

// A non-empty quoted literal whose opening quote is capture group `n`, so the
// replacement can reuse it. Already redacted values and template interpolations
// are skipped, which keeps every pattern that uses it idempotent.
const quotedLiteral = (n: number): string =>
  `(["'\`])(?!\\[REDACTED\\]\\${n})(?!\\$\\{)(?:(?!\\${n})[^\\\\\\n]|\\\\.)+\\${n}`

// A rule is a pattern with its replacement, or a function that reads the text in a
// single pass. credential-scrub-equivalence.test.ts holds each function to the
// pattern that states its rule.
type ValueRule = readonly [RegExp, string] | ((text: string) => string)

/** The JWT rule: header.payload.signature, each part a run of base64url characters. */
function redactJwts(text: string): string {
  const header = /[A-Za-z0-9_-]+/g
  const rest = /\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/y
  const start = /\beyJ/g
  let out = ''
  let last = 0
  for (let run = header.exec(text); run; run = header.exec(text)) {
    const end = run.index + run[0].length
    if (text[end] !== '.') continue
    rest.lastIndex = end
    if (!rest.test(text)) continue
    start.lastIndex = run.index
    const at = start.exec(text)?.index
    if (at === undefined || end - at < 'eyJ'.length + 8) continue
    out += text.slice(last, at) + REDACTED
    last = rest.lastIndex
    header.lastIndex = last
  }
  return last === 0 ? text : out + text.slice(last)
}

const PROVIDER_PREFIX = /\b(?:gh[pousr]_|github_pat_|glpat-|xox[a-eprs]-|(?:sk|rk)_(?:live|test)_|sk-|AIza|npm_|AKIA|ASIA|hf_|api_org_|SG\.|do[opr]_v1_|shp(?:at|ca|pa|ss)_|ya29\.|GOCSPX-|xapp-)/g
const PROVIDER_TOKEN =
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}|glpat-[A-Za-z0-9_-]{20,}|xox[a-eprs]-[A-Za-z0-9-]{10,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:hf_|api_org_)[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,}|do[opr]_v1_[a-f0-9]{64}|shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}|(?:ya29\.|GOCSPX-)[A-Za-z0-9_-]{20,}|xapp-[0-9]-[A-Z0-9]+-[0-9]+-[a-f0-9]{32,})\b/y

/** Provider tokens with a fixed, recognisable prefix. */
function redactProviderTokens(text: string): string {
  const prefix = new RegExp(PROVIDER_PREFIX)
  const token = new RegExp(PROVIDER_TOKEN)
  const notDigitless = /[^A-Za-z_-]/g
  let out = ''
  let last = 0
  // An `sk-` token must hold a digit. Up to here the run is known to have none.
  let digitlessUntil = 0
  for (let m = prefix.exec(text); m; m = prefix.exec(text)) {
    const at = m.index
    prefix.lastIndex = at + 1
    if (m[0] === 'sk-') {
      if (at < digitlessUntil) continue
      notDigitless.lastIndex = at
      const next = notDigitless.exec(text)
      if (!next || !/[0-9]/.test(next[0])) {
        digitlessUntil = next?.index ?? text.length
        continue
      }
    }
    token.lastIndex = at
    if (!token.test(text)) continue
    out += text.slice(last, at) + REDACTED
    last = token.lastIndex
    prefix.lastIndex = last
  }
  return last === 0 ? text : out + text.slice(last)
}

const VALUE_RULES: readonly ValueRule[] = [
  // PEM private key blocks, through the END line or the end of a truncated log.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, REDACTED],
  redactJwts,
  redactProviderTokens,
  // A Slack webhook's address is its credential: the host and the kind of hook stay.
  [/(\bhooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9+\/_-]{20,}/g, `$1${REDACTED}`],
  // The password in a URL's userinfo: scheme://user:secret@host. The scheme is read
  // back from the `://`.
  [/:\/\/(?<=\b[a-z][a-z0-9+.-]*:\/\/)([^\s:@/?#"'<>]+:)[^\s@/?#"'<>]+@/gi, `://$1${REDACTED}@`],
  // Query parameters that carry a credential: ?token=, &access_token=, presigned
  // S3/GCS signatures. `key` covers Google's `?key=` API keys.
  [
    /([?&](?:access_token|refresh_token|id_token|token|api_key|apikey|api-key|key|secret|client_secret|password|passwd|pwd|auth|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential)=)[^&#\s"'<>]+/gi,
    `$1${REDACTED}`,
  ],
  // `Bearer <token>` / `Basic <base64>`. The value must contain a digit, so
  // prose like "Basic authentication failed" is left alone.
  [/\b(Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]*[0-9])[A-Za-z0-9._~+/-]{8,}=*/g, `$1 ${REDACTED}`],
  // JSON-shaped credential fields: "password": "...".
  [
    /("(?:password|passwd|secret|token|access_token|refresh_token|id_token|api_key|apiKey|client_secret|clientSecret|private_key|privateKey)"\s*:\s*")(?:[^"\\]|\\.)*"/gi,
    `$1${REDACTED}"`,
  ],
  // npm config credentials, as npm prints them in an install error or a config
  // dump: //registry.npmjs.org/:_authToken=..., _auth=..., _password=...
  [/\b(_(?:authToken|auth|password)\s*=\s*)[^\s"']+/g, `$1${REDACTED}`],
  // Env-style assignments of upper-case credential names, as a build log prints
  // them: NPM_TOKEN=..., AWS_SECRET_ACCESS_KEY=... A value that goes on into a
  // call, an index or a member (`API_TOKEN = os.environ.get("API_TOKEN", "...")`,
  // `SECRET_KEY = os.environ["SECRET_KEY"]`) is an expression, not the secret, so
  // it is left for the patterns below that read the literal inside it. The
  // lookahead finds the credential word; the name is then the whole run.
  [
    /\b(?=[A-Z0-9_]*?(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?))([A-Z0-9_]+)(\s*=\s*)(["']?)[^\s"'([{]+\3(?![\w$.([{"'])/g,
    `$1$2$3${REDACTED}$3`,
  ],
  // A credential name given a quoted literal in source, as an evidence snippet
  // carries it: an object key (`password: "..."`, `"apiKey": '...'`) or an
  // assignment (`const apiKey = "..."`, Python `api_key = "..."`), in any case.
  // Only a literal is replaced: `password: string` and `token: req.headers.x`
  // carry no value, and `==`, `===` and `=>` never match.
  [
    new RegExp(`(?<![A-Za-z0-9_$])(["']?)(${CRED_NAME})\\1(\\s*[:=]\\s*)${quotedLiteral(4)}`, 'gi'),
    `$1$2$1$3$4${REDACTED}$4`,
  ],
  // A literal fallback after an env read of a credential name:
  // `process.env.DB_PASSWORD || "..."`, `process.env["API_KEY"] ?? '...'`.
  [
    new RegExp(
      `(process\\.env(?:\\.${CRED_NAME}|\\[\\s*["'\`]${CRED_NAME}["'\`]\\s*\\])\\s*(?:\\|\\||\\?\\?)\\s*)${quotedLiteral(2)}`,
      'gi',
    ),
    `$1$2${REDACTED}$2`,
  ],
  // The Python form: `os.environ.get("SECRET", "...")`, `os.getenv('API_KEY', '...')`.
  [
    new RegExp(`(os\\.(?:environ\\.get|getenv)\\(\\s*(["'])${CRED_NAME}\\2\\s*,\\s*)${quotedLiteral(3)}`, 'gi'),
    `$1$3${REDACTED}$3`,
  ],
  // An unquoted `password=value` with nothing around the `=`, as a log line or a
  // connection-option string prints it, in any case. Spaced code assignments are
  // left to the literal pattern above.
  [new RegExp(`(?<![A-Za-z0-9_$])(${CRED_NAME}=)(?!\\[REDACTED\\])[^\\s"'\`&,;)\\]}]+`, 'gi'), `$1${REDACTED}`],
  // A password named in error prose: "... with password hunter2". Words that
  // describe the method ("with password authentication") are left alone.
  [
    /\b((?:with|using)\s+(?:the\s+)?password\s+)(["']?)(?!\[REDACTED\])(?!(?:authentication|auth|reset|login|hash|hashing|protection|policy|prompt|change|grant|flow|based|only|enabled|disabled|and|or|for|from|to|in|on|of)\b)[^\s"']+\2/gi,
    `$1$2${REDACTED}$2`,
  ],
]

/** A string with any credential-shaped value inside it replaced by `[REDACTED]`. */
export function redactSecretValues(text: string): string {
  let out = text
  for (const rule of VALUE_RULES) out = typeof rule === 'function' ? rule(out) : out.replace(rule[0], rule[1])
  return out
}

// Home-directory path prefixes rewritten to `~`, so a stored string that embeds an
// absolute home path does not carry the machine's username. Covers the Unix
// `/Users/<user>` and `/home/<user>` forms, the `/root` home, and the Windows
// `<drive>:\Users\<user>` form. Only the user-identifying prefix is replaced; the
// path tail (if any) is kept, so `/Users/alice/app.ts` becomes `~/app.ts`. Used on
// free text a session carries (a title), where a plain path is not a credential the
// value scrub would catch (#1182, ADR-287).
//
// Each prefix is anchored on both sides so the rewrite is precise:
//   - Left: a negative lookbehind for a path/word character, so a home segment
//     that is really part of a longer path (`/var/Users/shared`, `/mnt/home/x`)
//     is left alone rather than corrupted into `/var~/shared`. A prefix is matched
//     only at the start of the string or after a boundary (whitespace, a quote,
//     `=`, `:`, a bracket, ...). `~` is in the lookbehind set, which is what makes
//     the rewrite idempotent: a `~/root` the first pass produced is not re-matched.
//   - Right: the user segment stops at a path separator, whitespace, a quote, or a
//     prose delimiter (`)`, `]`, `}`, `,`, `;`), so a bare `/Users/alice` with no
//     trailing slash is caught, and `/root` matches the home but not `/rootfs`.
// Matching is case-insensitive so `/users/...` and `C:\USERS\...` are caught too.
//
// Known limit (noted in agent-sessions.md §5): a home segment nested inside a
// longer path whose earlier segment is also `Users`/`home`, such as a backup tree
// like `/Users/me/old/Users/bob`, relativizes only the outer prefix; the inner one
// is not a real home path and is left as written.
const USER_SEGMENT = String.raw`[^\s\/\\"'` + '`' + String.raw`)\]},;]+`
const PATH_BOUNDARY = String.raw`[\s\/\\"'` + '`' + String.raw`)\]},;]`
const NOT_AFTER_PATH_CHAR = String.raw`(?<![A-Za-z0-9._~-])`
// A home prefix whose slash comes right after a URL's `<scheme>://<authority>`,
// where the path begins.
const urlHome = (home: string): string => String.raw`\/(?=${home})(?<=[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s\/]*\/)${home}`
// A user segment inside a percent-encoded path: stops at the next escape, a
// query or fragment delimiter, or whitespace.
const ENCODED_SEGMENT = String.raw`[^%\s&#\/\\?"']+`
const HOME_PATH_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // A Windows home written with forward slashes, as a file URL spells it
  // (`file:///C:/Users/alice/x`), with the colon plain or percent-encoded. First,
  // so the Unix form below doesn't take the `/Users/<user>` after the drive letter.
  [new RegExp(`${NOT_AFTER_PATH_CHAR}[A-Za-z](?::|%3A)\\/Users\\/${USER_SEGMENT}`, 'gi'), '~'],
  // Unix: /Users/<user> or /home/<user>, bare or with a tail.
  [new RegExp(`${NOT_AFTER_PATH_CHAR}\\/(?:Users|home)\\/${USER_SEGMENT}`, 'gi'), '~'],
  // Unix root home: /root, bare or with a tail (but not /rootfs).
  [new RegExp(`${NOT_AFTER_PATH_CHAR}\\/root(?=${PATH_BOUNDARY}|$)`, 'gi'), '~'],
  // Windows: <drive>:\Users\<user>, bare or with a tail.
  [new RegExp(`${NOT_AFTER_PATH_CHAR}[A-Za-z]:\\\\Users\\\\${USER_SEGMENT}`, 'gi'), '~'],
  // Home paths inside URLs. A URL puts the path right after its authority, so the
  // left anchor above (no path character before the slash) misses
  // `vscode://file/Users/alice/x`; these match a home prefix that directly follows
  // `<scheme>://<authority>`. `file:///Users/alice` is already caught above.
  [new RegExp(urlHome(`(?:Users|home)\\/${USER_SEGMENT}`), 'gi'), '~'],
  [new RegExp(urlHome(`root(?=${PATH_BOUNDARY}|$)`), 'gi'), '~'],
  // A home path percent-encoded into a query or fragment
  // (`?path=%2FUsers%2Falice%2Fapp.ts`, `C%3A%5CUsers%5Calice`).
  [new RegExp(`%2F(?:Users|home)%2F${ENCODED_SEGMENT}`, 'gi'), '~'],
  [new RegExp(`%2Froot(?=%2F|[\\s&#"']|$)`, 'gi'), '~'],
  [new RegExp(`[A-Za-z]%3A(?:%5C|%2F)Users(?:%5C|%2F)${ENCODED_SEGMENT}`, 'gi'), '~'],
]

/** A string with any absolute home-directory path prefix inside it rewritten to `~`. */
export function relativizeHomePaths(text: string): string {
  let out = text
  for (const [pattern, replacement] of HOME_PATH_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

// An email address names a person, so free text a session carries (a branch
// named after its author, a title quoting a commit trailer) has it replaced
// before it is stored (ADR-287). Kept apart from redactSecretValues on purpose:
// an email is not a credential, and the ledgers and edge snippets that value
// scrub serves keep their text as it is. Idempotent: the placeholder holds no `@`.
const EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/

/** A string with every email address in it replaced by `[email]`. */
export function redactEmails(text: string): string {
  // Read out from each `@`: the local part is the run before it.
  const domain = /@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/y
  let out = ''
  let last = 0
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', Math.max(at + 1, last))) {
    let start = at
    while (start > last && EMAIL_LOCAL_CHAR.test(text[start - 1]!)) start--
    if (start === at) continue
    domain.lastIndex = at
    if (!domain.test(text)) continue
    out += `${text.slice(last, start)}[email]`
    last = domain.lastIndex
  }
  return last === 0 ? text : out + text.slice(last)
}

// How far past a clip point the scrub still reads. A credential that starts
// inside the kept text but ends after the cut must still be seen whole, or the
// clip would keep its first characters unredacted (a URL cut before its `@`).
// Bounded so a 200 KB minified line costs a 1 KB scan, not a full one.
const CLIP_LOOKAHEAD = 1024

/**
 * Redact credential-shaped values, then keep at most `max` characters. The scrub
 * runs before the clip (on a bounded window past it), so a secret straddling the
 * cut is redacted rather than half kept. `cut` is how many characters were
 * dropped, counted after redaction; 0 when the text fit.
 */
export function redactAndClip(text: string, max: number): { text: string; cut: number } {
  const window = text.length > max + CLIP_LOOKAHEAD ? text.slice(0, max + CLIP_LOOKAHEAD) : text
  const red = redactSecretValues(window)
  const total = red.length + (text.length - window.length)
  if (total > max) return { text: red.slice(0, max), cut: total - max }
  // Redaction shrank the window enough that the whole text fits: scrub it all.
  return { text: window === text ? red : redactSecretValues(text), cut: 0 }
}

type AttrValue = ReturnType<typeof sanitizeAttributes>[string]

function redactAttrValue(v: AttrValue, cap: typeof capText): AttrValue {
  if (typeof v === 'string') return cap(redactSecretValues(v)).text
  if (Array.isArray(v) && v.some((x) => typeof x === 'string')) {
    return (v as unknown[]).map((x) => (typeof x === 'string' ? cap(redactSecretValues(x)).text : x)) as AttrValue
  }
  return v
}

/**
 * An incident record with its credential-bearing attributes dropped, any
 * credential-shaped value in its message, detail, stack trace, or remaining attributes
 * redacted, and each of those texts held to the size cap (text-cap.ts), which a record
 * written before the cap can be over. An identity over it is dropped rather than cut.
 * Returns the record itself when there is nothing to change, so a clean record costs
 * no copy.
 */
export function scrubIncidentEvent<T extends ErrorEvent>(ev: T): T {
  let changed = false
  const out: T = { ...ev }

  if (ev.attributes) {
    const kept = sanitizeAttributes(ev.attributes)
    if (Object.keys(kept).length !== Object.keys(ev.attributes).length) changed = true
    for (const [k, v] of Object.entries(kept)) {
      if (IDENTITY_KEYS.has(k) && (Array.isArray(v) ? (v as unknown[]).some(isOver) : isOver(v))) {
        delete kept[k]
        changed = true
        continue
      }
      const red = redactAttrValue(v, k === 'exception.stacktrace' ? capStack : capText)
      if (red !== v && JSON.stringify(red) !== JSON.stringify(v)) {
        kept[k] = red
        changed = true
      }
    }
    if (Object.keys(kept).length > 0) out.attributes = kept
    else delete out.attributes
  }

  const texts = [['errorMessage', capText], ['errorDetail', capText], ['exceptionStacktrace', capStack]] as const
  for (const [field, cap] of texts) {
    const text = ev[field]
    if (typeof text !== 'string') continue
    const red = cap(redactSecretValues(text)).text
    if (red !== text) {
      out[field] = red
      changed = true
    }
  }

  return changed ? out : ev
}

/**
 * Any JSON-shaped value with every credential-shaped string inside it redacted,
 * at any depth, using the same patterns as redactSecretValues. For ledger rows
 * that are not incident records: an extraction error whose parser quoted the
 * offending source line, an install's stderr, a source snippet. Returns the value
 * itself when there is nothing to change.
 */
export function scrubRecord<T>(value: T): T {
  if (typeof value === 'string') return redactSecretValues(value) as T
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((v) => {
      const s = scrubRecord(v)
      if (s !== v) changed = true
      return s
    })
    return (changed ? out : value) as T
  }
  if (value !== null && typeof value === 'object') {
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const s = scrubRecord(v)
      if (s !== v) changed = true
      out[k] = s
    }
    return (changed ? out : value) as T
  }
  return value
}

/**
 * A graph edge's attributes with the credential scrub applied to the two pieces
 * of free text an edge carries: `evidence.snippet` (a source line, from static
 * extraction) and `signal.lastError.message` (a span's exception or HTTP failure
 * message, ADR-236). Everything else on an edge is an identifier, a count or a
 * path and is left alone. The producers scrub as they write (snippet(),
 * buildEdgeErrorExemplar); this is the snapshot-load pass for edges written
 * before they did. Returns the attributes themselves when there is nothing to
 * change, so a clean edge costs no copy.
 */
export function scrubEdgeText<T>(attrs: T): T {
  if (attrs === null || typeof attrs !== 'object') return attrs
  const edge = attrs as Record<string, unknown>
  let out: Record<string, unknown> | undefined

  const evidence = edge.evidence as Record<string, unknown> | undefined
  if (evidence && typeof evidence === 'object' && typeof evidence.snippet === 'string') {
    const red = redactSecretValues(evidence.snippet)
    if (red !== evidence.snippet) {
      out = { ...edge, evidence: { ...evidence, snippet: red } }
    }
  }

  const signal = edge.signal as Record<string, unknown> | undefined
  const lastError = signal?.lastError as Record<string, unknown> | undefined
  if (signal && lastError && typeof lastError === 'object' && typeof lastError.message === 'string') {
    const red = redactSecretValues(lastError.message)
    if (red !== lastError.message) {
      out = { ...(out ?? edge), signal: { ...signal, lastError: { ...lastError, message: red } } }
    }
  }

  return (out ?? attrs) as T
}

function isIncidentRecord(row: unknown): row is ErrorEvent {
  return row !== null && typeof row === 'object' && !Array.isArray(row)
    && typeof (row as { errorMessage?: unknown }).errorMessage === 'string'
}

/**
 * One ledger row, scrubbed. An incident record loses its credential headers
 * (scrubIncidentEvent) and every row, incident or not, has credential-shaped
 * values redacted wherever they sit (scrubRecord). The one scrub every ledger
 * writer and the at-rest rewrite apply.
 */
export function scrubLedgerRow<T>(row: T): T {
  return scrubRecord(isIncidentRecord(row) ? (scrubIncidentEvent(row) as T) : row)
}

// Phone numbers, for record values a connector stores (ADR-295, #1913): a CRM
// record or an n8n execution carries a person's number as freely as their email,
// so the full record scrub is redactSecretValues, then redactEmails, then this.
// Like the email scrub it is not part of redactSecretValues: a phone number is not
// a credential, and the ledgers and edge snippets that value scrub serves keep
// their text as it is. Idempotent: the placeholder holds no digit.
//
// The rule, exactly. Separators are read after normalising: a no-break, figure,
// thin or narrow no-break space is a space, and U+2010 to U+2013 and U+2212 are a
// hyphen. A candidate is a run of digit groups joined by separators (one or two
// spaces, a hyphen with or without a space either side, or `.`), optionally led by
// `+` and optionally opened by one area code closed with `/` (`030/`, `+49 30/`),
// where a group may hold one parenthesised part (`(415)`, `(0)20`), optionally
// followed by an extension (`x12`, `ext. 12`, `extension 12`, up to 6 digits). The
// run must not touch a word character or `+#$@%` on its left, a letter followed by
// `./-` on its left (a path segment like `/orders/555-1234`), a digit or `_` on its
// right, or a digit joined by `.:/,-` on either side (an IP's port, a time, a longer
// run). A letter glued to its end (`0958Fax`, text stripped of its markup) ends the
// run without trimming it. The candidate is taken whole and then judged, never trimmed into a smaller match,
// except that an unpaired bracket at either end (`Bob (415-555-0123)`) is handed
// back to the prose around it, and a run that is no number as a whole is judged
// again in pieces split at its wide separators (` - `, two spaces), so two
// numbers joined that way are both caught:
//   - Brackets: at most one `(...)`, holding 1 to 5 digits, never ending the run.
//   - Dots: if any separator is `.`, all are, there are no brackets, there are at
//     least 3 groups of at least 2 digits each, and it is not an IPv4 address
//     (4 groups of at most 3 digits, each at most 255).
//   - Slash: at most one, right after a 0-led national area code (`030/1234567`)
//     or after the country code and area code (`+49 30/1234567`), with no dots or
//     brackets in the run.
//   - Dates: groups shaped 4-2-2 led by a 19xx/20xx year, or 2-2-4 ending in one,
//     are a date, not a phone.
//   - International (`+`): the first digit is 1 to 9 (no country code starts with
//     0), 7 to 15 digits in all (E.164 caps a number at 15), and every group from
//     the third on has at least 2 digits (the one after the country code may be a
//     single digit, as in `+33 1 23 45 67 89`; with dots, only the country code
//     may be).
//   - National (no `+`): 7 to 11 digits (9 to 15 when the first group is the `00`
//     exit code plus a 1 to 3 digit country code, as in `0044 20 7946 0958`),
//     2 to 6 groups counting a bracket as a break, each of 2 to 8 digits except a
//     leading NANP `1`, and at least one of: a bracketed area code, a leading 0
//     trunk prefix, dots, three or more hyphen groups, exactly `ddd-dddd`, the
//     spaced NANP shapes `ddd ddd dddd` / `1 ddd ddd dddd`, or the mixed
//     `ddd ddd-dddd` / `1 ddd ddd-dddd`.
//   - Context: a run right after an id label (order, invoice, ticket, ref, case,
//     account, sku, serial, tracking, transaction, confirmation, receipt, booking,
//     batch, lot, part, model, build, version, issue, job, run, id, with an
//     optional `no.`/`number`/`#` and `:`/`=`, and read inside a snake_case key
//     like `user_id`) is that id, not a phone.
// What it deliberately leaves alone: a bare digit run with no `+` and no
// separator (a long id, a timestamp, a 10-digit number written without spaces),
// version strings, ports, hex, UUIDs, money with spaced thousands, and number
// lists like `8080 8081`. The price is that an unseparated national number
// (`4155552671`) and a spaced number with no trunk 0 outside the NANP shape
// (`6123 4567`) are missed, so a connector also redacts phone-typed fields by
// name. The other way, a dotted figure of three or more groups (`12.345.678`)
// reads as a number and is redacted: a 9-digit dotted number can be a phone. So are a
// ZIP+4 with a leading 0 (`02134-5678`) and a Japanese postal code (`100-0001`). A
// number one space away from another digit group (`415-555-0123 650-555-0199`,
// `CA 94105 415-555-0123`) is read as one run that is no number, and is missed;
// re-judging such runs piece by piece would start redacting IBAN and card groups.
const PHONE_CANDIDATE =
  /(?<![\w+#$@%])(?<!\d[.:/,-])(?<![A-Za-z][./-])(\+?)((?:(?<=\+)\d{1,3}[ -]\d{1,4}\/|(?<!\+)\(?0\d{1,4}\/)?\(?\d[\d()]*(?:(?: ?- ?| {1,2}|\.)\(?\d[\d()]*)*)((?:[ ]?(?:ext\.?|extension|x)[ ]?\d{1,6}))?(?![\d_]|[.:/,-]\d)/gi

// Separators the rule reads the same as an ASCII space or hyphen. A no-break
// space is what an HTML `&nbsp;` decodes to, and some locales group a number with
// a figure, thin or narrow no-break space or a typographic hyphen or dash. Each is
// one UTF-16 unit, so the normalised text keeps every offset of the original.
const PHONE_SPACE_LIKE = /[\u00A0\u2007\u2009\u202F]/g
const PHONE_HYPHEN_LIKE = /[\u2010-\u2013\u2212]/g

// A wide separator: a spaced hyphen or two spaces. A run that reads as no number
// as a whole is judged again piece by piece at these, so two numbers joined by
// ` - ` are both caught.
const PHONE_WIDE_SEPARATOR = / - | -|- | {2}/g

const PHONE_ID_LABEL =
  /(?<![A-Za-z])(?:order|invoice|inv|po|ticket|ref|reference|case|account|acct|id|sku|serial|tracking|transaction|txn|confirmation|receipt|booking|reservation|batch|lot|part|model|build|version|ver|issue|job|run)\b\.?\s*(?:no\.?|nr\.?|num(?:ber)?\.?|#|id)?\s*[:#=]?\s*$/i

function isDateShape(groups: string[]): boolean {
  if (groups.length !== 3) return false
  const lens = groups.map((g) => g.length).join('-')
  const year = /^(?:19|20)\d\d$/
  return (lens === '4-2-2' && year.test(groups[0]!)) || (lens === '2-2-4' && year.test(groups[2]!))
}

function looksLikePhone(plus: boolean, body: string, before: string): boolean {
  // Brackets: at most one pair, in order, 1 to 5 digits inside, not ending the run.
  const open = body.split('(').length - 1
  const close = body.split(')').length - 1
  if (open !== close || open > 1) return false
  if (open === 1) {
    if (!/^[^()]*\(\d{1,5}\)[^()]*$/.test(body) || body.endsWith(')')) return false
  }

  const digits = body.replace(/\D/g, '')
  const groups = body.split(/[ ./-]/)
  const parts = body.split(/[ .()/-]/).filter((p) => p.length > 0)

  // A slash only closes an area code: `030/1234567` (0-led, national) or
  // `+49 30/1234567` (after the country code and area code). One slash, no dots
  // or brackets, so a date or a path never reads as a number.
  if (body.includes('/')) {
    if (body.split('/').length !== 2 || /[.()]/.test(body)) return false
    const head = body.slice(0, body.indexOf('/'))
    if (plus ? !/^\d{1,3}[ -]\d{1,4}$/.test(head) : !/^0\d{1,4}$/.test(head)) return false
  }

  if (body.includes('.')) {
    if (/[ ()/-]/.test(body)) return false
    if (groups.length < 3 || groups.some((g, i) => g.length < 2 && !(plus && i === 0))) return false
    if (groups.length === 4 && groups.every((g) => g.length <= 3 && Number(g) <= 255)) return false
  }
  if (isDateShape(groups.map((g) => g.replace(/\D/g, '')))) return false
  if (PHONE_ID_LABEL.test(before)) return false

  if (plus) {
    if (digits[0] === '0' || digits.length < 7 || digits.length > 15) return false
    return groups.slice(2).every((g) => g.replace(/\D/g, '').length >= 2)
  }

  const exitCode = /^00\d{1,3}$/.test(parts[0] ?? '')
  if (digits.length < (exitCode ? 9 : 7) || digits.length > (exitCode ? 15 : 11)) return false
  if (parts.length < 2 || parts.length > 6) return false
  if (parts.some((p, i) => p.length > 8 || (p.length < 2 && !(i === 0 && p === '1')))) return false

  const lens = parts.map((p) => p.length).join('-')
  const hyphenGroups = body.split('-').length
  return (
    open === 1 ||
    digits.startsWith('0') ||
    body.includes('.') ||
    hyphenGroups >= 3 ||
    /^\d{3}-\d{4}$/.test(body) ||
    /^(?:1 )?\d{3} \d{3}-\d{4}$/.test(body) ||
    (/^[\d ]+$/.test(body) && (lens === '3-3-4' || (lens === '1-3-3-4' && parts[0] === '1')))
  )
}

// One form for every separator the candidate rule accepts: a spaced hyphen reads
// as a hyphen, two spaces as one.
function canonicalPhoneBody(body: string): string {
  return body.replace(/ ?- ?/g, '-').replace(/ {2}/g, ' ')
}

/** A string with the phone numbers the rule above recognises replaced by `[phone]`. */
export function redactPhoneNumbers(text: string): string {
  const norm = text.replace(PHONE_SPACE_LIKE, ' ').replace(PHONE_HYPHEN_LIKE, '-')
  let out = ''
  let last = 0
  for (const m of norm.matchAll(PHONE_CANDIDATE)) {
    const offset = m.index ?? 0
    const replacement = judgePhoneCandidate(text, norm, m, offset)
    if (replacement === null) continue
    out += text.slice(last, offset) + replacement
    last = offset + m[0].length
  }
  return out + text.slice(last)
}

// The replacement for one candidate, or null to leave it as written. `norm` is
// `text` with its separators normalised, at the same offsets.
function judgePhoneCandidate(
  text: string,
  norm: string,
  m: RegExpMatchArray,
  offset: number,
): string | null {
  const plus = m[1] ?? ''
  let body = m[2] ?? ''
  const ext = m[3]
  // A bracket that wraps the number rather than its area code, as in
  // `Bob (415-555-0123)` or `(call +1 415 555 0123)`, belongs to the prose.
  let lead = ''
  let trail = ''
  const count = (c: string): number => body.split(c).length - 1
  const wrapped = body.startsWith('(') && body.indexOf(')') === body.length - 1
  if (!plus && body.startsWith('(') && (count('(') > count(')') || wrapped)) {
    lead = '('
    body = body.slice(1)
  }
  if (body.endsWith(')') && count(')') > count('(')) {
    if (ext) return null
    trail = ')'
    body = body.slice(0, -1)
  }
  const before = norm.slice(Math.max(0, offset - 40), offset) + lead
  if (looksLikePhone(plus === '+', canonicalPhoneBody(body), before)) {
    return `${lead}[phone]${trail}`
  }
  if (ext) return null

  // Two numbers joined by a wide separator read as no number together; judge
  // each piece on its own, keeping the text between them as written.
  const bodyStart = offset + plus.length + lead.length
  const pieces: Array<[number, number]> = []
  let from = 0
  for (const sep of body.matchAll(PHONE_WIDE_SEPARATOR)) {
    const at = sep.index ?? 0
    pieces.push([from, at])
    from = at + sep[0].length
  }
  pieces.push([from, body.length])
  if (pieces.length < 2) return null
  let result = lead
  let any = false
  pieces.forEach(([ps, pe], i) => {
    const piece = body.slice(ps, pe)
    const pieceBefore = i === 0 ? before : norm.slice(Math.max(0, bodyStart + ps - 40), bodyStart + ps)
    const piecePlus = i === 0 && plus === '+'
    if (i > 0) result += text.slice(bodyStart + pieces[i - 1]![1], bodyStart + ps)
    if (piece.length > 0 && looksLikePhone(piecePlus, canonicalPhoneBody(piece), pieceBefore)) {
      result += '[phone]'
      any = true
    } else {
      result += (i === 0 ? plus : '') + text.slice(bodyStart + ps, bodyStart + pe)
    }
  })
  return any ? result + trail : null
}
