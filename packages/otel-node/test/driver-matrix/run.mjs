#!/usr/bin/env node
// Which database drivers NEAT traces when a Next.js app reaches them only through a shared workspace package
// (neat#2692). For one package manager and one bundler it builds a workspace with `packages/db` (every driver,
// one file each) and `apps/web` (Next 15.5.4, one route per driver), runs each scenario, and counts the database
// spans the app exports to an in-process OTLP/JSON receiver.
//
//   node run.mjs --pm pnpm --bundler webpack --tarball <otel-node.tgz> --cli <core dist/cli.cjs> --out <dir>
//   node run.mjs --summarize <dir>      one table from every results-*.json in <dir>; exit 1 on a regression
//
// Scenarios:
//   no-init      only the hook file and serverExternalPackages: ['@neat.is/otel-node']
//   init         install, `neat init --apply`, install again, build, run
//   added-later  init while packages/db has no driver, then the drivers added, installed, init again, build, run
//
// The databases come from the environment (the workflow's service containers): PG_URL, MYSQL_URL, MONGO_URL,
// REDIS_URL, and NEON_WS_PORT for Neon's websocket proxy in front of the same Postgres.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const DRIVERS = [
  // pg and mongodb are on Next's built-in external list; neat init doesn't yet add such a driver to the app when only
  // a workspace package declares it, so webpack bundles it (fix pending). Those cells are reported, never gate.
  { name: 'pg', route: 'pg', version: '8.13.1', instrumented: true, builtInExternal: true },
  { name: 'postgres', route: 'postgres', version: '3.4.5', instrumented: true },
  // NEAT recognises Neon by its HTTP calls to neon.tech (compat.json dataClientCalls); the websocket Pool used here
  // has no instrumentation, so the cell is reported and never gates.
  { name: '@neondatabase/serverless', route: 'neon', version: '1.0.0', instrumented: false, extra: { ws: '8.18.0' } },
  { name: 'mysql2', route: 'mysql2', version: '3.11.5', instrumented: true },
  { name: 'mongodb', route: 'mongodb', version: '6.12.0', instrumented: true, builtInExternal: true },
  { name: 'ioredis', route: 'ioredis', version: '5.4.2', instrumented: true },
]
const SCENARIOS = ['no-init', 'init', 'added-later']
const DB_SYSTEMS = new Set(['postgresql', 'mysql', 'mongodb', 'redis'])
const REQUESTS = 5

// One file per driver, so a route loads only its own driver.
const DRIVER_FILES = {
  pg: `import pg from 'pg'
let pool
export async function query() {
  pool ??= new pg.Pool({ connectionString: process.env.PG_URL, max: 2 })
  const r = await pool.query('select 1 as ok')
  return r.rows[0].ok
}
`,
  postgres: `import postgres from 'postgres'
let sql
export async function query() {
  sql ??= postgres(process.env.PG_URL, { max: 2 })
  const r = await sql\`select 1 as ok\`
  return r[0].ok
}
`,
  neon: `import { Pool, neonConfig } from '@neondatabase/serverless'
import ws from 'ws'
let pool
export async function query() {
  if (!pool) {
    neonConfig.webSocketConstructor = ws
    neonConfig.wsProxy = (host) => host + ':' + process.env.NEON_WS_PORT + '/v1'
    neonConfig.useSecureWebSocket = false
    neonConfig.pipelineTLS = false
    neonConfig.pipelineConnect = false
    pool = new Pool({ connectionString: process.env.PG_URL, max: 2 })
  }
  const r = await pool.query('select 1 as ok')
  return r.rows[0].ok
}
`,
  mysql2: `import mysql from 'mysql2/promise'
let pool
export async function query() {
  pool ??= mysql.createPool({ uri: process.env.MYSQL_URL, connectionLimit: 2 })
  const [rows] = await pool.query('select 1 as ok')
  return rows[0].ok
}
`,
  mongodb: `import { MongoClient } from 'mongodb'
let client
export async function query() {
  client ??= new MongoClient(process.env.MONGO_URL, { maxPoolSize: 2, serverSelectionTimeoutMS: 5000 })
  await client.db('matrix').collection('items').findOne({})
  return 1
}
`,
  ioredis: `import Redis from 'ioredis'
let redis
export async function query() {
  redis ??= new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1 })
  await redis.get('matrix')
  return 1
}
`,
}

