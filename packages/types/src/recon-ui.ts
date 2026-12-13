import { z } from 'zod'

// Recon's UI drivers (recon-ui.md, Recon J4, neat-infra#508). Client platforms, never the
// hosting platform `ServiceNode.platform` holds (ADR-133).

/** The client platforms Recon drives today (recon-ui.md section 1). */
export const UI_PLATFORMS = ['web', 'mobile-web', 'electron'] as const
export const UiPlatformSchema = z.enum(UI_PLATFORMS)
export type UiPlatform = z.infer<typeof UiPlatformSchema>

/** Names a suite may use that have no driver yet. They're noted, never judged. */
export const RESERVED_UI_PLATFORMS = ['android', 'ios', 'desktop-native'] as const
export type ReservedUiPlatform = (typeof RESERVED_UI_PLATFORMS)[number]

/** One platform the code shows for one service, with the marker that chose it. */
export const UiPlatformPickSchema = z.object({
  platform: UiPlatformSchema,
  service: z.string(),
  marker: z.string(),
})
export type UiPlatformPick = z.infer<typeof UiPlatformPickSchema>

/**
 * A run's UI platforms (recon-ui.md section 1).
 * - `platforms`: the built platforms to judge, the code's picks plus the suite's, sorted.
 * - `picks`: what the code showed, per service, for the run's evidence.
 * - `reserved`: reserved names the suite gave, noted as not built yet.
 * - `unknownNames`: names the run doesn't know, which make the run's plan unknown.
 * `ui` and `visual` run only when `platforms` is non-empty.
 */
export const UiPlatformPlanSchema = z.object({
  platforms: z.array(UiPlatformSchema),
  picks: z.array(UiPlatformPickSchema),
  reserved: z.array(z.enum(RESERVED_UI_PLATFORMS)),
  unknownNames: z.array(z.string()),
})
export type UiPlatformPlan = z.infer<typeof UiPlatformPlanSchema>

/** At most this many pages per platform and engine (recon-ui.md section 3). */
export const UI_PAGE_CAP = 25

/**
 * One page a UI run visits (recon-ui.md section 3), named so no concrete path appears:
 * a route by its template, a flow step by its `flow:<12hex> n/k METHOD template` name.
 */
export const UiPageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('route'), template: z.string() }),
  z.object({ kind: z.literal('flow'), flow: z.string(), step: z.string() }),
])
export type UiPage = z.infer<typeof UiPageSchema>

/** The pages for one platform and engine: the visited ones, and how many were planned before the cap. */
export const UiPagePlanSchema = z.object({
  pages: z.array(UiPageSchema),
  total: z.number().int().nonnegative(),
})
export type UiPagePlan = z.infer<typeof UiPagePlanSchema>
