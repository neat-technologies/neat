// Sends a request's spans before the platform pauses the instance
// (sdk-install.md, Platforms that pause; #2665).
//
// Vercel pauses a function once its last request has finished, and the batch
// processor's timer stops with it. `waitUntil` keeps the instance awake until a
// promise settles, without holding the response. It is taken when the request's
// server span starts: that span can end after the response has gone, when the
// platform may no longer accept it.
import { diag, SpanKind, type SpanContext } from '@opentelemetry/api'

type WaitUntil = (promise: Promise<unknown>) => void

interface RequestSpan {
  kind: number
  parentSpanContext?: SpanContext
  spanContext(): SpanContext
}

export const PAUSE_FLUSH_MS = 2000
export const PAUSE_HOLD_MS = 30_000

// What `@vercel/functions` and `@vercel/otel` read. Not a documented name, so
// anything unexpected about it means no flush, never an error.
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context')

// Only `waitUntil` is read off the context: the same object carries the
// request's headers and a platform token, and must not be kept or logged.
function platformWaitUntil(): WaitUntil | undefined {
  try {
    const reader = (globalThis as unknown as Record<symbol, { get?: () => { waitUntil?: unknown } | undefined } | undefined>)[
      REQUEST_CONTEXT
    ]
    const waitUntil = reader?.get?.()?.waitUntil
    return typeof waitUntil === 'function' ? (waitUntil as WaitUntil) : undefined
  } catch {
    return undefined
  }
}

// One incoming request: its server spans still open, and the hold on the
// instance (`release` ends it; unset when nothing is held).
interface Request {
  open: number
  waitUntil?: WaitUntil
  release?: () => void
  holdTimer?: NodeJS.Timeout
}

export class NeatPauseFlushProcessor {
  // Keyed by the span context object a child span is handed as its parent, so a
  // nested server span finds its request and nothing needs cleaning up.
  private readonly requests = new WeakMap<SpanContext, Request>()
  private running: Promise<void> | undefined
  private queued: Promise<void> | undefined

  constructor(
    private readonly flush: () => Promise<unknown>,
    private readonly flushMs: number = PAUSE_FLUSH_MS,
    private readonly holdMs: number = PAUSE_HOLD_MS,
  ) {}

  onStart(span: RequestSpan): void {
    if (!(REQUEST_CONTEXT in globalThis)) return
    const parent = span.parentSpanContext
    let request = parent && !parent.isRemote ? this.requests.get(parent) : undefined
    if (span.kind === SpanKind.SERVER) {
      request ??= { open: 0 }
      request.open++
      // An outer server span can start before the platform has set the context.
      if (!request.waitUntil) this.hold(request)
    }
    if (request) this.requests.set(span.spanContext(), request)
  }

  onEnd(span: RequestSpan): void {
    if (span.kind !== SpanKind.SERVER) return
    const request = this.requests.get(span.spanContext())
    if (!request || --request.open > 0 || !request.waitUntil) return
    clearTimeout(request.holdTimer)
    // Held too long and let go: ask again, for the flush alone.
    const release = request.release ?? this.keepAwake(request.waitUntil)
    request.waitUntil = request.release = request.holdTimer = undefined
    if (!release) return
    // A turn later: the exporter's processor has this span by then, and a
    // response written in the same turn goes out first.
    setImmediate(() => {
      const limit = setTimeout(release, this.flushMs)
      void this.sharedFlush().then(() => {
        clearTimeout(limit)
        release()
      })
    })
  }

  private hold(request: Request): void {
    const waitUntil = platformWaitUntil()
    const release = waitUntil && this.keepAwake(waitUntil)
    if (!release) return
    request.waitUntil = waitUntil
    request.release = release
    request.holdTimer = setTimeout(() => {
      request.release = undefined
      release()
    }, this.holdMs)
    request.holdTimer.unref?.()
  }

  // Returns what lets the instance go, or undefined when the platform refused.
  private keepAwake(waitUntil: WaitUntil): (() => void) | undefined {
    let release: (() => void) | undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    try {
      waitUntil(held)
      return release
    } catch {
      return undefined
    }
  }

  // One flush at a time. Requests that end during one share the next, so a busy
  // instance never reaches the exporter's limit on concurrent sends.
  private sharedFlush(): Promise<void> {
    if (!this.running) return (this.running = this.flushNow())
    return (this.queued ??= this.running.then(() => {
      this.queued = undefined
      return (this.running = this.flushNow())
    }))
  }

  private async flushNow(): Promise<void> {
    try {
      await this.flush()
    } catch (err) {
      // Reported through diag, like a failed export on exit (exit.ts).
      diag.error('span export at the end of a request failed', err)
    }
    if (!this.queued) this.running = undefined
  }

  forceFlush(): Promise<void> {
    return Promise.resolve()
  }
  shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
