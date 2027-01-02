// `@neat.is/types/redact`: the redaction rules NEAT's Node preload (at export)
// and the daemon's OTLP parse (at ingest) must apply identically
// (otel-ingest.md, substrate.md layer 1). Imports nothing at runtime (the data
// files are bundled inline) and does no I/O.
export {
  DB_ERROR_REDACTED,
  DbErrorMessages,
  MIN_REMEMBERED,
  grpcStatusLine,
  isDbClientSpan,
  isDbErrorType,
  isRedactedText,
  redactDbErrorText,
  redactGrpcErrorText,
  redactStackText,
  stackMessageText,
  type DbErrorEvent,
  type DbErrorSpan,
  type RedactOptions,
} from './db-error.js'
export { CHECK_ATTRIBUTE, isCheckAgent, isCheckRequest } from './check-agent.js'
export { MAX_STATEMENT_CHARS, dialectOf, maskJsonStatement, maskSqlStatement } from './sql-mask.js'
export { maskStatementAttributes, statementsAreMasked } from './statement.js'
