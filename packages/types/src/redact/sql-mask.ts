// Literal masking for database statement attributes (#2386). A client
// instrumentation can put values in the statement it records: mysql2's
// instrumentation formats each query with its bound values, and any app can
// send raw SQL with literals written in. The privacy strip rewrites the
// statement so every literal reads `?` and keeps everything ingest reads from
// it: the table and column names (otel-ingest.md, `tableFromSqlStatement` and
// `columnsFromSqlStatement`), quoted identifiers, and the placeholders that
// were already there.
//
// This is a single-pass tokenizer, not a regex over the whole text, so it runs
// in time linear in the input and knows where a string, a comment or a dollar
// quote starts and ends. When it can't be sure (an unterminated quote or
// comment), it fails closed: the statement becomes its leading verb and the
// tables named before the point it stopped.

// How a dialect reads the constructs that decide where a literal ends. A
// system NEAT doesn't know, or a span with no system at all, gets the
// conservative reading (UNKNOWN): backslash escapes on, double-quoted text a
// literal, `#` a comment, `$tag$` a literal, triple quotes read, and Oracle
// `q'` quoting fails closed. Reading too much as a literal loses detail;
// reading too little leaks.
interface Rules {
  // A backslash escapes the next character inside '' and "".
  backslash: boolean
  // "..." is a string literal (true) or a quoted identifier (false).
  dqLiteral: boolean
  // `#` starts a line comment.
  hashComment: boolean
  // $$...$$ and $tag$...$tag$ are literals.
  dollar: boolean
  // Block comments nest.
  nestedComments: boolean
  // [x] is an identifier where one can start.
  brackets: boolean
  // Oracle q'[...]' quoting: read it, fail closed on it, or not a construct.
  qQuote: 'read' | 'fail' | 'none'
  // Three quotes open a triple-quoted string (BigQuery).
  triple: boolean
}

const UNKNOWN: Rules = {
  backslash: true,
  dqLiteral: true,
  hashComment: true,
  dollar: true,
  nestedComments: false,
  brackets: true,
  qQuote: 'fail',
  triple: true,
}

const NAMED: Rules = { ...UNKNOWN, backslash: false, dqLiteral: false, hashComment: false, dollar: false, brackets: false, qQuote: 'none', triple: false }

const DIALECTS: Record<string, Rules> = {
  mysql: { ...NAMED, backslash: true, dqLiteral: true, hashComment: true },
  postgres: { ...NAMED, dollar: true, nestedComments: true, brackets: true },
  mssql: { ...NAMED, brackets: true },
  // SQLite reads "x" as a string when no column is named x.
  sqlite: { ...NAMED, dqLiteral: true, brackets: true },
  bigquery: { ...NAMED, backslash: true, dqLiteral: true, hashComment: true, triple: true },
  clickhouse: { ...NAMED, backslash: true, hashComment: true, dollar: true },
  snowflake: { ...NAMED, backslash: true, dollar: true },
  oracle: { ...NAMED, qQuote: 'read' },
  // Prisma's query engine writes parameterised SQL with double-quoted
  // identifiers and, before Prisma 6, sets no db.system (otel-ingest.md, Prisma
  // query spans). Its "x" stays an identifier so ingest can read the table;
  // everything else is read as for an unknown system.
  prisma: { ...UNKNOWN, dqLiteral: false },
}

const SYSTEM_DIALECT: Record<string, string> = {
  mysql: 'mysql',
  mariadb: 'mysql',
  tidb: 'mysql',
  singlestore: 'mysql',
  memsql: 'mysql',
  postgresql: 'postgres',
  postgres: 'postgres',
  cockroachdb: 'postgres',
  redshift: 'postgres',
  greenplum: 'postgres',
  yugabytedb: 'postgres',
  timescaledb: 'postgres',
  mssql: 'mssql',
  'microsoft.sql_server': 'mssql',
  sqlite: 'sqlite',
  bigquery: 'bigquery',
  'gcp.bigquery': 'bigquery',
  clickhouse: 'clickhouse',
  snowflake: 'snowflake',
  oracle: 'oracle',
  'oracle.db': 'oracle',
  prisma: 'prisma',
}

// The dialect for a db.system value; 'unknown' for anything else or none.
export function dialectOf(system: unknown): string {
  const s = typeof system === 'string' ? system.toLowerCase() : ''
  return Object.prototype.hasOwnProperty.call(SYSTEM_DIALECT, s) ? SYSTEM_DIALECT[s]! : 'unknown'
}

function rulesOf(dialect: string): Rules {
  return Object.prototype.hasOwnProperty.call(DIALECTS, dialect) ? DIALECTS[dialect]! : UNKNOWN
}

