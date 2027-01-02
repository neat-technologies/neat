// What the pg_stat_statements readers (Neon, Supabase) share: how a read that found nothing is told apart from a
// healthy one (connectors.md §8, #2637). A poll that connects and reads nothing it can count isn't healthy, and its
// warning says why.

// The text Postgres shows for another role's statement when the reading role lacks pg_read_all_stats. Its queryid is
// null too, so nothing about the statement can be attributed. The readers select these rows on purpose, to count them.
export const HIDDEN_STATEMENT_TEXT = '<insufficient privilege>'

// The where-clause term that picks the hidden rows. Readers count them in one aggregate row of their own, marked
// `hidden_count` with the count in `calls`, outside the limit on the statements they read.
export const HIDDEN_STATEMENT_TERM = `query = '${HIDDEN_STATEMENT_TEXT}'`

export interface StatementRowLike {
  query?: unknown
  calls?: unknown
  own_login?: unknown
  own_app?: unknown
  hidden_count?: unknown
}

export interface StatementRead<T> {
  // Rows to diff: text the role can read, run by a login other than NEAT's.
  visible: T[]
  // Rows whose text the role can't read.
  hidden: number
  // The app's statements run under NEAT's own login, which the reader skips so it never counts its own polling.
  ownLogin: number
}

/** Splits a read into what can be diffed, what is hidden, and what ran under NEAT's own login. */
export function splitStatementRead<T extends StatementRowLike>(rows: T[]): StatementRead<T> {
  const read: StatementRead<T> = { visible: [], hidden: 0, ownLogin: 0 }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue
    if (row.hidden_count === true) read.hidden += Number(row.calls) || 0
    else if (row.query === HIDDEN_STATEMENT_TEXT) read.hidden++
    else if (row.own_login === true) {
      // Only counted: the reader sends no text for these rows, and none is kept.
      if (row.own_app === true) read.ownLogin++
    } else read.visible.push(row)
  }
  return read
}

/**
 * The poll warning for a read that can't count the app's statements, or for a first read that only set a baseline;
 * undefined for a read that counts. `grant` names the role grant that fixes the hidden case on this provider.
 */
export function statementReadWarning(
  read: { visible: number; hidden: number; ownLogin?: number; first: boolean },
  grant: string,
): string | undefined {
  // A read that counts the app's statements is healthy, whatever else it can't see (other roles' hidden text, a
  // migration or backup login): only a read with nothing to count warns.
  if (read.visible === 0) {
    if (read.hidden > 0) {
      return `${read.hidden} statement${read.hidden === 1 ? '' : 's'} hidden from this role: it can't read other roles' query text, so they can't be counted (${grant})`
    }
    if ((read.ownLogin ?? 0) > 0) {
      return `the app's statements run under NEAT's own login, which the connector skips so it never counts its own polling: give NEAT a separate login (${read.ownLogin} skipped)`
    }
    return "connected, but pg_stat_statements has no statement from the app in this database: check that the connection string names the app's database and that pg_stat_statements is enabled"
  }
  if (read.first) {
    return `first poll: read a baseline of ${read.visible} statement${read.visible === 1 ? '' : 's'}; calls are counted from the next poll`
  }
  return undefined
}
