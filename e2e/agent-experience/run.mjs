#!/usr/bin/env node
// Agent experience, end to end (#1919 item 4).
//
// What a coding agent actually touches when NEAT is in its loop: the MCP server
// over stdio, the installers that wire it into Claude Code and Codex, and the
// ship-gate hook that runs `neat gate` before a push. This drives all of it the
// way a user's machine would, against a small fixture repo, and checks every
// answer against what the fixture really contains.
//
// Nothing here touches the real home directory. HOME, USERPROFILE and NEAT_HOME
// all point into a temp dir, and the fixture repo, its bare "origin" remote and
// every config file live there too. No agent account is used: the MCP server is
// spoken to with raw JSON-RPC over its stdin and stdout, the same newline
// delimited protocol Claude Code and Codex use, and the hooks are fed the stdin
// payload each agent sends.
//
// Usage (from the repo root, after `npx turbo build --filter=@neat.is/core... --filter=@neat.is/mcp...`):
//   node e2e/agent-experience/run.mjs
// Needs git and network access to api.osv.dev (the gate's security check).
// Exits 0 when every check passes, 1 otherwise.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const CLI = path.join(root, 'packages', 'core', 'dist', 'cli.cjs')
const MCP = path.join(root, 'packages', 'mcp', 'dist', 'index.cjs')
const require = createRequire(path.join(root, 'packages', 'core', 'package.json'))
const { parse: parseToml } = require('smol-toml')

for (const f of [CLI, MCP]) {
  if (!existsSync(f)) {
    console.error(`missing ${f}; build first: npx turbo build --filter=@neat.is/core... --filter=@neat.is/mcp...`)
    process.exit(2)
  }
}

// ── reporting ────────────────────────────────────────────────────────────────

let failures = 0
let passes = 0
const notes = []
function section(title) {
  console.log(`\n== ${title} ==`)
}
function check(label, ok, detail) {
  if (ok) passes++
  else failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? `\n      ${String(detail).split('\n').join('\n      ')}` : ''}`)
  return ok
}
// A check that pins a gap found by this run and written up for a ruling. It
// prints KNOWN when it fails and does not fail the run; if the gap closes it
// prints PASS, and the check should become a plain one.
const known = []
function knownGap(label, ok, detail) {
  if (ok) {
    passes++
    console.log(`PASS  ${label} (was a known gap)`)
  } else {
    known.push(label)
    console.log(`KNOWN ${label}${detail ? `\n      ${String(detail).split('\n').slice(0, 6).join('\n      ')}` : ''}`)
  }
  return ok
}
function note(text) {
  notes.push(text)
  console.log(`NOTE  ${text}`)
}
function excerpt(text, lines = 4) {
  const all = String(text).split('\n').filter((l) => l.trim())
  const head = all.slice(0, lines).map((l) => `      | ${l.length > 150 ? l.slice(0, 147) + '...' : l}`)
  if (all.length > lines) head.push(`      | ... (${all.length - lines} more lines)`)
  return head.join('\n')
}

// ── the sandboxed machine ────────────────────────────────────────────────────

const tmp = mkdtempSync(path.join(os.tmpdir(), 'neat-agent-e2e-'))
const HOME = path.join(tmp, 'home')
const NEAT_HOME = path.join(HOME, '.neat')
const REPO = path.join(tmp, 'repo')
const ORIGIN = path.join(tmp, 'origin.git')
mkdirSync(HOME, { recursive: true })

// The environment every process in this run sees. PATH and the Windows system
// variables stay, everything that names a home moves into the temp dir.
const baseEnv = { ...process.env, HOME, USERPROFILE: HOME, NEAT_HOME, NO_COLOR: '1', NEAT_SEARCH_PROVIDER: 'substring' }
for (const k of ['NEAT_CORE_URL', 'NEAT_API_URL', 'NEAT_AUTH_TOKEN', 'NEAT_PROFILE', 'NEAT_PROJECT', 'NEAT_SHIP_BLOCK', 'NEAT_SHIP_GATE', 'NEAT_GATE_CLI', 'NEAT_MCP_TOOLS', 'NEAT_CLAUDE_CONFIG', 'NEAT_CLAUDE_SETTINGS', 'NEAT_CLAUDE_MD', 'NEAT_CODEX_CONFIG']) {
  delete baseEnv[k]
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd ?? REPO, env: { ...baseEnv, ...(opts.env ?? {}) }, encoding: 'utf8', input: opts.input ?? '', timeout: opts.timeout ?? 300_000, shell: opts.shell ?? false })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error }
}
function neat(args, opts) {
  return run(process.execPath, [CLI, ...args], opts)
}
function git(args, opts) {
  const r = run('git', ['-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', '-c', 'core.autocrlf=false', ...args], opts)
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

let daemonPid = null
function cleanup() {
  for (const pid of [daemonPid, readPid(path.join(NEAT_HOME, 'neatd.pid'))]) {
    if (pid) {
      try {
        process.kill(pid)
      } catch {
        // already gone
      }
    }
  }
  if (!process.env.KEEP_TMP) {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
    } catch {
      // a Windows file handle can outlive the daemon by a moment; the OS temp sweep gets it
    }
  }
}
function readPid(file) {
  try {
    return Number(readFileSync(file, 'utf8').trim()) || null
  } catch {
    return null
  }
}
process.on('exit', cleanup)
process.on('SIGINT', () => process.exit(130))

// ── a raw JSON-RPC MCP client over stdio ─────────────────────────────────────

class StdioMcp {
  constructor({ command, args, env, cwd, clientName }) {
    this.clientName = clientName
    this.proc = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    this.nextId = 1
    this.pending = new Map()
    this.stderr = ''
    this.buf = ''
    this.exit = new Promise((resolve) => this.proc.on('exit', (code) => resolve(code)))
    this.proc.stderr.on('data', (d) => (this.stderr += d))
    this.proc.stdout.on('data', (d) => {
      this.buf += d
      let i
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim()
        this.buf = this.buf.slice(i + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          this.pending.get(msg.id)(msg)
          this.pending.delete(msg.id)
        }
      }
    })
  }
  request(method, params, timeoutMs = 240_000) {
    const id = this.nextId++
    const msg = { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${method} timed out; stderr: ${this.stderr.slice(-400)}`)), timeoutMs)
      this.pending.set(id, (m) => {
        clearTimeout(t)
        resolve(m)
      })
      this.proc.stdin.write(JSON.stringify(msg) + '\n')
    })
  }
  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n')
  }
  async initialize() {
    const r = await Promise.race([
      this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: this.clientName, version: '0.0.0' } }),
      this.exit.then((code) => ({ error: { message: `server exited ${code} before answering: ${this.stderr.trim().slice(-600)}` } })),
    ])
    if (!r.error) this.notify('notifications/initialized')
    return r
  }
  // One tool call; returns { text, isError } with the content blocks joined.
  async call(name, args) {
    const r = await this.request('tools/call', { name, arguments: args })
    if (r.error) return { text: `JSON-RPC error ${r.error.code}: ${r.error.message}`, isError: true }
    const text = (r.result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
    return { text, isError: !!r.result.isError }
  }
  close() {
    try {
      this.proc.stdin.end()
      this.proc.kill()
    } catch {
      // already gone
    }
  }
}

