#!/usr/bin/env node
// e2e/incidents: divergences and the incident card on a real running system,
// then the core half of "NEAT opens a fix PR" (#1919 item 6).
//
// What it does, in order:
//   1. Builds a small two-service shop from demo/ (service-a calls service-b,
//      service-b reads PostgreSQL 15) as a git repo with a bare `origin` in a
//      temp folder. The services carry no hand-written OpenTelemetry: NEAT's own
//      installer (`neat init --apply`) instruments them.
//   2. Starts the project's daemon with `neat up`, in a throwaway NEAT_HOME, with
//      the Sniper trigger streams switched on (a stand-in for the hosted
//      durability sidecar answers on 127.0.0.1:8081, see below).
//   3. Runs the shop in Docker (postgres:15-alpine plus the two services, built
//      from the repo) and drives real HTTP traffic at it.
//   4. Injects a real fault: a commit pins service-b's pg driver to 7.4.0, below
//      compat.json's pg >= 8.0.0 floor for PostgreSQL 14+ (on the image's Node
//      it never completes a connection), and service-b is redeployed from that
//      commit under the same traffic.
//   5. Checks what NEAT saw, over REST and over MCP (the built stdio server):
//      OBSERVED edges, incidents, divergences, the incident card (locus, root
//      cause chain, blast radius, provenance), and the incident and finding
//      trigger frames a Sniper bridge would read.
//   6. The fix path. Core has no code that writes a branch or opens a pull
//      request (see the README). What core does own is exercised for real: the
//      trigger, the card a run reads, and `neat assess`, the in-sandbox verdict
//      on a candidate patch. A clearly labelled stand-in plays Sniper (writes
//      the patch from the card) and the control plane (pushes the branch to the
//      bare local origin and writes the PR body). Never GitHub.
//   7. Deploys the candidate and checks the traffic recovers.
//
// Everything Docker creates is removed at the end (containers, network, volume,
// and every image the compose project built, tagged or not), and the daemon is
// stopped, even on failure or Ctrl-C.
//
//   npx turbo build --filter=@neat.is/core... --filter=@neat.is/mcp... --filter=@neat.is/otel-node
//   node e2e/incidents/run.mjs            # exit code = number of failed checks
//
// KEEP=1 leaves the temp folder (not the containers) for inspection.

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const CORE_CLI = path.join(repoRoot, 'packages', 'core', 'dist', 'cli.cjs')
const MCP_SERVER = path.join(repoRoot, 'packages', 'mcp', 'dist', 'index.cjs')
const OTEL_NODE_DIR = path.join(repoRoot, 'packages', 'otel-node')
const COMPOSE_PROJECT = 'neat-e2e-incidents'
const APP_PORT = Number(process.env.APP_PORT ?? 13000)
const SIDECAR_PORT = 8081 // fixed in core: packages/core/src/durable-incident.ts SIDECAR_URL
const HEALTHY_PG = '8.11.3'
const FAULT_PG = '7.4.0'

// ── output and tallies ─────────────────────────────────────────────────────────
let passed = 0
let failed = 0
let known = 0
const failures = []
const knowns = []
const section = (t) => console.log(`\n== ${t} ==`)
const note = (t) => console.log(`NOTE  ${t}`)
const pass = (t) => { passed++; console.log(`PASS  ${t}`) }
const fail = (t, detail) => { failed++; failures.push(t); console.log(`FAIL  ${t}${detail ? `\n      ${detail}` : ''}`) }
const gap = (t) => { known++; knowns.push(t); console.log(`KNOWN ${t}`) }
const check = (ok, t, detail) => (ok ? pass(t) : fail(t, detail))
const show = (label, text, max = 40) => {
  const lines = String(text).replace(/\u2014/g, '-').split('\n')
  console.log(`  ${label}`)
  for (const l of lines.slice(0, max)) console.log(`      | ${l}`)
  if (lines.length > max) console.log(`      | ... (${lines.length - max} more lines)`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── temp machine ───────────────────────────────────────────────────────────────
const T = mkdtempSync(path.join(os.tmpdir(), 'neat-incidents-e2e-'))
const HOME = path.join(T, 'home')
const SHOP = path.join(T, 'shop')
const ORIGIN = path.join(T, 'origin.git')
const CANDIDATE = path.join(T, 'candidate')
mkdirSync(HOME, { recursive: true })

const streamToken = randomBytes(32).toString('hex')
const durableToken = randomBytes(32).toString('hex')
const baseEnv = {
  ...process.env,
  HOME,
  USERPROFILE: HOME,
  NEAT_HOME: path.join(HOME, '.neat'),
  NEAT_TELEMETRY: '0',
  NEAT_NO_UPDATE_CHECK: '1',
  // The Sniper intake streams (incident-trigger-stream.md, finding-triggers.md).
  NEAT_INCIDENT_STREAM_TOKEN: streamToken,
  NEAT_INCIDENT_REPLAY_DURABLE: '1',
  NEAT_INCIDENT_DURABLE_TOKEN: durableToken,
  GIT_AUTHOR_NAME: 'shop dev',
  GIT_AUTHOR_EMAIL: 'dev@shop.invalid',
  GIT_COMMITTER_NAME: 'shop dev',
  GIT_COMMITTER_EMAIL: 'dev@shop.invalid',
}
delete baseEnv.NEAT_CORE_URL
delete baseEnv.NEAT_API_URL
delete baseEnv.NEAT_PROFILE
delete baseEnv.NEAT_AUTH_TOKEN

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? SHOP,
    env: opts.env ?? baseEnv,
    encoding: 'utf8',
    shell: opts.shell ?? false,
    timeout: opts.timeout ?? 600_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (opts.check !== false && r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}\n${r.stdout}\n${r.stderr}`)
  }
  return r
}
const git = (args, opts = {}) => run('git', args, opts)
const neat = (args, opts = {}) => run(process.execPath, [CORE_CLI, ...args], opts)
const compose = (args, opts = {}) => run('docker', ['compose', '-p', COMPOSE_PROJECT, ...args], opts)

// ── the stand-in durability sidecar ──────────────────────────────────────────────
// On hosted, the trigger streams are only served when the incident ledger is
// durable: each runtime incident is committed by the snapshot sidecar
// (neat-infra) on 127.0.0.1:8081 before the daemon acknowledges it, and the
// sidecar then appends it to the local ledger. Core can't serve the streams
// without it. This stand-in does exactly the local half (append to the
// project's ledger, answer 204) so the core stream code runs for real. It is
// test scaffolding, not a production path.
const sidecarCalls = []
// A named project's ledgers sit beside its snapshot as <kind>.<project>.ndjson
// (packages/core/src/projects.ts pathsForProject); `default` keeps <kind>.ndjson.
const ledgerPath = (kind, project) =>
  path.join(SHOP, 'neat-out', project === 'default' ? `${kind}.ndjson` : `${kind}.${project}.ndjson`)
function startSidecar() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      try {
        if (req.headers.authorization !== `Bearer ${durableToken}`) { res.statusCode = 401; return res.end() }
        const msg = JSON.parse(body || '{}')
        sidecarCalls.push(req.url)
        const errorsPath = ledgerPath('errors', msg.project)
        if (req.url === '/incident-append') {
          mkdirSync(path.dirname(errorsPath), { recursive: true })
          appendFileSync(errorsPath, JSON.stringify(msg.event) + '\n')
        } else if (req.url === '/ledger-replace') {
          writeFileSync(errorsPath, msg.ledger)
        } else if (req.url !== '/finding-append') {
          res.statusCode = 404
          return res.end()
        }
        res.statusCode = 204
        res.end()
      } catch {
        res.statusCode = 500
        res.end()
      }
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(SIDECAR_PORT, '127.0.0.1', () => resolve(server))
  })
}

// ── SSE reader for the trigger streams ─────────────────────────────────────────
function openStream(url) {
  const state = { status: 0, headers: {}, frames: [], error: null, controller: new AbortController() }
  ;(async () => {
    try {
      const r = await fetch(url, { headers: { authorization: `Bearer ${streamToken}` }, signal: state.controller.signal })
      state.status = r.status
      state.headers = Object.fromEntries(r.headers.entries())
      if (!r.body) return
      const dec = new TextDecoder()
      let buf = ''
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const f = {}
          for (const line of raw.split('\n')) {
            const m = /^(\w+): ?(.*)$/.exec(line)
            if (m) f[m[1]] = m[1] === 'data' ? (f.data ? f.data + '\n' : '') + m[2] : m[2]
          }
          if (f.event) state.frames.push({ event: f.event, id: f.id, data: f.data ? JSON.parse(f.data) : null })
        }
      }
    } catch (e) {
      if (e?.name !== 'AbortError') state.error = String(e)
    }
  })()
  return state
}

// ── REST helpers ───────────────────────────────────────────────────────────────
let REST = ''
let PROJECT = ''
const enc = encodeURIComponent
async function getJson(p) {
  const r = await fetch(`${REST}/projects/${enc(PROJECT)}${p}`)
  if (!r.ok) throw new Error(`GET ${p} -> ${r.status}: ${(await r.text()).slice(0, 300)}`)
  return r.json()
}
async function waitFor(label, fn, timeoutMs = 90_000, everyMs = 2000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeoutMs) {
    try {
      last = await fn()
      if (last) return last
    } catch (e) {
      last = undefined
      if (process.env.DEBUG) console.log(`  (${label}: ${e.message})`)
    }
    await sleep(everyMs)
  }
  return null
}

// ── traffic ────────────────────────────────────────────────────────────────────
async function drive(n, concurrency = 4) {
  const tally = {}
  let next = 0
  async function worker() {
    while (next < n) {
      next++
      let code = 'err'
      try {
        const r = await fetch(`http://localhost:${APP_PORT}/data`, { signal: AbortSignal.timeout(15_000) })
        code = String(r.status)
        await r.text()
      } catch {
        /* counted as err */
      }
      tally[code] = (tally[code] ?? 0) + 1
      await sleep(150 + Math.floor(Math.random() * 100))
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  return tally
}
const fmtTally = (t) => Object.entries(t).map(([k, v]) => `${v} x ${k}`).join(', ')

