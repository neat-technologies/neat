#!/usr/bin/env node
// End-to-end check for MCP to a NEAT that runs somewhere else (#1919 item 5,
// ADR-296). Run after `npx turbo build --filter=@neat.is/mcp...`:
//
//   node scripts/e2e-mcp-hosted.mjs
//
// It plays the hosted side with a real neat-core daemon (dist/server.cjs) that
// requires a bearer token, then reaches it the two ways a laptop would:
//   1. `neat login --endpoint <url> --token-stdin` writes the profile, and the
//      stdio MCP server (what `npx @neat.is/mcp` runs) answers through it from a
//      directory with no NEAT project in it;
//   2. the MCP server in HTTP mode (NEAT_MCP_HTTP_PORT) answers a streamable HTTP
//      client that sends its own bearer, and refuses one that doesn't.
// Finally it checks neither token was printed or written into the daemon's
// snapshot. Everything runs on loopback in temp directories and is cleaned up.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const coreServer = path.join(repo, 'packages/core/dist/server.cjs')
const coreCli = path.join(repo, 'packages/core/dist/cli.cjs')
const mcpEntry = path.join(repo, 'packages/mcp/dist/index.cjs')

const DAEMON_TOKEN = `e2e-daemon-${Math.random().toString(36).slice(2)}`
const MCP_TOKEN = `e2e-mcp-${Math.random().toString(36).slice(2)}`

const tmp = mkdtempSync(path.join(os.tmpdir(), 'neat-e2e-mcp-hosted-'))
const home = path.join(tmp, 'home')
const outDir = path.join(tmp, 'neat-out')
const laptopDir = mkdtempSync(path.join(tmp, 'laptop-'))
const children = []
let output = ''
let failures = 0