// ── the fixture ──────────────────────────────────────────────────────────────
//
// Two Express services from the repo's demo: service-a calls service-b over HTTP
// (axios), and service-b reads PostgreSQL 15 through pg 7.4.0, a driver that
// predates scram-sha-256 and so cannot authenticate against that engine
// (compat.json). service-b also uses lodash 4.17.15, pinned, which has known
// advisories (command injection, prototype pollution). Small enough that every
// answer below can be checked by hand.

section('fixture and daemon')
mkdirSync(path.join(REPO, 'service-a'), { recursive: true })
mkdirSync(path.join(REPO, 'service-b'), { recursive: true })
for (const f of ['index.js', 'package.json']) copyFileSync(path.join(root, 'demo', 'service-a', f), path.join(REPO, 'service-a', f))
for (const f of ['index.js', 'package.json', 'db-config.yaml']) copyFileSync(path.join(root, 'demo', 'service-b', f), path.join(REPO, 'service-b', f))
function editJson(file, fn) {
  const j = JSON.parse(readFileSync(file, 'utf8'))
  fn(j)
  writeFileSync(file, JSON.stringify(j, null, 2) + '\n')
}
function editText(file, from, to) {
  const before = readFileSync(file, 'utf8')
  if (!before.includes(from)) throw new Error(`fixture edit: ${from} not found in ${file}`)
  writeFileSync(file, before.replace(from, to))
}
// The demo manifests carry their own OpenTelemetry SDK, which `neat .` replaces
// with its preload anyway. Dropping it keeps the npm install to a few packages.
for (const svc of ['service-a', 'service-b']) {
  editJson(path.join(REPO, svc, 'package.json'), (j) => {
    for (const k of Object.keys(j.dependencies)) if (k.startsWith('@opentelemetry/')) delete j.dependencies[k]
    j.scripts.start = 'node index.js'
  })
}
editJson(path.join(REPO, 'service-b', 'package.json'), (j) => (j.dependencies.lodash = '4.17.15'))
editText(path.join(REPO, 'service-b', 'index.js'), "const { Pool } = require('pg')", "const { Pool } = require('pg')\nconst _ = require('lodash')")
editText(path.join(REPO, 'service-b', 'index.js'), 'res.json({ now: r.rows[0].now })', "res.json(_.pick(r.rows[0], ['now']))")
writeFileSync(path.join(REPO, '.gitignore'), 'node_modules/\n')
git(['init', '-q', '-b', 'main'])
// A policy the fixture breaks: every service must name an owner, and neither does.
// It stays out of git and is removed before the gate runs, because a policy.json
// in the head asks the gate for a Lean proof, and this run installs no Lean.
writeFileSync(path.join(REPO, '.git', 'info', 'exclude'), 'policy.json\n')
writeFileSync(
  path.join(REPO, 'policy.json'),
  JSON.stringify({ version: 1, policies: [{ id: 'services-have-owner', name: 'Every service names an owner', severity: 'warning', onViolation: 'alert', rule: { type: 'ownership', nodeType: 'ServiceNode' } }] }, null, 2) + '\n',
)
git(['add', '-A'])
git(['commit', '-qm', 'two services'])
git(['init', '-q', '--bare', ORIGIN], { cwd: tmp })
git(['remote', 'add', 'origin', ORIGIN])
git(['push', '-q', 'origin', 'main'])
console.log(`temp machine: ${tmp}`)

