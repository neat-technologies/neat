import type { BeforeStart } from './app.js'
import type { Exec } from './docker.js'
import { startSeededPostgres, type SeededDatabase } from './seeded-postgres.js'

// The run's seeded Postgres beside one app, for the checks that only need it there: `routes` and `ui`
// (sandbox-qa.md section 10, neat#2671). `cases` starts its own, because it also counts rows in it.

/** One app's database: what starts it, and what happened. */
export interface DatabaseBeside {
  beforeStart: BeforeStart
  /** How long the last start took, for a caller that has to fit another one in the time left. */
  tookMs(): number
  /** Why the database couldn't be given, or null. */
  failed(): string | null
  /** A new database in place of this one, with only the seed in it. Stop the app first. False when it couldn't be given. */
  renew(): Promise<boolean>
}

/** The database base's suite asks for, for one app, or null when it asks for none. */
export function databaseBeside(wanted: SeededDatabase, checkout: string): DatabaseBeside | null {
  if (wanted.ok && wanted.seed === null) return null
  let on: { exec: Exec; network: string } | null = null
  let drop: () => Promise<void> = async () => undefined
  let failed: string | null = null
  let tookMs = 0
  const start = async (): Promise<boolean> => {
    if (!wanted.ok || wanted.seed === null || !on) {
      failed = wanted.ok ? "the run's database has nothing to start on" : wanted.detail
      return false
    }
    const at = Date.now()
    const db = await startSeededPostgres({ ...on, checkout, sql: wanted.seed.sql })
    tookMs = Date.now() - at
    drop = db.teardown
    failed = db.ok ? null : db.detail
    return db.ok
  }
  return {
    beforeStart: async ({ exec, network }) => {
      on = { exec, network }
      if (await start()) return { teardown: () => drop() }
      // A step that failed gets no teardown from the app's run.
      await drop()
      return { failed: failed ?? "the run's database could not be started" }
    },
    tookMs: () => tookMs,
    failed: () => failed,
    renew: async () => {
      await drop()
      return start()
    },
  }
}
