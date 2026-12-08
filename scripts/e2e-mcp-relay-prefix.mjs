#!/usr/bin/env node
// Does anything in the MCP server or the CLI assume a profile's endpoint is a
// daemon root? Run after `npx turbo build --filter=@neat.is/mcp...`:
//
//   node scripts/e2e-mcp-relay-prefix.mjs
//
// It starts a real neat-core daemon over the demo, and in front of it a relay
// stand-in shaped like the hosted control plane's (neat-infra#359): it answers
// only under /me/projects/p1/agent/, checks its own project key, strips the
// prefix and forwards to the daemon with the daemon's token. Any request outside
// the prefix gets a 404 and is recorded. Then it drives every MCP tool over stdio,
// once through a `neat login` profile and once through NEAT_CORE_URL, plus the
// resources and a few CLI verbs, and reports any request that left the prefix.
// The relay is a test double that lives only in this script.
import { spawn } from 'node:child_process'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const coreServer = path.join(repo, 'packages/core/dist/server.cjs')
const coreCli = path.join(repo, 'packages/core/dist/cli.cjs')
const mcpEntry = path.join(repo, 'packages/mcp/dist/index.cjs')

const PREFIX = '/me/projects/p1/agent'
const DAEMON_TOKEN = `relay-daemon-${Math.random().toString(36).slice(2)}`
const PROJECT_KEY = `neat_pat_relaytest${Math.random().toString(36).slice(2)}`

const tmp = mkdtempSync(path.join(os.tmpdir(), 'neat-e2e-relay-'))
const home = path.join(tmp, 'home')
const laptopDir = mkdtempSync(path.join(tmp, 'laptop-'))
const children = []
const outside = [] // requests that missed the prefix
const forwarded = [] // paths forwarded to the daemon, prefix stripped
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
// The relay runs in this process, so a child must never be waited on with
// spawnSync: that would block the relay it is talking to.
function run(argv, env, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, { cwd: laptopDir, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const timer = setTimeout(() => child.kill(), 90_000)
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, out })
    })
    child.stdin.end(input ?? '')
  })
}
const lastLine = (t) => (t.trim().split('\n').filter((l) => l.trim()).slice(-1)[0] ?? '').slice(0, 110)
const textOf = (r) => (r.content ?? []).map((c) => c.text ?? '').join('\n')

