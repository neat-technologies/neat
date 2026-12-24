// ──────────────────────────────────────────────────────────────────────────
// Stacktrace code-locus recovery (ADR-216)
//
// An OBSERVED exception span often carries `exception.stacktrace` but no
// `code.*` semconv attributes — Python auto-instrumentation records the
// exception through `record_exception` without stamping a call site, and the
// same is true of many runtimes' exception recording. The declaring file:line
// is still named, plainly, inside the stacktrace text. This module recovers the
// deepest APPLICATION frame from that text so incident localization can join it
// to a FileNode / SymbolNode the graph already carries — turning a service-level
// incident back into the code-grain locus the fusion query needs.
//
// It keys STRICTLY on generic frame syntax and generic vendor-prefix markers,
// never on a language / framework / provider name (ADR-158 §6). A new frame
// shape is a new row in FRAME_SHAPES; a new vendor marker a new row in
// VENDOR_MARKERS. There is no per-language branch anywhere below.
// ──────────────────────────────────────────────────────────────────────────

export interface StackFrame {
  file: string
  line: number
  fn?: string
}

// One frame syntax. `deepest` records where the throw-site frame sits among the
// matches of THIS shape — a property of the syntax, not of any language: the
// `File "…", line N` shape lists most-recent last (the raising line is at the
// bottom of the trace), the `at …` shapes list most-recent first (the throw
// site is at the top). Keying an ordering convention on the frame syntax is
// keying on syntax, which ADR-158 §6 permits; keying on the language that uses
// the syntax is what it forbids.
interface FrameShape {
  re: RegExp
  file: number // capture-group index of the file path
  line: number // capture-group index of the line number
  fn?: number // capture-group index of the function name, when the shape carries one
  // For a shape that puts the function on the line before the file line: read the
  // function name off that previous line with this pattern's first capture group.
  fnOnPreviousLine?: RegExp
  deepest: 'first' | 'last'
}

const FRAME_SHAPES: readonly FrameShape[] = [
  // `File "<path>", line <N>, in <func>` — the "most recent call last" shape.
  { re: /File "([^"]+)", line (\d+)(?:, in (\S+))?/, file: 1, line: 2, fn: 3, deepest: 'last' },
  // `at <func> (<path>:<line>:<col>)` — named call frame, most recent first.
  { re: /\bat\s+(.+?)\s+\((.+?):(\d+):\d+\)/, file: 2, line: 3, fn: 1, deepest: 'first' },
  // `at <path>:<line>:<col>` — anonymous call frame, most recent first.
  { re: /\bat\s+(.+?):(\d+):\d+/, file: 1, line: 2, deepest: 'first' },
  // `at <qualified.method>(<File.ext>:<line>)` — JVM-style, most recent first.
  { re: /\bat\s+(.+?)\((\S+\.\w+):(\d+)\)/, file: 2, line: 3, fn: 1, deepest: 'first' },
  // A two-line frame, most recent first: `<func>(<args>)` on one line, then an
  // indented `<path>:<line>` with an optional ` +0x<offset>` on the next.
  {
    re: /^\s+(\S+\.\w+):(\d+)(?: \+0x[0-9a-f]+)?\s*$/,
    file: 1,
    line: 2,
    fnOnPreviousLine: /^(\S.*)\([^()]*\)\s*$/,
    deepest: 'first',
  },
]

// The top-level directories of the toolchain's standard library source tree.
const TOOLCHAIN_SRC_DIRS = [
  'archive', 'arena', 'bufio', 'builtin', 'bytes', 'cmd', 'cmp', 'compress', 'container', 'context', 'crypto',
  'database', 'debug', 'embed', 'encoding', 'errors', 'expvar', 'flag', 'fmt', 'go', 'hash', 'html', 'image',
  'index', 'internal', 'io', 'iter', 'log', 'maps', 'math', 'mime', 'net', 'os', 'path', 'plugin', 'reflect',
  'regexp', 'runtime', 'slices', 'sort', 'strconv', 'strings', 'structs', 'sync', 'syscall', 'testing', 'text',
  'time', 'unicode', 'unique', 'unsafe', 'vendor', 'weak',
].join('|')

