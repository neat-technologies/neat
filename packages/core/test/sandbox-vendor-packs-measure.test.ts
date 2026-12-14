import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { StubFixture } from '@neat.is/types'
import { makeGraph } from '../src/graph.js'
import { createInternalNetwork, DEFAULT_LIMITS, removeContainer, removeNetwork, spawnExec, buildImage, type Exec } from '../src/sandbox/docker.js'
import { planStub } from '../src/sandbox/stub-plan.js'
import { caCopyArgs, stubControlArgs, stubEntryPath, stubRunArgs, trustLayerDockerfile, writeStubContext } from '../src/sandbox/stub-container.js'
import { n8nEnv, n8nInstanceArgs, n8nRunScript } from '../src/sandbox/n8n-run.js'
import { N8N_IMAGE, placeholderCredentials, reduceExecuteOutput, type ExportNode, type N8nCredential } from '../src/sandbox/n8n-plan.js'
import { N8N_VENDOR_HOSTS } from '../src/extract/n8n/hosts.js'

// The measurement ADR-313 step D asks for before any pack ships (neat-infra#559): each pack
// vendor's node at the pinned n8n, run against the real stub with its default answer (`{}`) and
// with a candidate pack, recording which nodes error on `{}`, accept it, or read fields from it.
// It is not a check: it never runs in the suite (NEAT_PACK_MEASURE=1 and Docker), and it writes
// what it saw to NEAT_PACK_MEASURE_OUT for the packs PR to cite. Each variant is one stub and one
// n8n instance, both on an `--internal` network, driven by the same pieces `n8n-workflows` uses
// (the stub's plan, image and control port, the trust layer, the run script, the reducer). Unlike
// that check it keeps each node's error message and the stub log, which is the point.
//
// Two local stand-ins, both recorded in the output: NEAT_PACK_MEASURE_STUB_BASE replaces the stub
// Dockerfile's base and apt step with an image that already has openssl (for a box whose builds
// can't reach apt), and NEAT_PACK_MEASURE_N8N_IMAGE names the pinned n8n image by a local tag.

const enabled = process.env.NEAT_PACK_MEASURE === '1'
process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')

const NEAT = 'neat-placeholder'
type Json = Record<string, unknown>

/** One measured vendor operation: a node and how it is set up. */
interface Op {
  key: string
  vendor: string
  type: string
  typeVersion: number
  credType: string
  parameters: Json
  /** A field a later node reads from the vendor node's first item (an IF on it being non-empty). */
  reads: string
}

const rl = (value: string) => ({ __rl: true, value, mode: 'id' })
const sheet = { documentId: rl('neat-sheet'), sheetName: { __rl: true, value: 'Sheet1', mode: 'name' } }

