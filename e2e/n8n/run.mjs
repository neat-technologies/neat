#!/usr/bin/env node
// e2e/n8n: n8n end to end (#1910 step 11, #1911 steps 7 and 8, neat-infra#343).
//
// In order:
//   1. Writes a git repo of n8n workflow exports and starts a real n8n on them.
//   2. `neat up` reads the exports, then `neat connector add n8n` polls the instance.
//   3. The workflows run: webhooks sent by this script, a schedule n8n fires itself, and a
//      sub-workflow it calls. Two orders fail at a real API.
//   4. Checks what NEAT holds against n8n's own execution list, then asks the same over MCP.
//   5. `neat gate --sandbox` judges a harmless change and two deliberate breaks.
//
//   npx turbo build --filter=@neat.is/core... --filter=@neat.is/mcp...
//   node e2e/n8n/run.mjs            # exit code = number of failed checks
//   node e2e/n8n/run.mjs live       # steps 1 to 4 only, about a minute
//   node e2e/n8n/run.mjs gate       # step 5 only
//
// Everything it starts is removed at the end, on failure and Ctrl-C too. KEEP=1 keeps the temp folder.

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const CORE_CLI = path.join(repoRoot, 'packages', 'core', 'dist', 'cli.cjs')
const MCP_SERVER = path.join(repoRoot, 'packages', 'mcp', 'dist', 'index.cjs')
// The image the gate runs workflows on, read from the source so the two can't differ.
const N8N_IMAGE = /N8N_IMAGE = '([^']+)'/.exec(readFileSync(path.join(repoRoot, 'packages/core/src/sandbox/n8n-plan.ts'), 'utf8'))[1]
const RUN = `neat-e2e-n8n-${randomBytes(3).toString('hex')}`
const N8N = `${RUN}-n8n`
const API = `${RUN}-api`
const N8N_PORT = Number(process.env.N8N_PORT ?? 15678)
const N8N_URL = `http://127.0.0.1:${N8N_PORT}`
const API_HOST = 'orders.shop.example'
const GOOD = 5
const BAD = 2