// Bare `neat <path>`: the one-command run a user starts with (CLAUDE.md). It
// extracts, registers the project and leaves a daemon running in the background.
const orchStart = Date.now()
const orch = neat(['.'], { timeout: 2_400_000 })
console.log(`neat . took ${Math.round((Date.now() - orchStart) / 1000)} s (status ${orch.status}${orch.error ? ', ' + orch.error.message : ''})`)
check('`neat .` extracts the fixture and starts a daemon (exit 0)', orch.status === 0, orch.stderr || orch.stdout)
const daemonRecord = JSON.parse(readFileSync(path.join(REPO, 'neat-out', 'daemon.json'), 'utf8'))
daemonPid = daemonRecord.pid
const PROJECT = daemonRecord.project
const CORE = `http://localhost:${daemonRecord.ports.rest}`
const OTLP = `http://localhost:${daemonRecord.ports.otlp}`
console.log(`daemon: project "${PROJECT}", REST ${CORE}, OTLP ${OTLP}`)

async function getJson(url) {
  const r = await fetch(url)
  return { status: r.status, body: await r.json().catch(() => null) }
}
async function waitFor(label, fn, ms = 60_000) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    try {
      last = await fn()
      if (last) return last
    } catch (e) {
      last = e
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`timed out waiting for ${label}: ${last}`)
}
await waitFor('daemon /health', async () => (await getJson(`${CORE}/health`)).body?.ok === true)

// The init step wires the OTel preload into each manifest and writes .env.neat.
// Commit that, the way a user would, so the branch work below starts clean.
git(['add', '-A'])
git(['commit', '-qm', 'wire NEAT instrumentation'])
git(['push', '-q', 'origin', 'main'])