// ── MCP over stdio ─────────────────────────────────────────────────────────────
async function withMcp(fn) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER],
    cwd: SHOP,
    env: { ...baseEnv, NEAT_CORE_URL: REST, NEAT_DEFAULT_PROJECT: PROJECT, NEAT_CORE_TIMEOUT_MS: '120000' },
    stderr: 'ignore',
  })
  const client = new Client({ name: 'neat-incidents-e2e', version: '0.0.0' })
  await client.connect(transport)
  try {
    return await fn(async (name, args) => {
      const r = await client.callTool({ name, arguments: args })
      const text = (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
      return { isError: !!r.isError, text }
    })
  } finally {
    await client.close().catch(() => {})
  }
}

// ── cleanup ────────────────────────────────────────────────────────────────────
let sidecar = null
const streams = []
let daemonPid = null
let cleaned = false
function cleanup() {
  if (cleaned) return
  cleaned = true
  section('cleanup')
  for (const s of streams) s.controller.abort()
  if (existsSync(path.join(SHOP, 'docker-compose.yml'))) {
    const r = compose(['down', '-v', '--rmi', 'local', '--remove-orphans', '--timeout', '5'], { check: false, timeout: 180_000 })
    console.log(`docker compose down -v --rmi local: exit ${r.status}`)
  }
  // Each rebuild of service-b moves its tag, so the earlier builds are untagged
  // and `--rmi local` skips them. Compose labels every image it builds, so
  // remove them by that label, untagged ones included.
  const projectLabel = `label=com.docker.compose.project=${COMPOSE_PROJECT}`
  const listing = (args) => {
    const r = run('docker', args, { check: false, cwd: T })
    if (r.status !== 0) return `(docker ${args[0]} listing failed: exit ${r.status})`
    return (r.stdout ?? '').trim().split(/\s+/).filter(Boolean).join(' ')
  }
  const built = listing(['image', 'ls', '-a', '-q', '--filter', projectLabel])
  if (built && !built.startsWith('(')) {
    const rm = run('docker', ['image', 'rm', '-f', ...new Set(built.split(' '))], { check: false, cwd: T })
    console.log(`docker image rm -f (${built.split(' ').length} built image(s)): exit ${rm.status}`)
  }
  const left = listing(['ps', '-a', '--filter', projectLabel, '--format', '{{.Names}}'])
  const nets = listing(['network', 'ls', '--filter', projectLabel, '--format', '{{.Name}}'])
  const vols = listing(['volume', 'ls', '--filter', projectLabel, '--format', '{{.Name}}'])
  const imgs = listing(['image', 'ls', '-a', '--filter', projectLabel, '--format', '{{.ID}}'])
  console.log(`left behind: containers [${left}] networks [${nets}] volumes [${vols}] images [${imgs}]`)
  if (daemonPid) {
    try {
      process.kill(daemonPid)
      console.log(`stopped the daemon (pid ${daemonPid})`)
    } catch {
      console.log(`daemon pid ${daemonPid} already gone`)
    }
  }
  if (sidecar) sidecar.close()
  if (process.env.KEEP) console.log(`kept ${T}`)
  else {
    try { rmSync(T, { recursive: true, force: true }) } catch { console.log(`could not remove ${T} fully (files held open)`) }
  }
}
process.on('SIGINT', () => { cleanup(); process.exit(130) })

