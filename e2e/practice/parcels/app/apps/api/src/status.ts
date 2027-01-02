export const STATUSES = ['at the depot', 'out for delivery', 'delivered'] as const
export type Status = (typeof STATUSES)[number]

/** The status a request body asks for, or null when it isn't one a parcel can have. */
export function parseStatus(body: unknown): Status | null {
  const { status } = (body ?? {}) as Record<string, unknown>
  return STATUSES.find((s) => s === status) ?? null
}