// ── output ─────────────────────────────────────────────────────────────────────
let passed = 0
const failures = []
const knowns = []
const section = (t) => console.log(`\n== ${t} ==`)
const pass = (t) => { passed++; console.log(`PASS  ${t}`) }
const fail = (t, detail) => { failures.push(t); console.log(`FAIL  ${t}${detail ? `\n      ${String(detail).slice(0, 1500)}` : ''}`) }
const gap = (t) => { knowns.push(t); console.log(`KNOWN ${t}`) }
const check = (ok, t, detail) => (ok ? pass(t) : fail(t, detail))
const show = (label, text, max = 30) => {
  const lines = String(text).replace(/\u2014/g, '-').split('\n')
  console.log(`  ${label}`)
  for (const l of lines.slice(0, max)) console.log(`      | ${l}`)
  if (lines.length > max) console.log(`      | ... (${lines.length - max} more lines)`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── temp machine ───────────────────────────────────────────────────────────────
const T = mkdtempSync(path.join(os.tmpdir(), 'neat-n8n-e2e-'))
const HOME = path.join(T, 'home')
const REPO = path.join(T, 'shop-automation')
mkdirSync(HOME, { recursive: true })
const env = {
  ...process.env,
  HOME,
  USERPROFILE: HOME,
  NEAT_HOME: path.join(HOME, '.neat'),
  NEAT_TELEMETRY: '0',
  NEAT_NO_UPDATE_CHECK: '1',
  GIT_AUTHOR_NAME: 'shop dev',
  GIT_AUTHOR_EMAIL: 'dev@shop.invalid',
  GIT_COMMITTER_NAME: 'shop dev',
  GIT_COMMITTER_EMAIL: 'dev@shop.invalid',
}
for (const k of ['NEAT_CORE_URL', 'NEAT_API_URL', 'NEAT_PROFILE', 'NEAT_AUTH_TOKEN']) delete env[k]

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? REPO, env, encoding: 'utf8', timeout: opts.timeout ?? 300_000, maxBuffer: 64 * 1024 * 1024 })
  if (opts.check !== false && r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 4).join(' ')} exited ${r.status}\n${(r.stdout ?? '').slice(-1500)}\n${(r.stderr ?? '').slice(-1500)}`)
  return r
}
const git = (...args) => run('git', args)
const neat = (args, opts) => run(process.execPath, [CORE_CLI, ...args], opts)
const docker = (args, opts) => run('docker', args, { cwd: T, ...opts })

async function waitFor(fn, timeoutMs = 120_000, everyMs = 1000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const got = await Promise.resolve().then(fn).catch(() => null)
    if (got) return got
    await sleep(everyMs)
  }
  return null
}

// ── cleanup ────────────────────────────────────────────────────────────────────
let daemonPid = null
let cleaned = false
function cleanup() {
  if (cleaned) return
  cleaned = true
  section('cleanup')
  docker(['rm', '-f', '-v', N8N, API], { check: false })
  docker(['network', 'rm', RUN], { check: false })
  const list = (args) => (docker(args, { check: false }).stdout ?? '').trim().split('\n').filter(Boolean).join(' ')
  console.log(`left behind: containers [${list(['ps', '-a', '--filter', `name=${RUN}`, '--format', '{{.Names}}'])}] networks [${list(['network', 'ls', '--filter', `name=${RUN}`, '--format', '{{.Name}}'])}]`)
  if (daemonPid) {
    try { process.kill(daemonPid); console.log(`stopped the daemon (pid ${daemonPid})`) } catch { /* already gone */ }
  }
  if (process.env.KEEP) console.log(`kept ${T}`)
  else rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.on(sig, () => { cleanup(); process.exit(code) })

// ── the repo ───────────────────────────────────────────────────────────────────
const INTAKE = 'OrderIntake00001'
const REPORT = 'NightlyReport001'
const RECEIPT = 'SendReceipt00001'
const DIGEST = 'WeeklyDigest0001'
const SERVICE = 'shop-automation'

const node = (name, type, typeVersion, parameters, extra = {}) => ({ id: name.toLowerCase().replace(/\W+/g, '-'), name, type: `n8n-nodes-base.${type}`, typeVersion, position: [0, 0], parameters, ...extra })
const chain = (...names) => Object.fromEntries(names.slice(0, -1).map((n, i) => [n, { main: [[{ node: names[i + 1], type: 'main', index: 0 }]] }]))
const flow = (id, name, nodes) => ({ id, name, active: false, nodes, connections: chain(...nodes.map((n) => n.name)), settings: { executionOrder: 'v1' } })

const REPORT_CODE = [
  'const orders = $input.all().flatMap((i) => i.json.orders)',
  'return [{ json: { count: orders.length, total: orders.reduce((n, o) => n + o.total, 0) } }]',
].join('\n')

const WORKFLOWS = {
  // A webhook to an HTTP call.
  'order-intake.json': flow(INTAKE, 'Order intake', [
    node('Order webhook', 'webhook', 2, { httpMethod: 'POST', path: 'orders/new', responseMode: 'lastNode', options: {} }, { webhookId: '5b0c1f0e-6c2d-4d0f-9b59-0d6f2f1c7a11' }),
    node('Save order', 'httpRequest', 4.2, { method: 'POST', url: `http://${API_HOST}/orders`, sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.body) }}', options: {} }),
    node('Confirm', 'set', 3.4, { assignments: { assignments: [{ id: 'a1', name: 'saved', value: '={{ $json.id }}', type: 'string' }] }, options: {} }),
  ]),
  // A schedule that ends in a sub-workflow call.
  'nightly-report.json': flow(REPORT, 'Nightly report', [
    node('Every few seconds', 'scheduleTrigger', 1.2, { rule: { interval: [{ field: 'seconds', secondsInterval: 5 }] } }),
    node('Fetch orders', 'httpRequest', 4.2, { url: `http://${API_HOST}/orders`, options: {} }),
    node('Build report', 'code', 2, { jsCode: REPORT_CODE }),
    node('Send it', 'executeWorkflow', 1.2, { source: 'database', workflowId: { __rl: true, value: RECEIPT, mode: 'id' }, workflowInputs: { mappingMode: 'defineBelow', value: {} }, options: {} }),
  ]),
  'send-receipt.json': flow(RECEIPT, 'Send receipt', [
    node('When called', 'executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' }),
    node('Post receipt', 'httpRequest', 4.2, { method: 'POST', url: `http://${API_HOST}/receipts`, options: {} }),
  ]),
  // A schedule to an app node. Never published, so it runs only in the gate.
  'weekly-digest.json': flow(DIGEST, 'Weekly digest', [
    node('Mondays', 'scheduleTrigger', 1.2, { rule: { interval: [{ field: 'weeks', triggerAtHour: 9 }] } }),
    node('Post to Slack', 'slack', 2.3, { select: 'channel', channelId: { __rl: true, value: 'C0000000001', mode: 'id' }, text: 'Weekly digest', otherOptions: {} }, { credentials: { slackApi: { id: 'slackCred0000001', name: 'shop slack' } } }),
  ]),
}
const LIVE = [INTAKE, REPORT, RECEIPT]