function startRelay(daemonPort) {
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (!(url === PREFIX || url.startsWith(`${PREFIX}/`) || url.startsWith(`${PREFIX}?`))) {
      outside.push(`${req.method} ${url}`)
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'relay: outside the project prefix' }))
      return
    }
    if (req.headers.authorization !== `Bearer ${PROJECT_KEY}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'relay: bad project key' }))
      return
    }
    const rest = url.slice(PREFIX.length) || '/'
    forwarded.push(`${req.method} ${rest.split('?')[0]}`)
    const headers = { ...req.headers, authorization: `Bearer ${DAEMON_TOKEN}`, host: `127.0.0.1:${daemonPort}` }
    const up = http.request({ host: '127.0.0.1', port: daemonPort, method: req.method, path: rest, headers }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    })
    up.on('error', () => {
      res.writeHead(502)
      res.end()
    })
    req.pipe(up)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

// Arguments for any tool, from its input schema's required fields.
function argsFor(tool, ids) {
  const props = tool.inputSchema?.properties ?? {}
  const args = {}
  for (const name of tool.inputSchema?.required ?? []) {
    const type = props[name]?.type
    if (name === 'conditions') args[name] = [{ kind: 'no-path', from: ids.service, to: ids.other }]
    else if (['nodeId', 'a', 'target', 'node', 'from'].includes(name)) args[name] = ids.service
    else if (['b', 'to'].includes(name)) args[name] = ids.other
    else if (name === 'question') args[name] = 'what is failing right now and why?'
    else if (name === 'query') args[name] = 'service'
    else if (name === 'base') args[name] = 'HEAD'
    else if (name === 'package') args[name] = 'express'
    else if (name === 'library') args[name] = 'pg'
    else if (name === 'version') args[name] = '^8.0.0'
    else if (name === 'provider') args[name] = 'supabase'
    else if (Array.isArray(props[name]?.enum)) args[name] = props[name].enum[0]
    else if (type === 'number' || type === 'integer') args[name] = 1
    else if (type === 'boolean') args[name] = false
    else if (type === 'array') args[name] = []
    else args[name] = 'x'
  }
  return args
}

async function driveAllTools(label, env, ids) {
  const before = outside.length
  const transport = new StdioClientTransport({ command: process.execPath, args: [mcpEntry], cwd: laptopDir, env: cleanEnv({ NEAT_HOME: home, NEAT_MCP_TOOLS: 'all', ...env }), stderr: 'pipe' })
  let stderr = ''
  transport.stderr?.on('data', (d) => (stderr += d))
  const c = new Client({ name: `relay-${label}`, version: '0' })
  await c.connect(transport)
  const tools = (await c.listTools()).tools
  const rows = []
  for (const t of tools) {
    const r = await c.callTool({ name: t.name, arguments: argsFor(t, ids) }).catch((e) => ({ isError: true, content: [{ type: 'text', text: String(e) }] }))
    const text = textOf(r)
    rows.push({ name: t.name, isError: Boolean(r.isError), relayMiss: text.includes('outside the project prefix'), first: text.split('\n')[0].slice(0, 110) })
  }
  const resources = await c.listResources().catch(() => ({ resources: [] }))
  for (const res of resources.resources.slice(0, 3)) await c.readResource({ uri: res.uri }).catch(() => {})
  await c.readResource({ uri: 'neat://incidents/recent' }).catch(() => {})
  await c.close()
  const misses = outside.slice(before)
  step(misses.length === 0, `${label}: no request left ${PREFIX}`, misses.length ? misses.join(', ') : `${tools.length} tools called, ${resources.resources.length} resources listed`)
  step(!stderr.includes('not NEAT') && !stderr.includes('foreign'), `${label}: the start-up probe accepted the prefixed endpoint`)
  step(!stderr.includes(PROJECT_KEY), `${label}: the project key never printed`)
  return rows
}

async function main() {
  const port = await freePort()
  const otelPort = await freePort()
  const daemon = spawn(process.execPath, [coreServer], {
    cwd: repo,
    env: cleanEnv({ HOST: '127.0.0.1', PORT: String(port), OTEL_PORT: String(otelPort), NEAT_SCAN_PATH: path.join(repo, 'demo'), NEAT_OUT_DIR: path.join(tmp, 'out'), NEAT_AUTH_TOKEN: DAEMON_TOKEN, NEAT_HOME: home }),
    stdio: 'ignore',
  })
  children.push(daemon)
  const daemonUrl = `http://127.0.0.1:${port}`
  const auth = { authorization: `Bearer ${DAEMON_TOKEN}` }
  const graph = await waitFor(async () => {
    const g = await (await fetch(`${daemonUrl}/graph`, { headers: auth })).json()
    return (g.nodes ?? []).some((n) => (n.attributes?.type ?? n.type) === 'ServiceNode') ? g : undefined
  }, 90_000, 'the daemon and its first extraction')
  const typeOf = (n) => n.attributes?.type ?? n.type
  const idOf = (n) => n.key ?? n.id
  const services = graph.nodes.filter((n) => typeOf(n) === 'ServiceNode')
  const ids = { service: idOf(services[0]), other: idOf(graph.nodes.find((n) => typeOf(n) !== 'ServiceNode') ?? services[1] ?? services[0]) }

  const { server: relay, port: relayPort } = await startRelay(port)
  const endpoint = `http://127.0.0.1:${relayPort}${PREFIX}`
  console.log(`relay endpoint: ${endpoint}`)

  const login = await run([coreCli, 'login', '--endpoint', endpoint, '--token-stdin', '--name', 'hosted'], cleanEnv({ NEAT_HOME: home }), `${PROJECT_KEY}\n`)
  step(login.status === 0 && !login.out.includes(PROJECT_KEY), '`neat login` accepts and probes an endpoint with a path', `exit ${login.status}: ${lastLine(login.out)}`)

  const viaProfile = await driveAllTools('NEAT_PROFILE=hosted', { NEAT_PROFILE: 'hosted' }, ids)
  const viaEnv = await driveAllTools('NEAT_CORE_URL', { NEAT_CORE_URL: endpoint, NEAT_AUTH_TOKEN: PROJECT_KEY }, ids)
  const viaEnvProject = await driveAllTools('NEAT_CORE_URL + NEAT_DEFAULT_PROJECT', { NEAT_CORE_URL: endpoint, NEAT_AUTH_TOKEN: PROJECT_KEY, NEAT_DEFAULT_PROJECT: 'default' }, ids)

  console.log('\ntool results (profile route):')
  for (const r of viaProfile) console.log(`  ${r.isError ? 'error' : 'ok   '}  ${r.name.padEnd(38)} ${r.relayMiss ? '[LEFT PREFIX] ' : ''}${r.first}`)
  const sameShape = viaProfile.every((r, i) => viaEnv[i]?.isError === r.isError) && viaProfile.every((r, i) => viaEnvProject[i]?.isError === r.isError)
  step(sameShape, 'the profile route, the env pin and NEAT_DEFAULT_PROJECT give the same ok/error per tool')

  // A few CLI read verbs through the same profile.
  // The dev server's /projects is empty, so a bare verb stops at project resolution;
  // --project default makes each verb answer from the graph.
  for (const argv of [['dependencies', ids.service], ['dependencies', ids.service, '--project', 'default'], ['incidents', '--project', 'default'], ['divergences', '--project', 'default'], ['doctor']]) {
    const before = outside.length
    const r = await run([coreCli, ...argv], cleanEnv({ NEAT_HOME: home, NEAT_PROFILE: 'hosted' }))
    const misses = outside.slice(before)
    // The same verb straight at the daemon, with no relay, is the control: the
    // prefix should change nothing about the answer.
    const direct = await run([coreCli, ...argv], cleanEnv({ NEAT_HOME: home, NEAT_CORE_URL: daemonUrl, NEAT_AUTH_TOKEN: DAEMON_TOKEN }))
    step(
      misses.length === 0 && r.status === direct.status,
      `CLI \`neat ${argv[0]}\` stays under the prefix and matches the direct daemon`,
      misses.length ? misses.join(', ') : `exit ${r.status} via relay, ${direct.status} direct: ${lastLine(r.out)}`,
    )
  }

  console.log(`\nforwarded routes: ${[...new Set(forwarded)].sort().join(', ')}`)
  relay.close()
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