// Statements longer than this are masked on their first MAX_STATEMENT_CHARS
// characters only; the rest is dropped.
export const MAX_STATEMENT_CHARS = 32_768

type Kind = 'ws' | 'word' | 'ident' | 'literal' | 'param' | 'punct'
interface Token {
  kind: Kind
  text: string
}

class Unsafe extends Error {}

const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v'
const isDigit = (c: string) => c >= '0' && c <= '9'
const isWordStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c > '\x7f'
const isWordChar = (c: string) => isWordStart(c) || isDigit(c) || c === '$'

// Prefixes that turn a following quote into a literal: Postgres E'' (backslash
// escapes) and U&'', SQL Server N'', hex X'' and bit B'', and a MySQL charset
// introducer such as _utf8mb4''.
// BigQuery adds raw and bytes prefixes (r'', b'', rb'', br'').
const STRING_PREFIX = /^(?:[eEnNxXbB]|[uU]&|_[A-Za-z0-9]+|[rR][bB]?|[bB][rR])$/
// Oracle alternative quoting: q'<delim>...<delim>' (and nq''). An opening
// bracket closes with its partner; any other character closes with itself.
const Q_PREFIX = /^[nN]?[qQ]$/
const Q_CLOSE: Record<string, string> = { '[': ']', '{': '}', '(': ')', '<': '>' }

// Reads q'..' from the quote at `quoteAt`. Returns the index after it.
function readQQuoted(s: string, quoteAt: number): number {
  const open = s[quoteAt + 1]
  if (open === undefined || isSpace(open)) throw new Unsafe()
  const close = (Q_CLOSE[open] ?? open) + "'"
  const end = s.indexOf(close, quoteAt + 2)
  if (end === -1) throw new Unsafe()
  return end + close.length
}

// A triple-quoted string: ends at the next unescaped run of three quotes.
function readTriple(s: string, i: number, quote: string, backslash: boolean): number {
  const triple = quote + quote + quote
  let j = i + 3
  while (j < s.length) {
    if (backslash && s[j] === '\\') {
      j += 2
      continue
    }
    if (s.startsWith(triple, j)) return j + 3
    j++
  }
  throw new Unsafe()
}

// Reads a quoted run starting at `i` (the opening quote). Returns the index
// after the closing quote. `backslash` lets a backslash escape the next char.
// A doubled quote is always an escaped quote.
function readQuoted(s: string, i: number, quote: string, backslash: boolean): number {
  let j = i + 1
  while (j < s.length) {
    const c = s[j]!
    if (backslash && c === '\\') {
      j += 2
      continue
    }
    if (c === quote) {
      if (s[j + 1] === quote) {
        j += 2
        continue
      }
      return j + 1
    }
    j++
  }
  throw new Unsafe()
}

