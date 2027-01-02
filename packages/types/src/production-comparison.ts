// What a Recon run is told about production, and what it answers (production-comparison.md, ADR-349).

import { z } from 'zod'

/** The most routes the list carries, the most called first. */
export const PRODUCTION_ROUTES_MAX = 2000
/** How long after its last use a route still counts as used. */
export const PRODUCTION_USE_DAYS = 30
/** The newest use older than this makes a comparison `old`. */
export const PRODUCTION_OLD_DAYS = 7
/** The most routes a comparison names. */
export const PRODUCTION_ITEMS_MAX = 50

const time = z.string().datetime()
const count = z.number().int().nonnegative()
const method = z.string().regex(/^[A-Z]{1,16}$/)
const template = z.string().min(1).max(500)

/** A route or page production used. `calls` orders the list and never leaves the gate. */
export const ProductionRouteSchema = z.object({
  service: z.string().min(1).max(200),
  method,
  pathTemplate: template,
  page: z.literal(true).optional(),
  /** No code of the project declares it, so `service` is only the name its traces use. */
  seenOnly: z.literal(true).optional(),
  calls: count,
  lastSeenAt: time,
})
export type ProductionRoute = z.infer<typeof ProductionRouteSchema>

export const ProductionNoDataReasonSchema = z.enum(['never-seen', 'quiet', 'no-production-environment'])
export type ProductionNoDataReason = z.infer<typeof ProductionNoDataReasonSchema>

/** `GET /graph/production-routes`. */
export const ProductionRoutesSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('routes'),
    environment: z.string().min(1).max(200),
    readAt: time,
    /** When NEAT first saw anything in that environment. */
    watchedSince: time.optional(),
    lastSeenAt: time,
    routes: z.array(ProductionRouteSchema).min(1).max(PRODUCTION_ROUTES_MAX),
    leftOut: count,
  }),
  z.object({ state: z.literal('none'), reason: ProductionNoDataReasonSchema, readAt: time }),
])
export type ProductionRoutes = z.infer<typeof ProductionRoutesSchema>

/** What `neat gate --production <file>` reads: the daemon's answer, or that NEAT couldn't get it. */
export const ProductionInputSchema = z.union([ProductionRoutesSchema, z.object({ state: z.literal('unreadable') })])
export type ProductionInput = z.infer<typeof ProductionInputSchema>

export const ProductionResultSchema = z.enum(['removed', 'breaks', 'works', 'not-checked'])
export const ProductionWhySchema = z.enum(['changes-data', 'deletes-data', 'needs-sign-in', 'page', 'no-record', 'fails-already', 'not-certain'])
export type ProductionWhy = z.infer<typeof ProductionWhySchema>

export const ProductionItemSchema = z.object({
  method,
  pathTemplate: template,
  page: z.literal(true).optional(),
  used: z.boolean(),
  lastSeenAt: time.optional(),
  result: ProductionResultSchema,
  /** On a removed route NEAT never called, so only the code says it's gone. */
  notCalled: z.literal(true).optional(),
  why: ProductionWhySchema.optional(),
})
export type ProductionItem = z.infer<typeof ProductionItemSchema>

/** A run's comparison with production: `recon-observed-breaks`' evidence, and the callback's `productionComparison`. */
export const ProductionComparisonSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('compared'),
    environment: z.string().min(1).max(200),
    readAt: time,
    watchedSince: time.optional(),
    lastSeenAt: time,
    old: z.literal(true).optional(),
    used: count,
    checked: count,
    working: count,
    broken: count,
    removed: count,
    removedUnused: count,
    notMatched: count,
    items: z.array(ProductionItemSchema).max(PRODUCTION_ITEMS_MAX),
    itemsLeftOut: count,
  }),
  z.object({ state: z.literal('no-data'), reason: ProductionNoDataReasonSchema }),
  z.object({ state: z.literal('unreadable') }),
])
export type ProductionComparison = z.infer<typeof ProductionComparisonSchema>
export type ComparedWithProduction = Extract<ProductionComparison, { state: 'compared' }>