const NEXT_VERSION = '15.5.4'
const REACT_VERSION = '19.1.1'

// The hook `neat init` writes for a Next app (renderNextHook in packages/core/src/installers/next-hook.ts).
const HOOK = `export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  try {
    const { registerNeat } = await import('@neat.is/otel-node/next')
    registerNeat({ serviceName: 'web' })
  } catch (err) {
    console.warn('[neat] tracing not started: ' + String(err))
  }
}
`

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true
    else {
      out[a.slice(2)] = next
      i++
    }
  }
  return out
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function log(...parts) {
  console.log(`[matrix ${new Date().toISOString().slice(11, 19)}]`, ...parts)
}

// Runs a command, streaming its output with a prefix; resolves with the exit code and the last lines.
function run(cmd, args, { cwd, env, label, allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    log(`$ (${path.basename(cwd)}) ${cmd} ${args.join(' ')}`)
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    const tail = []
    const onData = (buf) => {
      for (const line of buf.toString().split('\n')) {
        if (!line) continue
        console.log(`  ${label ?? cmd} | ${line}`)
        tail.push(line)
        if (tail.length > 60) tail.shift()
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', reject)
    child.on('close', (code) => {
      const secs = ((Date.now() - started) / 1000).toFixed(1)
      log(`  exit ${code} after ${secs}s`)
      if (code !== 0 && !allowFail) reject(new Error(`${cmd} ${args.join(' ')} exited ${code}:\n${tail.slice(-20).join('\n')}`))
      else resolve({ code, tail, secs: Number(secs) })
    })
  })
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n')
}

async function writeFile(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

// The workspace: a root, packages/db and apps/web. `withDrivers` false leaves packages/db without any driver.
async function createWorkspace(root, { pm, tarball, withDrivers }) {
  await fs.rm(root, { recursive: true, force: true })
  await writeJson(path.join(root, 'package.json'), {
    name: 'mono',
    private: true,
    ...(pm === 'npm' ? { workspaces: ['apps/*', 'packages/*'] } : {}),
  })
  if (pm === 'pnpm') await writeFile(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n  - 'packages/*'\n")

  const db = path.join(root, 'packages', 'db')
  const exportsMap = {}
  for (const d of DRIVERS) {
    exportsMap[`./${d.route}`] = `./${d.route}.js`
    await writeFile(path.join(db, `${d.route}.js`), DRIVER_FILES[d.route])
  }
  await writeJson(path.join(db, 'package.json'), {
    name: '@mono/db',
    version: '0.0.0',
    private: true,
    type: 'module',
    exports: exportsMap,
    dependencies: withDrivers ? driverDependencies() : {},
  })

  const web = path.join(root, 'apps', 'web')
  await writeJson(path.join(web, 'package.json'), {
    name: 'web',
    version: '0.0.0',
    private: true,
    scripts: { dev: 'next dev', build: 'next build', start: 'next start' },
    dependencies: {
      '@mono/db': pm === 'pnpm' ? 'workspace:*' : '*',
      '@neat.is/otel-node': `file:${tarball}`,
      next: NEXT_VERSION,
      react: REACT_VERSION,
      'react-dom': REACT_VERSION,
    },
  })
  await writeFile(
    path.join(web, 'next.config.mjs'),
    "/** @type {import('next').NextConfig} */\nconst nextConfig = {\n  serverExternalPackages: ['@neat.is/otel-node'],\n}\n\nexport default nextConfig\n",
  )
  await writeFile(path.join(web, 'instrumentation.js'), HOOK)
  await writeFile(
    path.join(web, 'app', 'layout.js'),
    "export default function RootLayout({ children }) {\n  return (\n    <html lang=\"en\">\n      <body>{children}</body>\n    </html>\n  )\n}\n",
  )
  await writeFile(path.join(web, 'app', 'page.js'), 'export default function Page() {\n  return <p>ok</p>\n}\n')
  for (const d of DRIVERS) {
    await writeFile(
      path.join(web, 'app', 'api', d.route, 'route.js'),
      `import { query } from '@mono/db/${d.route}'

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    const ok = await query()
    return Response.json({ ok })
  } catch (err) {
    return Response.json({ error: String(err && err.stack ? err.stack : err) }, { status: 500 })
  }
}
`,
    )
  }
  return { db, web }
}

function driverDependencies() {
  const deps = {}
  for (const d of DRIVERS) {
    deps[d.name] = d.version
    Object.assign(deps, d.extra ?? {})
  }
  return deps
}

async function install(root, pm) {
  if (pm === 'pnpm') return run('pnpm', ['install', '--no-frozen-lockfile', '--reporter=append-only'], { cwd: root, label: 'pnpm' })
  return run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: root, label: 'npm' })
}

async function neatInit(root, cli) {
  const result = await run(process.execPath, [cli, 'init', '.', '--only', 'apps/web', '--apply'], { cwd: root, label: 'neat init', allowFail: true })
  return result
}

async function readText(file) {
  return fs.readFile(file, 'utf8').catch(() => null)
}

// A small OTLP/JSON receiver: keeps every span's attributes.
function startReceiver() {
  const spans = []
  const unknown = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = Buffer.concat(chunks)
      try {
        if (/gzip/.test(req.headers['content-encoding'] ?? '')) body = zlib.gunzipSync(body)
        if (!/json/.test(req.headers['content-type'] ?? '')) {
          unknown.push(req.headers['content-type'])
        } else if (req.url?.startsWith('/v1/traces')) {
          const payload = JSON.parse(body.toString('utf8'))
          for (const rs of payload.resourceSpans ?? []) {
            for (const ss of rs.scopeSpans ?? []) {
              for (const s of ss.spans ?? []) spans.push({ name: s.name, scope: ss.scope?.name, attrs: attrsOf(s.attributes) })
            }
          }
        }
      } catch (err) {
        unknown.push(String(err))
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, spans, unknown, port: server.address().port }))
  })
}

