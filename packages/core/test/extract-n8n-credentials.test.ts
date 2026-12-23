import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { stepQualname } from '../src/extract/n8n/index.js'
import { parseN8nWorkflow } from '../src/extract/n8n/parse.js'
import { retireEdgesByFile } from '../src/extract/retire.js'
import { classifyChange, runExtractPhases } from '../src/watch.js'
import { loadGraphFromDisk, saveGraphToDisk } from '../src/persist.js'
import type { SymbolNode } from '@neat.is/types'
import { N8nStepSchema, SymbolNodeSchema, symbolId } from '@neat.is/types'

// n8n credential references, piece 5 (ADR-293 decision 7, static-extraction.md "n8n
// workflow extraction"). A step records `credentials: [{ type, id }]` and nothing
// else of a reference. Every fixture here is written by hand for this test.

// What a reference carries besides its id, none of which may reach the graph: the
// display name people give a credential, an older export's plain-string reference
// (which is only ever a name, but could be anything someone pasted), and fields a
// hand-edited or tool-made export can put next to the id.
const NAME_HEADER = 'Billing API key (Priya personal)'
const NAME_OAUTH = 'Ledger OAuth, finance-admin@corp.example'
const NAME_SLACK_LEGACY = 'xoxb-legacy-slack-name-73e1c0'
const NAME_ONLY = 'Warehouse replica (read-write, do not share)'
const NAME_MODEL = 'OpenAI org key for team Kestrel'
const NAME_REDIS = 'Cache cluster 9 creds'
const DATA_SECRET = 'cs_live_51Hx9kTqW2bF7d'
const DATA_PASSWORD = 'tangerine-anvil-quartz-77'
const NOT_AN_OBJECT = 'sk-proj-credentials-as-a-string-0d4e'
const EMPTY_KEY_ID = 'id-under-an-empty-key'

const SECRETS = [
  NAME_HEADER,
  NAME_OAUTH,
  NAME_SLACK_LEGACY,
  NAME_ONLY,
  NAME_MODEL,
  NAME_REDIS,
  DATA_SECRET,
  DATA_PASSWORD,
  NOT_AN_OBJECT,
  EMPTY_KEY_ID,
]

let nodeCount = 0
const node = (name: string, type: string, extra: Record<string, unknown> = {}) => ({
  id: `c0ffee00-0000-4000-8000-${String(++nodeCount).padStart(12, '0')}`,
  name,
  type,
  typeVersion: 1,
  position: [0, 0],
  parameters: {},
  ...extra,
})

function invoiceSync(): Record<string, unknown> {
  return {
    id: 'wfInvoiceSync01',
    name: 'Invoice sync',
    nodes: [
      node('Webhook in', 'n8n-nodes-base.webhook', { parameters: { path: 'invoices', httpMethod: 'POST' } }),
      // Keys out of order, and a `data` block beside the id.
      node('Fetch invoices', 'n8n-nodes-base.httpRequest', {
        credentials: {
          oAuth2Api: {
            id: 'Oa2Ledger9',
            name: NAME_OAUTH,
            data: { clientSecret: DATA_SECRET, password: DATA_PASSWORD },
          },
          httpHeaderAuth: { id: 'HdrBill7Q', name: NAME_HEADER },
        },
      }),
      // An older export keeps only the display name, as a string.
      node('Post to chat', 'n8n-nodes-base.slack', { credentials: { slackApi: NAME_SLACK_LEGACY } }),
      // A name and no id.
      node('Write ledger', 'n8n-nodes-base.postgres', { credentials: { postgres: { name: NAME_ONLY } } }),
      // n8n's own type allows a null id, and marks gateway-managed slots.
      node('Ask model', '@n8n/n8n-nodes-langchain.lmChatOpenAi', {
        credentials: { openAiApi: { id: null, name: NAME_MODEL, __aiGatewayManaged: true } },
      }),
      // A numeric id, and an empty one beside it.
      node('Count hits', 'n8n-nodes-base.redis', {
        credentials: { redis: { id: 42, name: NAME_REDIS }, httpBasicAuth: { id: '', name: NAME_REDIS } },
      }),
      // Not an object at all: no field, no error.
      node('Odd one', 'n8n-nodes-base.set', { credentials: NOT_AN_OBJECT }),
      node('No creds', 'n8n-nodes-base.noOp', { credentials: {} }),
      node('Blank key', 'n8n-nodes-base.noOp', { credentials: { '': { id: EMPTY_KEY_ID } } }),
    ],
    connections: {
      'Webhook in': { main: [[{ node: 'Fetch invoices', type: 'main', index: 0 }]] },
      'Fetch invoices': { main: [[{ node: 'Post to chat', type: 'main', index: 0 }]] },
    },
  }
}