function tokenize(s: string, rules: Rules, tokens: Token[]): void {
  let i = 0
  const n = s.length
  const lastSignificant = (): Token | undefined => {
    for (let k = tokens.length - 1; k >= 0; k--) if (tokens[k]!.kind !== 'ws') return tokens[k]
    return undefined
  }
  while (i < n) {
    const c = s[i]!
    const next = s[i + 1] ?? ''
    // Whitespace.
    if (isSpace(c)) {
      let j = i + 1
      while (j < n && isSpace(s[j]!)) j++
      tokens.push({ kind: 'ws', text: s.slice(i, j) })
      i = j
      continue
    }
    // Comments are dropped: they can carry values. A space keeps the tokens on
    // either side apart.
    if ((c === '-' && next === '-') || (rules.hashComment && c === '#')) {
      let j = i
      while (j < n && s[j] !== '\n') j++
      tokens.push({ kind: 'ws', text: ' ' })
      i = j
      continue
    }
    if (c === '/' && next === '*') {
      // Postgres nests block comments; the others end at the first `*/`.
      let depth = 1
      let j = i + 2
      while (j < n && depth > 0) {
        if (s[j] === '*' && s[j + 1] === '/') {
          depth--
          j += 2
        } else if (rules.nestedComments && s[j] === '/' && s[j + 1] === '*') {
          depth++
          j += 2
        } else j++
      }
      if (depth > 0) throw new Unsafe()
      tokens.push({ kind: 'ws', text: ' ' })
      i = j
      continue
    }
    // Triple-quoted strings, where the dialect has them.
    if (rules.triple && (c === "'" || (c === '"' && rules.dqLiteral)) && next === c && s[i + 2] === c) {
      i = readTriple(s, i, c, rules.backslash)
      tokens.push({ kind: 'literal', text: '?' })
      continue
    }
    // String literals.
    if (c === "'") {
      i = readQuoted(s, i, "'", rules.backslash)
      tokens.push({ kind: 'literal', text: '?' })
      continue
    }
    // Double quotes: a string where the dialect says so (MySQL outside
    // ANSI_QUOTES, SQLite, BigQuery, any unknown system), else an identifier.
    if (c === '"') {
      const j = readQuoted(s, i, '"', rules.dqLiteral && rules.backslash)
      tokens.push(rules.dqLiteral ? { kind: 'literal', text: '?' } : { kind: 'ident', text: s.slice(i, j) })
      i = j
      continue
    }
    if (c === '`') {
      const j = readQuoted(s, i, '`', false)
      tokens.push({ kind: 'ident', text: s.slice(i, j) })
      i = j
      continue
    }
    // [x] is an identifier where one can start (SQL Server, SQLite); after a
    // name or a closing bracket it is a Postgres subscript, read as punctuation.
    if (c === '[' && rules.brackets) {
      const prev = lastSignificant()
      const subscript = prev !== undefined && (prev.kind === 'word' || prev.kind === 'ident' || prev.text === ')' || prev.text === ']')
      if (!subscript) {
        const j = s.indexOf(']', i + 1)
        if (j === -1) throw new Unsafe()
        tokens.push({ kind: 'ident', text: s.slice(i, j + 1) })
        i = j + 1
        continue
      }
    }
    // Dollar quoting ($$...$$, $tag$...$tag$) and numbered placeholders ($1).
    if (c === '$' && rules.dollar) {
      if (isDigit(next)) {
        let j = i + 1
        while (j < n && isDigit(s[j]!)) j++
        tokens.push({ kind: 'param', text: s.slice(i, j) })
        i = j
        continue
      }
      let j = i + 1
      while (j < n && isWordChar(s[j]!) && s[j] !== '$') j++
      if (s[j] === '$' && (j === i + 1 || isWordStart(s[i + 1]!))) {
        const tag = s.slice(i, j + 1)
        const end = s.indexOf(tag, j + 1)
        if (end === -1) throw new Unsafe()
        tokens.push({ kind: 'literal', text: '?' })
        i = end + tag.length
        continue
      }
    }
    // Numbers, hex (0x..) and bit (0b..) literals. A run of letters straight
    // after digits is swallowed with them, so nothing digit-led survives.
    if (isDigit(c) || (c === '.' && isDigit(next))) {
      let j = i + 1
      while (j < n) {
        const d = s[j]!
        if (isDigit(d) || isWordStart(d) || d === '.') j++
        else if ((d === '+' || d === '-') && (s[j - 1] === 'e' || s[j - 1] === 'E')) j++
        else break
      }
      tokens.push({ kind: 'literal', text: '?' })
      i = j
      continue
    }
    // Names and keywords, and a prefixed string (E'', N'', X'', _utf8mb4'').
    if (isWordStart(c)) {
      let j = i + 1
      while (j < n && isWordChar(s[j]!)) j++
      if (s[j] === '&' && s[j + 1] === "'" && (c === 'u' || c === 'U') && j === i + 1) j++
      const word = s.slice(i, j)
      if (s[j] === "'" && Q_PREFIX.test(word) && rules.qQuote !== 'none') {
        if (rules.qQuote === 'fail') throw new Unsafe()
        i = readQQuoted(s, j)
        tokens.push({ kind: 'literal', text: '?' })
        continue
      }
      if (s[j] === "'" && STRING_PREFIX.test(word)) {
        const backslash = rules.backslash || word === 'e' || word === 'E'
        i = readQuoted(s, j, "'", backslash)
        tokens.push({ kind: 'literal', text: '?' })
        continue
      }
      tokens.push({ kind: 'word', text: word })
      i = j
      continue
    }
    // Placeholders: ?, ?1, :name, @p1 (a Postgres `::` cast is punctuation).
    if (c === '?') {
      let j = i + 1
      while (j < n && isDigit(s[j]!)) j++
      tokens.push({ kind: 'param', text: s.slice(i, j) })
      i = j
      continue
    }
    if (c === ':' && next === ':') {
      tokens.push({ kind: 'punct', text: '::' })
      i += 2
      continue
    }
    if ((c === ':' || c === '@') && isWordStart(next)) {
      let j = i + 1
      while (j < n && isWordChar(s[j]!)) j++
      tokens.push({ kind: 'param', text: s.slice(i, j) })
      i = j
      continue
    }
    tokens.push({ kind: 'punct', text: c })
    i++
  }
}