export const OPS: Op[] = [
  { key: 'slack-2-2-post', vendor: 'slack', type: 'n8n-nodes-base.slack', typeVersion: 2.2, credType: 'slackApi', reads: 'message_timestamp',
    parameters: { resource: 'message', operation: 'post', select: 'channel', channelId: rl('C0NEAT'), text: 'neat', otherOptions: {} } },
  { key: 'slack-2-7-post', vendor: 'slack', type: 'n8n-nodes-base.slack', typeVersion: 2.7, credType: 'slackApi', reads: 'message_timestamp',
    parameters: { resource: 'message', operation: 'post', select: 'channel', channelId: rl('C0NEAT'), text: 'neat', otherOptions: {} } },
  { key: 'slack-2-7-history', vendor: 'slack', type: 'n8n-nodes-base.slack', typeVersion: 2.7, credType: 'slackApi', reads: 'ts',
    parameters: { resource: 'channel', operation: 'history', channelId: rl('C0NEAT'), returnAll: false, limit: 5, filters: {} } },
  { key: 'slack-2-7-user-info', vendor: 'slack', type: 'n8n-nodes-base.slack', typeVersion: 2.7, credType: 'slackApi', reads: 'id',
    parameters: { resource: 'user', operation: 'info', user: rl('U0NEAT') } },
  { key: 'twilio-1-sms', vendor: 'twilio', type: 'n8n-nodes-base.twilio', typeVersion: 1, credType: 'twilioApi', reads: 'sid',
    parameters: { resource: 'sms', operation: 'send', from: '+15550000001', to: '+15550000002', message: 'neat', toWhatsapp: false, options: {} } },
  { key: 'stripe-1-customer-create', vendor: 'stripe', type: 'n8n-nodes-base.stripe', typeVersion: 1, credType: 'stripeApi', reads: 'id',
    parameters: { resource: 'customer', operation: 'create', name: 'neat', additionalFields: {} } },
  { key: 'stripe-1-customer-getall', vendor: 'stripe', type: 'n8n-nodes-base.stripe', typeVersion: 1, credType: 'stripeApi', reads: 'id',
    parameters: { resource: 'customer', operation: 'getAll', returnAll: false, limit: 5, filters: {} } },
  { key: 'stripe-1-charge-create', vendor: 'stripe', type: 'n8n-nodes-base.stripe', typeVersion: 1, credType: 'stripeApi', reads: 'id',
    parameters: { resource: 'charge', operation: 'create', customerId: 'cus_neat', amount: 100, currency: 'usd', source: 'src_neat', additionalFields: {} } },
  { key: 'stripe-1-balance', vendor: 'stripe', type: 'n8n-nodes-base.stripe', typeVersion: 1, credType: 'stripeApi', reads: 'object',
    parameters: { resource: 'balance', operation: 'get' } },
  { key: 'clickup-1-1-task-create', vendor: 'clickup', type: 'n8n-nodes-base.clickUp', typeVersion: 1.1, credType: 'clickUpApi', reads: 'id',
    parameters: { authentication: 'accessToken', resource: 'task', operation: 'create', team: 't', space: 's', folderless: true, list: '900', name: 'neat', additionalFields: {} } },
  { key: 'clickup-1-1-task-get', vendor: 'clickup', type: 'n8n-nodes-base.clickUp', typeVersion: 1.1, credType: 'clickUpApi', reads: 'id',
    parameters: { authentication: 'accessToken', resource: 'task', operation: 'get', id: 'neat1' } },
  { key: 'clickup-1-1-task-getall', vendor: 'clickup', type: 'n8n-nodes-base.clickUp', typeVersion: 1.1, credType: 'clickUpApi', reads: 'id',
    parameters: { authentication: 'accessToken', resource: 'task', operation: 'getAll', team: 't', space: 's', folderless: true, list: '900', returnAll: false, limit: 5, filters: {} } },
  { key: 'clickup-1-1-task-getall-all', vendor: 'clickup', type: 'n8n-nodes-base.clickUp', typeVersion: 1.1, credType: 'clickUpApi', reads: 'id',
    parameters: { authentication: 'accessToken', resource: 'task', operation: 'getAll', team: 't', space: 's', folderless: true, list: '900', returnAll: true, filters: {} } },
  { key: 'gsheets-4-7-append-oauth', vendor: 'google', type: 'n8n-nodes-base.googleSheets', typeVersion: 4.7, credType: 'googleSheetsOAuth2Api', reads: 'name',
    parameters: { authentication: 'oAuth2', resource: 'sheet', operation: 'append', ...sheet, columns: { mappingMode: 'defineBelow', value: { name: 'neat' }, matchingColumns: [], schema: [{ id: 'name', displayName: 'name', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: true }] }, options: {} } },
  { key: 'gsheets-4-7-read-oauth', vendor: 'google', type: 'n8n-nodes-base.googleSheets', typeVersion: 4.7, credType: 'googleSheetsOAuth2Api', reads: 'name',
    parameters: { authentication: 'oAuth2', resource: 'sheet', operation: 'read', ...sheet, filtersUI: {}, combineFilters: 'AND', options: {} } },
  { key: 'gsheets-4-7-read-service-account', vendor: 'google', type: 'n8n-nodes-base.googleSheets', typeVersion: 4.7, credType: 'googleApi', reads: 'name',
    parameters: { authentication: 'serviceAccount', resource: 'sheet', operation: 'read', ...sheet, filtersUI: {}, combineFilters: 'AND', options: {} } },
  { key: 'gmail-2-1-send', vendor: 'google', type: 'n8n-nodes-base.gmail', typeVersion: 2.1, credType: 'gmailOAuth2', reads: 'id',
    parameters: { resource: 'message', operation: 'send', sendTo: 'neat@example.com', subject: 'neat', emailType: 'text', message: 'neat', options: {} } },
  { key: 'gmail-2-1-getall', vendor: 'google', type: 'n8n-nodes-base.gmail', typeVersion: 2.1, credType: 'gmailOAuth2', reads: 'id',
    parameters: { resource: 'message', operation: 'getAll', returnAll: false, limit: 5, simple: true, filters: {}, options: {} } },
]

