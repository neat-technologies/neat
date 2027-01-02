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

  // A signal: flush, then keep the signal's meaning.
  // - An app that handles the signal itself owns the exit: NEAT flushes and never ends the process (neat#2676). Its
  //   listener is counted when the signal arrives, with NEAT's listener first in line, because Node removes a
  //   `once` listener just before calling it, and a listener already gone used to read as "NEAT alone".
  // - With no other listener, the signal is raised again after the flush, so it still terminates as it would.
  // - Next.js's own server ends its signal handler with process.exit, which would cut the export off; that one exit
  //   waits for the flush, still bounded by `timeoutMs`. Every other process.exit is Node's own, untouched.
  // - A second signal never waits: a held exit happens at once, and with NEAT alone the signal is raised at once.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    let seen = false
    let release: (() => void) | undefined
    const onSignal = (): void => {
      const others = process.listenerCount(signal) - 1
      if (seen) {
        release?.()
        if (others === 0) {
          process.removeListener(signal, onSignal)
          process.kill(process.pid, signal)
        }
        return
      }
      seen = true
      const done = flush()
      if (others > 0) {
        release = holdNextServerExit(done)
        return
      }
      void done.then(() => {
        process.removeListener(signal, onSignal)
        process.kill(process.pid, signal)
      })
    }
    process.prependListener(signal, onSignal)
  }
}

// Next.js's start-server, the file whose signal handler calls process.exit once the server has closed.
const NEXT_SERVER = /[\\/]next[\\/]dist[\\/]server[\\/]lib[\\/]start-server\.js/

// Makes a process.exit called from Next.js's own server wait for `flushed`, then exit with the arguments it was given.
// Any other caller's process.exit runs at once. Returns a function that lets a held exit happen now.
function holdNextServerExit(flushed: Promise<unknown>): () => void {
  const realExit = process.exit
  let held: (() => void) | undefined
  process.exit = function (this: NodeJS.Process, ...args: Parameters<typeof process.exit>) {
    if (held || !NEXT_SERVER.test(new Error().stack ?? '')) return realExit.apply(process, args)
    let done = false
    held = () => {
      if (done) return
      done = true
      process.exit = realExit
      realExit.apply(process, args)
    }
    void flushed.then(held, held)
    return undefined as never
  } as typeof process.exit
  return () => held?.()
}