// `IN (1, 2, 3)` and `VALUES ('a', 1), ('b', 2)` read `IN (?)` and `VALUES (?)`.
// A list collapses only when it holds a literal and nothing but literals,
// placeholders, signs, commas and NULL / TRUE / FALSE / DEFAULT; a list of
// placeholders alone stays as written.
const LIST_CONSTANTS = new Set(['null', 'true', 'false', 'default'])
function collapseLists(tokens: Token[]): Token[] {
  const out: Token[] = []
  // Index of the `(` that opens a list whose items are all scalars, or -1.
  const listAt = (k: number): number => {
    let j = k + 1
    let literal = false
    for (; j < tokens.length; j++) {
      const t = tokens[j]!
      if (t.text === ')') return literal ? j : -1
      if (t.kind === 'literal') literal = true
      else if (t.kind === 'ws' || t.kind === 'param' || t.text === ',' || t.text === '-' || t.text === '+') continue
      else if (t.kind === 'word' && LIST_CONSTANTS.has(t.text.toLowerCase())) continue
      else return -1
    }
    return -1
  }
  let afterValues = false
  let lastWord = ''
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!
    if (t.text === '(' && (lastWord === 'in' || lastWord === 'values' || afterValues)) {
      const close = listAt(k)
      if (close !== -1) {
        // A further row of a multi-row VALUES folds into the first.
        if (afterValues && lastWord !== 'values') {
          while (out.length && (out[out.length - 1]!.kind === 'ws' || out[out.length - 1]!.text === ',')) out.pop()
        } else out.push({ kind: 'literal', text: '(?)' })
        afterValues = lastWord === 'values' || afterValues
        lastWord = ''
        k = close
        continue
      }
    }
    if (t.kind !== 'ws' && t.text !== ',') {
      afterValues = false
    }
    if (t.kind === 'word') lastWord = t.text.toLowerCase()
    else if (t.kind !== 'ws') lastWord = ''
    out.push(t)
  }
  return out
}

const TABLE_KEYWORDS = new Set(['from', 'into', 'update', 'join', 'table'])

// What a statement that couldn't be read safely is reduced to: its verb and
// each table named after FROM / INTO / UPDATE / JOIN / TABLE in the part read
// before the tokenizer stopped. Undefined when there isn't even a verb.
function failClosed(tokens: Token[]): string | undefined {
  const sig = tokens.filter((t) => t.kind !== 'ws')
  const verb = sig[0]
  if (!verb || verb.kind !== 'word') return undefined
  const parts = [verb.text]
  // k = 0 reads the verb itself as the keyword, for UPDATE <table>.
  for (let k = 0; k < sig.length; k++) {
    const kw = sig[k]!
    if (kw.kind !== 'word' || !TABLE_KEYWORDS.has(kw.text.toLowerCase())) continue
    let name = sig[k + 1]
    if (!name || (name.kind !== 'word' && name.kind !== 'ident')) continue
    const atVerb = k === 0
    let table = name.text
    // schema.table
    while (sig[k + 2]?.text === '.' && (sig[k + 3]?.kind === 'word' || sig[k + 3]?.kind === 'ident')) {
      name = sig[k + 3]!
      table += '.' + name.text
      k += 2
    }
    if (TABLE_KEYWORDS.has(table.toLowerCase())) continue
    if (atVerb) parts.push(table)
    else parts.push(kw.text, table)
    k++
  }
  return parts.join(' ')
}

// Returns the statement with every literal masked and every comment dropped,
// or its verb and sure tables when it can't be tokenized, or undefined when
// nothing safe is left.
export function maskSqlStatement(sql: string, system?: unknown): string | undefined {
  const dialect = dialectOf(system)
  const truncated = sql.length > MAX_STATEMENT_CHARS
  const text = truncated ? sql.slice(0, MAX_STATEMENT_CHARS) : sql
  const tokens: Token[] = []
  try {
    tokenize(text, rulesOf(dialect), tokens)
  } catch (err) {
    if (!(err instanceof Unsafe)) throw err
    // A statement cut at the cap ends inside whatever the cut split. The
    // complete tokens before it are safe; the split one is dropped.
    if (!truncated) return failClosed(tokens)
  }
  const out = collapseLists(tokens)
    .map((t) => t.text)
    .join('')
    .trim()
  return out || undefined
}

// ── MongoDB command documents ──────────────────────────────────────────────
// The mongodb instrumentation's db.statement is a JSON command document. Every
// scalar value becomes "?"; keys stay, since they name fields, not data. Text
// that isn't JSON is dropped.
export function maskJsonStatement(statement: string): string | undefined {
  if (statement.length > MAX_STATEMENT_CHARS) return undefined
  let doc: unknown
  try {
    doc = JSON.parse(statement)
  } catch {
    return undefined
  }
  const mask = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(mask)
    if (v && typeof v === 'object') {
      const o: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v)) o[k] = mask(x)
      return o
    }
    return v === null ? null : '?'
  }
  return JSON.stringify(mask(doc))
}
