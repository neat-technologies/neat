// Leaves some registered tools out of tools/list while they stay callable (neat#2630). The SDK lists every
// enabled tool and rejects calls to a disabled one, so an old name that must answer calls but not crowd the
// list can't be expressed through it. This wraps the transport instead: it notes the id of each incoming
// tools/list request and drops the named tools from the matching response. Calls are untouched, so the SDK
// still validates and runs them as it does any tool.

import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

type Message = Parameters<Transport['send']>[0]
type RequestId = string | number

function listRequestId(message: unknown): RequestId | undefined {
  const m = message as { method?: unknown; id?: unknown }
  if (m.method !== 'tools/list') return undefined
  return typeof m.id === 'string' || typeof m.id === 'number' ? m.id : undefined
}

function withoutTools(message: Message, pending: Set<RequestId>, names: ReadonlySet<string>): Message {
  const m = message as { id?: unknown; result?: { tools?: Array<{ name?: unknown }> } }
  if ((typeof m.id !== 'string' && typeof m.id !== 'number') || !pending.has(m.id)) return message
  pending.delete(m.id)
  const tools = m.result?.tools
  if (!Array.isArray(tools)) return message
  return {
    ...message,
    result: { ...m.result, tools: tools.filter((t) => typeof t.name !== 'string' || !names.has(t.name)) },
  } as Message
}

/** The same transport, with `names` left out of every tools/list answer it sends. */
export function hideFromToolList(transport: Transport, names: ReadonlySet<string>): Transport {
  if (names.size === 0) return transport
  const pending = new Set<RequestId>()
  let downstream: Transport['onmessage']
  return new Proxy(transport, {
    get(target, prop) {
      if (prop === 'send') {
        return (message: Message, options?: Parameters<Transport['send']>[1]) =>
          target.send(withoutTools(message, pending, names), options)
      }
      if (prop === 'onmessage') return downstream
      const value = Reflect.get(target, prop, target) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
    set(target, prop, value) {
      if (prop !== 'onmessage') return Reflect.set(target, prop, value, target)
      downstream = value as Transport['onmessage']
      const deliver = downstream
      target.onmessage = deliver
        ? (((message: unknown, extra?: unknown) => {
            const id = listRequestId(message)
            if (id !== undefined) pending.add(id)
            ;(deliver as (m: unknown, e?: unknown) => void)(message, extra)
          }) as Transport['onmessage'])
        : undefined
      return true
    },
  })
}
