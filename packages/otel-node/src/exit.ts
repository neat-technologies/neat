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
  // - NEAT's listener is a prepended once-listener: it runs first and counts the app's listeners before any has run
  //   (Node removes a `once` listener just before calling it, and an app's `process.once` listener used to be gone
  //   when NEAT counted, so NEAT took itself to be alone and ended the app mid-cleanup). And it is gone before the
  //   app's run, so a library like signal-exit that raises the signal again only when its own listener is the last
  //   one still sees itself alone and ends the process as it would without NEAT (neat#2676 review).
  // - An app that handles the signal itself owns the exit: NEAT flushes and never ends the process.
  // - With no other listener, the signal is raised again after the flush, so it still terminates as it would.
  // - Next.js's own server ends its signal handler with process.exit, which would cut the export off; that one exit
  //   waits for the flush, still bounded by `timeoutMs`. Every other process.exit is Node's own, untouched.
  // - A second signal, SIGTERM or SIGINT, never waits: a held exit happens at once.
  const signals = ['SIGTERM', 'SIGINT'] as const
  let release: (() => void) | undefined
  const onSignal = (signal: (typeof signals)[number]) => (): void => {
    const others = process.listenerCount(signal)
    const done = flush()
    if (others > 0) {
      if (!release) release = holdNextServerExit(done, signals)
      return
    }
    void done.then(() => process.kill(process.pid, signal))
  }
  for (const signal of signals) process.prependOnceListener(signal, onSignal(signal))
}

// Next.js's start-server, whose signal handler calls process.exit once the server has closed: the compiled file, or
// its source through the shipped source map under --enable-source-maps.
const NEXT_SERVER = /[\\/]next[\\/](?:dist|src)[\\/]server[\\/]lib[\\/]start-server\.[jt]s/
// NEAT's own frames, and Node's, skipped to find who called process.exit.
const OWN_FRAME = /[\\/]@neat\.is[\\/]otel-node[\\/]|[\\/]otel-node[\\/](?:dist|src)[\\/]|\(node:|^\s*at node:/

// Whether the nearest frame outside NEAT and Node that called process.exit is Next.js's server.
function calledByNextServer(stack: string): boolean {
  const frames = stack.split('\n').slice(1).filter((l) => /^\s*at /.test(l))
  const caller = frames.find((l) => !OWN_FRAME.test(l))
  return caller !== undefined && NEXT_SERVER.test(caller)
}

// Makes a process.exit called from Next.js's own server wait for `flushed`, then exit with the arguments it was given.
// Any other caller's process.exit runs at once, as does one while the process is already exiting. Returns a function
// that lets a held exit happen now.
function holdNextServerExit(flushed: Promise<unknown>, signals: readonly NodeJS.Signals[]): () => void {
  const realExit = process.exit
  let held: (() => void) | undefined
  process.exit = function (this: NodeJS.Process, ...args: Parameters<typeof process.exit>) {
    const exiting = (process as unknown as { _exiting?: boolean })._exiting === true
    if (held || exiting || !calledByNextServer(new Error().stack ?? '')) return realExit.apply(process, args)
    // Kept even if nothing else keeps the process alive until the flush ends.
    if (args[0] !== undefined && args[0] !== null) process.exitCode = args[0] as number
    let done = false
    // Only while an exit is actually held does NEAT listen again, so another signal lets it go at once. Listening any
    // sooner would make a library that counts listeners (signal-exit) think someone else handles the signal.
    const again = (): void => held?.()
    held = () => {
      if (done) return
      done = true
      for (const s of signals) process.removeListener(s, again)
      process.exit = realExit
      realExit.apply(process, args)
    }
    for (const s of signals) process.on(s, again)
    void flushed.then(held, held)
    return undefined as never
  } as typeof process.exit
  return () => held?.()
}