function attrsOf(list) {
  const out = {}
  for (const a of list ?? []) {
    const v = a.value ?? {}
    out[a.key] = v.stringValue ?? v.intValue ?? v.boolValue ?? v.doubleValue ?? (v.arrayValue ? JSON.stringify(v.arrayValue) : undefined)
  }
  return out
}

function dbSystemOf(span) {
  const s = span.attrs['db.system.name'] ?? span.attrs['db.system']
  return typeof s === 'string' && DB_SYSTEMS.has(s) ? s : undefined
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

async function waitForServer(port, child, timeoutMs = 60000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`next start exited ${child.exitCode}`)
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })
      await r.text()
      return
    } catch {
      await sleep(500)
    }
  }
  throw new Error('next start did not answer in time')
}

// For each driver: whether the built server code loads it from outside (require/import of the package name, or
// Turbopack's hashed link of it) rather than carrying a bundled copy, and where it resolves from the app's folder.
async function placementOf(web) {
  const files = []
  const walk = async (dir) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await walk(p)
      else if (/\.(?:js|mjs|cjs)$/.test(e.name)) files.push(p)
    }
  }
  await walk(path.join(web, '.next', 'server'))
  const texts = await Promise.all(files.map((f) => fs.readFile(f, 'utf8').catch(() => '')))
  const all = texts.join('\n')
  const req = createRequire(path.join(web, 'package.json'))
  const out = {}
  for (const d of DRIVERS) {
    const esc = d.name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    const external = new RegExp(`(?:require|import)\\(\\s*["']${esc}(?:-[0-9a-f]{16})?(?:/[^"']*)?["']`).test(all)
    let resolvesFromApp = null
    try {
      resolvesFromApp = path.relative(path.dirname(web), req.resolve(path.join(d.name, 'package.json')))
    } catch {
      resolvesFromApp = null
    }
    out[d.name] = { external, resolvesFromApp }
  }
  log(`placement: ${JSON.stringify(out)}`)
  return out
}

