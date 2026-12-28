// The HTTP transport a verdict's clone hands isomorphic-git (neat#2486). isomorphic-git's own Node transport
// passes a response stream's error on only when a read is waiting for it, so a connection that closes mid-answer
// can end a fetch with no error at all, and the checkout after it then fails as if the commit were missing. This
// transport reads the body through Node's own async iterator, which rejects when the response closes before it is
// complete, so such a clone fails as `aborted`, NEAT's side and retryable.
//
// It uses its own agent with no keep-alive, so a clone never reuses a socket another request left in a pool, and
// it keeps the rest of Node's default agent: its settings, a proxy included, and the idle limit, connecting
// included, with the same message. A redirect to another origin never gets the credential.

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

interface Answer {
  res: http.IncomingMessage
  /** The idle limit's error, once it has ended this request. */
  timedOut: () => Error | undefined
}

/** A body that rejects when the response closes before it is complete, and records that it did. */
async function* completeBody({ res, timedOut }: Answer, failed: (err: Error) => void): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of res) yield chunk as Uint8Array
  } catch (cause) {
    // Node reports a response destroyed by the idle limit as `aborted` too.
    const err = timedOut() ?? cause
    failed(err as Error)
    throw err
  }
  if (!res.complete) {
    const err = new Error('aborted')
    failed(err)
    throw err
  }
}

function once(url: string, method: string, headers: Record<string, string>, body: Buffer | undefined, idleMs: number): Promise<Answer> {
  const target = new URL(url)
  const lib = target.protocol === 'https:' ? https : http
  const agent = new lib.Agent({ ...(lib.globalAgent as unknown as { options?: https.AgentOptions }).options, keepAlive: false, timeout: idleMs })
  let idle: Error | undefined
  return new Promise((resolve, reject) => {
    const req = lib.request(target, { method, headers: { ...headers, ...(body ? { 'content-length': String(body.length) } : {}) }, agent, timeout: idleMs }, (res) => resolve({ res, timedOut: () => idle }))
    // Not `req.setTimeout`, which starts counting only once the socket has connected.
    req.on('timeout', () => req.destroy((idle = new Error('Request timed out'))))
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
      let sent = headers
      for (let hop = 0; ; hop++) {
        const answer = await once(current, verb, sent, verb === 'GET' ? undefined : payload, idleMs).catch((err: Error) => {
          failed(err)
          throw err
        })
        const { res } = answer
        const location = res.headers.location
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && location && hop < MAX_REDIRECTS) {
          res.resume()
          const next = new URL(location, current)
          // The credential is for the host it was given for, and never goes out over plain HTTP after HTTPS.
          if (next.origin !== new URL(current).origin) {
            sent = Object.fromEntries(Object.entries(sent).filter(([k]) => !/^(?:authorization|cookie)$/i.test(k)))
          }
          current = next.toString()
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
          body: completeBody(answer, failed),
        }
      }
    },
  }
}
