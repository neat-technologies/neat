// The payload harness for tool merges (neat#2630, mcp-tools.md "Old tool names"). A merge PR proves that it
// lost nothing by calling each old name and its new tool on the same fixture and asserting that the answers
// match, apart from the note line the old name adds at the end. Every alias row gets one of these tests.

import { expect } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { NeatMcpServer } from '../../src/server.js'

export interface Connected {
  client: Client
  close: () => Promise<void>
}

/** An MCP client connected to `built` over an in-memory pair, the way an agent's client connects. */
export async function connectTo(built: NeatMcpServer): Promise<Connected> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await built.server.connect(serverSide)
  const client = new Client({ name: 'payload-harness', version: '0.0.0' })
  await client.connect(clientSide)
  return {
    client,
    close: async () => {
      await client.close()
      built.stop()
    },
  }
}

export interface Answer {
  isError: boolean
  texts: string[]
}

/** Call one tool and keep what an agent reads: the text items, in order, and whether it was an error. */
export async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Answer> {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean
    content?: Array<{ type: string; text?: string }>
  }
  return {
    isError: result.isError === true,
    texts: (result.content ?? []).map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.type}]`)),
  }
}

/**
 * Assert that an old name answers as its new tool does. The old answer must end with the note line, and
 * everything before it must equal the new answer item for item.
 */
export async function expectSamePayload(
  client: Client,
  oldCall: { name: string; args: Record<string, unknown> },
  newCall: { name: string; args: Record<string, unknown> },
): Promise<void> {
  const before = await call(client, oldCall.name, oldCall.args)
  const after = await call(client, newCall.name, newCall.args)
  expect(before.texts.at(-1)).toContain(`\`${oldCall.name}\` is now`)
  expect(before.isError).toBe(after.isError)
  expect(before.texts.slice(0, -1)).toEqual(after.texts)
}