// Builds the app, starts it, and sends REQUESTS requests to each driver's route, one driver at a time, counting the
// database spans that arrive while that driver's requests run.
async function buildAndMeasure(web, bundler) {
  const req = createRequire(path.join(web, 'package.json'))
  const nextBin = req.resolve('next/dist/bin/next')
  const buildArgs = bundler === 'turbopack' ? ['build', '--turbopack'] : ['build']
  const build = await run(process.execPath, [nextBin, ...buildArgs], { cwd: web, label: 'next build', env: { NEXT_TELEMETRY_DISABLED: '1' }, allowFail: true })
  if (build.code !== 0) return { error: `next build failed: ${build.tail.slice(-8).join(' / ')}`, buildSecs: build.secs }

  const placement = await placementOf(web)
  const receiver = await startReceiver()
  const port = await freePort()
  const env = {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: '1',
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${receiver.port}`,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    OTEL_BSP_SCHEDULE_DELAY: '200',
    // ws is bundled by webpack when the driver is; its optional native helpers then fail to load.
    WS_NO_BUFFER_UTIL: '1',
    WS_NO_UTF_8_VALIDATE: '1',
  }
  log(`next start on :${port}, OTLP receiver on :${receiver.port}`)
  const child = spawn(process.execPath, [nextBin, 'start', '-p', String(port)], { cwd: web, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const serverLog = []
  const onData = (buf) => {
    for (const line of buf.toString().split('\n')) {
      if (!line) continue
      console.log(`  next start | ${line}`)
      serverLog.push(line)
    }
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)

  const perDriver = {}
  try {
    await waitForServer(port, child)
    for (const d of DRIVERS) {
      const before = receiver.spans.length
      let ok = 0
      let firstError
      for (let i = 0; i < REQUESTS; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/${d.route}`, { signal: AbortSignal.timeout(20000) })
          const text = await r.text()
          if (r.status === 200) ok++
          else firstError ??= `HTTP ${r.status}: ${text.slice(0, 400)}`
        } catch (err) {
          firstError ??= String(err)
        }
      }
      await sleep(3000)
      const mine = receiver.spans.slice(before)
      const db = mine.filter(dbSystemOf)
      const systems = {}
      for (const s of db) systems[dbSystemOf(s)] = (systems[dbSystemOf(s)] ?? 0) + 1
      perDriver[d.name] = {
        repliesOk: ok,
        requests: REQUESTS,
        spans: mine.length,
        dbSpans: db.length,
        systems,
        ...placement[d.name],
        dbSpanNames: [...new Set(db.map((s) => s.name))].slice(0, 6),
        ...(firstError ? { firstError } : {}),
      }
      log(`${d.name}: ${ok}/${REQUESTS} ok, ${mine.length} spans, ${db.length} db spans ${JSON.stringify(systems)}${firstError ? ' first error: ' + firstError.slice(0, 200) : ''}`)
    }
  } catch (err) {
    return { error: String(err), buildSecs: build.secs, perDriver, serverLog: serverLog.slice(-20) }
  } finally {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      // already gone
    }
    await sleep(500)
    receiver.server.close()
  }
  const neatLines = serverLog.filter((l) => /\[neat\]/.test(l))
  return { buildSecs: build.secs, perDriver, totalSpans: receiver.spans.length, nonJsonPosts: receiver.unknown.slice(0, 3), neatLines: neatLines.slice(0, 10) }
}

