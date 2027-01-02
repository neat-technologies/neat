import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GateContext } from '../gate-providers.js'
import { withSandboxedApp, type AppNotStarted, type AppOptions, type BootFailure } from './app.js'
import { readQaConfig } from './qa-config.js'

// A start that worked before the change and fails with it is a break (sandbox-qa.md section 5, ADR-348).

/** How each side says its app starts, and whether the change edits that. */
export interface Starts {
  base?: string
  head?: string
  /** `app.start` was added, changed or removed: `routes` starts each side in its own way. */
  settingChanged: boolean
  /** `app.start` names another command, and the change edits the scripts `npm start` runs. */
  scriptsChanged: boolean
}

const SCRIPTS = ['prestart', 'start', 'poststart', 'prebuild', 'build', 'postbuild'] as const
const RUNS_START = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?start\b/

async function scriptsOf(dir: string): Promise<Record<string, unknown>> {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')) as { scripts?: unknown } | null
    return typeof pkg?.scripts === 'object' && pkg.scripts !== null ? (pkg.scripts as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export async function readStarts(ctx: Pick<GateContext, 'baseDir' | 'headDir'>): Promise<Starts> {
  const [b, h] = [await readQaConfig(ctx.baseDir), await readQaConfig(ctx.headDir)]
  const base = b.ok ? b.config.app?.start : undefined
  const head = h.ok ? h.config.app?.start : undefined
  const settingChanged = b.ok && h.ok && base !== head
  let scriptsChanged = false
  if (!settingChanged && base !== undefined && !RUNS_START.test(base)) {
    const [was, now] = [await scriptsOf(ctx.baseDir), await scriptsOf(ctx.headDir)]
    // Without a start script on base there was no such start to break.
    scriptsChanged = typeof was['start'] === 'string' && SCRIPTS.some((s) => was[s] !== now[s])
  }
  return { ...(base !== undefined ? { base } : {}), ...(head !== undefined ? { head } : {}), settingChanged, scriptsChanged }
}

/** Head's failure compared with base's start, when the failure is about the app at all. */
const SETTINGS: ReadonlySet<BootFailure> = new Set(['bad-qa-config', 'outside-repo'])
export const aboutTheApp = (f: AppNotStarted): boolean => !f.vague && !SETTINGS.has(f.failure)

export type Verdict =
  | { is: 'break'; detail: string; notes: string[] }
  | { is: 'once'; detail: string; notes: string[] }
  | { is: 'unsure'; why: string; notes: string[] }

/** Base's app starts and head's didn't: start head once more before saying so, because one start can fail by chance. */
export async function confirmBreak(headDir: string, first: AppNotStarted, options: AppOptions, stopAt: number, tookMs: number): Promise<Verdict> {
  const late = "the run had no time left to start the change's app a second time, so NEAT can't say it fails every time"
  if (stopAt - Date.now() < tookMs * 1.1) return { is: 'unsure', why: late, notes: [] }
  const again = await withSandboxedApp(headDir, { ...options, stopAt }, async () => null)
  if (again.ok) return { is: 'once', detail: `the app didn't start with this change the first time (${first.detail}) and started the second time, so NEAT can't say whether this change broke it`, notes: again.notes }
  if (Date.now() >= stopAt) return { is: 'unsure', why: late, notes: again.notes }
  if (!aboutTheApp(again)) return { is: 'unsure', why: `a second start says nothing about the app: ${again.detail}`, notes: again.notes }
  return { is: 'break', detail: `the app starts without this change and not with it, twice: ${again.detail}`, notes: again.notes }
}

export type OwnStart = { said: 'both' | 'neither' } | { said: 'break'; detail: string } | { said: 'unknown'; why: string; failure?: BootFailure; once?: true }

/**
 * The start the package itself names, when `app.start` names another and the change edits it: head's, and base's
 * when head's fails. Base up and head down, twice, is a break.
 */
export async function startAsPackage(ctx: GateContext, optionsOf: (dir: string) => AppOptions, stopAt: number): Promise<OwnStart> {
  const own = (dir: string): AppOptions => ({ ...optionsOf(dir), packageStart: true, stopAt, configDir: dir })
  const at = Date.now()
  const late: OwnStart = { said: 'unknown', why: "this change edits how the app starts, and the run had no time left to start it that way" }
  if (stopAt - at < 60_000) return late
  const head = await withSandboxedApp(ctx.headDir, own(ctx.headDir), async () => null)
  if (head.ok) return { said: 'both' }
  if (Date.now() >= stopAt) return late
  if (!aboutTheApp(head)) return { said: 'unknown', why: `this change edits how the app starts, and NEAT couldn't start it that way: ${head.detail}`, failure: head.failure }
  const tookMs = Date.now() - at
  if (stopAt - Date.now() < tookMs * 1.1) return late
  const base = await withSandboxedApp(ctx.baseDir, own(ctx.baseDir), async () => null)
  if (!base.ok) {
    if (Date.now() >= stopAt) return late
    if (aboutTheApp(base)) return { said: 'neither' }
    return { said: 'unknown', why: `this change edits how the app starts, it doesn't start that way, and NEAT couldn't try it without the change: ${base.detail}`, failure: base.failure }
  }
  const sure = await confirmBreak(ctx.headDir, head, own(ctx.headDir), stopAt, tookMs)
  if (sure.is === 'break') return { said: 'break', detail: `this change edits how the app starts in package.json, and ${sure.detail}` }
  return sure.is === 'once' ? { said: 'unknown', why: sure.detail, once: true } : { said: 'unknown', why: sure.why }
}
