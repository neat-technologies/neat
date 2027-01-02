// Keeps Prisma's tracing from stopping the app (sdk-install.md, Prisma; #2752).
//
// `@prisma/instrumentation` hands Prisma's client a tracing helper on `globalThis` when it is enabled
// (`PRISMA_INSTRUMENTATION`, and a versioned `V<n>_PRISMA_INSTRUMENTATION` in later releases), and the client calls
// it around every query. Some of those calls run in the query engine's callback, outside any request, where nothing
// in the app can catch an error. One that throws there stops the process (measured: @prisma/instrumentation 5.22.0
// builds engine spans with its own OpenTelemetry SDK 1.x Span class, which throws on NEAT's SDK 2.x tracer:
// "parentTracer.getSpanLimits is not a function").
//
// NEAT wraps the helper right after the instrumentation enables it. The first tracing call that throws turns Prisma's
// tracing off for the rest of the process, says so once, and the query goes on untraced. An error from the app's own
// query still reaches the app unchanged.

const HELPER_KEY = /(?:^|_)PRISMA_INSTRUMENTATION$/
// What a disabled helper hands Prisma as a trace parent, as Prisma's own disabled helper does.
const DISABLED_TRACE_PARENT = '00-10-10-00'

interface TracingHelper {
  isEnabled?: () => boolean
  getTraceParent?: (ctx?: unknown) => string
  createEngineSpan?: (...args: unknown[]) => void
  dispatchEngineSpans?: (...args: unknown[]) => void
  getActiveContext?: () => unknown
  runInChildSpan?: (options: unknown, callback: (...args: unknown[]) => unknown) => unknown
  [key: string]: unknown
}

const GUARDED = Symbol.for('neat.prisma-guard')

// #2753: Prisma's instrumentation ends a query's span the same way whether the query succeeded or failed, so a query
// that fails and is caught by the app leaves no error in the trace. The operation span (prisma:client:operation, one
// per model or raw call) gets the failure here, before Prisma ends it: an error status, `error.type`, and an
// exception event, each carrying only the error's class and Prisma's code (P2010, P2021). Never the message, which
// can hold the query's values.
interface SpanLike {
  setStatus?: (status: { code: number; message?: string }) => unknown
  setAttribute?: (key: string, value: unknown) => unknown
  addEvent?: (name: string, attributes?: Record<string, unknown>) => unknown
  isRecording?: () => boolean
}

const SPAN_STATUS_ERROR = 2

function operationName(options: unknown): string | undefined {
  const name = typeof options === 'string' ? options : (options as { name?: unknown } | null)?.name
  return typeof name === 'string' ? name : undefined
}

function markFailed(span: unknown, error: unknown): void {
  const s = span as SpanLike | undefined
  if (!s || typeof s.setStatus !== 'function') return
  try {
    if (typeof s.isRecording === 'function' && !s.isRecording()) return
    const e = error as { name?: unknown; code?: unknown; constructor?: { name?: unknown } } | null
    const kind = typeof e?.name === 'string' && e.name ? e.name : typeof e?.constructor?.name === 'string' ? e.constructor.name : 'Error'
    const code = typeof e?.code === 'string' && /^P\d{4}$/.test(e.code) ? e.code : undefined
    const label = code ? `${kind} ${code}` : kind
    s.setStatus({ code: SPAN_STATUS_ERROR, message: label })
    s.setAttribute?.('error.type', code ?? kind)
    s.addEvent?.('exception', { 'exception.type': kind, 'exception.message': label })
  } catch {
    // Marking is best effort; it never changes what the app gets.
  }
}