// What the gate's stub answers for the hosts the workflows call.
const STUBS = {
  fixtures: [
    { host: API_HOST, method: 'POST', path: '/orders', status: 201, body: { id: 'o-1' } },
    { host: API_HOST, method: 'GET', path: '/orders', status: 200, body: { orders: [{ id: 'o-1', total: 20 }] } },
    { host: API_HOST, method: 'POST', path: '/receipts', status: 201, body: { ok: true } },
    { host: 'slack.com', method: 'POST', path: '/api/chat.postMessage', status: 200, body: { ok: true, channel: 'C0000000001', ts: '1.0', message: { text: 'Weekly digest' } } },
  ],
}
const QA = {
  cases: [{ name: 'a new order is saved', service: 'n8n', request: { method: 'POST', path: '/webhook/orders/new', body: { item: 'mug', quantity: 1 } }, expect: { status: 200 } }],
}

// The API the workflows call. An order with no quantity gets a 500 that echoes the request, the
// way a careless API does, so a customer's email and a token land in n8n's error.
const API_SOURCE = `
const orders = []
require('http').createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const send = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)) }
    if (req.url === '/orders' && req.method === 'GET') return send(200, { orders })
    if (req.url === '/receipts' && req.method === 'POST') return send(201, { ok: true })
    if (req.url !== '/orders') return send(404, {})
    const order = JSON.parse(body || '{}')
    if (!order.quantity) return send(500, { message: 'no quantity in order from ' + order.email + ' token=' + order.token })
    orders.push({ id: 'o-' + (orders.length + 1), total: order.quantity * 10 })
    send(201, orders[orders.length - 1])
  })
}).listen(80)
`

function writeRepo() {
  mkdirSync(path.join(REPO, 'workflows'), { recursive: true })
  mkdirSync(path.join(REPO, '.neat'), { recursive: true })
  const json = (p, v) => writeFileSync(path.join(REPO, p), JSON.stringify(v, null, 2) + '\n')
  json('package.json', { name: SERVICE, version: '1.0.0', private: true, scripts: { test: 'node --test' } })
  json('package-lock.json', { name: SERVICE, version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: SERVICE, version: '1.0.0' } } })
  writeFileSync(path.join(REPO, 'exports.test.js'), [
    "const test = require('node:test')",
    "const assert = require('node:assert')",
    "const fs = require('node:fs')",
    "test('every export parses', () => {",
    "  for (const f of fs.readdirSync('workflows')) assert.ok(JSON.parse(fs.readFileSync('workflows/' + f, 'utf8')).id)",
    '})',
    '',
  ].join('\n'))
  for (const [file, w] of Object.entries(WORKFLOWS)) json(`workflows/${file}`, w)
  json('.neat/stubs.json', STUBS)
  json('.neat/qa.json', QA)
  writeFileSync(path.join(REPO, '.gitignore'), 'neat-out/\nnode_modules/\n.neat/connectors.json\n')
  git('init', '-q', '-b', 'main')
  git('add', '-A')
  git('commit', '-q', '-m', 'Shop workflows')
}

