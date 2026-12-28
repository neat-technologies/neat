// The HTTP transport a verdict's clone hands isomorphic-git (neat#2486). isomorphic-git's own Node transport
// passes a response stream's error on only when a read is waiting for it, so a connection that closes mid-answer
// can end a fetch with no error at all, and the checkout after it then fails as if the commit were missing. This
// transport reads the body through Node's own async iterator, which rejects when the response closes before it is
// complete, so such a clone fails as `aborted`, NEAT's side and retryable.
//
// It uses its own agent with no keep-alive, so a clone never reuses a socket another request left in a pool, and
// it keeps the idle limit Node's default agent applied before, with the same message.

import http from 'node:http'
import https from 'node:https'

/** No byte for this long fails the request, as Node's default agent did (`timeout: 5000`). */
export const CLONE_IDLE_TIMEOUT_MS = 5_000
const MAX_REDIRECTS = 5

interface GitHttpRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: AsyncIterableIterator<Uint8Array> | Uint8Array[] | Iterable<Uint8Array>
}

interface GitHttpResponse {
  url: string
  method: string
  statusCode: number
  statusMessage: string
  headers: Record<string, string>
  body: AsyncIterable<Uint8Array>
}

async function collect(body: GitHttpRequest['body']): Promise<Buffer | undefined> {
  if (!body) return undefined
  const parts: Uint8Array[] = []
  for await (const part of body as AsyncIterable<Uint8Array>) parts.push(part)
  return Buffer.concat(parts)
}

function flatHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) if (v !== undefined) out[k] = Array.isArray(v) ? v.join(', ') : v
  return out
}

/** A body that rejects when the response closes before it is complete, and records that it did. */
async function* completeBody(res: http.IncomingMessage, failed: (err: Error) => void): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of res) yield chunk as Uint8Array
  } catch (err) {
    failed(err as Error)
    throw err
  }
  if (!res.complete) {
    const err = new Error('aborted')
    failed(err)
    throw err
  }
}

function once(url: string, method: string, headers: Record<string, string>, body: Buffer | undefined, idleMs: number): Promise<http.IncomingMessage> {
  const target = new URL(url)
  const lib = target.protocol === 'https:' ? https : http
  const agent = new lib.Agent({ keepAlive: false })
  return new Promise((resolve, reject) => {
    const req = lib.request(target, { method, headers: { ...headers, ...(body ? { 'content-length': String(body.length) } : {}) }, agent }, resolve)
    req.setTimeout(idleMs, () => req.destroy(new Error('Request timed out')))
    req.on('error', reject)
    req.end(body)
  })
}

/**
 * isomorphic-git's `http` plugin, with a body that fails on a short answer. isomorphic-git catches some of those
 * failures itself and carries on, so `failure()` says whether any request of this clone failed in transport.
 */
export function cloneHttp(idleMs: number = CLONE_IDLE_TIMEOUT_MS): { request: (r: GitHttpRequest) => Promise<GitHttpResponse>; failure: () => Error | undefined } {
  let first: Error | undefined
  const failed = (err: Error): void => {
    first ??= err
  }
  return {
    failure: () => first,
    async request({ url, method = 'GET', headers = {}, body }) {
      const payload = await collect(body)
      let current = url
      let verb = method
      for (let hop = 0; ; hop++) {
        const res = await once(current, verb, headers, verb === 'GET' ? undefined : payload, idleMs).catch((err: Error) => {
          failed(err)
          throw err
        })
        const location = res.headers.location
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && location && hop < MAX_REDIRECTS) {
          res.resume()
          current = new URL(location, current).toString()
          // A 301/302/303 to a POST is followed as a GET, as browsers and simple-get do; 307/308 keep the method.
          if (verb === 'POST' && res.statusCode <= 303) verb = 'GET'
          continue
        }
        return {
          url: current,
          method: verb,
          statusCode: res.statusCode ?? 0,
          statusMessage: res.statusMessage ?? '',
          headers: flatHeaders(res.headers),
          body: completeBody(res, failed),
        }
      }
    },
  }
}