async function snapshot(web, root) {
  return {
    webPackageJson: await readText(path.join(web, 'package.json')),
    nextConfig: await readText(path.join(web, 'next.config.mjs')),
    dbPackageJson: await readText(path.join(root, 'packages', 'db', 'package.json')),
  }
}

async function runScenario(scenario, { pm, bundler, tarball, cli, workRoot }) {
  const root = path.join(workRoot, `${pm}-${bundler}-${scenario}`)
  const started = Date.now()
  const notes = []
  const withDrivers = scenario !== 'added-later'
  const { db, web } = await createWorkspace(root, { pm, tarball, withDrivers })
  await install(root, pm)
  if (scenario === 'init') {
    const r = await neatInit(root, cli)
    if (r.code !== 0) notes.push(`neat init exited ${r.code}`)
    await install(root, pm)
  }
  if (scenario === 'added-later') {
    const first = await neatInit(root, cli)
    if (first.code !== 0) notes.push(`first neat init exited ${first.code}`)
    const manifest = JSON.parse(await fs.readFile(path.join(db, 'package.json'), 'utf8'))
    manifest.dependencies = driverDependencies()
    await writeJson(path.join(db, 'package.json'), manifest)
    await install(root, pm)
    const second = await neatInit(root, cli)
    if (second.code !== 0) notes.push(`second neat init exited ${second.code}`)
    await install(root, pm)
  }
  const files = await snapshot(web, root)
  log(`${scenario}: apps/web/package.json after setup:\n${files.webPackageJson}`)
  log(`${scenario}: apps/web/next.config.mjs after setup:\n${files.nextConfig}`)
  const measured = await buildAndMeasure(web, bundler)
  return { pm, bundler, scenario, wallSecs: Math.round((Date.now() - started) / 1000), notes, files, ...measured }
}

// ---- summary ----

function cellsOf(results) {
  const cells = []
  for (const r of results) {
    for (const d of DRIVERS) {
      const m = r.perDriver?.[d.name]
      cells.push({
        driver: d.name,
        instrumented: d.instrumented,
        pm: r.pm,
        bundler: r.bundler,
        scenario: r.scenario,
        ran: !!m,
        repliesOk: m ? m.repliesOk : 0,
        requests: m ? m.requests : REQUESTS,
        dbSpans: m ? m.dbSpans : 0,
        builtInExternal: !!d.builtInExternal,
        external: m ? m.external : undefined,
        resolvesFromApp: m ? m.resolvesFromApp : undefined,
        error: m?.firstError ?? (m ? undefined : r.error ?? 'not run'),
      })
    }
  }
  const order = (c) => [DRIVERS.findIndex((d) => d.name === c.driver), c.pm, c.bundler, SCENARIOS.indexOf(c.scenario)]
  return cells.sort((a, b) => {
    const x = order(a)
    const y = order(b)
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
    return 0
  })
}

// A failure: a reply that failed, a cell that didn't run, or no database span after init on webpack for a driver
// NEAT instruments. no-init showing none is the known gap, and Turbopack is reported as it is.
const knownGap = (c) =>
  c.builtInExternal && c.bundler === 'webpack' && c.scenario !== 'no-init' && c.dbSpans === 0
    ? 'known: init skips built-in externals (fix pending)'
    : undefined

function problemsOf(cells) {
  const problems = []
  for (const c of cells) {
    if (c.ran && c.repliesOk === c.requests && knownGap(c)) continue
    const where = `${c.driver} ${c.pm} ${c.bundler} ${c.scenario}`
    if (!c.ran) problems.push(`${where}: did not run (${c.error})`)
    else if (c.repliesOk !== c.requests) problems.push(`${where}: ${c.repliesOk}/${c.requests} replies ok (${(c.error ?? '').slice(0, 300)})`)
    else if (c.instrumented && c.bundler === 'webpack' && c.scenario !== 'no-init' && c.dbSpans === 0) {
      problems.push(`${where}: 0 database spans after neat init`)
    }
  }
  return problems
}

