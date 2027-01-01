// Next.js entry, ESM form: the same function as next.cjs (one SDK start per
// process, whichever form the app's bundler picks). A static re-export, so the
// file tracing behind a standalone or Vercel build follows it into next.cjs and
// the SDK (neat#2658); a createRequire call is invisible to it.
export { registerNeat } from './next.cjs'
