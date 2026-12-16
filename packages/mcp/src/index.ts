#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { resolveServerTarget } from './base-url.js'
import { createHttpClient, unresolvedClient } from './client.js'
import { checkEndpointIsNeat, describeForeignEndpoint } from './endpoint-check.js'
import { setBindingLine, withMovedPortNote } from './format.js'
import { composeSessionInstructions, createNeatMcpServer, type NeatMcpServer } from './server.js'
import { createConnectorDeps } from './connectors.js'
import { makeClientFor } from './dir-client.js'
import { readHttpTransportConfig, startHttpTransport } from './http-transport.js'

// ADR-273 — what this server talks to, resolved once at start: the project this
// session is in (or NEAT_PROJECT / an env pin), routed by its binding. When nothing
// resolves, every tool call answers with why, rather than querying loopback.
const target = resolveServerTarget()
const resolved = target
for (const n of target.notices) console.error(`neat-mcp: ${n}`)
// §6 (project-identity.md) — stamp the resolved target's binding line on every
// tool result, every tool error and neat://status, so the agent always knows
// which project and daemon answered. target.line is always set (including the
// "nothing resolved" form), so this is unconditional.
// The same line goes to the server below: inside a tool call its scoped line wins over this one, so both
// must carry the moved-port note (#1975).
const bindingLine = withMovedPortNote(target.line, target.url)
setBindingLine(bindingLine)
const baseUrl = resolved.url
// ADR-073 §3 + client-profiles.md §6 — the bearer comes from the same resolver
// that picked the URL, so a hosted profile's token rides with its endpoint while
// a local/loopback core still reads NEAT_AUTH_TOKEN. Empty/unset keeps the
// header off so a loopback dev core stays reachable.
const bearerToken = resolved.authToken
const client = target.error ? unresolvedClient(target.error) : createHttpClient(baseUrl, bearerToken)
// The resource poll's own client, tagged so debug mode doesn't count it (#878).
const pollClient = target.error ? client : createHttpClient(baseUrl, bearerToken, undefined, 'mcp-poll')

// The hosted connector tools (ADR-228) talk to the CONTROL PLANE, not the daemon:
// NEAT_CP_URL + the durable neat_pat_ (NEAT_API_KEY). Env is the interim source; the
// login-written profile is the durable one, read through resolveCpTarget as a
// follow-on with env as the override (ADR-228 §5). Unset → the tools return a
// "not configured" message rather than erroring, so a local-only server stays clean.
const cpUrl = process.env.NEAT_CP_URL
const cpApiKey = process.env.NEAT_API_KEY
const connectorDeps =
  cpUrl && cpApiKey
    ? createConnectorDeps(createHttpClient(cpUrl, cpApiKey), process.env.NEAT_CP_PROJECT_ID)
    : null

// `NEAT_DEFAULT_PROJECT` is the implicit project for tool calls that don't
// pass a `project` arg. Unset means "use the core's `default` project" — we
// route those calls through the legacy unprefixed URL so an older core (one
// that predates #83) still gets the request it expects.
const defaultProject = process.env.NEAT_DEFAULT_PROJECT

// Before the MCP handshake, confirm the resolved endpoint is actually NEAT.
// Resolution falls back to :8080 when it can't find a project daemon, and if
// another service holds that port the server would otherwise query it and hand
// the agent an opaque HTML/404 on every tool call (#1069). A single /health
// probe separates NEAT (proceed) from a confirmed-foreign service (fail fast
// with a clear fix) from merely-unreachable (proceed — a daemon may still be
// booting, or be gated behind auth this server lacks the token for; the per-
// request path reports that cleanly). NEAT_SKIP_ENDPOINT_CHECK=1 opts out.
async function guardEndpoint(): Promise<void> {
  const skip = process.env.NEAT_SKIP_ENDPOINT_CHECK
  if (skip === '1' || skip === 'true') return
  // Nothing resolved: there is no endpoint to probe; tools report why.
  if (target.error) return

  const check = await checkEndpointIsNeat(baseUrl, { bearerToken })
  if (check.kind === 'foreign') {
    console.error(describeForeignEndpoint(baseUrl, resolved.source, check))
    process.exit(1)
  }
}

// The entry point's one server, built through the same factory a host uses (server.ts), closed over the target
// resolved above. NEAT_MCP_TOOLS and NEAT_SESSION_LEAD come from this process's environment.
function buildServer(instructions: string, remote = false): NeatMcpServer {
  return createNeatMcpServer({
    client,
    pollClient,
    ...(defaultProject ? { defaultProject } : {}),
    bindingLine,
    instructions,
    remote,
    connectorDeps,
    // Over HTTP a tool's dir is the caller's, not this machine's, so it never routes there (#2199).
    ...(remote ? {} : { clientFor: makeClientFor({ client, unresolved: target.error !== undefined }) }),
    env: process.env,
    // The Recon tools decide hosted or local through core's recon-run (neat#1991): the env's
    // control-plane credentials, the project's binding, and this server's daemon.
    recon: {
      env: process.env,
      ...(target.binding ? { binding: target.binding } : {}),
    ...(target.projectId ? { projectId: target.projectId } : {}),
      ...(target.error ? {} : { daemon: { endpoint: baseUrl, ...(bearerToken ? { authToken: bearerToken } : {}) } }),
    },
    ...(process.env.NEAT_RESOURCE_POLL_MS ? { incidentsPollMs: Number(process.env.NEAT_RESOURCE_POLL_MS) } : {}),
  })
}

const composeInstructions = (): Promise<string> => composeSessionInstructions(client, defaultProject, process.env)

async function main(): Promise<void> {
  // ADR-296: NEAT_MCP_HTTP_PORT serves the same surface over streamable HTTP
  // instead of stdio. A setting that can't work (no token, a bad port) stops the
  // server here with the reason, before anything binds.
  const httpConfig = readHttpTransportConfig()
  await guardEndpoint()

  if (httpConfig) {
    // One McpServer per MCP session, each with its own session-start lead.
    const running = await startHttpTransport(httpConfig, async () => buildServer(await composeInstructions(), true))
    console.error(`neat-mcp: serving MCP over HTTP at ${running.url}`)
    const shutdown = (): void => {
      running.close().finally(() => process.exit(0))
    }
    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
    return
  }

  const instructions = await composeInstructions()
  const { server, stop: stopPolling } = buildServer(instructions)
  process.on('SIGTERM', stopPolling)
  process.on('SIGINT', stopPolling)
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
