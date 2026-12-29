import { z } from 'zod'

// The span meter's read (ADR-316, otel-ingest.md §Span meter): OBSERVED spans a
// daemon ingested per UTC day. `days` sums the boots. `boots` is each daemon
// boot's own days, so a reader that keeps the highest count per (day, bootId)
// never lowers a day after a restart. Counts only.
export const SpanMeterDaySchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  spans: z.number().int().nonnegative(),
})
export type SpanMeterDay = z.infer<typeof SpanMeterDaySchema>

export const SpanMeterBootSchema = z.object({
  bootId: z.string().min(1),
  current: z.boolean(),
  days: z.array(SpanMeterDaySchema),
})
export type SpanMeterBoot = z.infer<typeof SpanMeterBootSchema>

export const SpanMeterReadSchema = z.object({
  days: z.array(SpanMeterDaySchema),
  boots: z.array(SpanMeterBootSchema),
})
export type SpanMeterRead = z.infer<typeof SpanMeterReadSchema>
