// @neat.is/otel-node — the runtime-attachment form of NEAT's Node call-site
// stamper. Attach it with `node --require @neat.is/otel-node/register` (CJS) or
// `node --import @neat.is/otel-node/register` (ESM); NEAT's OBSERVED spans then
// carry `code.file.path` / `code.line.number` / `code.function.name` and fuse to
// the static symbol graph — with no edit to the app's source.
export { wire, warnInactive, addSpanProcessor, addSpanProcessorFirst, tracingDisabled } from './wire.js'
export { flushOnExit, DEFAULT_EXIT_FLUSH_MS } from './exit.js'
export { applyNeatEnv, endpointFromDaemonRecord, loadExtraInstrumentations, loadRedactor } from './env.js'
export type { RedactProcessor } from './env.js'
export type { WireDeps } from './wire.js'
export { NeatCallSiteSpanProcessor, pickUserFrame } from './processor.js'
export {
  NeatQueryStripSpanProcessor,
  stripQuery,
  stripQueryAttributes,
  stripQueryEnabled,
  stripClientAttributes,
  stripClientEnabled,
  stripPathEnabled,
  stripRedisEnabled,
  templateServerPath,
  stripPushPath,
  stripRedisArguments,
} from './privacy.js'
export { honestServerRoute } from './route.js'
export { installFacades } from './facades/index.js'
export type { UserFrame } from './processor.js'
export type { ModuleLoaders } from './facades/kit.js'
export { PostgresJsInstrumentation, statementOf } from './instrumentations/postgres-js.js'
export { MongodbCoreInstrumentation, splitNamespace, commandName } from './instrumentations/mongodb-core.js'
export { OpenFeatureInstrumentation, flagEvaluationHook, flagEventAttributes, FLAG_EVENT } from './instrumentations/openfeature.js'
export { warnOnFirstExportFailure } from './export-warning.js'
export { skipToolingProcess, matchToolingEntry, normaliseEntry, TOOLING_PROCESSES } from './tooling.js'
export type { ToolingProcess } from './tooling.js'