/** The workflow for one op: Manual Trigger, the vendor node, an IF reading one of its fields, a NoOp on each branch. */
export function workflowFor(op: Op, id: string): Json {
  const n = (name: string, type: string, typeVersion: number, x: number, parameters: Json, extra: Json = {}) => ({ id: `${id}-${name.replace(/\W/g, '')}`, name, type, typeVersion, position: [x, 0], parameters, ...extra })
  return {
    id, name: op.key, active: false, settings: {},
    nodes: [
      n('Start', 'n8n-nodes-base.manualTrigger', 1, 0, {}),
      n('Vendor', op.type, op.typeVersion, 200, op.parameters, { credentials: { [op.credType]: { id: `cred-${op.credType}`, name: NEAT } } }),
      n('Reads field', 'n8n-nodes-base.if', 1, 400, { conditions: { string: [{ value1: `={{ $json["${op.reads}"] }}`, operation: 'isNotEmpty' }] } }),
      n('Field present', 'n8n-nodes-base.noOp', 1, 600, {}),
      n('Field missing', 'n8n-nodes-base.noOp', 1, 600, {}),
    ],
    connections: {
      Start: { main: [[{ node: 'Vendor', type: 'main', index: 0 }]] },
      Vendor: { main: [[{ node: 'Reads field', type: 'main', index: 0 }]] },
      'Reads field': { main: [[{ node: 'Field present', type: 'main', index: 0 }], [{ node: 'Field missing', type: 'main', index: 0 }]] },
    },
  }
}

