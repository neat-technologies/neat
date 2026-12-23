import { promises as fs } from 'node:fs'
import type { FastifyInstance } from 'fastify'

// The final-save marker (persistence.md §Final save; neat-infra#686).
//
// On a hosted tenant a sidecar backs `graph.json` up to the tenant's archive, and its last backup runs at
// shutdown, when the daemon is also stopping. Nothing ordered the two: a backup that read the file before the
// daemon's last save shipped the graph from the last periodic flush, and a scale to zero lost everything since.
//
// The marker makes the order explicit. The daemon removes it when it loads a slot and writes it after that
// slot's shutdown save has landed, so the file existing means: this graph file is final, and no daemon has
// started on it since. The sidecar waits for it before its last backup.

export const FINAL_SAVE_SUFFIX = '.final-save'

/** How long `stop()` waits for the listeners' open responses before it ends them. */
export const STOP_CLOSE_TIMEOUT_MS = 2_000

export function finalSaveMarkerPath(outPath: string): string {
  return `${outPath}${FINAL_SAVE_SUFFIX}`
}

/**
 * Whether this daemon writes the marker: only beside a sidecar, which the tenant template shows by handing the
 * daemon the sidecar's token. A local daemon has nobody waiting, so it leaves no extra file in `neat-out/`.
 */
export function finalSaveMarkerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NEAT_INCIDENT_DURABLE_TOKEN !== undefined && env.NEAT_INCIDENT_DURABLE_TOKEN.length > 0
}

/** A daemon is starting on this graph file, so it is no longer final. */
export async function clearFinalSaveMarker(outPath: string): Promise<void> {
  await fs.rm(finalSaveMarkerPath(outPath), { force: true })
}

/** The shutdown save to `outPath` has landed. Written whole, then renamed, so a reader never sees half of it. */
export async function writeFinalSaveMarker(outPath: string, now: () => number = Date.now): Promise<void> {
  const marker = finalSaveMarkerPath(outPath)
  const tmp = `${marker}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify({ at: new Date(now()).toISOString(), pid: process.pid })}\n`)
  await fs.rename(tmp, marker)
}

/**
 * One project's shutdown save, then its marker when `markFinal`. Neither step throws: a failure is logged as one
 * line naming the graph file and the step that failed (the error's message only, never graph contents), and a
 * failed save writes no marker. The sidecar's own "did not mark" line reads the same for a failed save and a
 * slow daemon; this line tells them apart.
 */
export async function saveThenMarkFinal(
  save: () => Promise<void>,
  outPath: string,
  markFinal: boolean,
  log: (line: string) => void = console.error,
): Promise<void> {
  try {
    await save()
  } catch (err) {
    log(`neatd: shutdown save of ${outPath} failed; no final-save marker written (${errorMessage(err)})`)
    return
  }
  if (!markFinal) return
  try {
    await writeFinalSaveMarker(outPath)
  } catch (err) {
    log(`neatd: shutdown save of ${outPath} landed but writing its final-save marker failed (${errorMessage(err)})`)
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Close a listener, waiting for its open responses only until `deadline`. Past it, the connections still open
 * are ended, so one slow read can't hold the shutdown save back. Returns whether it closed in time.
 */
export async function closeWithin(app: FastifyInstance, deadline: number, now: () => number = Date.now): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, deadline - now()))
  })
  const closed = app.close().then(() => true as const, () => true as const)
  const inTime = await Promise.race([closed, late])
  if (timer) clearTimeout(timer)
  if (!inTime) app.server.closeAllConnections()
  return inTime
}