// ── the real n8n ───────────────────────────────────────────────────────────────
function startN8n() {
  docker(['network', 'create', RUN])
  docker(['run', '-d', '--name', API, '--network', RUN, '--network-alias', API_HOST, '--entrypoint', 'node', N8N_IMAGE, '-e', API_SOURCE])
  const input = path.join(T, 'input')
  mkdirSync(path.join(input, 'workflows'), { recursive: true })
  for (const [file, w] of Object.entries(WORKFLOWS)) if (LIVE.includes(w.id)) writeFileSync(path.join(input, 'workflows', file), JSON.stringify(w))
  // Workflows are published before the start: n8n 3.x activates by publishing (#1911's spike).
  writeFileSync(path.join(input, 'run.sh'), [
    'set -e',
    'n8n import:workflow --separate --input=/tmp/in/workflows',
    ...[RECEIPT, INTAKE, REPORT].map((id) => `n8n publish:workflow --id=${id}`),
    'exec n8n start',
    '',
  ].join('\n'))
  docker(['create', '--name', N8N, '--network', RUN, '-p', `127.0.0.1:${N8N_PORT}:5678`,
    '--env', 'N8N_DIAGNOSTICS_ENABLED=false', '--env', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false', '--env', 'N8N_SECURE_COOKIE=false',
    // n8n listens on `::` by default, which a host with no IPv6 refuses.
    '--env', 'N8N_LISTEN_ADDRESS=0.0.0.0',
    // The line that says a workflow is published is a debug line.
    '--env', 'N8N_LOG_LEVEL=debug',
    '--entrypoint', 'sh', N8N_IMAGE, '/tmp/in/run.sh'])
  docker(['cp', `${input}/.`, `${N8N}:/tmp/in`])
  docker(['start', N8N])
}

/** The owner account and a read-only API key, made the way the setup page makes them. */
async function apiKey() {
  const post = (p, body, cookie) => fetch(`${N8N_URL}/rest${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) })
  const owner = await post('/owner/setup', { email: 'owner@shop.example', firstName: 'Shop', lastName: 'Owner', password: `Aa1${randomBytes(12).toString('hex')}` })
  if (!owner.ok) throw new Error(`owner setup answered ${owner.status}: ${(await owner.text()).slice(0, 300)}`)
  const cookie = owner.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  const scopes = ['workflow:read', 'workflow:list', 'execution:read', 'execution:list']
  const key = await post('/api-keys', { label: 'neat', scopes, expiresAt: null }, cookie)
  if (!key.ok) throw new Error(`api key answered ${key.status}: ${(await key.text()).slice(0, 300)}`)
  return (await key.json()).data.rawApiKey
}

// ── NEAT ───────────────────────────────────────────────────────────────────────
let REST = ''
const get = async (p) => {
  const r = await fetch(`${REST}/projects/${encodeURIComponent(SERVICE)}${p}`)
  if (!r.ok) throw new Error(`GET ${p} -> ${r.status}: ${(await r.text()).slice(0, 300)}`)
  return r.json()
}
function startDaemon() {
  const up = neat(['up', '--json'], { check: false, timeout: 180_000 })
  const daemon = JSON.parse(readFileSync(path.join(REPO, 'neat-out', 'daemon.json'), 'utf8'))
  daemonPid = daemon.pid
  REST = `http://localhost:${daemon.ports.rest}`
  return up
}
const wid = (id) => `workflow:n8n:${id}`

async function withMcp(fn) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const client = new Client({ name: 'neat-n8n-e2e', version: '0.0.0' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [MCP_SERVER], cwd: REPO, env: { ...env, NEAT_CORE_URL: REST, NEAT_DEFAULT_PROJECT: SERVICE }, stderr: 'ignore' }))
  try {
    return await fn(async (name, args) => {
      const r = await client.callTool({ name, arguments: args })
      const text = (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
      show(`${name}(${JSON.stringify(args)})`, text, 14)
      return r.isError ? '' : text
    })
  } finally {
    await client.close().catch(() => {})
  }
}

/** Every file under a directory that contains any of the needles. */
function filesHolding(dir, needles) {
  const hits = []
  for (const e of readdirSync(dir, { recursive: true })) {
    const f = path.join(dir, String(e))
    if (!statSync(f).isFile()) continue
    const text = readFileSync(f, 'latin1')
    if (needles.some((n) => text.includes(n))) hits.push(path.relative(dir, f))
  }
  return hits
}

