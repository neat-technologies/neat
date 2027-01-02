import { QaConfigSchema, type QaConfig } from '@neat.is/types'
import { readRepoJson } from './repo-json.js'
import { neatJsonState, qaFromNeatJson } from './neat-json-read.js'

// The repo's own QA file, `.neat/qa.json` (#1777). It is how a repo tells the sandbox what
// NEAT cannot read from the code: how the app starts, where it listens, when it is ready,
// and the steps to run against it. Every field is optional; what is missing falls back to
// what the checkout itself declares.

export const QA_CONFIG_PATH = '.neat/qa.json'

export {
  CASES_LIMIT,
  QaCaseSchema,
  QaConfigSchema,
  QaStepSchema,
  STEPS_LIMIT,
  type CaseEffect,
  type CaseFault,
  type QaCase,
  type QaConfig,
  type QaStep,
} from '@neat.is/types'

export type QaConfigResult = { ok: true; config: QaConfig } | { ok: false; reason: string }

export type AppConfig = NonNullable<QaConfig['app']>

/**
 * How `dir`'s app is started. `configDir` is base's checkout: its `app.start` decides for both sides,
 * with its whole `app` block when head's start differs (sandbox-qa.md section 4, neat#2548).
 */
export async function readAppConfig(dir: string, configDir = dir): Promise<{ ok: true; app: AppConfig } | { ok: false; reason: string }> {
  const own = await readQaConfig(dir)
  if (!own.ok) return own
  const base = configDir === dir ? own : await readQaConfig(configDir)
  if (!base.ok) return { ok: false, reason: `${base.reason} (base)` }
  return { ok: true, app: (base.config.app?.start === own.config.app?.start ? own : base).config.app ?? {} }
}

/** Whether base's `.neat/qa.json` names the app to start, which wins over a compose file (sandbox-qa.md section 3). */
export async function namesAppStart(baseDir: string): Promise<boolean> {
  const base = await readQaConfig(baseDir)
  return base.ok && base.config.app?.start !== undefined
}

/** Said by every check that starts the app when a change adds, changes or removes `app.start`. */
export const APP_START_AFTER_MERGE = 'the change to app.start takes effect after the merge'

/** Whether a step or case asks for the compose services by name. */
export const namesCompose = (item: { service?: string; profiles?: readonly string[] }): boolean => item.service !== undefined || (item.profiles?.length ?? 0) > 0

/** Read the QA file from a checkout. A missing file is an empty config; a malformed one is an error. */
export async function readQaConfig(dir: string): Promise<QaConfigResult> {
  // A valid neat.json holds these settings (ADR-333). Without one, or with a broken one, the old file.
  const settings = await neatJsonState(dir)
  const fromNeatJson = settings.state === 'ok' ? qaFromNeatJson(settings.value) : undefined
  if (fromNeatJson !== undefined) return { ok: true, config: fromNeatJson }
  const read = await readRepoJson(dir, QA_CONFIG_PATH, QaConfigSchema)
  if (!read.found) return { ok: true, config: {} }
  return read.ok ? { ok: true, config: read.value } : { ok: false, reason: read.reason }
}

/** The requests `dir`'s declared steps and cases send: upper-case method, and the path without its query. None for a file that can't be read. */
export async function declaredRequests(dir: string): Promise<Array<{ method: string; path: string }>> {
  const qa = await readQaConfig(dir)
  if (!qa.ok) return []
  return [...(qa.config.steps ?? []), ...(qa.config.cases ?? [])].flatMap(({ request }) =>
    request?.path === undefined ? [] : [{ method: (request.method ?? 'GET').toUpperCase(), path: request.path.split(/[?#]/)[0]! }],
  )
}