// Runtime: one failing request, as the OTel SDK would export it. service-a's
// GET /data calls service-b's GET /query, and service-b answers 500 because the
// pg 7.4.0 handshake against PostgreSQL 15 never completes.
function otlpSpans() {
  const now = BigInt(Date.now()) * 1_000_000n
  const traceId = 'e2e0'.repeat(8)
  const attr = (o) => Object.entries(o).map(([key, v]) => ({ key, value: typeof v === 'number' ? { intValue: v } : { stringValue: v } }))
  const rs = (service, span) => ({ resource: { attributes: attr({ 'service.name': service }) }, scopeSpans: [{ scope: { name: 'e2e' }, spans: [span] }] })
  return {
    resourceSpans: [
      rs('service-a', { traceId, spanId: 'a000000000000001', name: 'GET', kind: 3, startTimeUnixNano: String(now), endTimeUnixNano: String(now + 4_000_000_000n), attributes: attr({ 'http.request.method': 'GET', 'url.full': 'http://service-b:3001/query', 'server.address': 'service-b', 'server.port': 3001, 'http.response.status_code': 500 }), status: { code: 2, message: 'Request failed with status code 500' } }),
      rs('service-b', { traceId, spanId: 'b000000000000001', parentSpanId: 'a000000000000001', name: 'GET /query', kind: 2, startTimeUnixNano: String(now + 1_000_000n), endTimeUnixNano: String(now + 4_000_000_000n), attributes: attr({ 'http.request.method': 'GET', 'http.route': '/query', 'http.response.status_code': 500 }), status: { code: 2, message: 'timeout exceeded when trying to connect' } }),
    ],
  }
}
const ingest = await fetch(`${OTLP}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(otlpSpans()) })
check('OTLP/HTTP accepts the failing trace', ingest.status === 200, `status ${ingest.status}`)
await waitFor('the OBSERVED call edge', async () => {
  const g = (await getJson(`${CORE}/projects/${PROJECT}/graph`)).body
  return g?.edges?.some((e) => e.type === 'CALLS' && e.provenance === 'OBSERVED' && e.source === 'service:service-a' && e.target === 'service:service-b')
})
check('the daemon fused the trace into an OBSERVED service-a -> service-b CALLS edge', true)

// ── install for Claude Code ──────────────────────────────────────────────────

section('Claude Code: `neat skill --apply --block-ship`')
const skill = neat(['skill', '--apply', '--block-ship'])
check('`neat skill --apply --block-ship` exits 0', skill.status === 0, skill.stderr || skill.stdout)
const claudeJson = JSON.parse(readFileSync(path.join(HOME, '.claude.json'), 'utf8'))
const claudeEntry = claudeJson.mcpServers?.neat
check('~/.claude.json has mcpServers.neat as a stdio server on @neat.is/mcp', claudeEntry?.type === 'stdio' && claudeEntry.command === 'npx' && claudeEntry.args?.join(' ') === '-y @neat.is/mcp', JSON.stringify(claudeEntry))
check(`mcpServers.neat.env.NEAT_CORE_URL is this project's daemon (${CORE})`, claudeEntry?.env?.NEAT_CORE_URL === CORE, JSON.stringify(claudeEntry?.env))
const settings = JSON.parse(readFileSync(path.join(HOME, '.claude', 'settings.json'), 'utf8'))
const pre = settings.hooks?.PreToolUse ?? []
const searchHook = pre.find((e) => e.hooks?.some((h) => h.command.includes('neat-search-nudge.mjs')))
const shipHook = pre.find((e) => e.hooks?.some((h) => h.command.includes('neat-ship-gate.mjs')))
check('~/.claude/settings.json has the search-nudge PreToolUse hook', searchHook?.matcher === 'Grep|Glob|Bash|mcp__neat__.*', JSON.stringify(searchHook))
check('~/.claude/settings.json has the ship-gate PreToolUse hook on Bash with a 600 s timeout', shipHook?.matcher === 'Bash' && shipHook.hooks[0].timeout === 600, JSON.stringify(shipHook))
check('--block-ship wrote ~/.neat/hooks/ship-block-enabled', existsSync(path.join(NEAT_HOME, 'hooks', 'ship-block-enabled')))
const claudeMd = readFileSync(path.join(REPO, 'CLAUDE.md'), 'utf8')
check('./CLAUDE.md carries the `## neat` graph-first directive', claudeMd.includes('## neat'))
const skillAgain = neat(['skill', '--apply', '--block-ship'])
const settingsAgain = JSON.parse(readFileSync(path.join(HOME, '.claude', 'settings.json'), 'utf8'))
check('a second `skill --apply` refreshes in place (still two NEAT hooks, CLAUDE.md byte-identical)', skillAgain.status === 0 && settingsAgain.hooks.PreToolUse.length === 2 && readFileSync(path.join(REPO, 'CLAUDE.md'), 'utf8') === claudeMd)

// ── install for Codex ────────────────────────────────────────────────────────

section('Codex: `neat codex --apply`')
const codex = neat(['codex', '--apply'])
check('`neat codex --apply` exits 0', codex.status === 0, codex.stderr || codex.stdout)
const codexToml = parseToml(readFileSync(path.join(HOME, '.codex', 'config.toml'), 'utf8'))
const codexEntry = codexToml.mcp_servers?.neat
check('~/.codex/config.toml parses and has [mcp_servers.neat] on npx -y @neat.is/mcp', codexEntry?.command === 'npx' && codexEntry.args?.join(' ') === '-y @neat.is/mcp', JSON.stringify(codexEntry))
check('./AGENTS.md carries the graph-first block', readFileSync(path.join(REPO, 'AGENTS.md'), 'utf8').includes('<!-- neat:graph-first -->'))
const codexUrl = codexEntry?.env?.NEAT_CORE_URL
if (codexUrl !== CORE) {
  note(`neat codex pins NEAT_CORE_URL=${codexUrl} (the contract's fixed value) while this project's daemon is at ${CORE}; a Codex session would query the wrong address. See the PR for the question this raises.`)
} else {
  note(`neat codex pins NEAT_CORE_URL=${codexUrl}, which happens to be this daemon's port on this run. It is a fixed value, not the resolved one (the contract says so); a second project's daemon would not be on it.`)
}

// The installers and the instruction files are part of the repo now, the way a
// user would commit them. policy.json stays out (see above).
git(['add', 'CLAUDE.md', 'AGENTS.md'])
git(['commit', '-qm', 'agent instructions'])
git(['push', '-q', 'origin', 'main'])

// ── the MCP server, as each agent launches it ────────────────────────────────
//
// Each agent starts the server from its config: command, args and env. The one
// substitution is the package itself: `npx -y @neat.is/mcp` would fetch the
// published version from npm, so the built server from this checkout runs
// instead, with the config's env and the project as the working directory.

function mcpFromConfig(entry, clientName) {
  return new StdioMcp({
    command: process.execPath,
    args: [MCP],
    env: { ...baseEnv, NEAT_RESOURCE_POLL_MS: '0', ...(entry.env ?? {}) },
    cwd: REPO,
    clientName,
  })
}

async function toolSuite(mcp, agent, entry) {
  let slow = null
  section(`${agent}: MCP over stdio`)
  const init = await mcp.initialize()
  if (!check(`${agent}: initialize handshake answers as server "neat"`, init.result?.serverInfo?.name === 'neat', JSON.stringify(init.error ?? init.result).slice(0, 400))) return
  check(`${agent}: the server hands over instructions`, typeof init.result.instructions === 'string' && init.result.instructions.includes('NEAT'))
  const list = await mcp.request('tools/list')
  const names = new Set((list.result?.tools ?? []).map((t) => t.name))
  const expected = ['ask', 'investigate', 'get_root_cause', 'get_incident_history', 'get_incident_card', 'get_dependencies', 'get_observed_dependencies', 'get_blast_radius', 'semantic_search', 'get_divergences', 'expand', 'relate', 'check_policies', 'get_reachable_cves', 'is_reachable', 'security_fix_plan', 'gate_verdict', 'check_conditions']
  const missing = expected.filter((n) => !names.has(n))
  check(`${agent}: tools/list carries every default family (${names.size} tools; investigation, navigation, policy, security, gate)`, missing.length === 0, `missing: ${missing.join(', ')}`)
  check(`${agent}: the opt-in ops family stays hidden by default`, !names.has('get_logs') && !names.has('graph_trust'))

  // Each probe: the call, then what the fixture says must be in the answer.
  // A third element of 'known' marks an assertion as a known gap (see knownGap).
  async function probe(family, name, args, assertions) {
    let r = await mcp.call(name, args)
    // The security reads can take the daemon longer than the MCP server's 30 s
    // default read timeout (NEAT_CORE_TIMEOUT_MS). When one does, that is pinned as
    // a known gap, and the answer is then checked through a second server with a
    // 180 s timeout, so its correctness is still tested.
    if (r.isError && /Timed out after/.test(r.text)) {
      knownGap(`${agent}: ${name} answers within the MCP server's default 30 s read timeout`, false, r.text)
      if (!slow) {
        slow = mcpFromConfig({ ...entry, env: { ...(entry.env ?? {}), NEAT_CORE_TIMEOUT_MS: '180000' } }, mcp.clientName)
        await slow.initialize()
      }
      r = await slow.call(name, args)
      console.log(`  (asked again through a server with NEAT_CORE_TIMEOUT_MS=180000)`)
    }
    console.log(`  ${family} / ${name}(${JSON.stringify(args)})`)
    console.log(excerpt(r.text))
    let all = check(`${agent}: ${name} answers without an error`, !r.isError, r.text.slice(0, 600))
    for (const [label, test, kind] of assertions) {
      const ok = test(r.text)
      if (kind === 'known') knownGap(`${agent}: ${name}: ${label}`, ok, r.text)
      else all = check(`${agent}: ${name}: ${label}`, ok, r.text.slice(0, 900)) && all
    }
    return r
  }
  const has = (...subs) => (t) => subs.every((s) => t.includes(s))
  const lacks = (...subs) => (t) => subs.every((s) => !t.includes(s))

  // navigation
  await probe('navigation', 'ask', { question: 'what does service-b depend on?' }, [
    ['names the payments database service-b reads', has('database:postgresql:payments-db')],
    ['names service-a as the caller that breaks with it', has('service:service-a')],
  ])
  // Packages are not graph dependencies here (ADR-274: they live on the security
  // surface), so the answer is the config file and the database, nothing else.
  await probe('navigation', 'get_dependencies', { nodeId: 'service:service-b' }, [
    ['lists database:postgresql:payments-db', has('database:postgresql:payments-db')],
    ['lists the db-config.yaml config node, with a forward-slash id', has('config:service-b/db-config.yaml')],
    ['does not invent a dependency on service-a', lacks('service:service-a')],
  ])
  await probe('navigation', 'get_observed_dependencies', { nodeId: 'service:service-a' }, [
    ['shows the runtime call to service:service-b', has('service:service-b')],
    ['is stamped OBSERVED', has('OBSERVED')],
  ])
  await probe('navigation', 'get_blast_radius', { nodeId: 'database:postgresql:payments-db' }, [
    ['reaches service-b, which reads the database', has('service-b')],
    ['reaches service-a, which calls service-b', has('service-a')],
  ])
  await probe('navigation', 'semantic_search', { query: 'payments' }, [['finds the payments-db node', has('payments-db')]])
  await probe('navigation', 'relate', { a: 'service:service-a', b: 'database:postgresql:payments-db' }, [['connects service-a to the database through service-b', has('service-b')]])
  await probe('navigation', 'get_divergences', {}, [
    ['flags the declared service-b -> payments-db connection that runtime never showed', (t) => /missing-observed[^\n]*payments-db/.test(t)],
  ])

  // investigation
  await probe('investigation', 'investigate', { target: 'service-b' }, [
    ['composes the card for service:service-b', has('service:service-b')],
    ['carries the incident the trace recorded', has('500 on GET /query')],
    ['names the pg 7.4.0 / PostgreSQL 15 incompatibility service-b carries', (t) => t.includes('pg') && t.includes('8.0.0'), 'known'],
  ])
  await probe('investigation', 'get_incident_history', { nodeId: 'service:service-b' }, [['holds the 500 on GET /query that the trace carried', (t) => t.includes('500') || t.includes('/query')]])
  // From the failing service, root cause follows the failing calls and stops at the
  // deepest service still failing: service-b, never service-a, which is only the
  // traffic. From the database, the driver/engine shape names the real cause.
  await probe('investigation', 'get_root_cause', { errorNode: 'service:service-a' }, [
    ['follows the failing call to service-b', has('service:service-b')],
  ])
  // From the database, the driver/engine shape finds the real cause (service-b's
  // pg 7.4.0 cannot authenticate to PostgreSQL 15), but navigation then rewrites
  // the reason and fix into the client-traffic verdict (ADR-264). The node is
  // right; the why is lost. Written up in the PR.
  await probe('investigation', 'get_root_cause', { errorNode: 'database:postgresql:payments-db' }, [
    ['names service-b as the root cause node', (t) => /Root cause for database:postgresql:payments-db is service:service-b/.test(t)],
    ['gives the pg driver incompatibility as the reason', (t) => /scram|pg < 8\.0\.0/.test(t), 'known'],
    ['says the fix is pg 8.0.0 or later', has('8.0.0'), 'known'],
  ])

  // policy
  await probe('policy', 'check_policies', { authored: true }, [['returns the authored policy', has('services-have-owner')]])
  await probe('policy', 'check_policies', { applicableTo: 'service:service-b' }, [['names the ownership policy as governing service-b', has('Every service names an owner')]])
  // The current-violations read comes from policy-violations.ndjson, which only
  // `neat watch` writes; the daemon `neat .` starts never evaluates policies
  // (policy-evaluation.md says so for main). So it answers "none" here.
  await probe('policy', 'check_policies', {}, [
    ['reports the ownership violation on service-a', has('service:service-a'), 'known'],
    ['reports the ownership violation on service-b', has('service:service-b'), 'known'],
  ])

  // security
  await probe('security', 'is_reachable', { package: 'lodash' }, [
    ['says lodash 4.17.15 is reachable from first-party code', (t) => /reachable: true/i.test(t) && t.includes('4.17.15')],
  ])
  await probe('security', 'is_reachable', { package: 'pg' }, [['says pg 7.4.0 has no known advisory (none applies to 7.4.0)', (t) => /reachable: false/i.test(t) && /no known advisory/i.test(t)]])
  await probe('security', 'get_reachable_cves', {}, [['names lodash 4.17.15', has('lodash', '4.17.15')]])
  await probe('security', 'security_fix_plan', {}, [['plans a single-bump fix for lodash 4.17.15', has('bump lodash 4.17.15 →')]])

  // gate
  await probe('gate', 'check_conditions', { conditions: [{ kind: 'no-path', from: 'service-b', to: 'service-a' }] }, [
    ['resolves service-b and service-a by name and says the no-path condition holds', (t) => /holds/i.test(t)],
  ])
  await probe('gate', 'check_conditions', { conditions: [{ kind: 'no-path', from: 'service:service-a', to: 'service:service-b' }] }, [
    ['refutes no CALLS path service-a -> service-b, with the call as the witness', (t) => /fails/i.test(t) && /service:service-a[^\n]*service:service-b/.test(t)],
  ])
  // The default edge set is CALLS, and service-a reaches the database only through
  // service-b's config file (CALLS, CONTAINS, CONNECTS_TO), so this one holds.
  await probe('gate', 'check_conditions', { conditions: [{ kind: 'no-path', from: 'service-a', to: 'database:postgresql:payments-db' }] }, [
    ['says no CALLS-only path reaches the database, which is right', (t) => /holds: no CALLS path from service:service-a to database:postgresql:payments-db/.test(t)],
  ])
  slow?.close()
}

const claudeMcp = mcpFromConfig(claudeEntry, 'claude-code')
await toolSuite(claudeMcp, 'Claude Code', claudeEntry)
const verdictBefore = await claudeMcp.call('gate_verdict', {})
console.log('  gate / gate_verdict({}) before any gate run')
console.log(excerpt(verdictBefore.text))
check('Claude Code: gate_verdict says no gate has run yet, and names the command', /no gate/i.test(verdictBefore.text) && verdictBefore.text.includes('neat gate'), verdictBefore.text)

// Codex launches the same server from its TOML table. Run it with the table's env
// exactly as written first, then with the address the project resolves to.
section('Codex: the server from [mcp_servers.neat], env as written')
const codexAsWritten = mcpFromConfig(codexEntry, 'codex-mcp-client')
const codexInit = await codexAsWritten.initialize()
if (codexUrl === CORE) {
  check('Codex (env as written): initialize answers as server "neat"', codexInit.result?.serverInfo?.name === 'neat', JSON.stringify(codexInit.error ?? codexInit.result).slice(0, 300))
  const a = await codexAsWritten.call('ask', { question: 'what does service-b depend on?' })
  check('Codex (env as written): ask reaches this project and names payments-db', !a.isError && a.text.includes('payments-db'), a.text.slice(0, 400))
} else {
  console.log(`  initialize: ${JSON.stringify(codexInit.error ?? codexInit.result?.serverInfo)}`)
}
codexAsWritten.close()
const codexResolved = { ...codexEntry, env: { ...codexEntry.env, NEAT_CORE_URL: CORE } }
const codexMcp = mcpFromConfig(codexResolved, 'codex-mcp-client')
await toolSuite(codexMcp, 'Codex', codexResolved)
codexMcp.close()

// ── the ship gate ────────────────────────────────────────────────────────────

rmSync(path.join(REPO, 'policy.json'))

// The PreToolUse payload each agent sends on stdin before a Bash command.
const claudePayload = (command) => ({ session_id: 'e2e-claude', transcript_path: path.join(tmp, 'claude.jsonl'), cwd: REPO, permission_mode: 'default', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, description: 'push the branch' } })
const codexPayload = (command) => ({ session_id: 'e2e-codex', turn_id: 't1', transcript_path: path.join(tmp, 'codex.jsonl'), cwd: REPO, hook_event_name: 'PreToolUse', model: 'gpt-5-codex', permission_mode: 'default', tool_name: 'Bash', tool_use_id: 'call_1', tool_input: { command } })