// Candidate pack answers: NEAT's stand-in shapes, never production data. Each is the smallest
// body the node's source reads (n8n-nodes-base at 3.4.4), with obviously fake values.
const sid = 'ACneatstandin0000000000000000000'
export const CANDIDATE_PACK: StubFixture[] = [
  { host: 'slack.com', method: 'POST', path: '/api/chat.postMessage', status: 200, body: { ok: true, channel: 'C0NEAT', ts: '1700000000.000100', message: { type: 'message', text: 'neat stand-in', ts: '1700000000.000100' } } },
  { host: 'slack.com', method: 'GET', path: '/api/conversations.history', status: 200, body: { ok: true, messages: [{ type: 'message', text: 'neat stand-in', ts: '1700000000.000100' }], has_more: false, response_metadata: { next_cursor: '' } } },
  { host: 'slack.com', method: 'GET', path: '/api/users.info', status: 200, body: { ok: true, user: { id: 'U0NEAT', name: 'neat-stand-in' } } },
  { host: 'api.twilio.com', method: 'POST', path: '/2010-04-01/Accounts/{account}/Messages.json', status: 201, body: { sid: 'SMneatstandin000000000000000000', account_sid: sid, status: 'queued', body: 'neat stand-in' } },
  { host: 'api.stripe.com', method: 'POST', path: '/v1/customers', status: 200, body: { id: 'cus_neatstandin', object: 'customer', name: 'neat stand-in' } },
  { host: 'api.stripe.com', method: 'GET', path: '/v1/customers', status: 200, body: { object: 'list', data: [{ id: 'cus_neatstandin', object: 'customer' }], has_more: false } },
  { host: 'api.stripe.com', method: 'POST', path: '/v1/charges', status: 200, body: { id: 'ch_neatstandin', object: 'charge', status: 'succeeded', amount: 100, currency: 'usd' } },
  { host: 'api.stripe.com', method: 'GET', path: '/v1/balance', status: 200, body: { object: 'balance', available: [{ amount: 0, currency: 'usd' }], pending: [{ amount: 0, currency: 'usd' }], livemode: false } },
  { host: 'api.clickup.com', method: 'POST', path: '/api/v2/list/{list}/task', status: 200, body: { id: 'neatstandin', name: 'neat stand-in', status: { status: 'to do' } } },
  { host: 'api.clickup.com', method: 'GET', path: '/api/v2/list/{list}/task', status: 200, body: { tasks: [{ id: 'neatstandin', name: 'neat stand-in' }] } },
  { host: 'api.clickup.com', method: 'GET', path: '/api/v2/task/{task}', status: 200, body: { id: 'neatstandin', name: 'neat stand-in', status: { status: 'to do' } } },
  { host: 'sheets.googleapis.com', method: 'GET', path: '/v4/spreadsheets/{spreadsheet}', status: 200, body: { spreadsheetId: 'neat-sheet', properties: { title: 'neat stand-in' }, sheets: [{ properties: { sheetId: 0, title: 'Sheet1', index: 0, gridProperties: { rowCount: 100, columnCount: 2 } } }] } },
  { host: 'sheets.googleapis.com', method: 'GET', path: '/v4/spreadsheets/{spreadsheet}/values/{range}', status: 200, body: { range: 'Sheet1!A1:B2', majorDimension: 'ROWS', values: [['name'], ['neat stand-in']] } },
  { host: 'sheets.googleapis.com', method: 'POST', path: '/v4/spreadsheets/{spreadsheet}/values/{range}', status: 200, body: { spreadsheetId: 'neat-sheet', tableRange: 'Sheet1!A1:A2', updates: { spreadsheetId: 'neat-sheet', updatedRange: 'Sheet1!A3', updatedRows: 1, updatedColumns: 1, updatedCells: 1 } } },
  { host: 'sheets.googleapis.com', method: 'POST', path: '/v4/spreadsheets/{spreadsheet}:batchUpdate', status: 200, body: { spreadsheetId: 'neat-sheet', replies: [{}] } },
  { host: 'www.googleapis.com', method: 'POST', path: '/gmail/v1/users/me/messages/send', status: 200, body: { id: 'neatstandin', threadId: 'neatstandin', labelIds: ['SENT'] } },
  { host: 'www.googleapis.com', method: 'GET', path: '/gmail/v1/users/me/messages', status: 200, body: { messages: [{ id: 'neatstandin', threadId: 'neatstandin' }], resultSizeEstimate: 1 } },
  { host: 'www.googleapis.com', method: 'GET', path: '/gmail/v1/users/me/messages/{message}', status: 200, body: { id: 'neatstandin', threadId: 'neatstandin', labelIds: ['INBOX'], snippet: 'neat stand-in', payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'neat stand-in' }, { name: 'From', value: 'neat@example.com' }, { name: 'To', value: 'neat@example.com' }] }, sizeEstimate: 1, internalDate: '1700000000000' } },
  { host: 'www.googleapis.com', method: 'GET', path: '/gmail/v1/users/me/labels', status: 200, body: { labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'SENT', name: 'SENT', type: 'system' }] } },
  { host: 'oauth2.googleapis.com', method: 'POST', path: '/token', status: 200, body: { access_token: NEAT, expires_in: 3599, token_type: 'Bearer' } },
]

/** A placeholder OAuth2 token, in the shape n8n keeps after a connection. Still never a real value. */
const TOKEN_DATA = { access_token: NEAT, token_type: 'Bearer', refresh_token: NEAT }

interface Variant {
  name: string
  fixtures: StubFixture[]
  /** Credentials as built (`placeholderCredentials`), or with OAuth2 token data added. */
  credentials: 'as-built' | 'with-token-data'
}

interface NodeSeen {
  ran: boolean
  status?: string
  items: number
  /** The first item's top-level keys (stand-in or empty answers only; no repo data in this run). */
  keys?: string[]
  error?: string
}

interface OpResult {
  key: string
  seconds: number
  hung?: string
  exitCode: number | null
  reduced: ReturnType<typeof reduceExecuteOutput>
  nodes: Record<string, NodeSeen>
  branch: 'present' | 'missing' | 'none'
  stub: Array<{ host: string; method: string; path: string; template?: string; status: number | null }>
}

