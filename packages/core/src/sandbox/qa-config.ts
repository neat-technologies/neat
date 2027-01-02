import { QaConfigSchema, isPlainKey, type QaConfig } from '@neat.is/types'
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

const ENV_PREFIX = 'app.env.'

/**
 * The `app` settings head changes and its run uses, as keys and never values, sorted (sandbox-qa.md section 4). None when
 * the start command differs, since base's whole block is used then, or when `compose` starts the app and none is used.
 * An `app.env` name is the repo's own text, so one that isn't a plain name is counted and not repeated.
 */
export function changedAppSettings(base: AppConfig = {}, head: AppConfig = {}, compose = false): string[] {
  if (base.start !== head.start || (compose && base.start === undefined)) return []
  const flat = (a: AppConfig): Map<string, unknown> =>
    new Map<string, unknown>([
      ['app.port', a.port],
      ['app.ready.path', a.ready?.path],
      ['app.ready.timeoutSeconds', a.ready?.timeoutSeconds],
      ...Object.entries(a.env ?? {}).map(([k, v]): [string, unknown] => [`${ENV_PREFIX}${k}`, v]),
    ])
  const was = flat(base)
  const is = flat(head)
  const changed = [...new Set([...was.keys(), ...is.keys()])].filter((k) => was.get(k) !== is.get(k)).sort()
  const plain = changed.filter((k) => !k.startsWith(ENV_PREFIX) || isPlainKey(k.slice(ENV_PREFIX.length)))
  const odd = changed.length - plain.length
  return odd === 0 ? plain : [...plain, `${odd} in app.env whose ${odd === 1 ? "name isn't" : "names aren't"} plain text`]
}

// A coverage note holds 200 characters, and the check's own words go first.
const SETTINGS_NOTE_CHARS = 140

/** The line that names them: all of them in `detail`, and as many as fit in `note`, with the rest counted. */
export function appSettingsLine(keys: readonly string[]): { detail: string; note: string } {
  const line = (named: readonly string[]): string => `this change also alters how the app is started: ${named.join(', ')}`
  let fit = keys.length
  const short = (): string => (fit === keys.length ? line(keys) : fit === 0 ? `this change also alters how the app is started: ${keys.length} ${keys.length === 1 ? 'setting' : 'settings'}` : `${line(keys.slice(0, fit))} and ${keys.length - fit} more`)
  while (fit > 0 && short().length > SETTINGS_NOTE_CHARS) fit--
  return { detail: line(keys), note: short() }
}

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
