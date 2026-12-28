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
  // The frame on a line, or null when the line isn't one of this shape.
  read: (line: string) => StackFrame | null
  // For a shape that puts the function on the line before the file line: read the
  // function name off that previous line with this pattern's first capture group.
  fnOnPreviousLine?: RegExp
  deepest: 'first' | 'last'
}

/** A shape one pattern reads: group 1 the file, group 2 the line, group 3 the function when it carries one. */
function pattern(re: RegExp): FrameShape['read'] {
  return (line) => {
    const m = re.exec(line)
    return m ? { file: m[1]!, line: Number(m[2]), ...(m[3] ? { fn: m[3] } : {}) } : null
  }
}

// The `at ...` shapes. A name or a file runs up to a line break of any kind (a line
// here is split at `\n` alone, so it can hold the others), while the space around them
// can hold one. `from` is where the text after `at ` begins, past the space from
// `space`, and `to` is the next break. An `at ` in reach of the one before it is
// covered by it, so each stretch between breaks is read from its first.
interface AtText {
  space: number
  from: number
  to: number
}

const LINE_BREAK = /[\r\u2028\u2029]/g

function readAt(line: string, read: (at: AtText) => StackFrame | null): StackFrame | null {
  const start = /\bat(\s+)/g
  let to = -1
  for (let m = start.exec(line); m; m = start.exec(line)) {
    const from = start.lastIndex
    if (from <= to) continue
    to = execFrom(LINE_BREAK, line, from)?.index ?? line.length
    const frame = read({ space: from - m[1]!.length, from, to })
    if (frame) return frame
  }
  return null
}

function execFrom(re: RegExp, line: string, from: number): RegExpExecArray | null {
  re.lastIndex = from
  return re.exec(line)
}

const isLineBreak = (c: string | undefined): boolean => c === '\r' || c === '\u2028' || c === '\u2029'

/** `at <func> (<path>:<line>:<col>)` */
function readNamedCall(line: string): StackFrame | null {
  return readAt(line, ({ space, from, to }) => {
    const read = (nameFrom: number, nameTo: number, file: number): StackFrame | null => {
      const fileTo = execFrom(LINE_BREAK, line, file)?.index ?? line.length
      const end = /:(\d+):\d+\)/.exec(line.slice(file + 1, fileTo))
      return end ? { file: line.slice(file, file + 1 + end.index), line: Number(end[1]), fn: line.slice(nameFrom, nameTo) } : null
    }
    // The function's name ends at the first space that a bracket follows.
    const open = /(?<!\s)\s+\(/.exec(line.slice(from, to))
    const first = open && open.index > 0 ? from + open.index : -1
    const named = first === -1 ? null : read(from, first, first + open![0].length)
    if (named) return named
    // Or at the space that holds the break, with the bracket past it.
    if (to < line.length) {
      let end = to
      while (end > from && isSpace(line[end - 1])) end--
      const over = end > from ? execFrom(/\s+\(/y, line, end) : null
      const frame = over && read(from, end, end + over[0].length)
      if (frame) return frame
    }
    // With space to spare, one of it can stand for a name that isn't there.
    if (line[from] !== '(') return null
    let blank = from - 2
    while (blank > space && isLineBreak(line[blank])) blank--
    return blank > space ? read(blank, blank + 1, from + 1) : null
  })
}

const isSpace = (c: string | undefined): boolean => c !== undefined && /\s/.test(c)

/** `at <path>:<line>:<col>` */
function readAnonymousCall(line: string): StackFrame | null {
  return readAt(line, ({ space, from, to }) => {
    const end = /:(\d+):\d+/.exec(line.slice(from + 1, to))
    if (end) return { file: line.slice(from, from + 1 + end.index), line: Number(end[1]) }
    const bare = from - 1 > space && !isLineBreak(line[from - 1]) ? execFrom(/:(\d+):\d+/y, line, from) : null
    return bare ? { file: line[from - 1]!, line: Number(bare[1]) } : null
  })
}

/** `at <qualified.method>(<File.ext>:<line>)` */
function readMethodCall(line: string): StackFrame | null {
  // The run of characters `word` opens a bracket at `open`: the file is what follows it,
  // up to the run's last `.<ext>:<line>)`.
  const read = (word: string, start: number, open: number, name: number): StackFrame | null => {
    const inside = word.slice(open + 1)
    let end: RegExpExecArray | null = null
    for (const m of inside.matchAll(/\.\w+:(\d+)\)/g)) if (m.index > 0) end = m
    if (!end) return null
    return { file: inside.slice(0, end.index + end[0].indexOf(':')), line: Number(end[1]), fn: line.slice(name, start + open) }
  }
  return readAt(line, ({ space, from, to }) => {
    const words = /\S+/g
    for (let word = execFrom(words, line, from); word && word.index < to; word = words.exec(line)) {
      const open = word[0].indexOf('(', word.index === from ? 1 : 0)
      const frame = open === -1 ? null : read(word[0], word.index, open, from)
      if (frame) return frame
    }
    if (from - 1 <= space || isLineBreak(line[from - 1]) || line[from] !== '(') return null
    return read(execFrom(/\S+/y, line, from)![0], from, 0, from - 1)
  })
}

const FRAME_SHAPES: readonly FrameShape[] = [
  // `File "<path>", line <N>, in <func>` — the "most recent call last" shape.
  { read: pattern(/File "([^"]+)", line (\d+)(?:, in (\S+))?/), deepest: 'last' },
  // `at <func> (<path>:<line>:<col>)` — named call frame, most recent first.
  { read: readNamedCall, deepest: 'first' },
  // `at <path>:<line>:<col>` — anonymous call frame, most recent first.
  { read: readAnonymousCall, deepest: 'first' },
  // `at <qualified.method>(<File.ext>:<line>)` — JVM-style, most recent first.
  { read: readMethodCall, deepest: 'first' },
  // A two-line frame, most recent first: `<func>(<args>)` on one line, then an
  // indented `<path>:<line>` with an optional ` +0x<offset>` on the next.
  {
    read: pattern(/^\s+(\S+\.\w+):(\d+)(?: \+0x[0-9a-f]+)?\s*$/),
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
    const frame = shape.read(line)
    if (!frame || !frame.file || !Number.isFinite(frame.line)) continue
    const fn = frame.fn ?? (previous === undefined ? undefined : shape.fnOnPreviousLine?.exec(previous)?.[1])
    return { frame: { ...frame, ...(fn ? { fn } : {}) }, deepest: shape.deepest }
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
