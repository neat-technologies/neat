// Prisma in the driver matrix (neat#2752): a real app on each Prisma case answers the same requests before and after
// `neat init --apply`, with the otel-node packed from this checkout. An app NEAT stops fails the job; so does a case
// measured to send Prisma spans that sends none.
//
// usage: node prisma.mjs --cli <core dist/cli.cjs> --tarball <otel-node .tgz> --out <dir>
// Needs PG_URL (a Postgres NEAT may create schemas in).
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const CASES = [
  // expectSpans: whether Prisma spans are expected after init. Below 6.1.0 only measured releases get instrumentation.
  { version: '4.16.2', flag: true, expectSpans: true },
  { version: '4.14.0', flag: true, expectSpans: false },
  { version: '5.22.0', flag: true, expectSpans: false },
  { version: '5.22.0', flag: false, expectSpans: false },
  { version: '6.0.1', flag: true, expectSpans: false },
  { version: '6.19.0', flag: false, expectSpans: true },
]
const REQUESTS = 6

function args(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, '')] = argv[i + 1]
  return out
}

function run(cmd, argv, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], ...opts })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => resolve({ code, out }))
  })
}

const APP = `const http = require('http')
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()
http.createServer(async (req, res) => {
  try {
    await prisma.item.create({ data: { name: 'x' } })
    const n = await prisma.item.count()
    res.end(JSON.stringify({ n }))
  } catch (e) { res.statusCode = 500; res.end('error: ' + e.message) }
}).listen(Number(process.env.PORT))
`

// A collector for OTLP JSON: counts spans whose name starts with prisma:.
async function collector() {
  let prisma = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      try {
        for (const rs of JSON.parse(body).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) if (/^prisma:/.test(s.name)) prisma++
      } catch {
        // not JSON
      }
      res.setHeader('content-type', 'application/json')
      res.end('{}')
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, count: () => prisma, close: () => new Promise((r) => server.close(r)) }
}

async function serve(dir, port, otlpPort) {
  const child = spawn('npm', ['start'], {
    cwd: dir,
    env: { ...process.env, PORT: String(port), OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${otlpPort}`, OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_BSP_SCHEDULE_DELAY: '200' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  let exited = false
  child.on('exit', () => (exited = true))
  const get = () =>
    new Promise((resolve) => {
      const r = http.get({ host: '127.0.0.1', port, path: '/', timeout: 10000 }, (res) => {
        let b = ''
        res.on('data', (c) => (b += c))
        res.on('end', () => resolve(b))
      })
      r.on('error', () => resolve(''))
      r.on('timeout', () => r.destroy())
    })
  for (let i = 0; i < 80 && !exited; i++) {
    if ((await get()) !== '') break
    await new Promise((r) => setTimeout(r, 250))
  }
  let ok = 0
  for (let i = 0; i < REQUESTS && !exited; i++) if ((await get()).startsWith('{"n":')) ok++
  await new Promise((r) => setTimeout(r, 1500))
  const alive = !exited
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    // already gone
  }
  await new Promise((r) => setTimeout(r, 500))
  return { ok, alive, log }
}

async function oneCase(c, i, { cli, tarball, out }) {
  const label = `prisma-${c.version}-${c.flag ? 'flag' : 'noflag'}`
  const dir = path.join(os.tmpdir(), 'prisma-matrix', label)
  await fs.rm(dir, { recursive: true, force: true })
  await fs.mkdir(path.join(dir, 'prisma'), { recursive: true })
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'prisma-probe', version: '1.0.0', private: true, scripts: { start: 'node server.js' } }, null, 2))
  await fs.writeFile(path.join(dir, 'server.js'), APP)
  const schema = `schema_${label.replace(/[^a-z0-9]/gi, '_')}`
  const url = `${process.env.PG_URL}${process.env.PG_URL.includes('?') ? '&' : '?'}schema=${schema}`
  await fs.writeFile(
    path.join(dir, 'prisma', 'schema.prisma'),
    `generator client {\n  provider = "prisma-client-js"\n${c.flag ? '  previewFeatures = ["tracing"]\n' : ''}}\ndatasource db {\n  provider = "postgresql"\n  url = "${url}"\n}\nmodel Item {\n  id   Int    @id @default(autoincrement())\n  name String\n}\n`,
  )
  const notes = []
  const inst = await run('npm', ['i', '--no-audit', '--no-fund', '--loglevel=error', `@prisma/client@${c.version}`, `prisma@${c.version}`], { cwd: dir })
  if (inst.code !== 0) return { label, ...c, error: 'install failed', notes }
  await run('npx', ['prisma', 'db', 'push', '--skip-generate'], { cwd: dir })
  const gen = await run('npx', ['prisma', 'generate'], { cwd: dir })
  if (gen.code !== 0) return { label, ...c, error: 'prisma generate failed', notes }
  const before = await serve(dir, 45100 + i * 2, 1)
  const init = await run(process.execPath, [cli, 'init', '.', '--apply'], { cwd: dir, env: { ...process.env, NEAT_HOME: path.join(dir, '.neat-home') } })
  if (init.code !== 0) notes.push(`neat init exited ${init.code}`)
  const saidUnseen = /can't see its Prisma queries/.test(init.out)
  // The otel-node packed from this checkout, in place of the published one init names.
  const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'))
  pkg.dependencies['@neat.is/otel-node'] = `file:${tarball}`
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
  await run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir })
  const instrumented = '@prisma/instrumentation' in pkg.dependencies
  const sink = await collector()
  const after = await serve(dir, 45101 + i * 2, sink.port)
  await new Promise((r) => setTimeout(r, 500))
  const spans = sink.count()
  await sink.close()
  await fs.writeFile(path.join(out, `${label}.log`), `== init\n${init.out}\n== before\n${before.log}\n== after\n${after.log}\n`)
  return { label, ...c, before: before.ok, after: after.ok, alive: after.alive, instrumented, spans, saidUnseen, notes }
}

const a = args(process.argv.slice(2))
await fs.mkdir(a.out, { recursive: true })
const results = []
for (const [i, c] of CASES.entries()) {
  const r = await oneCase(c, i, a)
  results.push(r)
  console.log(JSON.stringify(r))
}
let table = '| Prisma | flag | before | after | alive | instrumentation added | Prisma spans (expected) | said unseen |\n|---|---|---|---|---|---|---|---|\n'
for (const r of results) table += `| ${r.version} | ${r.flag ? 'on' : 'off'} | ${r.before ?? '-'}/${REQUESTS} | ${r.after ?? '-'}/${REQUESTS} | ${r.alive ? 'yes' : 'NO'} | ${r.instrumented ? 'yes' : 'no'} | ${r.spans ?? '-'} (${r.expectSpans ? '>0' : '0'}) | ${r.saidUnseen ? 'yes' : 'no'} |${r.error ? ' ' + r.error : ''}\n`
await fs.writeFile(path.join(a.out, 'prisma-table.md'), table)
console.log(table)
const bad = results.filter((r) => r.error || r.before !== REQUESTS || r.after !== REQUESTS || !r.alive || (r.spans > 0) !== r.expectSpans)
if (bad.length > 0) {
  console.log(`FAILED: ${bad.map((r) => r.label).join(', ')}`)
  process.exit(1)
}