function step(ok, label, detail = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`)
}

function cleanEnv(extra) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('NEAT_')) env[k] = v
  return { ...env, NEAT_RESOURCE_POLL_MS: '0', ...extra }
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

function textOf(result) {
  return (result.content ?? []).map((c) => c.text ?? '').join('\n')
}

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch {}
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 250))
  }
}

async function main() {
  // ── the "hosted" daemon ────────────────────────────────────────────────────
  const port = await freePort()
  const otelPort = await freePort()
  const daemonUrl = `http://127.0.0.1:${port}`
  const daemon = spawn(process.execPath, [coreServer], {
    cwd: repo,
    env: cleanEnv({
      HOST: '127.0.0.1',
      PORT: String(port),
      OTEL_PORT: String(otelPort),
      NEAT_SCAN_PATH: path.join(repo, 'demo'),
      NEAT_OUT_DIR: outDir,
      NEAT_AUTH_TOKEN: DAEMON_TOKEN,
      NEAT_HOME: home,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(daemon)
  daemon.stdout.on('data', (d) => (output += d))
  daemon.stderr.on('data', (d) => (output += d))
  await waitFor(async () => (await fetch(`${daemonUrl}/health`, { headers: { authorization: `Bearer ${DAEMON_TOKEN}` } })).ok, 60_000, 'the daemon')
  const unauth = await fetch(`${daemonUrl}/graph`)
  step(unauth.status === 401, 'the daemon refuses a request without its token', `HTTP ${unauth.status}`)

  const graph = await waitFor(async () => {
    const g = await (await fetch(`${daemonUrl}/graph`, { headers: { authorization: `Bearer ${DAEMON_TOKEN}` } })).json()
    return (g.nodes ?? []).some((n) => (n.attributes?.type ?? n.type) === 'ServiceNode') ? g : undefined
  }, 60_000, 'the first extraction')
  const service = graph.nodes.find((n) => (n.attributes?.type ?? n.type) === 'ServiceNode')
  const serviceId = service.key ?? service.id
  step(Boolean(serviceId), 'the daemon extracted the demo', `${graph.nodes.length} nodes, using ${serviceId}`)

  // ── 1. neat login + stdio ──────────────────────────────────────────────────
  const login = spawnSync(process.execPath, [coreCli, 'login', '--endpoint', daemonUrl, '--token-stdin', '--name', 'hosted'], {
    cwd: laptopDir,
    env: cleanEnv({ NEAT_HOME: home }),
    input: `${DAEMON_TOKEN}\n`,
    encoding: 'utf8',
  })
  output += login.stdout + login.stderr
  step(login.status === 0, '`neat login --endpoint --token-stdin` wrote the hosted profile', `exit ${login.status}`)

  const stdio = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry],
    cwd: laptopDir,
    env: cleanEnv({ NEAT_HOME: home, NEAT_PROFILE: 'hosted' }),
    stderr: 'pipe',
  })
  stdio.stderr?.on('data', (d) => (output += d))
  const a = new Client({ name: 'e2e-stdio', version: '0' })
  await a.connect(stdio)
  const depsA = await a.callTool({ name: 'get_dependencies', arguments: { nodeId: serviceId } })
  const askA = await a.callTool({ name: 'ask', arguments: { question: 'give me an overview' } })
  await a.close()
  step(!depsA.isError, 'stdio + NEAT_PROFILE=hosted: get_dependencies answered from the daemon', firstLine(textOf(depsA)))
  step(!askA.isError && textOf(askA).includes(`daemon=${daemonUrl}`), 'stdio: the answer names the daemon it came from', bindingOf(textOf(askA)))

  // ── 2. HTTP transport ──────────────────────────────────────────────────────
  const httpServer = spawn(process.execPath, [mcpEntry], {
    cwd: laptopDir,
    env: cleanEnv({ NEAT_HOME: home, NEAT_PROFILE: 'hosted', NEAT_MCP_HTTP_PORT: '0', NEAT_MCP_HTTP_TOKEN: MCP_TOKEN }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(httpServer)
  let httpErr = ''
  httpServer.stderr.on('data', (d) => {
    httpErr += d
    output += d
  })
  const mcpUrl = await waitFor(() => /serving MCP over HTTP at (\S+)/.exec(httpErr)?.[1], 30_000, 'the HTTP MCP server')
  step(true, 'the MCP server is serving streamable HTTP', mcpUrl)

  const refused = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '0' } } }),
  })
  step(refused.status === 401, 'HTTP: a client with no bearer is refused', `HTTP ${refused.status}`)

  const b = new Client({ name: 'e2e-http', version: '0' })
  await b.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { authorization: `Bearer ${MCP_TOKEN}` } } }))
  const tools = (await b.listTools()).tools.map((t) => t.name)
  const depsB = await b.callTool({ name: 'get_dependencies', arguments: { nodeId: serviceId } })
  await b.close()
  step(tools.includes('investigate') && !tools.includes('neat_apply_extension'), 'HTTP: tools listed, local-disk extend tools left off', `${tools.length} tools`)
  step(!depsB.isError && textOf(depsB) === textOf(depsA), 'HTTP: get_dependencies gives the same answer as stdio')

  // ── tokens stay out of output and the graph ───────────────────────────────
  step(!output.includes(DAEMON_TOKEN) && !output.includes(MCP_TOKEN), 'neither token appears in any process output')
  // The daemon saves its snapshot on a 60s loop; wait for the first save.
  await waitFor(() => listFiles(outDir).some((f) => f.endsWith('.json')), 90_000, 'the first snapshot save')
  const written = listFiles(outDir).map((f) => readFileSync(f, 'utf8'))
  step(written.length > 0 && written.every((t) => !t.includes(DAEMON_TOKEN) && !t.includes(MCP_TOKEN)), 'neither token is in the daemon snapshot', `${written.length} files checked`)
}

function firstLine(t) {
  return t.split('\n')[0].slice(0, 100)
}
function bindingOf(t) {
  return (t.split('\n').find((l) => l.startsWith('project=')) ?? '').slice(0, 120)
}
function listFiles(dir) {
  let out = []
  try {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name)
      out = statSync(p).isDirectory() ? out.concat(listFiles(p)) : out.concat(p)
    }
  } catch {}
  return out
}

main()
  .catch((err) => {
    failures++
    console.log(`FAIL  ${err.message}`)
  })
  .finally(() => {
    for (const c of children) c.kill()
    setTimeout(() => {
      rmSync(tmp, { recursive: true, force: true })
      console.log(failures === 0 ? '\nall steps passed' : `\n${failures} step(s) failed`)
      process.exit(failures === 0 ? 0 : 1)
    }, 500)
  })
