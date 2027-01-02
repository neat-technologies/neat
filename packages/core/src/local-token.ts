// The local token: a secret a loopback daemon makes at first start and keeps in
// `~/.neat/local-token` (NEAT_HOME overrides the directory), readable only by
// the user. Every first-party client on the same machine reads the same file and
// sends it as the bearer when it talks to a loopback daemon, so a request that
// changes something can be told apart from one made by anything that can only
// reach the port. A daemon started with NEAT_AUTH_TOKEN uses that token instead
// and never reads this file.
//
// The token never leaves the machine: a client sends it only to a loopback URL.

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isLoopbackHost } from './loopback.js'

export const LOCAL_TOKEN_FILE = 'local-token'

// 32 random bytes, base64url: 43 characters.
const TOKEN_RE = /^[A-Za-z0-9_-]{43,128}$/

function neatHome(env: NodeJS.ProcessEnv): string {
  const override = env.NEAT_HOME
  if (override && override.length > 0) return path.resolve(override)
  const home = env.HOME ?? env.USERPROFILE ?? ''
  return path.join(home, '.neat')
}

export function localTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(neatHome(env), LOCAL_TOKEN_FILE)
}

// A file we can trust: a regular file (not a link), owned by this user where the
// platform reports owners, holding a well-formed token.
function readTrusted(file: string): string | undefined {
  let st: fs.Stats
  try {
    st = fs.lstatSync(file)
  } catch {
    return undefined
  }
  if (!st.isFile()) return undefined
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return undefined
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8').trim()
  } catch {
    return undefined
  }
  return TOKEN_RE.test(raw) ? raw : undefined
}

const NO_LINKS: ReadonlySet<string> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'])

// readTrusted, waiting a moment for a file of ours that was only just created and is
// still short: the exclusive-create fallback writes after it creates.
function readSettling(file: string): string | undefined {
  for (let i = 0; i < 20; i++) {
    const token = readTrusted(file)
    if (token) return token
    let st: fs.Stats
    try {
      st = fs.lstatSync(file)
    } catch {
      return undefined
    }
    const young = Date.now() - st.mtimeMs < 2000
    const ours = typeof process.getuid !== 'function' || st.uid === process.getuid()
    if (!st.isFile() || !ours || !young || st.size >= 44) return undefined
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
  }
  return undefined
}

/**
 * The daemon side: the token in the file, made first if there is none. A file
 * that is a link, belongs to someone else or doesn't hold a token is replaced.
 * Permissions are put back to owner-only if they have been opened up.
 */
export function ensureLocalToken(env: NodeJS.ProcessEnv = process.env): string {
  const file = localTokenPath(env)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = readTrusted(file)
    if (existing) {
      if (process.platform !== 'win32') {
        const mode = fs.statSync(file).mode & 0o777
        if ((mode & 0o077) !== 0) fs.chmodSync(file, 0o600)
      }
      return existing
    }
    // Something is at the path that isn't a token we can trust (a link, someone else's
    // file, a bad one): take it away first. A missing file is the usual case.
    let present = true
    try {
      fs.lstatSync(file)
    } catch {
      present = false
    }
    if (present) {
      // Another daemon may have put a good token in since the read above, or may still
      // be writing one: keep it.
      const now = readSettling(file)
      if (now) return now
      fs.rmSync(file, { force: true })
    }
    // Write the whole token beside it, then link it into place. link fails if the path
    // exists, so when two daemons start together exactly one token lands, neither ever
    // sees half of one, and the other reads the winner on its next pass.
    const token = randomBytes(32).toString('base64url')
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try {
      fs.writeSync(fd, `${token}\n`)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.linkSync(tmp, file)
      return token
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') continue
      // A filesystem with no hard links (exFAT, some network and FUSE mounts): create
      // the file itself exclusively instead. A reader that catches it before the write
      // lands sees a short file and waits for it (readSettling below).
      if (code !== undefined && NO_LINKS.has(code)) {
        try {
          const out = fs.openSync(file, 'wx', 0o600)
          try {
            fs.writeSync(out, `${token}\n`)
            fs.fsyncSync(out)
          } finally {
            fs.closeSync(out)
          }
          return token
        } catch (err2) {
          if ((err2 as NodeJS.ErrnoException).code === 'EEXIST') continue
          throw err2
        }
      }
      throw err
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }
  const settled = readTrusted(file)
  if (settled) return settled
  throw new Error(`could not settle on a token in ${file}`)
}

/** The client side: the token, or undefined when there is no trustworthy file. */
export function readLocalToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readTrusted(localTokenPath(env))
}

/**
 * The token a client should send to `url` when it has no other bearer: the local
 * token for a loopback URL, nothing for any other. A URL that can't be parsed
 * gets nothing.
 */
export function localTokenFor(url: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    return undefined
  }
  if (!isLoopbackHost(host)) return undefined
  return readLocalToken(env)
}

/**
 * The token a daemon requires on changes: the local token when no operator token
 * is set and no proxy fronts it, else none. When the file can't be made, the daemon
 * still starts and answers reads, and refuses every change, saying why: running
 * with no token is never the quiet result.
 */
export function daemonLocalToken(
  auth: { authToken: string | undefined; trustProxy: boolean },
  env: NodeJS.ProcessEnv = process.env,
): string | { unavailable: string } | undefined {
  if (auth.authToken !== undefined || auth.trustProxy) return undefined
  try {
    return ensureLocalToken(env)
  } catch (err) {
    const unavailable = `this daemon could not create ${localTokenPath(env)} (${(err as Error).message}), so it refuses changes; reads still work. Point NEAT_HOME at a directory this user can write and restart it, or set NEAT_AUTH_TOKEN`
    console.warn(`neat: ${unavailable}`)
    return { unavailable }
  }
}