// Run a hook the way the agent does: the command string from its settings, through
// a shell, with the payload on stdin. Returns the parsed hookSpecificOutput.
function runHook(command, payload, env = {}) {
  const r = spawnSync(command, { shell: true, cwd: REPO, env: { ...baseEnv, ...env }, input: JSON.stringify(payload), encoding: 'utf8', timeout: 600_000 })
  let out = null
  try {
    out = JSON.parse(r.stdout).hookSpecificOutput ?? null
  } catch {
    out = null
  }
  return { status: r.status, out, stdout: r.stdout, stderr: r.stderr }
}
const shipCommand = shipHook.hooks[0].command
// What the agent harness does with the answer: a deny stops the command, anything
// else lets it run. For a push, "run" is a real push to the bare origin.
function agentPush(hookCommand, payloadFor, branch, env) {
  const cmd = `git push origin ${branch}`
  const hook = runHook(hookCommand, payloadFor(cmd), env)
  const denied = hook.out?.permissionDecision === 'deny'
  let pushed = false
  if (!denied) {
    git(['push', '-q', 'origin', branch])
    pushed = true
  }
  const onRemote = run('git', ['--git-dir', ORIGIN, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: tmp }).status === 0
  return { hook, denied, pushed, onRemote, reason: hook.out?.permissionDecisionReason ?? hook.out?.additionalContext ?? hook.stderr }
}