function seen(stdout: string): Record<string, NodeSeen> {
  const lines = stdout.split('\n')
  const start = lines.findIndex((l) => l === '{')
  const end = lines.lastIndexOf('}')
  if (start === -1 || end <= start) return {}
  let run: Json
  try {
    run = JSON.parse(lines.slice(start, end + 1).join('\n')) as Json
  } catch {
    return {}
  }
  const runData = ((run.data as Json | undefined)?.resultData as Json | undefined)?.runData as Record<string, Json[]> | undefined
  const out: Record<string, NodeSeen> = {}
  for (const [name, runs] of Object.entries(runData ?? {})) {
    const last = runs[runs.length - 1] as Json | undefined
    const main = ((last?.data as Json | undefined)?.main as Array<Json[] | null> | undefined) ?? []
    const items = main.reduce((n, o) => n + (Array.isArray(o) ? o.length : 0), 0)
    const first = main.find((o) => Array.isArray(o) && o.length > 0)?.[0] as Json | undefined
    const err = last?.error as Json | undefined
    out[name] = {
      ran: last !== undefined,
      status: typeof last?.executionStatus === 'string' ? last.executionStatus : undefined,
      items,
      ...(first?.json && typeof first.json === 'object' ? { keys: Object.keys(first.json as Json).sort() } : {}),
      ...(err ? { error: [err.message, err.description].filter((x) => typeof x === 'string' && x !== '').join(' | ').slice(0, 400) } : {}),
    }
  }
  return out
}

function credentialsFor(nodes: ExportNode[], mode: Variant['credentials']): N8nCredential[] {
  const creds = placeholderCredentials(nodes)
  if (mode === 'as-built') return creds
  return creds.map((c) => (/OAuth2/i.test(c.type) ? { ...c, data: { ...c.data, oauthTokenData: TOKEN_DATA as unknown as string } } : c))
}

async function stubLog(exec: Exec, name: string): Promise<OpResult['stub']> {
  const r = await exec('docker', stubControlArgs(name, 'log'), { timeoutMs: 30_000 })
  let parsed: { rows: Array<OpResult['stub'][number]> }
  try {
    parsed = JSON.parse(r.stdout || '{"rows":[]}') as typeof parsed
  } catch {
    // The output is capped, so a long log arrives cut off: keep the rows that came whole, and say so.
    const rows = [...r.stdout.matchAll(/\{"host":"[^"]*","method":"[^"]*","path":"[^"]*"(?:,"template":"[^"]*")?,"status":(?:\d+|null)/g)].map((m) => JSON.parse(`${m[0]}}`) as OpResult['stub'][number])
    return [...rows.slice(0, 20), { host: `(log cut off: ${rows.length}+ rows)`, method: '', path: '', status: null }]
  }
  return parsed.rows.map(({ host, method, path: p, template, status }) => ({ host, method, path: p, ...(template ? { template } : {}), status }))
}

