// SQL-statement table and column recovery (identity.md, #1641 option B). The
// static SQL-literal extractors (extract/calls/go, dbapi-python, raw-sql-js) and the
// observed span parser (otel.ts) both run these on a SQL statement, so a declared
// SQL access and an observed one land on the same infra:sql-table:<name> node and
// the same column attributes. Pure string/regex; no imports.

// SQLAlchemy / dbapi instrumentation emits no dedicated table attribute (verified
// against a live app — ADR-152); the table lives only in the `db.statement` SQL.
// Conservative by design: the single table after FROM / INTO / UPDATE, quote- and
// schema-stripped. A joined or multi-`FROM` (subquery) statement degrades to
// `null` — the database-grain edge stands, and the table is never guessed. A
// function call after FROM (`generate_series(1, 5)`) is no table (#2651).
// MySQL-style ORMs (xorm, GORM on MySQL, Sequelize on MySQL) quote identifiers
// with backticks, and SQL Server with brackets. Both parsers below read
// double-quoted identifiers, so the other two styles are rewritten to that one
// first. A bracket only counts as quoting where an identifier can start (after
// whitespace, `.`, `(` or `,`), so a Postgres subscript like `tags[i]` is left as
// it is.
function normalizeSqlQuotes(sql: string): string {
  return sql
    .replace(/`([^`]*)`/g, '"$1"')
    .replace(/(^|[\s.(,])\[([A-Za-z_][\w$]*)\]/g, '$1"$2"')
}

export function tableFromSqlStatement(sql: string): string | null {
  if (typeof sql !== 'string' || sql.length === 0) return null
  sql = normalizeSqlQuotes(sql)
  if (/\bjoin\b/i.test(sql)) return null
  const froms = sql.match(/\bfrom\b/gi)
  if (froms && froms.length > 1) return null // subquery / multi-table — degrade
  // `ONLY` (Postgres: this table, not its children) is a keyword before the table, never the table itself.
  const m = /\b(from|into|update)\s+(?:only\s+)?(?:"?[\w$]+"?\s*\.\s*)?"?([a-zA-Z_][\w$]*)"?/i.exec(sql)
  if (!m) return null
  // After FROM, a name followed by `(` is a call: a set-returning function such as `generate_series(1, 5)` or
  // `app.next_job()`, never a table (#2651). After INTO the bracket opens the column list of a real table.
  if (m[1]!.toLowerCase() === 'from' && /^\s*\(/.test(sql.slice(m.index + m[0].length))) return null
  // `FROM LATERAL ...` is a lateral subquery or function call, and `lateral` is a keyword, not a table.
  if (m[1]!.toLowerCase() === 'from' && m[2]!.toLowerCase() === 'lateral') return null
  return m[2]!
}

const NAME_RUN = /[\w$]+/g
const COMPARED = /"? ?(?:[=<>]|!=|\b(?:is|in|like)\b)/iy
const COMPARED_AFTER_DOLLAR = /\$(?=(?:is|in|like)\b)/gi

// The names a predicate compares, lowercased, in order: an identifier, quoted or
// not and with or without its table, before a comparison. Whitespace in `where` is
// already single spaces. Each run of name characters is read once as a name and
// once as the name a qualifier leads to.
function comparedNames(where: string): string[] {
  const names: string[] = []
  // Where the comparison after the name starting at `start` ends, and the name.
  const read = (start: number, end: number): { name: string; next: number } | null => {
    COMPARED.lastIndex = end
    if (COMPARED.test(where)) return { name: where.slice(start, end), next: COMPARED.lastIndex }
    // `$` is a name character and a word boundary, so a keyword can follow it directly.
    const run = where.slice(start, end)
    let cut = 0
    for (const m of run.matchAll(COMPARED_AFTER_DOLLAR)) cut = m.index + 1
    if (cut === 0) return null
    COMPARED.lastIndex = start + cut
    return COMPARED.test(where) ? { name: run.slice(0, cut), next: COMPARED.lastIndex } : null
  }
  const runAt = new RegExp(NAME_RUN)
  for (let m = runAt.exec(where); m; m = runAt.exec(where)) {
    const end = m.index + m[0].length
    let found: { name: string; next: number } | null = null
    const dot = where[end] === '"' ? end + 1 : end
    if (where[dot] === '.') {
      const start = where[dot + 1] === '"' ? dot + 2 : dot + 1
      if (/[a-z_]/i.test(where[start] ?? '')) {
        runAt.lastIndex = start
        found = read(start, start + runAt.exec(where)![0].length)
      }
    }
    if (!found) {
      const letter = m[0].search(/[a-z_]/i)
      if (letter !== -1) found = read(m.index + letter, end)
    }
    if (found) names.push(found.name.toLowerCase())
    runAt.lastIndex = found ? found.next : end
  }
  return names
}

// The columns a SQL statement TOUCHES, for the OBSERVED column-grain attributes
// (ADR-157 §2) — the column sibling of `tableFromSqlStatement` above. Production
// statements are parameterized (values redacted to `$1`), but the column NAMES
// are still in the text: an INSERT names its column list, an UPDATE its SET
// targets, a SELECT its projection, and each of those plus a DELETE names the
// columns in its WHERE predicate. Real ORM SQL is quoted and schema-qualified,
// and SQLAlchemy projects every column as `<table>.<col> AS <table>_<col>`, so
// the parse strips quotes and the table/schema qualifier and drops the `AS`
// alias to recover the REAL column name, never the alias (`orders.id AS
// orders_id` → `id`). Aggregate / function / `*` projections yield no column.
// It degrades to `[]` on the same JOIN / multi-`FROM` (subquery) shapes
// `tableFromSqlStatement` degrades to `null` on — there the columns belong to
// more than one table and can't be attributed honestly. Returned names are
// lowercased and de-duplicated; an unparseable or empty statement yields `[]`.
// Ported verbatim from the proven column-grain spike.
export function columnsFromSqlStatement(sql: string): string[] {
  if (typeof sql !== 'string' || sql.length === 0) return []
  const s = normalizeSqlQuotes(sql).replace(/\s+/g, ' ').trim()
  if (/\bjoin\b/i.test(s)) return []
  if ((s.match(/\bfrom\b/gi) ?? []).length > 1) return [] // subquery / multi-table — degrade

  // One projected/assigned term → its bare column name, or null to skip it (an
  // aggregate / function / wildcard, or a token that isn't a plain identifier).
  const bare = (raw: string): string | null => {
    let t = raw.trim().replace(/"/g, '')
    if (/[()*]/.test(t)) return null // aggregate / func / wildcard — skip
    t = t.split(/\s+as\s+/i)[0]!.trim() // drop "AS alias" — keep the real column
    t = t.split('.').pop()! // drop table / schema qualifier
    return /^[a-z_][\w$]*$/i.test(t) ? t.toLowerCase() : null
  }
  const isCol = (c: string | null): c is string => c !== null
  const cols = (list: string): string[] => [...new Set(list.split(',').map(bare).filter(isCol))]
  // `$1::bigint IS NULL` compares a value, and `bigint` is its type.
  const whereCols = (w: string | undefined): string[] =>
    w ? [...new Set(comparedNames(w.replace(/:: ?"?[a-z_][\w$]*"?/gi, '')).filter((c) => !/^(and|or|not|null)$/i.test(c)))] : []

  let m: RegExpExecArray | null
  if ((m = /\binsert\s+into\s+(?:"?[\w$]+"?\.)?"?[\w$]+"?\s*\(/i.exec(s))) {
    const from = m.index + m[0].length
    const close = s.indexOf(')', from)
    if (close !== -1) return cols(s.slice(from, close))
  }
  if ((m = /\bupdate\s+(?:"?[\w$]+"?\.)?"?[\w$]+"?\s+set\s+(.+?)(?:\bwhere\b(.+))?$/i.exec(s))) {
    const set = m[1]!
      .split(',')
      .map((p) => bare(p.split('=')[0]!))
      .filter(isCol)
    return [...new Set([...set, ...whereCols(m[2] ?? undefined)])]
  }
  if ((m = /\bdelete\s+from\s+(?:"?[\w$]+"?\.)?"?[\w$]+"?(?:\s+where\b(.+))?$/i.exec(s))) {
    return whereCols(m[1] ?? undefined)
  }
  // Only the first SELECT: what has to follow it is the same for a later one.
  const select = s.search(/\bselect\s/i)
  if (select === -1) return []
  if ((m = /^select\s+(.+?)\s+from\s+(?:"?[\w$]+"?\.)?"?[\w$]+"?(?:\s+where\b(.+))?$/i.exec(s.slice(select)))) {
    if (m[1]!.trim() === '*') return [] // SELECT * — no column list to attribute
    return [...new Set([...cols(m[1]!), ...whereCols(m[2] ?? undefined)])]
  }
  return []
}

// Words a bare column can't be. One missing here only adds a name no column has.
const SQL_WORDS = new Set(
  (
    'select from where and or not null is in like ilike between insert into values update set delete returning order by group having ' +
    'limit offset as on do distinct all any some exists case when then else end asc desc union intersect except with for true false default using only cast'
  ).split(' '),
)
const SQL_TOKEN = /'[^']*(?:'|$)|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"[^"]*(?:"|$)|\$\d+|[A-Za-z_][\w$]*|\d[\w.]*|\?+|::|\S/g
const COMPARISON = /^(?:[=<>+\-/|%]|like|ilike|in|limit|offset|between|values)$/

/**
 * Every column a statement in the code names, wherever it stands, and whether that is all it can use. `whole` is
 * false when it reads or writes every column, or a placeholder stands where a column or a piece of SQL can. Broader
 * than `columnsFromSqlStatement`, which says what a statement touches for sure: this one says what the code mentions.
 */
export function namesInSqlStatement(sql: string): { names: string[]; whole: boolean } {
  const tokens = (normalizeSqlQuotes(sql).match(SQL_TOKEN) ?? []).filter((t) => !t.startsWith('--') && !t.startsWith('/*'))
  const names = new Set(columnsFromSqlStatement(sql))
  // A quoted word is always a name.
  const word = (t: string | undefined): string => (t !== undefined && SQL_WORDS.has(t.toLowerCase()) ? t.toLowerCase() : '')
  const isName = (t: string | undefined): boolean => t !== undefined && /^["A-Za-z_]/.test(t) && !word(t)
  let whole = !sql.includes('$$')
  let table = false
  // What opened each bracket: the token before it, and whether it lists an INSERT's columns.
  const open: { columns: boolean }[] = []
  tokens.forEach((t, i) => {
    const prev = tokens[i - 1]
    const next = tokens[i + 1]
    if (t === '(') open.push({ columns: isName(prev) && tokens.slice(Math.max(0, i - 4), i).some((x) => word(x) === 'into') })
    else if (t === ')') open.pop()
    else if (t === '*') {
      // `count(*)` and a product read no column by it.
      if (prev !== '(' && !isName(prev) && prev !== ')' && !/^[\d$?]/.test(prev ?? '')) whole = false
    } else if (/^(?:\$\d+|\?+)$/.test(t)) {
      const at = open[open.length - 1]
      const value = COMPARISON.test((prev ?? '').toLowerCase()) || (word(prev) === 'and' && tokens[i - 3]?.toLowerCase() === 'between') || (at !== undefined && !at.columns && (prev === '(' || prev === ','))
      if (!value || t.length > 1 && t.startsWith('?')) whole = false
    } else if (word(t)) {
      const w = word(t)
      if (w === 'from' || w === 'into' || (w === 'update' && (prev === undefined || prev === ')' || prev === ';'))) table = true
    } else if (isName(t)) {
      if (next === '.') return
      if (table) {
        table = false
        const into = tokens.slice(Math.max(0, i - 3), i).some((x) => word(x) === 'into')
        if (into && next !== '(' && word(next) !== 'set') whole = false
        return
      }
      const alias = word(prev) === 'as' || prev === ')' || isName(prev)
      if (!alias && prev !== '::' && next !== '(') names.add(t.replace(/"/g, '').toLowerCase())
    }
  })
  return { names: [...names].sort(), whole }
}
