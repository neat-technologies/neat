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
 * a route by its template, a flow step by its `flow:<12hex> n/k METHOD template` name, an
 * Electron window by its open order.
 */
export const UiPageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('route'), template: z.string() }),
  z.object({ kind: z.literal('flow'), flow: z.string(), step: z.string() }),
  // An Electron window, by the order it opened in (`window:N`), never by title or URL.
  z.object({ kind: z.literal('window'), n: z.number().int().positive() }),
])
export type UiPage = z.infer<typeof UiPageSchema>

/** The pages for one platform and engine: the visited ones, how many were planned before the cap, and the flows the deny list skipped. */
export const UiPagePlanSchema = z.object({
  pages: z.array(UiPageSchema),
  total: z.number().int().nonnegative(),
  // Accepted flows base's deny list skipped at run time, whole (recon-flows.md section 5).
  // Their steps still count in `total`, so the coverage note shows they weren't visited.
  denied: z.array(z.object({ flow: z.string(), reason: z.literal('destructive-get') })),
})
export type UiPagePlan = z.infer<typeof UiPagePlanSchema>

/** The engines a UI run drives (recon-ui.md section 4). Electron runs its own Chromium. */
export const UiEngineSchema = z.enum(['chromium', 'webkit', 'firefox', 'electron'])
export type UiEngine = z.infer<typeof UiEngineSchema>

/** A page differs when more than this share of its pixels changed (recon-ui.md section 5). */
export const UI_VISUAL_MAX_DIFF_RATIO = 0.001

/**
 * What one side's driver saw on one page (recon-ui.md sections 6 and 7). Names, classes and
 * counts only: never a URL, page text, a window title, a console message or an image.
 * - `broke`: navigation failed, the answer was 5xx or never came, or the page threw an uncaught error.
 * - `statusClass`: null when no answer came (and for an Electron window, which has no status).
 * - `captured`: whether a screenshot was taken, for the diff.
 */
export const UiPageResultSchema = z.object({
  page: UiPageSchema,
  outcome: z.enum(['loaded', 'broke']),
  statusClass: z.enum(['2xx', '3xx', '4xx', '5xx']).nullable(),
  consoleErrors: z.number().int().nonnegative(),
  captured: z.boolean(),
  /** The screenshot's file name, when captured: a bare name, never a path. Pairing reads it, never the result's position. */
  shot: z.string().regex(/^[a-z]+(?:-[a-z]+)*-\d{3}\.png$/).optional(),
  /**
   * Where the page went: `sign-in` when it was sent there at any point while open, judged pages included (neat#2751).
   * `redirect` is a declared page that ended on another path (neat#2452). Never the path.
   */
  landed: z.enum(['sign-in', 'redirect']).optional(),
})
export type UiPageResult = z.infer<typeof UiPageResultSchema>

/** One platform and engine's pages on one side. `device` names the emulated phone for mobile-web. */
export const UiEngineRunSchema = z.object({
  platform: UiPlatformSchema,
  engine: UiEngineSchema,
  device: z.string().optional(),
  pages: z.array(UiPageResultSchema),
})
export type UiEngineRun = z.infer<typeof UiEngineRunSchema>

/** One side's result, as the driver script returns it. */
export const UiSideResultSchema = z.object({ runs: z.array(UiEngineRunSchema) })
export type UiSideResult = z.infer<typeof UiSideResultSchema>

/** One page's comparison, base against head on the same platform and engine. `ratio` is null when either side has no screenshot. */
export const UiComparisonSchema = z.object({
  platform: UiPlatformSchema,
  engine: UiEngineSchema,
  page: UiPageSchema,
  ratio: z.number().min(0).max(1).nullable(),
})
export type UiComparison = z.infer<typeof UiComparisonSchema>

/** The UI driver's answer in visit mode (recon-ui.md section 2): one side's runs, nothing else. */
export const UiDriverVisitOutputSchema = z.object({ runs: UiSideResultSchema.shape.runs }).strict()

/** The UI driver's answer in compare mode: one comparison per entry, nothing else. */
export const UiDriverCompareOutputSchema = z.object({ comparisons: z.array(UiComparisonSchema) }).strict()
