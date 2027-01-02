import { AsyncLocalStorage } from 'node:async_hooks'
import type { HttpClient } from './client.js'

// What an answer couldn't count (mcp-tools.md, "An answer says what it couldn't count"). Core writes the sentence
// as `notCounted`. This keeps the ones read during one tool call, and format.ts prints them, so every tool says
// them without knowing about them.

const call = new AsyncLocalStorage<Set<string>>()

/** Run one tool call, keeping what its reads couldn't count. */
export function keepingNotCounted<T>(fn: () => T): T {
  return call.run(new Set(), fn)
}

/** The sentences this tool call's reads carried. */
export function notCountedHere(): string[] {
  return [...(call.getStore() ?? [])]
}

function keep(body: unknown): void {
  const said = (body as { notCounted?: unknown } | null | undefined)?.notCounted
  if (typeof said === 'string' && said) call.getStore()?.add(said)
}

/** `client`, keeping the sentence of each answer, a refused one included. */
export function readingNotCounted(client: HttpClient): HttpClient {
  const read = async <T>(answer: Promise<T>): Promise<T> => {
    try {
      const body = await answer
      keep(body)
      return body
    } catch (err) {
      keep(err)
      throw err
    }
  }
  const { post, del } = client
  return {
    get: (path) => read(client.get(path)),
    ...(post ? { post: (path, body) => read(post.call(client, path, body)) as never } : {}),
    ...(del ? { del: (path) => del.call(client, path) as never } : {}),
  }
}