function table(cells) {
  const rows = ['| driver | pm | bundler | scenario | replies ok | db spans | driver kept external | note |', '|---|---|---|---|---|---|---|---|']
  for (const c of cells) {
    const replies = c.ran ? `${c.repliesOk}/${c.requests}` : 'not run'
    const spans = c.ran ? String(c.dbSpans) : '-'
    const ext = c.external === undefined ? '-' : c.external ? 'yes' : 'no (bundled)'
    const note = !c.instrumented
      ? 'no instrumentation for the websocket Pool'
      : (knownGap(c) ?? (c.ran && c.bundler === 'webpack' && c.scenario !== 'no-init' && c.dbSpans === 0 ? 'FAIL' : ''))
    rows.push(`| \`${c.driver}\` | ${c.pm} | ${c.bundler} | ${c.scenario} | ${replies} | ${spans} | ${ext} | ${note} |`)
  }
  return rows.join('\n')
}

async function appendSummary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, text + '\n')
}

async function summarize(dir) {
  const files = (await fs.readdir(dir, { recursive: true })).filter((f) => /results-.*\.json$/.test(path.basename(f)))
  const results = []
  for (const f of files) results.push(...JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')))
  const cells = cellsOf(results)
  const problems = problemsOf(cells)
  const walls = results.map((r) => `- ${r.pm} ${r.bundler} ${r.scenario}: ${r.wallSecs}s (build ${r.buildSecs ?? '-'}s)${r.notes?.length ? ', ' + r.notes.join('; ') : ''}${r.error ? ', error: ' + r.error.slice(0, 300) : ''}`)
  const text = [
    '## Database drivers through a shared workspace package (neat#2692)',
    '',
    `Next ${NEXT_VERSION}, React ${REACT_VERSION}, Node ${process.version}, ${REQUESTS} requests per driver, \`next start\`.`,
    '',
    table(cells),
    '',
    '### Per build',
    '',
    ...walls.sort(),
    '',
    problems.length ? `### Failures (${problems.length})\n\n${problems.map((p) => '- ' + p).join('\n')}` : '### No failures',
    '',
  ].join('\n')
  console.log(text)
  await appendSummary(text)
  return problems.length ? 1 : 0
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.summarize) process.exit(await summarize(path.resolve(args.summarize)))

  const pm = args.pm
  const bundler = args.bundler
  if (!['pnpm', 'npm'].includes(pm) || !['webpack', 'turbopack'].includes(bundler)) {
    console.error('usage: run.mjs --pm pnpm|npm --bundler webpack|turbopack --tarball <tgz> --cli <cli.cjs> --out <dir> [--scenarios a,b]')
    process.exit(2)
  }
  const tarball = path.resolve(args.tarball)
  const cli = path.resolve(args.cli)
  const out = path.resolve(args.out)
  const scenarios = typeof args.scenarios === 'string' ? args.scenarios.split(',') : SCENARIOS
  const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'driver-matrix-'))
  await fs.mkdir(out, { recursive: true })

  const results = []
  for (const scenario of scenarios) {
    log(`==== ${pm} ${bundler} ${scenario} ====`)
    try {
      results.push(await runScenario(scenario, { pm, bundler, tarball, cli, workRoot }))
    } catch (err) {
      log(`${scenario} failed: ${err.stack ?? err}`)
      results.push({ pm, bundler, scenario, error: String(err.message ?? err).slice(0, 2000), notes: [] })
    }
    await writeJson(path.join(out, `results-${pm}-${bundler}.json`), results)
  }
  const code = await summarize(out)
  process.exit(code)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