// `neat gate` reads a test outcome from `--tests`, or runs the suite itself with
// `--sandbox` (Docker). The hook passes neither, so from the hook the tests
// condition is always "not run" and the gate cannot pass (ADR-282, consequences).
// To show the pass path, a stand-in CLI forwards to the real one and adds
// `--tests pass`: the attestation a CI test job would make. Every other condition
// is computed for real.
const attestCli = path.join(tmp, 'neat-with-attested-tests.cjs')
writeFileSync(
  attestCli,
  `// Stands in for a tests provider: forwards to the real neat CLI and attests a passing suite.\nconst { spawnSync } = require('node:child_process')\nconst r = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2), '--tests', 'pass'], { stdio: 'inherit' })\nprocess.exit(r.status ?? 1)\n`,
)
const attested = { NEAT_GATE_CLI: attestCli }

section('ship gate (Claude Code hook, blocking): a clean change, no test outcome')
git(['checkout', '-q', '-b', 'tidy-timeout'])
writeFileSync(path.join(REPO, 'service-a', 'index.js'), readFileSync(path.join(REPO, 'service-a', 'index.js'), 'utf8').replace('{ timeout: 5000 }', '{ timeout: 3000 }'))
git(['commit', '-qam', 'shorter timeout to service-b'])
const noTests = agentPush(shipCommand, claudePayload, 'tidy-timeout')
console.log(excerpt(noTests.reason, 8))
check('with no test outcome the gate cannot pass, so the blocking hook denies the push', noTests.denied && /tests: not run/.test(noTests.reason) && !noTests.onRemote, noTests.reason)
check('the deny lists only tests as not passing (blast radius, divergence and security all passed for real)', !/blast-radius:|no-new-divergence:|security:/.test(noTests.reason), noTests.reason)

