// SQL-statement table and column recovery (identity.md, #1641 option B). The
// static SQL-literal extractors (extract/calls/go, dbapi-python, mysql-js) and the
// observed span parser (otel.ts) both run these on a SQL statement, so a declared
// SQL access and an observed one land on the same infra:sql-table:<name> node and
// the same column attributes. Pure string/regex; no imports.

// SQLAlchemy / dbapi instrumentation emits no dedicated table attribute (verified
// against a live app — ADR-152); the table lives only in the `db.statement` SQL.
// Conservative by design: the single table after FROM / INTO / UPDATE, quote- and
// schema-stripped. A joined or multi-`FROM` (subquery) statement degrades to
// `null` — the database-grain edge stands, and the table is never guessed. A
// function call after FROM (`generate_series(1, 5)`) is no table, and a join whose
// other items are all function calls gives its one real table (#2651).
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

// Each item after FROM or JOIN: its name, and whether it is a call (a set-returning function, or after LATERAL).
const FROM_ITEM = /\b(?:from|join)\s+(lateral\s+)?(?:"?[\w$]+"?\s*\.\s*)?"?([a-zA-Z_][\w$]*)"?(\s*\()?/gi

// A joined statement names more than one table, so it gives none, unless every item but one is a function call: then
// the one real table is the table (`FROM next_job() j JOIN jobs ON ...` is jobs). A subquery still gives none (#2651).
function onlyRealTable(sql: string): string | null {
  if ((sql.match(/\bfrom\b/gi) ?? []).length > 1) return null
  const real = new Set<string>()
  for (const m of sql.matchAll(FROM_ITEM)) {
    const call = m[1] !== undefined || m[3] !== undefined || m[2]!.toLowerCase() === 'lateral'
    if (!call) real.add(m[2]!)
  }
  // A JOIN on a subquery (`JOIN (SELECT ...)`) names no item here, and would hide a table: give none.
  if (/\bjoin\s+\(/i.test(sql)) return null
  return real.size === 1 ? [...real][0]! : null
}

export function tableFromSqlStatement(sql: string): string | null {
  if (typeof sql !== 'string' || sql.length === 0) return null
  sql = normalizeSqlQuotes(sql)
  if (/\bjoin\b/i.test(sql)) return onlyRealTable(sql)
  const froms = sql.match(/\bfrom\b/gi)
  if (froms && froms.length > 1) return null // subquery / multi-table — degrade
  const m = /\b(from|into|update)\s+(?:"?[\w$]+"?\s*\.\s*)?"?([a-zA-Z_][\w$]*)"?/i.exec(sql)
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
  const whereCols = (w: string | undefined): string[] =>
    w ? [...new Set(comparedNames(w).filter((c) => !/^(and|or|not|null)$/i.test(c)))] : []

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