// ── the fixture ────────────────────────────────────────────────────────────────
function writeFixture() {
  mkdirSync(SHOP, { recursive: true })
  for (const svc of ['service-a', 'service-b']) {
    const dst = path.join(SHOP, svc)
    mkdirSync(dst, { recursive: true })
    // The app code is demo/'s, unchanged. The hand-written otel.js and the
    // OpenTelemetry dependencies are left out: NEAT's installer instruments.
    cpSync(path.join(repoRoot, 'demo', svc, 'index.js'), path.join(dst, 'index.js'))
    const demoPkg = JSON.parse(readFileSync(path.join(repoRoot, 'demo', svc, 'package.json'), 'utf8'))
    const deps = Object.fromEntries(Object.entries(demoPkg.dependencies).filter(([k]) => !k.startsWith('@opentelemetry/')))
    if (svc === 'service-b') deps.pg = HEALTHY_PG
    writeFileSync(path.join(dst, 'package.json'), JSON.stringify({
      name: svc, version: '1.0.0', private: true, main: 'index.js',
      scripts: { start: 'node index.js' }, dependencies: deps,
    }, null, 2) + '\n')
    // The image installs this checkout's @neat.is/otel-node (packed below) in
    // place of the registry copy, so the run tests main, not the last release.
    // The manifest in git is untouched; only the image's copy is repointed.
    writeFileSync(path.join(dst, 'Dockerfile'), [
      'FROM node:20-bookworm-slim',
      'WORKDIR /app',
      'COPY package.json neat-otel-node.tgz ./',
      `RUN node -e "const f='package.json',p=require('./'+f);if(p.dependencies['@neat.is/otel-node'])p.dependencies['@neat.is/otel-node']='file:./neat-otel-node.tgz';require('fs').writeFileSync(f,JSON.stringify(p))" && npm install --omit=dev --no-audit --no-fund`,
      'COPY index.js ./',
      '# The settings `neat init --apply` wrote to .env.neat reach the process',
      '# through compose env_file; NODE_OPTIONS loads the preload.',
      'CMD ["node", "index.js"]',
      '',
    ].join('\n'))
    writeFileSync(path.join(dst, '.dockerignore'), 'node_modules\n')
  }
  cpSync(path.join(repoRoot, 'demo', 'service-b', 'db-config.yaml'), path.join(SHOP, 'service-b', 'db-config.yaml'))
  writeFileSync(path.join(SHOP, 'policy.json'), JSON.stringify({
    version: 1,
    policies: [{
      id: 'driver-engine-compat',
      name: 'Database drivers must speak the engine they connect to',
      severity: 'critical',
      onViolation: 'block',
      rule: { type: 'compatibility', kind: 'driver-engine' },
    }],
  }, null, 2) + '\n')
  writeFileSync(path.join(SHOP, '.gitignore'), 'node_modules/\nneat-out/\n*.tgz\n')
}

function writeCompose(otlpPort) {
  const traces = `http://host.docker.internal:${otlpPort}/projects/${PROJECT}/v1/traces`
  writeFileSync(path.join(SHOP, 'docker-compose.yml'), `# The shop. Spans go to the NEAT daemon on the host.
services:
  payments-db:
    image: postgres:15-alpine
    environment:
      POSTGRES_DB: payments
      POSTGRES_USER: neat
      POSTGRES_PASSWORD: neat
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U neat -d payments']
      interval: 2s
      timeout: 3s
      retries: 30
  service-b:
    build: ./service-b
    env_file: ./service-b/.env.neat
    environment:
      PORT: '3001'
      PGHOST: payments-db
      PGPORT: '5432'
      PGUSER: neat
      PGPASSWORD: neat
      PGDATABASE: payments
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ${traces}
      OTEL_BSP_SCHEDULE_DELAY: '500'
    extra_hosts: ['host.docker.internal:host-gateway']
    depends_on:
      payments-db:
        condition: service_healthy
  service-a:
    build: ./service-a
    env_file: ./service-a/.env.neat
    environment:
      PORT: '3000'
      SERVICE_B_URL: http://service-b:3001
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ${traces}
      OTEL_BSP_SCHEDULE_DELAY: '500'
    extra_hosts: ['host.docker.internal:host-gateway']
    ports:
      - '${APP_PORT}:3000'
    depends_on: [service-b]
`)
}

function packOtelNode() {
  const out = path.join(T, 'pack')
  mkdirSync(out, { recursive: true })
  run('npm', ['pack', '--pack-destination', out, '--silent'], { cwd: OTEL_NODE_DIR, shell: process.platform === 'win32' })
  const tgz = readdirSync(out).find((f) => f.endsWith('.tgz'))
  for (const svc of ['service-a', 'service-b']) cpSync(path.join(out, tgz), path.join(SHOP, svc, 'neat-otel-node.tgz'))
  return tgz
}

const edgesOf = (g) => g.edges ?? []
const nodesOf = (g) => g.nodes ?? []
const fromSvc = (e, svc) => e.source === `service:${svc}` || e.source.startsWith(`file:${svc}:`) || e.source.startsWith(`symbol:${svc}:`)