async function writeJson(dir: string, rel: string, value: unknown): Promise<void> {
  const abs = path.join(dir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, JSON.stringify(value, null, 2))
}

describe('n8n credential references (ADR-293 decision 7)', () => {
  let dir: string
  let svc: string
  const rel = 'flows/invoice-sync.json'

  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-creds-'))
    svc = path.basename(dir)
    await writeJson(dir, rel, invoiceSync())
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  const stepNode = (name: string): SymbolNode =>
    getGraph().getNodeAttributes(symbolId(svc, rel, stepQualname(name))) as SymbolNode

  it('records each reference as { type, id }, sorted, with unknown for a reference that names no id', async () => {
    await extractFromDirectory(getGraph(), dir)
    expect(stepNode('Fetch invoices').credentials).toEqual([
      { type: 'httpHeaderAuth', id: 'HdrBill7Q' },
      { type: 'oAuth2Api', id: 'Oa2Ledger9' },
    ])
    expect(stepNode('Post to chat').credentials).toEqual([{ type: 'slackApi', id: 'unknown' }])
    expect(stepNode('Write ledger').credentials).toEqual([{ type: 'postgres', id: 'unknown' }])
    expect(stepNode('Ask model').credentials).toEqual([{ type: 'openAiApi', id: 'unknown' }])
    expect(stepNode('Count hits').credentials).toEqual([
      { type: 'httpBasicAuth', id: 'unknown' },
      { type: 'redis', id: '42' },
    ])
  })

  it('gives a step with no usable reference no credentials field', async () => {
    await extractFromDirectory(getGraph(), dir)
    for (const name of ['Webhook in', 'Odd one', 'No creds', 'Blank key']) {
      expect('credentials' in stepNode(name), name).toBe(false)
    }
  })

  it('keeps each entry to exactly type and id, and the node valid against its schema', async () => {
    await extractFromDirectory(getGraph(), dir)
    for (const name of ['Fetch invoices', 'Ask model', 'Count hits']) {
      const n = stepNode(name)
      for (const ref of n.credentials ?? []) expect(Object.keys(ref).sort()).toEqual(['id', 'type'])
      expect(SymbolNodeSchema.safeParse(n).success).toBe(true)
    }
  })

  it('drops the display name and every other field of a reference at the parse schema', () => {
    const raw = invoiceSync()
    const outcome = parseN8nWorkflow(JSON.stringify(raw))
    expect(outcome.kind).toBe('workflow')
    const parsedText = JSON.stringify(outcome)
    for (const secret of SECRETS) expect(parsedText).not.toContain(secret)
    expect(parsedText).not.toContain('__aiGatewayManaged')

    const fetch = (raw.nodes as unknown[])[1]
    expect(N8nStepSchema.parse(fetch).credentials).toEqual([
      { type: 'httpHeaderAuth', id: 'HdrBill7Q' },
      { type: 'oAuth2Api', id: 'Oa2Ledger9' },
    ])
  })

  it('puts no display name, data field or string reference in the graph, the snapshot or the errors', async () => {
    // A second export whose shape fails the schema, carrying the same secrets, so the
    // error path is read too.
    const broken = invoiceSync()
    broken.id = 'wfBroken02'
    broken.connections = { 'Webhook in': { main: 'not-a-list' } }
    await writeJson(dir, 'flows/broken-shape.json', broken)
    // And one that is not valid JSON past a reference.
    await fs.writeFile(
      path.join(dir, 'flows/broken-json.json'),
      `{"nodes":[{"name":"A","type":"n8n-nodes-base.set","typeVersion":1,"credentials":{"x":{"name":"${NAME_HEADER}","data":${DATA_PASSWORD}}}}],"connections":{}}`,
    )

    const graph = getGraph()
    const result = await extractFromDirectory(graph, dir)
    const errors = result.errorEntries.filter((e) => e.producer === 'n8n workflow')
    expect(errors.map((e) => path.basename(e.file)).sort()).toEqual(['broken-json.json', 'broken-shape.json'])

    const snapshotDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-creds-snap-'))
    try {
      const snapshotPath = path.join(snapshotDir, 'graph.json')
      await saveGraphToDisk(graph, snapshotPath)
      const snapshot = await fs.readFile(snapshotPath, 'utf8')
      const surfaces = {
        graph: JSON.stringify(graph.export()),
        snapshot,
        errors: JSON.stringify(result.errorEntries),
      }
      for (const [where, text] of Object.entries(surfaces)) {
        for (const secret of SECRETS) expect(text, `${where} holds ${secret}`).not.toContain(secret)
        expect(text, where).not.toContain('clientSecret')
      }
      // The ids themselves are what the snapshot is for.
      expect(snapshot).toContain('Oa2Ledger9')

      // And they come back on load.
      resetGraph()
      const loaded = getGraph()
      await loadGraphFromDisk(loaded, snapshotPath)
      const fetched = loaded.getNodeAttributes(symbolId(svc, rel, stepQualname('Fetch invoices'))) as SymbolNode
      expect(fetched.credentials).toEqual([
        { type: 'httpHeaderAuth', id: 'HdrBill7Q' },
        { type: 'oAuth2Api', id: 'Oa2Ledger9' },
      ])
    } finally {
      await fs.rm(snapshotDir, { recursive: true, force: true })
    }
  })

  // The edit both re-extraction paths read: one reference changes id, one goes, one
  // step loses its credentials entirely, and one gains a reference.
  function edited(): Record<string, unknown> {
    const wf = invoiceSync()
    const nodes = wf.nodes as Array<Record<string, unknown>>
    const byName = (n: string) => nodes.find((x) => x.name === n)!
    byName('Fetch invoices').credentials = { oAuth2Api: { id: 'Oa2Ledger10', name: NAME_OAUTH } }
    delete byName('Post to chat').credentials
    byName('Write ledger').credentials = { postgres: { id: 'PgMain3', name: NAME_ONLY } }
    byName('Webhook in').credentials = { httpHeaderAuth: { id: 'HdrHook1', name: NAME_HEADER } }
    return wf
  }

  function expectEdited(): void {
    expect(stepNode('Fetch invoices').credentials).toEqual([{ type: 'oAuth2Api', id: 'Oa2Ledger10' }])
    expect('credentials' in stepNode('Post to chat')).toBe(false)
    expect(stepNode('Write ledger').credentials).toEqual([{ type: 'postgres', id: 'PgMain3' }])
    expect(stepNode('Webhook in').credentials).toEqual([{ type: 'httpHeaderAuth', id: 'HdrHook1' }])
    // Untouched steps keep theirs.
    expect(stepNode('Ask model').credentials).toEqual([{ type: 'openAiApi', id: 'unknown' }])
  }

  it('replaces the list on the next full pass when an export changes or drops its credentials', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    await writeJson(dir, rel, edited())
    await extractFromDirectory(graph, dir)
    expectEdited()

    // And reads the same as a graph that only ever saw the edited export.
    const after = graph.export().nodes.filter((n) => n.key.startsWith('symbol:'))
    resetGraph()
    await extractFromDirectory(getGraph(), dir)
    const fresh = getGraph().export().nodes.filter((n) => n.key.startsWith('symbol:'))
    const creds = (ns: typeof after) =>
      Object.fromEntries(ns.map((n) => [n.key, (n.attributes as Partial<SymbolNode>).credentials ?? null]))
    expect(creds(after)).toEqual(creds(fresh))
  })

  it('replaces the list through a watch re-extract of the changed export', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    await writeJson(dir, rel, edited())
    const phases = classifyChange(rel)
    expect(phases.has('n8n')).toBe(true)
    retireEdgesByFile(graph, rel)
    await runExtractPhases(graph, dir, phases)
    expectEdited()
  })
})