// Generic markers for a non-application (runtime / vendor / dependency) frame —
// directory conventions and synthetic-frame forms, no language or provider name.
// A frame whose file path contains any of these is dependency / runtime code,
// not the application's own. The graph join stays the ultimate arbiter: even if
// a frame slips through, incident localization attributes to a code node ONLY
// when the frame resolves to a FileNode the graph carries — so this list picks
// the right application frame, it does not gate honesty.
const VENDOR_MARKERS: readonly (string | RegExp)[] = [
  'node_modules', // dependency root
  'site-packages', // installed-package root
  'dist-packages', // distro-packaged root
  'node:', // runtime-internal module scheme (a stdlib/runtime-root frame)
  '/pkg/mod/', // module-cache root
  // A toolchain's own source tree. Its standard library sits directly under `src/`,
  // in a fixed set of top-level directories, beneath a root named `go`, `golang`
  // or `libexec`. Application code laid out under the same root
  // (`/go/src/app/…`, `/go/src/github.com/…`) starts with some other segment and
  // is left alone.
  new RegExp(`/(?:go|golang|libexec)[\\d.]*/src/(?:${TOOLCHAIN_SRC_DIRS})/`),
  // The same tree with its build path trimmed: the frame's path starts at the
  // standard-library directory. A module with no dot in its path that is named
  // like one of those directories prints the same path, and nothing in the frame
  // tells the two apart. Such a frame is left unattributed, which costs a locus
  // and never claims a wrong one.
  new RegExp(`^(?:${TOOLCHAIN_SRC_DIRS})/[^:]*\\.go$`),
]

interface OrientedFrame {
  frame: StackFrame
  deepest: 'first' | 'last'
}

function matchFrame(line: string, previous: string | undefined): OrientedFrame | null {
  for (const shape of FRAME_SHAPES) {
    const m = shape.re.exec(line)
    if (!m) continue
    const file = m[shape.file]
    const lineNo = Number(m[shape.line])
    if (!file || !Number.isFinite(lineNo)) continue
    const fn =
      shape.fn !== undefined
        ? m[shape.fn]
        : shape.fnOnPreviousLine && previous !== undefined
          ? shape.fnOnPreviousLine.exec(previous)?.[1]
          : undefined
    return { frame: { file, line: lineNo, ...(fn ? { fn } : {}) }, deepest: shape.deepest }
  }
  return null
}

function isApplicationFrame(file: string): boolean {
  // Synthetic frames (`<frozen importlib._bootstrap>`, `<anonymous>`, `<string>`)
  // name no real source file, so they are never application code.
  if (file.startsWith('<')) return false
  const norm = file.split('\\').join('/')
  for (const marker of VENDOR_MARKERS) {
    if (typeof marker === 'string' ? norm.includes(marker) : marker.test(norm)) return false
  }
  return true
}

// Every application frame, nearest the throw site first.
export function applicationFrames(stacktrace: string | undefined): StackFrame[] {
  if (!stacktrace) return []

  const appFrames: OrientedFrame[] = []
  const lines = stacktrace.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const matched = matchFrame(lines[i]!, lines[i - 1])
    if (!matched) continue
    if (!isApplicationFrame(matched.frame.file)) continue
    appFrames.push(matched)
  }

  // Orientation is a property of the frame syntax, and a real trace is written
  // in one syntax: the `File "…"` shape puts the throw site last, the `at …`
  // shapes put it first. Read the dominant orientation off the frames we matched
  // and order the application frames among that orientation from the throw site.
  const last = appFrames.some((f) => f.deepest === 'last')
  const oriented = appFrames.filter((f) => (f.deepest === 'last') === last).map((f) => f.frame)
  return last ? oriented.reverse() : oriented
}

// Recover the deepest application frame — the frame nearest the throw site that
// is not runtime / vendor code. Returns null when the stacktrace names no
// application frame at all: an all-vendor trace recovers nothing, so the caller
// keeps its honest service attribution and nothing is fabricated (ADR-158 §6).
export function deepestApplicationFrame(stacktrace: string | undefined): StackFrame | null {
  return applicationFrames(stacktrace)[0] ?? null
}
