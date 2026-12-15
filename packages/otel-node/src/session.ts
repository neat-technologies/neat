import { context, propagation, type Context } from '@opentelemetry/api'

// The OTel `session.id` a Recon flow is tied by (recon-flows.md section 1, neat#1984). An app
// may carry it in W3C baggage rather than on its spans (the OpenTelemetry demo's load
// generator does), and NEAT ingest reads it only off a span. So copy that one key from the
// active baggage onto each span as it starts. Every other baggage entry, `enduser.id`
// included, is left where it is.

export const SESSION_ID = 'session.id'

interface MutableSpan {
  attributes: Record<string, unknown>
  setAttribute(key: string, value: string): unknown
}

export class NeatSessionIdSpanProcessor {
  onStart(span: MutableSpan, parentContext?: Context): void {
    if (span.attributes[SESSION_ID] !== undefined) return
    const value = propagation.getBaggage(parentContext ?? context.active())?.getEntry(SESSION_ID)?.value
    if (typeof value === 'string' && value.length > 0) span.setAttribute(SESSION_ID, value)
  }
  onEnd(): void {}
  forceFlush(): Promise<void> {
    return Promise.resolve()
  }
  shutdown(): Promise<void> {
    return Promise.resolve()
  }
}