/** One variant: a stub and an n8n instance on their own network; each op run in turn with the stub log reset between. */
async function runVariant(exec: Exec, variant: Variant, ops: Op[]): Promise<OpResult[]> {
  const id = `pack-${process.pid}-${randomBytes(3).toString('hex')}`
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pack-'))
  const network = `neat-net-${id}`
  const stubName = `neat-stub-${id}`
  const instance = `neat-n8n-${id}`
  const n8nImage = `neat-n8n-${id}`
  const hosts = [...new Set(ops.flatMap((o) => N8N_VENDOR_HOSTS[o.type] ?? []))].sort()
  try {
    const plan = planStub(makeGraph(), { services: [], aliases: [], fixtures: variant.fixtures, extraHosts: hosts })
    if (!plan.ok) throw new Error(`stub plan: ${plan.reason}`)
    expect(await createInternalNetwork(exec, network)).toBe(true)
    const entry = stubEntryPath()
    if (!entry) throw new Error('stub-dist/stub-entry.cjs is not built')
    const ctx = path.join(scratch, 'stub')
    await writeStubContext(ctx, plan.plan, entry)
    const base = process.env.NEAT_PACK_MEASURE_STUB_BASE
    if (base) {
      const lines = (await fs.readFile(path.join(ctx, 'Dockerfile'), 'utf8')).split('\n')
      await fs.writeFile(path.join(ctx, 'Dockerfile'), [`FROM ${base}`, ...lines.filter((l) => !l.startsWith('FROM ') && !l.includes('apt-get'))].join('\n'))
    }
    expect((await buildImage(exec, { contextDir: ctx, dockerfile: path.join(ctx, 'Dockerfile'), tag: stubName, id, timeoutMs: 600_000 })).code).toBe(0)
    const runArgs = stubRunArgs({ image: stubName, name: stubName, network, plan: plan.plan })
    expect((await exec('docker', runArgs, { timeoutMs: 60_000 })).code).toBe(0)
    const caPath = path.join(scratch, 'ca.pem')
    expect((await exec('docker', caCopyArgs(stubName, caPath), { timeoutMs: 30_000 })).code).toBe(0)

    const layer = path.join(scratch, 'layer')
    await fs.mkdir(layer, { recursive: true })
    await fs.copyFile(caPath, path.join(layer, 'ca.pem'))
    await fs.writeFile(path.join(layer, 'Dockerfile'), trustLayerDockerfile(process.env.NEAT_PACK_MEASURE_N8N_IMAGE ?? N8N_IMAGE))
    expect((await buildImage(exec, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag: n8nImage, id, timeoutMs: 600_000 })).code).toBe(0)

    // One instance for the variant: every workflow imported once, then each executed with the
    // stub log reset before it, so each op's rows are its own. The run script is the check's own.
    const input = path.join(scratch, 'input')
    await fs.mkdir(path.join(input, 'workflows'), { recursive: true })
    const ids = ops.map((_, i) => `neatpack${String(i).padStart(2, '0')}`)
    const nodes: ExportNode[] = []
    for (const [i, op] of ops.entries()) {
      const wf = workflowFor(op, ids[i]!)
      nodes.push(...(wf.nodes as ExportNode[]))
      await fs.writeFile(path.join(input, 'workflows', `${ids[i]}.json`), JSON.stringify(wf))
    }
    await fs.writeFile(path.join(input, 'credentials.json'), JSON.stringify(credentialsFor(nodes, variant.credentials)))
    // The check's script runs every id in one go; here each id runs after a log reset, so the
    // script waits for a go-file per id that the harness writes after resetting the log.
    const script = n8nRunScript(ids, true).split('\n').map((line) => {
      const m = /n8n execute --id (\S+)/.exec(line)
      return m ? `while [ ! -f /tmp/neat-go/${m[1]} ]; do sleep 0.2; done; ${line}; touch /home/node/neat-out/${m[1]}.done` : line
    })
    // The instance stays up after the last run until the harness has read it.
    await fs.writeFile(path.join(input, 'run.sh'), ['mkdir -p /tmp/neat-go', ...script, 'while [ ! -f /tmp/neat-go/END ]; do sleep 1; done', ''].join('\n'))
    const env = n8nEnv(randomBytes(24).toString('hex'))
    expect((await exec('docker', n8nInstanceArgs({ name: instance, id, network, image: n8nImage, env, limits: { ...DEFAULT_LIMITS } }), { timeoutMs: 60_000 })).code).toBe(0)
    expect((await exec('docker', ['cp', `${input}/.`, `${instance}:/tmp/neat`], { timeoutMs: 60_000 })).code).toBe(0)
    expect((await exec('docker', ['start', instance], { timeoutMs: 60_000 })).code).toBe(0)

    const results: OpResult[] = []
    for (const [i, op] of ops.entries()) {
      await exec('docker', stubControlArgs(stubName, 'reset'), { timeoutMs: 30_000 })
      expect((await exec('docker', ['exec', instance, 'touch', `/tmp/neat-go/${ids[i]}`], { timeoutMs: 30_000 })).code).toBe(0)
      const began = Date.now()
      const deadline = began + Number(process.env.NEAT_PACK_MEASURE_DEADLINE_S ?? 300) * 1000
      let finished = false
      while (Date.now() < deadline) {
        if ((await exec('docker', ['exec', instance, 'test', '-f', `/home/node/neat-out/${ids[i]}.done`], { timeoutMs: 30_000 })).code === 0) {
          finished = true
          break
        }
        await new Promise((r) => setTimeout(r, 1000))
      }
      const seconds = Math.round((Date.now() - began) / 1000)
      // A run still going at the deadline: what it printed and what is still alive, then it is killed.
      const hung = finished ? null : (await exec('docker', ['exec', instance, 'sh', '-c', `tail -c 1500 /home/node/neat-out/${ids[i]}.out; echo; ps; ${process.env.NEAT_PACK_MEASURE_KEEP === '1' ? 'true' : 'pkill -9 -f "n8n execute" || true'}`], { timeoutMs: 30_000 })).stdout.slice(-2500)
      const out = await exec('docker', ['exec', instance, 'cat', `/home/node/neat-out/${ids[i]}.out`], { timeoutMs: 30_000 })
      const code = await exec('docker', ['exec', instance, 'cat', `/home/node/neat-out/${ids[i]}.code`], { timeoutMs: 30_000 })
      const exitCode = code.code === 0 ? Number(code.stdout.trim()) : null
      const nodesSeen = seen(out.stdout)
      const branch = nodesSeen['Field present']?.ran ? 'present' : nodesSeen['Field missing']?.ran ? 'missing' : 'none'
      results.push({ key: op.key, seconds, ...(hung !== null ? { hung } : {}), exitCode, reduced: reduceExecuteOutput(out.stdout, exitCode ?? 1), nodes: nodesSeen, branch, stub: await stubLog(exec, stubName) })
      if (Object.keys(nodesSeen).length === 0) results[results.length - 1]!.nodes = { _raw: { ran: false, items: 0, error: out.stdout.split('\n').filter((l) => /error|Error/.test(l)).slice(-3).join(' | ').slice(0, 400) } }
    }
    const failed = await exec('docker', ['exec', instance, 'cat', '/home/node/neat-out/import-failed'], { timeoutMs: 30_000 })
    if (failed.code === 0 && failed.stdout.trim() !== '') throw new Error(`import failed: ${failed.stdout.trim()}`)
    return results
  } finally {
    if (process.env.NEAT_PACK_MEASURE_KEEP !== '1') {
      await removeContainer(exec, instance)
      await removeContainer(exec, stubName)
      await removeNetwork(exec, network)
      for (const tag of [n8nImage, stubName]) await exec('docker', ['rmi', '--force', tag], { timeoutMs: 60_000 })
      await fs.rm(scratch, { recursive: true, force: true })
    }
  }
}