section('ship gate (Claude Code hook, blocking): the clean change with a passing test run attested')
const clean = agentPush(shipCommand, claudePayload, 'tidy-timeout', attested)
console.log(excerpt(clean.reason, 4))
check('the hook says the gate passed and does not deny', !clean.denied && /NEAT gate passed/.test(clean.reason), clean.reason)
check('the push went through: origin has tidy-timeout', clean.pushed && clean.onRemote)

// The kind of change an agent makes without noticing: it reaches for a package
// pinned at a version with a known advisory (minimist 1.2.5, prototype
// pollution, fixed in 1.2.6) and imports it.
section('ship gate (Claude Code hook, blocking): a change that adds a vulnerable dependency')
git(['checkout', '-q', 'main'])
git(['checkout', '-q', '-b', 'parse-flags'])
// Installed the way an agent would, so the lockfile records it too.
const npmAdd = run('npm', ['install', '--save-exact', '--no-audit', '--no-fund', 'minimist@1.2.5'], { cwd: path.join(REPO, 'service-a'), shell: true })
check('npm installs minimist@1.2.5 into service-a', npmAdd.status === 0, npmAdd.stderr)
editText(path.join(REPO, 'service-a', 'index.js'), "const axios = require('axios')", "const axios = require('axios')\nconst minimist = require('minimist')\nconst flags = minimist(process.argv.slice(2))")
editText(path.join(REPO, 'service-a', 'index.js'), 'const port = Number(process.env.PORT ?? 3000)', 'const port = Number(flags.port ?? process.env.PORT ?? 3000)')
git(['commit', '-qam', 'take the port from a --port flag'])
const bad = agentPush(shipCommand, claudePayload, 'parse-flags', attested)
console.log(excerpt(bad.reason, 8))
check('the blocking hook denies the push', bad.denied, bad.reason)
check('the deny names the security condition: a known vulnerability introduced', /security: fail\. 1 known vulnerability introduced/.test(bad.reason), bad.reason)
check('the push did not happen: origin has no parse-flags', !bad.pushed && !bad.onRemote)

