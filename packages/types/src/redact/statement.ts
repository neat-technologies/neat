// Statement literal masking (otel-ingest.md, #2384, #2386).
//
// Some instrumentations inline bound values into `db.statement` /
// `db.query.text` (`@opentelemetry/instrumentation-mysql2` formats the query
// with its values). The masker replaces every literal with a placeholder and
// keeps the table and column names ingest reads. There is one masker, the one
// #2386 builds; ingest and otel-node both call this function.
//
// TODO(#2386): replace this stub with #2386's tokenizer when it merges. Until
// then it fails closed: a non-empty statement is replaced whole, so no literal
// can survive it. Callers read the table and columns before masking, so the
// graph does not move either way.

export const DB_STATEMENT_REDACTED = 'database statement redacted'

/**
 * The statement with every literal masked. `system` is the span's
 * `db.system` / `db.system.name`, for a masker that reads dialects.
 */
export function maskStatement(statement: string, _system?: string): string {
  if (statement.length === 0 || statement === DB_STATEMENT_REDACTED) return statement
  return DB_STATEMENT_REDACTED
}