describe.skipIf(!enabled)('vendor answer packs: the step D measurement (ADR-313, neat-infra#559)', () => {
  it('runs each vendor node on `{}` and on a candidate pack, and records what each did', async () => {
    const exec = spawnExec
    const only = process.env.NEAT_PACK_MEASURE_ONLY?.split(',').filter(Boolean)
    const ops = only ? OPS.filter((o) => only.some((k) => o.key.startsWith(k))) : OPS
    const variants: Variant[] = [
      { name: 'default-answer, credentials as built', fixtures: [], credentials: 'as-built' },
      { name: 'default-answer, OAuth2 token data', fixtures: [], credentials: 'with-token-data' },
      { name: 'candidate pack, OAuth2 token data', fixtures: CANDIDATE_PACK, credentials: 'with-token-data' },
    ].filter((v) => !process.env.NEAT_PACK_MEASURE_VARIANTS || process.env.NEAT_PACK_MEASURE_VARIANTS.split(',').includes(String(['default-answer, credentials as built', 'default-answer, OAuth2 token data', 'candidate pack, OAuth2 token data'].indexOf(v.name))))
    const report: Json = {
      n8nImage: process.env.NEAT_PACK_MEASURE_N8N_IMAGE ?? N8N_IMAGE,
      pinned: N8N_IMAGE,
      stubBase: process.env.NEAT_PACK_MEASURE_STUB_BASE ?? 'stubDockerfile() as built',
      at: new Date().toISOString(),
      variants: {} as Json,
    }
    const out = process.env.NEAT_PACK_MEASURE_OUT
    for (const v of variants) {
      ;(report.variants as Json)[v.name] = await runVariant(exec, v, ops)
      if (out) await fs.writeFile(out, JSON.stringify(report, null, 2))
    }
    expect(Object.keys(report.variants as Json)).toHaveLength(variants.length)
  }, 3_600_000)
})