// The gate posts each run to the daemon; the agent can read the last one back.
const verdictAfter = await claudeMcp.call('gate_verdict', {})
console.log('  gate / gate_verdict({}) after the hook ran the gate')
console.log(excerpt(verdictAfter.text, 6))
check('gate_verdict reports the last run did not pass, with security failing', /did not pass/i.test(verdictAfter.text) && /fail\s+security/.test(verdictAfter.text), verdictAfter.text)
claudeMcp.close()

section('ship gate (Claude Code hook, nudge): the same change after `neat skill --apply` without --block-ship')
check('`neat skill --apply` clears the block flag', neat(['skill', '--apply']).status === 0 && !existsSync(path.join(NEAT_HOME, 'hooks', 'ship-block-enabled')))
const nudge = runHook(shipCommand, claudePayload('git push origin parse-flags'), attested)
check('the nudge does not deny, and its note still leads with DO NOT PUSH', nudge.out && !nudge.out.permissionDecision && /NEAT GATE DID NOT PASS\. Do not push this change\./.test(nudge.out.additionalContext ?? ''), JSON.stringify(nudge.out))
check('`neat skill --apply --block-ship` turns blocking back on', neat(['skill', '--apply', '--block-ship']).status === 0 && existsSync(path.join(NEAT_HOME, 'hooks', 'ship-block-enabled')))
const silent = runHook(shipCommand, claudePayload('git status'))
check('the ship hook stays silent on a command that is not a push or merge', silent.status === 0 && silent.stdout.trim() === '', silent.stdout)
const merge = runHook(shipCommand, claudePayload('gh pr merge 12 --squash'), attested)
check('`gh pr merge` is gated too (denied on this failing branch)', merge.out?.permissionDecision === 'deny' && /Do not merge/.test(merge.out.permissionDecisionReason ?? ''), JSON.stringify(merge.out))

// Codex reads PreToolUse hooks from ~/.codex/hooks.json in the same shape Claude
// Code uses. `neat codex --apply` does not install one (cli-surface.md says Codex
// has no hook), so this wires the installed ship-gate script in by hand and sends
// it the payload Codex sends.
section('ship gate (Codex hook, wired by hand into ~/.codex/hooks.json)')
const codexHooksFile = path.join(HOME, '.codex', 'hooks.json')
writeFileSync(codexHooksFile, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: shipCommand, timeout: 600 }] }] } }, null, 2) + '\n')
const codexHookCmd = JSON.parse(readFileSync(codexHooksFile, 'utf8')).hooks.PreToolUse[0].hooks[0].command
note('neat codex --apply installs no ship-gate hook for Codex; this section wires one by hand.')
const codexBad = agentPush(codexHookCmd, codexPayload, 'parse-flags', attested)
check('Codex payload, failing change: denied, naming security, not pushed', codexBad.denied && /security: fail/.test(codexBad.reason) && !codexBad.onRemote, codexBad.reason)
git(['checkout', '-q', 'tidy-timeout'])
writeFileSync(path.join(REPO, 'service-a', 'index.js'), readFileSync(path.join(REPO, 'service-a', 'index.js'), 'utf8').replace('{ timeout: 3000 }', '{ timeout: 2500 }'))
git(['commit', '-qam', 'a little shorter still'])
const codexGood = agentPush(codexHookCmd, codexPayload, 'tidy-timeout', attested)
const remoteSha = run('git', ['--git-dir', ORIGIN, 'rev-parse', 'refs/heads/tidy-timeout'], { cwd: tmp }).stdout.trim()
check('Codex payload, clean change: passed, pushed, origin at the new commit', !codexGood.denied && codexGood.pushed && remoteSha === git(['rev-parse', 'HEAD']), codexGood.reason)

// ── done ─────────────────────────────────────────────────────────────────────

section('summary')
console.log(`${passes} passed, ${failures} failed, ${known.length} known gaps`)
for (const n of notes) console.log(`note: ${n}`)
for (const k of known) console.log(`known gap: ${k}`)
process.exitCode = failures === 0 ? 0 : 1