// ── the gate ───────────────────────────────────────────────────────────────────
function gate(label, mutate) {
  git('checkout', '-q', '-B', label.replace(/\W+/g, '-'), 'main')
  mutate()
  git('commit', '-q', '-am', label)
  const t0 = Date.now()
  const r = neat(['gate', '--sandbox', '--json', '--base', 'main', '--head', 'HEAD'], { check: false, timeout: 900_000 })
  git('checkout', '-q', 'main')
  let conditions = []
  let record = null
  try {
    record = JSON.parse(r.stdout)
    conditions = (record.verdict ?? record).conditions ?? []
  } catch { /* reported below */ }
  console.log(`\n${label}: exit ${r.status} in ${Math.round((Date.now() - t0) / 1000)} s`)
  for (const c of conditions) console.log(`  ${c.status.padEnd(7)} ${c.name}${c.detail ? `: ${c.detail}` : ''}`)
  if (conditions.length === 0) show('gate output', `${r.stdout}\n${r.stderr}`)
  return { code: r.status, of: (name) => conditions.find((c) => c.name === name) ?? { status: 'absent' } }
}
function edit(file, fn) {
  const p = path.join(REPO, 'workflows', file)
  const w = JSON.parse(readFileSync(p, 'utf8'))
  fn((name) => w.nodes.find((n) => n.name === name), w)
  writeFileSync(p, JSON.stringify(w, null, 2) + '\n')
}

