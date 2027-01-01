// Flush spans when the instrumented process ends (#1353).
//
// The batch span processor holds spans for up to its schedule delay, so a
// process that finishes its work and exits on its own drops the last batch. For
// a short-lived process (a script, a CLI, a job, a test run) that is every span
// it made. On a natural exit (`beforeExit`) and on SIGTERM/SIGINT the SDK is
// shut down, which exports what's pending, under a bounded wait: an exporter
// that hangs must never hold a CLI open past `timeoutMs`.

import { diag } from '@opentelemetry/api'

interface Shutdownable {
  shutdown: () => Promise<unknown>
}

export const DEFAULT_EXIT_FLUSH_MS = 2000

export function flushOnExit(sdk: Shutdownable, timeoutMs: number = DEFAULT_EXIT_FLUSH_MS): void {
  // Resolves true when the flush ran out of time rather than finishing.
  let flushing: Promise<boolean> | undefined
  const flush = (): Promise<boolean> => {
    if (!flushing) {
      flushing = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(true), timeoutMs)
        timer.unref?.()
        Promise.resolve()
          .then(() => sdk.shutdown())
          // A failed last export is reported through diag, like one on the batch
          // timer, so the preload's one-time warning sees it (#1993). It never
          // throws into the app's exit.
          .catch((err: unknown) => diag.error('span export on exit failed', err))
          .then(() => {
            clearTimeout(timer)
            resolve(false)
          })
      })
    }
    return flushing
  }

  // The event loop drained: flush. A flush that finishes lets the exit happen
  // the normal way, so an app's own async cleanup in beforeExit still runs. Only
  // a flush that timed out (a hung export socket keeping the loop alive) forces
  // the exit, with the app's exit code.
  process.once('beforeExit', (code) => {
    void flush().then((timedOut) => {
      if (timedOut) process.exit(process.exitCode ?? code)
    })
  })

  // A signal: flush, then keep the signal's meaning. If the app has its own
  // handler it owns the exit; if ours was the only one, re-raise the signal so
  // the default (terminate with the signal) still happens.
  //
  // An app that owns the exit usually ends with process.exit (Next.js's
  // start-server closes the server, then exits 0), which would cut the export
  // off mid-flight and lose the last requests' spans (neat#2676). So once a
  // signal has started the flush, an exit the app asks for waits for it, still
  // bounded by `timeoutMs`, and then happens with the code the app gave.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      const alone = process.listenerCount(signal) === 0
      const done = flush()
      if (!alone) holdExitUntil(done)
      void done.then(() => {
        if (alone) process.kill(process.pid, signal)
      })
    })
  }
}

// Makes process.exit wait for `flushed` before it exits, with the code it was given. Installed only once a signal
// has started the exit flush, so no other exit is touched.
function holdExitUntil(flushed: Promise<unknown>): void {
  const realExit = process.exit.bind(process)
  let exiting = false
  process.exit = ((code?: number | string | null) => {
    if (exiting) return undefined as never
    exiting = true
    void flushed.then(
      () => realExit(code ?? undefined),
      () => realExit(code ?? undefined),
    )
    return undefined as never
  }) as typeof process.exit
}
