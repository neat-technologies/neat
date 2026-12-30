// Next.js entry, ESM form: the same function as next.cjs (one SDK start per
// process, whichever form the app's bundler picks).
import { createRequire } from 'node:module'

export const registerNeat = createRequire(import.meta.url)('./next.cjs').registerNeat