// ── the run ────────────────────────────────────────────────────────────────────
async function live() {
  for (const f of [CORE_CLI, MCP_SERVER]) if (!existsSync(f)) throw new Error(`${f} is missing: build core and mcp first`)
  // Secrets the traffic carries. Made per run, so a hit can only come from this run.
  const token = `tok_${randomBytes(16).toString('hex')}`
  const email = `jo.${randomBytes(4).toString('hex')}@customer.example`

  section(`a real n8n (${N8N_IMAGE.split('@')[0]})`)
  startN8n()
  // One line per published workflow; the webhook isn't registered before its line (#1911's spike).
  const ready = await waitFor(() => (docker(['logs', N8N], { check: false }).stdout.match(/Finished processing workflow publication outbox record/g) ?? []).length >= LIVE.length, 180_000)
  check(!!ready, 'n8n starts and publishes the three workflows', docker(['logs', '--tail', '30', N8N], { check: false }).stdout)
  env.N8N_API_KEY = await apiKey()

  section('NEAT reads the exports')
  const init = neat(['init', REPO], { check: false })
  check(init.status === 0, '`neat init` reads the repo', (init.stdout + init.stderr).slice(-800))
  git('add', '-A')
  git('commit', '-q', '-m', 'Add NEAT')
  const up = startDaemon()
  check(up.status === 0, '`neat up` starts the daemon', (up.stdout + up.stderr).slice(-800))
  let graph = await waitFor(async () => { const g = await get('/graph'); return g.nodes.some((n) => n.id === wid(DIGEST)) ? g : null })
  if (!graph) throw new Error('the workflows never reached the graph')
  const stepsOf = (g, id) => g.edges.filter((e) => e.source === wid(id) && e.type === 'CONTAINS' && e.provenance === 'EXTRACTED').map((e) => g.nodes.find((n) => n.id === e.target).qualname).sort()
  for (const w of Object.values(WORKFLOWS)) {
    check(stepsOf(graph, w.id).join() === w.nodes.map((n) => n.name).sort().join(), `"${w.name}" is in the graph with its ${w.nodes.length} steps`, stepsOf(graph, w.id).join())
  }
  check(!graph.edges.some((e) => e.provenance === 'OBSERVED'), 'nothing is OBSERVED before the connector is added')

  section('NEAT polls the instance')
  const add = neat(['connector', 'add', 'n8n', '--credential', '$N8N_API_KEY', '--base-url', N8N_URL, '--id', 'n8n', '--interval-ms', '3000'], { check: false })
  check(add.status === 0, '`neat connector add n8n` authenticates against the instance', add.stdout + add.stderr)
  show('neat connector add n8n', add.stdout + add.stderr, 6)
  // The daemon reads its connectors at start, so it is restarted, as the command says.
  process.kill(daemonPid)
  await waitFor(() => { try { process.kill(daemonPid, 0); return false } catch { return true } }, 30_000, 250)
  startDaemon()
  const polled = await waitFor(async () => (await get('/connectors')).connectors.find((c) => c.id === 'n8n' && c.status?.lastPollAt), 60_000)
  check(!!polled, 'the connector polls', JSON.stringify(await get('/connectors')))

  section('the workflows run')
  const answers = []
  for (let i = 0; i < GOOD + BAD; i++) {
    const order = i < GOOD ? { item: 'mug', quantity: i + 1, email, token } : { item: 'mug', email, token }
    const r = await fetch(`${N8N_URL}/webhook/orders/new`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(order) })
    answers.push(r.status)
    await r.text()
  }
  console.log(`webhook answers: ${answers.join(' ')}`)
  check(answers.filter((s) => s === 200).length === GOOD, `${GOOD} orders are saved and ${BAD} fail`)

  // What n8n itself recorded, tallied here from its API, to hold NEAT's counts against.
  const truth = async (id) => {
    const r = await fetch(`${N8N_URL}/api/v1/executions?workflowId=${id}&includeData=true&limit=250`, { headers: { 'X-N8N-API-KEY': env.N8N_API_KEY } })
    const t = {}
    for (const x of (await r.json()).data) for (const [step, runs] of Object.entries(x.data?.resultData?.runData ?? {})) {
      t[step] ??= { calls: 0, errors: 0 }
      t[step].calls += runs.length
      t[step].errors += runs.filter((y) => y.executionStatus === 'error').length
    }
    return t
  }
  const observedSteps = (g, id) => Object.fromEntries(g.edges.filter((e) => e.source === wid(id) && e.type === 'CONTAINS' && e.provenance === 'OBSERVED')
    .map((e) => [g.nodes.find((n) => n.id === e.target).qualname, { calls: e.signal?.spanCount ?? e.callCount ?? 0, errors: e.signal?.errorCount ?? 0 }]))
  const sorted = (t) => JSON.stringify(Object.entries(t).sort(([a], [b]) => a.localeCompare(b)))
  const expected = await truth(INTAKE)
  console.log(`n8n's own tally of "Order intake": ${sorted(expected)}`)
  graph = await waitFor(async () => {
    const g = await get('/graph')
    return sorted(observedSteps(g, INTAKE)) === sorted(expected) && Object.keys(observedSteps(g, REPORT)).length === 4 && Object.keys(observedSteps(g, RECEIPT)).length === 2 ? g : null
  }, 60_000)
  const seen = graph ?? (await get('/graph'))
  check(!!graph, `NEAT's OBSERVED counts for "Order intake" match n8n's own, and every step of the other two has run`, `n8n: ${sorted(expected)}\n      NEAT: ${sorted(observedSteps(seen, INTAKE))}\n      report: ${sorted(observedSteps(seen, REPORT))}\n      receipt: ${sorted(observedSteps(seen, RECEIPT))}`)
  const step = (file, name) => `symbol:${SERVICE}:workflows/${file}#${name}`
  const SAVE = step('order-intake.json', 'Save order')
  const observed = (from, to) => seen.edges.find((e) => e.source === from && e.target === to && e.type === 'CALLS' && e.provenance === 'OBSERVED')
  const handOffs = seen.edges.filter((e) => e.type === 'CALLS' && e.provenance === 'EXTRACTED' && e.outputIndex !== undefined)
  const live = handOffs.filter((e) => !e.source.includes('weekly-digest.json'))
  check(live.length === 6 && live.every((e) => observed(e.source, e.target)), `each of the ${live.length} connections in the published workflows is both EXTRACTED and OBSERVED`)
  check(handOffs.filter((e) => e.source.includes('weekly-digest.json')).every((e) => !observed(e.source, e.target)), 'the workflow that was never published has no OBSERVED connection')

  section('the failures')
  const incidents = JSON.stringify(await get('/incidents'))
  const recorded = (await get('/incidents')).events ?? []
  const onSave = recorded.filter((i) => i.affectedNode === SAVE)
  check(onSave.length === BAD && recorded.length === BAD, `${BAD} incidents, each on the step that failed`, incidents)
  if (onSave[0]) show('incident', JSON.stringify(onSave[0], null, 1), 30)
  // The API's error echoed the customer's email and token. The instance holds both: NEAT must hold neither.
  const raw = await (await fetch(`${N8N_URL}/api/v1/executions?workflowId=${INTAKE}&includeData=true`, { headers: { 'X-N8N-API-KEY': env.N8N_API_KEY } })).text()
  check(raw.includes(email) && raw.includes(token), "n8n's API returns the customer's email and token")
  const held = [...filesHolding(path.join(REPO, 'neat-out'), [email, token, env.N8N_API_KEY]), ...filesHolding(path.join(REPO, '.neat'), [email, token, env.N8N_API_KEY]), ...filesHolding(env.NEAT_HOME, [email, token, env.N8N_API_KEY])]
  const served = JSON.stringify(await get('/graph')) + incidents
  check(held.length === 0 && ![email, token, env.N8N_API_KEY].some((x) => served.includes(x)), 'none of the email, the token or the API key is in anything NEAT stores or serves', held.join(', '))

  section('an agent asks over MCP')
  await withMcp(async (call) => {
    const history = await call('get_incident_history', { nodeId: SAVE })
    check((history.match(/n8n step "Save order" failed/g) ?? []).length === BAD, 'get_incident_history: the two failures of "Save order"')
    const card = await call('get_incident_card', { nodeId: SAVE })
    check(card.includes('locus: Save order workflows/order-intake.json:'), 'get_incident_card: the failing step, its file and its line')
    if (!card.includes('no quantity')) gap("get_incident_card: gives n8n's general message, not the API's own reason, which NEAT holds in the incident's attributes")
    const cause = await call('get_root_cause', { errorNode: SAVE })
    check(cause.startsWith(`Root cause for ${SAVE} is ${SAVE}.`), 'get_root_cause: the failing step itself')
    const deps = await call('get_observed_dependencies', { nodeId: step('nightly-report.json', 'Fetch orders') })
    check(deps.includes('Build report'), 'get_observed_dependencies: what ran after "Fetch orders"')
    const blast = await call('get_blast_radius', { nodeId: `frontier:${API_HOST}` })
    check(['Save order', 'Fetch orders', 'Post receipt'].every((n) => blast.includes(n)), `get_blast_radius: every step that breaks when ${API_HOST} does`)
    const div = await call('get_divergences', {})
    check(div !== '', 'get_divergences: answers')
    if (div !== '' && !div.includes('weekly-digest.json')) gap("get_divergences: doesn't say the weekly digest has never run")
  })
  if (process.env.KEEP) writeFileSync(path.join(T, 'graph.json'), JSON.stringify(seen, null, 1))

}