// ── main ───────────────────────────────────────────────────────────────────────
async function main() {
  section('preflight')
  for (const f of [CORE_CLI, MCP_SERVER, path.join(OTEL_NODE_DIR, 'dist', 'index.cjs')]) {
    if (!existsSync(f)) throw new Error(`missing ${f}: run the build first (see the header)`)
  }
  const dv = run('docker', ['version', '--format', '{{.Server.Version}}'], { cwd: repoRoot, check: false })
  if (dv.status !== 0) throw new Error('docker is not reachable')
  console.log(`docker ${dv.stdout.trim()}, node ${process.version}, core ${neat(['--version'], { cwd: repoRoot }).stdout.trim()}`)
  console.log(`temp machine: ${T}`)
  console.log(`main at ${git(['rev-parse', '--short', 'HEAD'], { cwd: repoRoot }).stdout.trim()}`)

  section('the shop: a git repo with a bare local origin')
  writeFixture()
  git(['init', '-q', '-b', 'main'])
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'Shop: service-a calls service-b, service-b reads payments-db'])
  git(['init', '-q', '--bare', '-b', 'main', ORIGIN], { cwd: T })
  git(['remote', 'add', 'origin', ORIGIN])
  git(['push', '-q', 'origin', 'main'])
  pass(`fixture committed and pushed to the bare origin (${ORIGIN.replace(T, '$T')})`)

  section("instrument with NEAT's installer (`neat init --apply`)")
  // The images install this checkout's packed otel-node in place of the version
  // NEAT writes, so that version needn't be on npm yet (#2420).
  const init = neat(['init', SHOP, '--apply'], { check: false, timeout: 300_000, env: { ...baseEnv, NEAT_INDEX_CHECK: 'off' } })
  show('neat init --apply (last lines)', init.stdout.trim().split('\n').slice(-12).join('\n'), 14)
  check(init.status === 0, '`neat init --apply` exits 0', init.stderr.slice(-800))
  for (const svc of ['service-a', 'service-b']) {
    const envNeat = path.join(SHOP, svc, '.env.neat')
    const txt = existsSync(envNeat) ? readFileSync(envNeat, 'utf8') : ''
    check(/NODE_OPTIONS=.*@neat\.is\/otel-node\/register/.test(txt), `${svc}/.env.neat loads @neat.is/otel-node through NODE_OPTIONS`)
    const pkg = JSON.parse(readFileSync(path.join(SHOP, svc, 'package.json'), 'utf8'))
    check(!!pkg.dependencies['@neat.is/otel-node'], `${svc}/package.json gained @neat.is/otel-node ${pkg.dependencies['@neat.is/otel-node'] ?? ''}`)
    const m = /NEAT_PROJECT=(.+)/.exec(txt)
    if (m) PROJECT = m[1].trim()
  }
  check(!/otel\.js|require\(['"]\.\/otel/.test(readFileSync(path.join(SHOP, 'service-b', 'index.js'), 'utf8')), 'no source file was edited (attachment delivery, ADR-232)')
  console.log(`project: ${PROJECT}`)
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'Instrument the services with NEAT'])
  git(['push', '-q', 'origin', 'main'])

  section('the daemon (`neat up`) and the Sniper intake streams')
  sidecar = await startSidecar()
  note(`stand-in durability sidecar on 127.0.0.1:${SIDECAR_PORT} (the hosted sidecar's local append half; see the README)`)
  // The hosted sidecar restores the ledgers before the daemon boots, so they
  // exist. A project that has never had an incident has no errors.ndjson, and
  // the stream refuses it with 409 (loadIncidentReplay stats the file). The
  // stand-in does the restore's part for the incident ledger: an empty file.
  // The findings ledger is left alone: its absence is what tells the daemon's
  // first evaluation to write baseline rows (finding-triggers.md §3), so the
  // finding stream is opened once the daemon has created it.
  const errorsLedger = ledgerPath('errors', PROJECT)
  if (!existsSync(errorsLedger)) writeFileSync(errorsLedger, '')
  const up = neat(['up', '--json'], { check: false, timeout: 180_000 })
  check(up.status === 0, '`neat up` starts the project daemon', (up.stdout + up.stderr).slice(-600))
  const daemonJson = JSON.parse(readFileSync(path.join(SHOP, 'neat-out', 'daemon.json'), 'utf8'))
  daemonPid = daemonJson.pid ?? null
  const ports = daemonJson.ports
  REST = `http://localhost:${ports.rest}`
  console.log(`daemon pid ${daemonPid}: REST ${REST}, OTLP :${ports.otlp}`)
  const health = await waitFor('health', async () => (await fetch(`${REST}/health`)).ok, 60_000)
  check(!!health, 'daemon answers /health')

  const incStream = openStream(`${REST}/projects/${enc(PROJECT)}/incident-triggers`)
  streams.push(incStream)
  await waitFor('incident stream', async () => incStream.status, 15_000, 250)
  // The findings ledger appears at the daemon's first evaluation with a ready
  // source baseline; until then the stream answers 409. Source baselines are
  // recorded only by a hosted daemon's bound-repository sync
  // (source-baseline.md), so on a local daemon this is expected to stay 409.
  let findStream = null
  const findT0 = Date.now()
  let findingLedgerWait = 0
  while (Date.now() - findT0 < 20_000) {
    const s = openStream(`${REST}/projects/${enc(PROJECT)}/finding-triggers`)
    await waitFor('finding stream', async () => s.status, 15_000, 250)
    if (s.status === 200) { findStream = s; break }
    s.controller.abort()
    findingLedgerWait++
    findStream = s
    await sleep(3000)
  }
  streams.push(findStream)
  const findingsLedgerPath = ledgerPath('findings', PROJECT)
  console.log(`finding stream: ${findStream.status} after ${findingLedgerWait} refusal(s); findings ledger ${existsSync(findingsLedgerPath) ? `exists, ${readFileSync(findingsLedgerPath, 'utf8').split('\n').filter(Boolean).length} baseline row(s)` : 'absent'}`)
  check(incStream.status === 200 && incStream.headers['x-neat-event-scope'] === 'incident-only-v1' && incStream.headers['x-neat-replay-complete'] === '1',
    `incident-triggers stream opens (status ${incStream.status}, scope ${incStream.headers['x-neat-event-scope']}, replay-complete ${incStream.headers['x-neat-replay-complete']})`)
  const baselines = (await getJson('/graph')).sourceBaselines ?? []
  if (findStream.status === 200) pass(`finding-triggers stream opens (scope ${findStream.headers['x-neat-event-scope']})`)
  else if (findStream.status === 409 && baselines.length === 0) {
    gap(`finding-triggers answers 409 on a local daemon: no source baseline is ever recorded locally (sourceBaselines ${JSON.stringify(baselines)}), so the findings ledger never starts. By design per source-baseline.md and ADR-279 ("a hosted and git-backed feature in practice"), so finding triggers can't be shown here`)
  } else fail(`finding-triggers stream opens (status ${findStream.status}, scope ${findStream.headers['x-neat-event-scope']})`)
  const noTok = await fetch(`${REST}/projects/${enc(PROJECT)}/incident-triggers`)
  check(noTok.status === 401 || noTok.status === 403, `the incident stream refuses a caller without its token (${noTok.status})`)
  noTok.body?.cancel()

  section('run the shop in Docker and drive healthy traffic')
  writeCompose(ports.otlp)
  const tgz = packOtelNode()
  note(`packed this checkout's otel-node as ${tgz} for the images`)
  git(['add', '-A'])
  git(['commit', '-q', '-m', 'Run the shop with docker compose'])
  git(['push', '-q', 'origin', 'main'])
  const upc = compose(['up', '-d', '--build', '--quiet-pull'], { check: false, timeout: 900_000 })
  check(upc.status === 0, 'docker compose up --build (postgres:15-alpine, service-a, service-b)', upc.stderr.slice(-1500))
  const ready = await waitFor('app', async () => (await fetch(`http://localhost:${APP_PORT}/data`)).status === 200, 120_000)
  check(!!ready, `service-a answers 200 on :${APP_PORT}/data (service-b reached PostgreSQL 15 with pg ${HEALTHY_PG})`)
  const healthy = await drive(60)
  console.log(`healthy traffic: ${fmtTally(healthy)}`)
  check((healthy['200'] ?? 0) === 60, 'all 60 healthy requests answer 200')

  const observed = await waitFor('observed', async () => {
    const g = await getJson('/graph')
    const obs = edgesOf(g).filter((e) => e.provenance === 'OBSERVED')
    const ab = obs.find((e) => e.type === 'CALLS' && fromSvc(e, 'service-a') && (e.target === 'service:service-b' || e.target.includes('service-b')))
    const bdb = obs.find((e) => e.type === 'CONNECTS_TO' && fromSvc(e, 'service-b'))
    return ab && bdb ? { g, obs, ab, bdb } : null
  }, 60_000)
  if (observed) {
    pass(`OBSERVED CALLS ${observed.ab.source} -> ${observed.ab.target} (spans ${observed.ab.signal?.spanCount ?? '?'})`)
    pass(`OBSERVED CONNECTS_TO ${observed.bdb.source} -> ${observed.bdb.target} (spans ${observed.bdb.signal?.spanCount ?? '?'})`)
    show('every OBSERVED edge', observed.obs.map((e) => `${e.type} ${e.source} -> ${e.target} spans=${e.signal?.spanCount ?? '?'} errors=${e.signal?.errorCount ?? 0}`).join('\n'))
  } else {
    const g = await getJson('/graph').catch(() => ({ edges: [] }))
    fail('OBSERVED service-a -> service-b and service-b -> database edges land', edgesOf(g).filter((e) => e.provenance === 'OBSERVED').map((e) => `${e.type} ${e.source}->${e.target}`).join('; ') || 'no OBSERVED edges at all')
  }
  const divBefore = await getJson('/graph/divergences').catch((e) => ({ error: e.message }))
  const before = divBefore.divergences ?? []
  show(`divergences before the fault: ${before.length}`, before.map((d) => `${d.type} ${d.source ?? ''} -> ${d.target ?? ''} (${d.severity ?? ''}, conf ${d.confidence ?? ''})`).join('\n') || '(none)')
  const incBefore = incStream.frames.length
  check(incBefore === 0, `no incident trigger while healthy (${incBefore})`)

  section(`inject the fault: a commit pins service-b's pg to ${FAULT_PG}`)
  const bPkgPath = path.join(SHOP, 'service-b', 'package.json')
  const bPkg = JSON.parse(readFileSync(bPkgPath, 'utf8'))
  bPkg.dependencies.pg = FAULT_PG
  writeFileSync(bPkgPath, JSON.stringify(bPkg, null, 2) + '\n')
  git(['commit', '-q', '-am', `Pin pg to ${FAULT_PG} in service-b`])
  git(['push', '-q', 'origin', 'main'])
  const faultSha = git(['rev-parse', 'HEAD']).stdout.trim()
  console.log(`fault commit ${faultSha.slice(0, 10)}: ${git(['show', '--stat', '--format=%s', 'HEAD']).stdout.trim().split('\n').join(' | ')}`)
  const redeploy = compose(['up', '-d', '--build', 'service-b'], { check: false, timeout: 900_000 })
  check(redeploy.status === 0, 'service-b redeployed from the fault commit', redeploy.stderr.slice(-1200))
  await sleep(3000)
  const faulty = await drive(40, 5)
  console.log(`traffic after the fault: ${fmtTally(faulty)}`)
  check((faulty['500'] ?? 0) >= 30, `service-a now answers 500 (service-b on pg ${FAULT_PG} never gets a working PostgreSQL 15 connection)`)

  // A local daemon doesn't watch the working tree (only a hosted daemon syncs
  // bound repos on push), so the commit reaches the graph the way a local user
  // gets it there: `neat sync`.
  const sawFaultEarly = nodesOf(await getJson('/graph')).some((n) => n.id === `dep:npm:pg@${FAULT_PG}`)
  check(!sawFaultEarly, `before \`neat sync\` the live graph still has pg ${HEALTHY_PG} (the local daemon does not watch commits)`)
  const sync = neat(['sync'], { check: false, timeout: 300_000 })
  show(`neat sync (exit ${sync.status}, last lines)`, (sync.stdout + sync.stderr).trim().split('\n').slice(-6).join('\n'), 8)
  const afterSync = await waitFor('sync', async () => {
    const g = await getJson('/graph')
    return nodesOf(g).some((n) => n.id === `dep:npm:pg@${FAULT_PG}`) ? g : null
  }, 30_000)
  check(!!afterSync, `after \`neat sync\` the graph has dep:npm:pg@${FAULT_PG}`)
  const syncGraph = afterSync ?? (await getJson('/graph'))
  const syncB = nodesOf(syncGraph).find((n) => n.id === 'service:service-b')
  const syncOld = nodesOf(syncGraph).some((n) => n.id === `dep:npm:pg@${HEALTHY_PG}`)
  if (syncB?.dependencies?.pg !== FAULT_PG || syncOld) {
    gap(`after \`neat sync\` service:service-b still declares pg ${syncB?.dependencies?.pg} and dep:npm:pg@${HEALTHY_PG} is ${syncOld ? 'still there' : 'gone'}: the daemon's POST /snapshot merge only adds (mergeSnapshot skips a node it already has and retires nothing, packages/core/src/ingest.ts:974)`)
    // The local re-extract route the daemon itself points at for this case.
    const scan = await fetch(`${REST}/projects/${enc(PROJECT)}/graph/scan`, { method: 'POST' })
    console.log(`POST /graph/scan: ${scan.status} ${(await scan.text()).slice(0, 200)}`)
  }
  const reExtracted = await waitFor('re-extract', async () => {
    const g = await getJson('/graph')
    return nodesOf(g).find((n) => n.id === 'service:service-b')?.dependencies?.pg === FAULT_PG ? g : null
  }, 30_000)
  check(!!reExtracted, `the live graph has service:service-b declaring pg ${FAULT_PG}`)
  const g2 = reExtracted ?? (await getJson('/graph'))
  const dbNode = nodesOf(g2).find((n) => n.type === 'DatabaseNode')
  const bNode = nodesOf(g2).find((n) => n.id === 'service:service-b')
  console.log(`service-b declares pg ${bNode?.dependencies?.pg}; pg nodes [${nodesOf(g2).filter((n) => n.id.startsWith('dep:npm:pg@')).map((n) => n.id).join(', ')}]; ${dbNode?.id} engine ${dbNode?.engine ?? '?'} ${dbNode?.engineVersion ?? '(no engineVersion)'}`)
  if (sync.status !== 0) note('neat sync exited non-zero; see its output above')
  // More traffic now the graph knows the commit.
  const faulty2 = await drive(20, 5)
  console.log(`more traffic: ${fmtTally(faulty2)}`)

  section('what NEAT saw (REST)')
  const incidents = await waitFor('incidents', async () => {
    const r = await getJson('/incidents?limit=200')
    const list = r.events ?? r.incidents ?? r
    return Array.isArray(list) && list.length > 0 ? list : null
  }, 60_000)
  check(!!incidents, `incidents recorded (${incidents?.length ?? 0})`)
  const byNode = {}
  for (const i of incidents ?? []) byNode[i.affectedNode] = (byNode[i.affectedNode] ?? 0) + 1
  show('incidents by affected node', Object.entries(byNode).map(([k, v]) => `${k}: ${v}`).join('\n'))

  const incFrames = await waitFor('incident frames', async () => (incStream.frames.length > 0 ? incStream.frames : null), 30_000, 500)
  check(!!incFrames, `the incident-triggers stream carried ${incFrames?.length ?? 0} incident frame(s)`)
  if (incFrames) {
    const keys = [...new Set(incFrames.flatMap((f) => Object.keys(f.data ?? {})))].sort()
    check(keys.join(',') === 'affectedNode,at,incidentId,incidentKind,service', `incident frames carry only the five lean fields (${keys.join(', ')})`)
    show('first incident frame', JSON.stringify(incFrames[0], null, 2), 12)
  }
  check(sidecarCalls.includes('/incident-append'), `incidents were committed through the durability path before landing (${sidecarCalls.filter((c) => c === '/incident-append').length} appends)`)

  const divAfter = await waitFor('divergences', async () => {
    const d = await getJson('/graph/divergences')
    return (d.divergences ?? []).length > before.length ? d : null
  }, 60_000)
  const after = divAfter?.divergences ?? (await getJson('/graph/divergences')).divergences ?? []
  show(`divergences after the fault: ${after.length}`, after.map((d) => `${d.type} ${d.source ?? ''} -> ${d.target ?? ''} (${d.severity ?? ''}, conf ${d.confidence ?? ''})${d.reason ? `\n    ${d.reason}` : ''}`).join('\n') || '(none)')
  check(after.length > before.length, `new divergence(s) after the fault (${before.length} -> ${after.length})`)
  const newTypes = [...new Set(after.map((d) => d.type))]
  // The driver-engine rule emits `version-mismatch` (divergence-query.md). It is
  // a gap only while every OBSERVED CONNECTS_TO to the database starts at a
  // file: detectCompatDivergences (packages/core/src/divergences.ts) walks
  // CONNECTS_TO out of the ServiceNode, and the file-first edge (ADR-089) never
  // reaches it. A service-anchored edge with no version-mismatch is a failure.
  const dbMismatch = after.find((d) => d.type === 'version-mismatch' && String(d.target ?? '').includes('payments-db'))
  if (dbMismatch) pass(`version-mismatch ${dbMismatch.source} -> ${dbMismatch.target} for pg ${FAULT_PG} against PostgreSQL 15`)
  else {
    const obsDb = edgesOf(await getJson('/graph')).filter((e) => e.type === 'CONNECTS_TO' && e.provenance === 'OBSERVED' && String(e.target).includes('payments-db'))
    const fromService = obsDb.filter((e) => e.source === 'service:service-b')
    if (fromService.length === 0 && obsDb.some((e) => String(e.source).startsWith('file:service-b:'))) {
      gap(`no version-mismatch divergence for pg ${FAULT_PG} against PostgreSQL 15: the check walks OBSERVED CONNECTS_TO out of the service node, and every OBSERVED CONNECTS_TO to payments-db here starts at a file (${obsDb.map((e) => `${e.source} -> ${e.target}`).join(', ')})`)
    } else fail(`a version-mismatch divergence for pg ${FAULT_PG} against payments-db (OBSERVED CONNECTS_TO: ${obsDb.map((e) => `${e.source} -> ${e.target}`).join(', ') || 'none'})`)
  }

  const findFrames = findStream.status !== 200 ? null
    : await waitFor('finding frames', async () => (findStream.frames.length > 0 ? findStream.frames : null), 45_000, 1000)
  if (findFrames) {
    pass(`the finding-triggers stream carried ${findFrames.length} finding frame(s)`)
    show('finding frames', findFrames.map((f) => `${f.id}  ${JSON.stringify(f.data)}`).join('\n'), 10)
  } else {
    const ledger = ledgerPath('findings', PROJECT)
    if (findStream.status === 200) gap(`no finding frame within 45 s (findings ledger ${existsSync(ledger) ? `has ${readFileSync(ledger, 'utf8').trim().split('\n').length} row(s)` : 'absent'})`)
  }

  // The card: on the node the most incidents sit on, prefer service-b.
  const cardNode = byNode['service:service-b'] ? 'service:service-b'
    : Object.keys(byNode).find((k) => k.includes('service-b')) ?? Object.keys(byNode)[0] ?? 'service:service-b'
  const card = await getJson(`/graph/incident-card/${enc(cardNode)}`)
  show(`incident card for ${cardNode} (REST)`, JSON.stringify({
    id: card.id, incidentKind: card.incidentKind, service: card.service, message: card.message, count: card.count,
    locus: card.locus, rootCause: card.rootCause && { ...card.rootCause, candidates: undefined },
    blastRadius: card.blastRadius, policies: card.policies, divergences: card.divergences, grade: card.grade,
    changedSinceHealthy: card.changedSinceHealthy,
  }, null, 2), 120)
  check(card.kind === 'incident' && !!card.id && !card.noIncident, `the card is composed on a recorded incident (${card.id})`)
  if (card.locus) pass(`locus ${card.locus.file}${card.locus.lineStart ? `:${card.locus.lineStart}` : ''} [${card.locus.provenance}]`)
  else gap('card locus is null (no code.filepath on the incident and no promoted root-cause locus)')
  if (card.rootCause) {
    pass(`root cause ${card.rootCause.node} (${card.rootCause.classification ?? 'unclassified'}, confidence ${card.rootCause.confidence})`)
    check(Array.isArray(card.rootCause.chain) && card.rootCause.chain.length > 0 && card.rootCause.chain.every((h) => h.provenance),
      `root-cause chain has ${card.rootCause.chain?.length ?? 0} hop(s), each provenance-stamped: ${(card.rootCause.chain ?? []).map((h) => `${h.node}[${h.provenance}]`).join(' -> ')}`)
    if (!/pg|driver|scram|postgres/i.test(`${card.rootCause.reason} ${card.rootCause.fix ?? ''}`)) gap(`the card's root cause doesn't name the pg/PostgreSQL 15 incompatibility: "${card.rootCause.reason}"; fix "${card.rootCause.fix}". compat.json has the rule (pg >= 8.0.0 for PostgreSQL 14+), but the walk from the failing file never reaches payments-db: no failing OBSERVED edge leads there, because pg 7.4.0 emits no database spans`)
    else pass(`the root cause names the driver incompatibility: "${card.rootCause.reason}"`)
  } else gap('card rootCause is null')
  const br = card.blastRadius
  check(!!br && br.totalAffected > 0, `card carries a blast radius (${br?.totalAffected ?? 0} node(s): ${(br?.nearest ?? []).map((n) => `${n.node}[${n.provenance}]`).join(', ')})`)
  const governs = (c) => Array.isArray(c.policies) && c.policies.some((p) => /drivers must speak/.test(p.policyName ?? '') && p.onViolation === 'block')
  if (governs(card)) pass('card names the governing driver-engine policy (onViolation block)')
  else {
    // selectApplicablePolicies (packages/core/src/policy.ts:706) gives a
    // compatibility policy to a ServiceNode or a DatabaseNode only, and the card
    // is composed for the incident's own node, here a file. Asking for the
    // service's card returns the same file card, since it leads with the
    // service's latest incident.
    const svcApplicable = (await getJson(`/policies/applicable?node=${enc('service:service-b')}`)).applicable ?? []
    if (cardNode.startsWith('file:') && svcApplicable.some((p) => p.policyId === 'driver-engine-compat')) {
      gap(`the card for ${cardNode} lists no policies, while GET /policies/applicable gives service:service-b the blocking driver-engine policy: a service-subject policy isn't carried to an incident on one of the service's files, so the card's policy gate reads clear`)
    } else fail('card names the governing driver-engine policy (onViolation block)', `${cardNode} policies ${JSON.stringify(card.policies)}; applicable to service:service-b ${JSON.stringify(svcApplicable)}`)
  }
  check(!!card.grade, `card carries a grade (${card.grade?.band ?? card.grade?.value ?? JSON.stringify(card.grade)?.slice(0, 60)})`)

  section('the same answers over MCP (built stdio server)')
  let mcpCard = ''
  await withMcp(async (call) => {
    const tools = [
      ['get_divergences', {}],
      ['get_incident_card', { nodeId: cardNode }],
      ['get_root_cause', { errorNode: cardNode }],
      ['get_blast_radius', { nodeId: cardNode }],
      ['get_observed_dependencies', { nodeId: 'service:service-a' }],
      ['get_incident_history', { nodeId: cardNode }],
    ]
    for (const [name, args] of tools) {
      const r = await call(name, args)
      show(`${name}(${JSON.stringify(args)})`, r.text, name === 'get_incident_card' ? 60 : 14)
      check(!r.isError && r.text.length > 0, `${name} answers from the live daemon`)
      if (name === 'get_incident_card') mcpCard = r.text
      if (name === 'get_divergences') check(after.length === 0 || after.some((d) => r.text.includes(d.type)), 'get_divergences names the divergence types REST returned')
    }
    check(card.noIncident ? /no recorded incident/.test(mcpCard) : !/no recorded incident/.test(mcpCard), 'get_incident_card agrees with REST on whether there is a recorded incident')
  })

  section('the fix: what core owns, run for real; Sniper and the control plane stood in')
  note('core has no code that writes a fix branch or opens a pull request (README, "Where the fix PR comes from")')
  // 1. The trigger a run starts from.
  const trigger = incFrames?.find((f) => f.data?.affectedNode === cardNode) ?? incFrames?.[0]
  console.log(`trigger: incident ${trigger?.data?.incidentId ?? '(none)'} on ${trigger?.data?.affectedNode ?? '?'}`)
  // 2. The stand-in Sniper: write the candidate from the card.
  git(['clone', '-q', ORIGIN, CANDIDATE], { cwd: T })
  const shortId = (card.id ?? 'incident').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)
  const branch = `neat/fix-${shortId}`
  git(['checkout', '-q', '-b', branch], { cwd: CANDIDATE })
  const fixText = `${card.rootCause?.fix ?? ''} ${card.rootCause?.reason ?? ''}`
  const mFix = /pg[^>]*>=\s*(\d+\.\d+\.\d+)/i.exec(fixText)
  let derivedFrom
  const cPkgPath = path.join(CANDIDATE, 'service-b', 'package.json')
  const cPkg = JSON.parse(readFileSync(cPkgPath, 'utf8'))
  if (mFix) {
    cPkg.dependencies.pg = `^${mFix[1]}`
    derivedFrom = `the card's fix text: "${card.rootCause.fix}"`
  } else {
    cPkg.dependencies.pg = `^${HEALTHY_PG}`
    derivedFrom = `the stand-in's own fallback (the card's fix text names no pg version: "${card.rootCause?.fix ?? 'null'}"), restoring the last healthy pin`
    gap('the card gives no machine-usable fix for the pg pin, so the stand-in Sniper patched from the commit history, not from NEAT')
  }
  writeFileSync(cPkgPath, JSON.stringify(cPkg, null, 2) + '\n')
  git(['commit', '-q', '-am', `Raise service-b's pg driver to ${cPkg.dependencies.pg}\n\npg ${FAULT_PG} is below compat.json's pg >= 8.0.0 floor for PostgreSQL 14+, and service-b can't reach PostgreSQL 15 on it.\nNEAT incident: ${card.id}`], { cwd: CANDIDATE })
  console.log(`stand-in Sniper wrote the candidate on ${branch}, from ${derivedFrom}`)

  // 3. `neat assess`: the core verdict a Sniper run requires before it ships.
  const graphPath = path.join(T, 'baseline-graph.json')
  writeFileSync(graphPath, JSON.stringify(await getJson('/graph')))
  const assessArgs = (p) => ['assess', '--path', p, '--baseline', graphPath, '--policies', path.join(SHOP, 'policy.json'),
    '--origin', 'service:service-b', '--max-files', '25', '--max-services', '4']
  const assess = neat(assessArgs(CANDIDATE), { check: false, cwd: T, timeout: 300_000 })
  let verdict = null
  try { verdict = JSON.parse(assess.stdout) } catch { /* shown below */ }
  show(`neat assess on ${branch} (exit ${assess.status})`, verdict ? JSON.stringify(verdict, null, 2) : assess.stdout + assess.stderr, 40)
  check(assess.status === 0 && verdict?.passed === true, `neat assess passes the candidate (reason ${verdict?.reason})`)

  // Negative control: a "fix" that stays below compat.json's pg >= 8.0.0 floor.
  const BAD = path.join(T, 'bad-candidate')
  cpSync(CANDIDATE, BAD, { recursive: true })
  const badPkg = JSON.parse(readFileSync(path.join(BAD, 'service-b', 'package.json'), 'utf8'))
  badPkg.dependencies.pg = '7.18.2'
  writeFileSync(path.join(BAD, 'service-b', 'package.json'), JSON.stringify(badPkg, null, 2) + '\n')
  const badAssess = neat(assessArgs(BAD), { check: false, cwd: T, timeout: 300_000 })
  let badVerdict = null
  try { badVerdict = JSON.parse(badAssess.stdout) } catch { /* shown below */ }
  show(`neat assess on a bad candidate, pg 7.18.2 (exit ${badAssess.status})`, badVerdict ? JSON.stringify({ passed: badVerdict.passed, reason: badVerdict.reason, violations: badVerdict.violations }, null, 2) : badAssess.stdout + badAssess.stderr, 20)
  if (badAssess.status === 1 && badVerdict?.passed === false && badVerdict?.reason === 'policy-block') pass('neat assess refuses a candidate below the pg >= 8.0.0 floor (policy-block)')
  else {
    // evaluateCompatibility (packages/core/src/policy.ts) walks CONNECTS_TO edges
    // out of the ServiceNode itself; here every CONNECTS_TO to payments-db starts
    // at a file (file-awareness, ADR-089), so the driver-engine policy can't see it.
    const baseline = JSON.parse(readFileSync(graphPath, 'utf8'))
    const svcAnchored = edgesOf(baseline).filter((e) => e.type === 'CONNECTS_TO' && e.source === 'service:service-b')
    const fileAnchored = edgesOf(baseline).filter((e) => e.type === 'CONNECTS_TO' && e.source.startsWith('file:service-b:'))
    if (badVerdict?.passed === true && svcAnchored.length === 0 && fileAnchored.length > 0) {
      gap(`neat assess passes a candidate on pg 7.18.2 (below compat.json's pg >= 8.0.0 floor): the driver-engine policy walks CONNECTS_TO out of service:service-b, and every CONNECTS_TO here starts at a file (${fileAnchored.map((e) => `${e.source}[${e.provenance}]`).join(', ')}), so the policy never sees payments-db`)
    } else fail(`neat assess refuses a candidate below the pg >= 8.0.0 floor (reason ${badVerdict?.reason})`)
  }

  // 4. The stand-in control plane: push the branch to the bare origin, write the PR.
  git(['push', '-q', 'origin', branch], { cwd: CANDIDATE })
  const remoteBranches = git(['--git-dir', ORIGIN, 'branch', '--list'], { cwd: T }).stdout.trim()
  check(remoteBranches.includes(branch), `branch ${branch} is on the bare origin`)
  show(`git log main..${branch} (bare origin)`, git(['--git-dir', ORIGIN, 'log', '--format=%h %s%n%b', `main..${branch}`], { cwd: T }).stdout.trim(), 12)
  show(`git diff main...${branch} (bare origin)`, git(['--git-dir', ORIGIN, 'diff', `main...${branch}`], { cwd: T }).stdout.trim(), 30)
  const prBody = [
    `# Raise service-b's pg driver to ${cPkg.dependencies.pg}`,
    '',
    `NEAT incident ${card.id} on ${card.affectedNode}: ${card.message ?? ''}`,
    '',
    `Root cause: ${card.rootCause?.node ?? 'unknown'}, ${card.rootCause?.reason ?? ''}`,
    `Chain: ${(card.rootCause?.chain ?? []).map((h) => `${h.node} [${h.provenance}]`).join(' -> ')}`,
    `Locus: ${card.locus ? `${card.locus.file} [${card.locus.provenance}]` : 'none on the card'}`,
    `Blast radius: ${br?.totalAffected ?? 0} node(s), nearest ${(br?.nearest ?? []).map((n) => n.node).join(', ')}`,
    `Grade: ${JSON.stringify(card.grade?.band ?? card.grade ?? null)}`,
    `neat assess: passed=${verdict?.passed} reason=${verdict?.reason}, blast radius ${verdict?.blastRadius?.files ?? '?'} file(s) / ${verdict?.blastRadius?.services ?? '?'} service(s)`,
    `Patch derived from ${derivedFrom}.`,
  ].join('\n')
  writeFileSync(path.join(T, 'pr-body.md'), prBody)
  show('the pull request the control plane would open (base main, head ' + branch + ')', prBody, 20)

  section('deploy the candidate and check the shop recovers')
  git(['fetch', '-q', 'origin', branch])
  git(['checkout', '-q', '-B', branch, `origin/${branch}`])
  const fixDeploy = compose(['up', '-d', '--build', 'service-b'], { check: false, timeout: 900_000 })
  check(fixDeploy.status === 0, `service-b redeployed from ${branch}`, fixDeploy.stderr.slice(-1200))
  const recovered = await waitFor('recovered', async () => (await fetch(`http://localhost:${APP_PORT}/data`)).status === 200, 90_000)
  const post = await drive(30)
  console.log(`traffic after the fix: ${fmtTally(post)}`)
  check(!!recovered && (post['200'] ?? 0) === 30, 'all requests answer 200 again')
  const incAfterFix = incStream.frames.length
  await sleep(5000)
  check(incStream.frames.length === incAfterFix, 'no new incident triggers once fixed')
}

const t0 = Date.now()
try {
  await main()
} catch (e) {
  fail('the run stopped early', String(e?.stack ?? e).split('\n').slice(0, 8).join('\n      '))
} finally {
  cleanup()
}
console.log(`\n${passed} passed, ${failed} failed, ${known} known gaps (${Math.round((Date.now() - t0) / 1000)} s)`)
if (failures.length) console.log(`failed:\n  - ${failures.join('\n  - ')}`)
if (knowns.length) console.log(`known gaps:\n  - ${knowns.join('\n  - ')}`)
process.exit(failed)
