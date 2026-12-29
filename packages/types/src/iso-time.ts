import { z } from 'zod'

const isoTime = z.union([z.iso.datetime({ offset: true }), z.iso.datetime({ offset: true, precision: -1 })])

/** Whether a time someone else wrote is ISO 8601 with a zone. Seconds may be left out: a runner's clock often prints none. */
export const isIsoTime = (time: string): boolean => isoTime.safeParse(time).success