function gates() {
  section('the gate')
  const same = gate('a harmless edit', () => edit('nightly-report.json', (n) => { n('Build report').parameters.jsCode = `// The nightly numbers.\n${REPORT_CODE}` }))
  check(same.of('n8n-workflows').status === 'pass', 'a harmless edit: n8n-workflows passes')
  const broken = gate('a break in the report code', () => edit('nightly-report.json', (n) => { n('Build report').parameters.jsCode = REPORT_CODE.replace('i.json.orders', 'i.json.data.orders') }))
  check(broken.of('n8n-workflows').status === 'fail' && broken.of('n8n-workflows').detail.includes('Build report') && broken.code === 1, 'a break in the report code: n8n-workflows fails, names the step, and the gate exits 1', broken.of('n8n-workflows').detail)
  const hook = gate('a break in the webhook', () => edit('order-intake.json', (n) => { n('Order webhook').parameters.path = 'orders/create' }))
  check(same.of('cases').status === 'pass', 'a harmless edit: the webhook case passes', same.of('cases').detail)
  check(hook.of('cases').status === 'fail' && hook.code === 1, 'a break in the webhook: the case fails and the gate exits 1', hook.of('cases').detail)
}

const part = process.argv[2]
async function main() {
  if (part && part !== 'live' && part !== 'gate') throw new Error(`unknown part "${part}": live or gate`)
  writeRepo()
  if (part !== 'gate') await live()
  if (part !== 'live') gates()
}

main().then(
  () => undefined,
  (e) => fail('the run finished', e.stack),
).finally(() => {
  cleanup()
  section(`${passed} passed, ${failures.length} failed, ${knowns.length} known`)
  for (const f of failures) console.log(`  FAIL  ${f}`)
  for (const k of knowns) console.log(`  KNOWN ${k}`)
  process.exitCode = failures.length
})