export interface PrismaGuardState {
  off: boolean
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  v !== null && (typeof v === 'object' || typeof v === 'function') && typeof (v as { then?: unknown }).then === 'function'

function guardHelper(helper: TracingHelper, state: PrismaGuardState, warn: (message: string) => void): TracingHelper {
  if ((helper as Record<symbol, unknown>)[GUARDED]) return helper
  const turnOff = (err: unknown) => {
    if (state.off) return
    state.off = true
    // The error's class only: its text can carry a query's values.
    const e = err as { name?: unknown; constructor?: { name?: unknown } } | null
    const kind = typeof e?.name === 'string' && e.name ? e.name : typeof e?.constructor?.name === 'string' ? e.constructor.name : typeof err
    warn(`[neat] Prisma's tracing failed (${kind}), so NEAT turned it off: the app runs on, and its Prisma queries won't be traced. (#2752)`)
  }
  // A promise a tracing-only call hands back: its rejection turns tracing off and goes nowhere else.
  const swallow = (value: unknown): void => {
    if (isThenable(value)) (value as Promise<unknown>).then(undefined, (err) => turnOff(err))
  }
  const guarded: TracingHelper = {
    [GUARDED]: true,
    isEnabled() {
      if (state.off) return false
      try {
        return helper.isEnabled ? helper.isEnabled() : false
      } catch (err) {
        turnOff(err)
        return false
      }
    },
    getTraceParent(ctx?: unknown) {
      if (state.off) return DISABLED_TRACE_PARENT
      try {
        return helper.getTraceParent ? helper.getTraceParent(ctx) : DISABLED_TRACE_PARENT
      } catch (err) {
        turnOff(err)
        return DISABLED_TRACE_PARENT
      }
    },
    createEngineSpan(...args: unknown[]) {
      if (state.off) return
      try {
        swallow(helper.createEngineSpan?.(...args))
      } catch (err) {
        turnOff(err)
      }
    },
    dispatchEngineSpans(...args: unknown[]) {
      if (state.off) return
      try {
        swallow(helper.dispatchEngineSpans?.(...args))
      } catch (err) {
        turnOff(err)
      }
    },
    getActiveContext() {
      if (state.off) return undefined
      try {
        return helper.getActiveContext?.()
      } catch (err) {
        turnOff(err)
        return undefined
      }
    },
    // The app's query runs inside this call, so it must never run twice. Tracing that fails before the query starts:
    // the query runs once, untraced. Tracing that fails once the query has started, or while it finishes: the app gets
    // the query's own first result or error, and nothing runs again.
    runInChildSpan(options: unknown, callback: (...args: unknown[]) => unknown) {
      if (state.off || !helper.runInChildSpan) return callback()
      let called = false
      let outcome: { value: unknown } | { error: unknown } | undefined
      // Prisma hands the callback the span it opened for this step; only the operation span is marked (#2753).
      const marks = operationName(options) === 'operation'
      const inner = (...args: unknown[]) => {
        // The app's query runs once, whatever the helper does: a second call hands back the first outcome.
        if (called) {
          if (outcome && 'error' in outcome) throw outcome.error
          return outcome ? outcome.value : undefined
        }
        called = true
        try {
          let value = callback(...args)
          if (marks && isThenable(value)) {
            const span = args[0]
            value = (value as Promise<unknown>).then(
              (v) => v,
              (error) => {
                markFailed(span, error)
                throw error
              },
            )
          }
          outcome = { value }
          return value
        } catch (error) {
          if (marks) markFailed(args[0], error)
          outcome = { error }
          throw error
        }
      }
      let result: unknown
      try {
        result = helper.runInChildSpan(options, inner)
      } catch (err) {
        if (!called) {
          turnOff(err)
          return callback()
        }
        // Thrown after the query ran: the query's own outcome, never tracing's error.
        if (outcome && 'error' in outcome && outcome.error === err) throw err
        turnOff(err)
        if (outcome && 'error' in outcome) throw outcome.error
        return outcome ? outcome.value : undefined
      }
      if (!called && isThenable(result)) {
        // The helper handed back a promise before running the query. If it rejects and the query still hasn't run, the
        // query runs once, untraced; if the query ran meanwhile, the app gets its outcome.
        return (result as Promise<unknown>).then(
          (value) => value,
          (err) => {
            if (!called) {
              turnOff(err)
              return callback()
            }
            if (outcome && 'error' in outcome) {
              if (outcome.error !== err) turnOff(err)
              throw outcome.error
            }
            turnOff(err)
            return outcome?.value
          },
        )
      }
      if (!called || !outcome || !isThenable(result)) return result
      if ('error' in outcome) return result
      const own = outcome.value
      // The query gave a plain value but tracing handed back a promise that rejects: the app gets the value.
      if (!isThenable(own)) {
        return (result as Promise<unknown>).then(
          (value) => value,
          (err) => {
            turnOff(err)
            return own
          },
        )
      }
      // Both the helper's promise and the query's own are pending. The app gets the query's outcome; a rejection that
      // comes from tracing alone turns tracing off and is dropped.
      return (result as Promise<unknown>).then(
        (value) => value,
        (err) =>
          (own as Promise<unknown>).then(
            (value) => {
              turnOff(err)
              return value
            },
            (queryError) => {
              if (queryError !== err) turnOff(err)
              throw queryError
            },
          ),
      )
    },
  }
  // Anything else on the helper passes through unchanged.
  return new Proxy(guarded, {
    get(target, key, receiver) {
      if (key in target) return Reflect.get(target, key, receiver)
      const value = helper[key as string]
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(helper) : value
    },
  })
}

// Wraps every Prisma tracing helper on globalThis. Safe to call again: a wrapped helper is left as it is.
export function guardPrismaHelpers(
  state: PrismaGuardState,
  warn: (message: string) => void,
  scope: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): void {
  for (const key of Object.keys(scope)) {
    if (!HELPER_KEY.test(key)) continue
    const holder = scope[key] as { helper?: TracingHelper } | undefined
    if (holder && typeof holder === 'object' && holder.helper && typeof holder.helper === 'object') {
      holder.helper = guardHelper(holder.helper, state, warn)
    }
  }
}

// Wraps the instrumentation's enable() so the helper it sets is guarded as soon as it exists.
export function guardPrismaInstrumentation(
  instrumentation: unknown,
  warn: (message: string) => void = console.warn,
  scope?: Record<string, unknown>,
): void {
  const inst = instrumentation as { enable?: (...args: unknown[]) => unknown } | null
  if (!inst || typeof inst.enable !== 'function') return
  const state: PrismaGuardState = { off: false }
  const enable = inst.enable.bind(inst)
  inst.enable = (...args: unknown[]) => {
    const result = enable(...args)
    try {
      guardPrismaHelpers(state, warn, scope)
    } catch {
      // Guarding is best effort; it never stops the instrumentation from enabling.
    }
    return result
  }
  // Some versions enable in their constructor.
  try {
    guardPrismaHelpers(state, warn, scope)
  } catch {
    // as above
  }
}
