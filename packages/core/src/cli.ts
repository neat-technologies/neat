#!/usr/bin/env node

import { skippedAppNote } from './installers/javascript.js'
import { printPythonEndpointNotes } from './installers/python-otel-note.js'
import { readDaemonRecord } from './daemon.js'
import { runAssessCommand } from './assess-cli.js'
import { runGateCommand } from './gate-cli.js'
import { runReconCommand } from './recon-cli.js'
import type { ObservedEdgeEvidence } from './pr-verdict.js'
import { runGuarded } from './scan-supervisor.js'
import { runGoAttach } from './installers/go-attach.js'
import { goAttachMessage } from './installers/go.js'
import { startPathEditLine, startPathNextSteps } from './installers/node-start-path.js'
import { goStartPathReport } from './installers/go-start-path.js'
import { runProjectCommand } from './project-cli.js'
import { assertLocalBinding, HostedBindingError, LEGACY_ROUTING_NOTICE, legacyRoutingEnabled, resolveProject, resolveProjectTarget, TargetResolutionError, UnknownProfileError } from './project-resolve.js'
import { ensureProjectIdentity, identityReportLine, ProjectIdentityError, readProjectIdentity } from './project-identity.js'
import { ensureReconSuiteStarter } from './sandbox/recon-suite.js'
import path from 'node:path'
import { detectPackageManager, installFollowUpLines, type PackageManagerCommand } from './installers/package-manager.js'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import {
  printBanner,
  readPackageVersion,
  commandPrefix,
  isNpxInvocation,
  neatCommand,
} from './banner.js'
import { unknownCommandLines } from './cli-suggest.js'
import { migrateNeatEnv } from './mcp-entry-env.js'
import { DEFAULT_PROJECT, getGraph, resetGraph } from './graph.js'
import { extractFromDirectory } from './extract.js'
import {
  formatExtractionBanner,
  formatSkippedBanner,
  formatPrecisionFloorBanner,
  isStrictExtractionEnabled,
} from './extract/errors.js'
import { discoverServices } from './extract/services.js'
import type { DiscoveredService } from './extract/shared.js'
import { computeDivergences } from './divergences.js'
import { readErrorEvents } from './ingest.js'
import { saveGraphToDisk } from './persist.js'
import { ensureNeatOutIgnored } from './gitignore.js'
import { machineInventory, reapOrphanedMcp, type MachineInventory } from './registry-index.js'
import { renderValueForwardSummary } from './summary.js'
import { startWatch, type WatchHandle } from './watch.js'
import { runDeploy, renderOtelEnvBlock } from './deploy/detect.js'
import { pathsForProject } from './projects.js'
import {
  addProject,
  discoverDaemons,
  findDaemonByProject,
  findProjectByPath,
  listMachineProjects,
  normalizeProjectPath,
  ProjectNameCollisionError,
  pruneRegistry,
  RegistryError,
  removeProject,
  removeDaemonRecord,
  setStatus,
  signalDaemonStop,
  type MachineProject,
} from './registry.js'
import {
  INSTALLERS,
  isEmptyPlan,
  pickInstaller,
  planWarnings,
  startPathReport,
  planService,
  applyReport,
  renderPatch,
  type InstallPlan,
  type PatchSection,
  runtimeServiceName,
} from './installers/index.js'
import { runOrchestrator } from './orchestrator.js'
import { runConnectorCommand } from './connector-cli.js'
import { runSecurityCommand } from './security-cli.js'
import { runConnectCommand } from './hosted-connect-cli.js'
import { runDoctorCommand } from './doctor-cli.js'
import { runUpCommand } from './up-cli.js'
import { runLoginCommand, runLogoutCommand } from './login-cli.js'
import { runWelcome, shouldShowWelcome } from './welcome.js'
import { runHooksCommand, applyHooks, applyShipGate } from './hooks-cli.js'
import { runReconHookCommand } from './recon-hook-cli.js'
import { runReconWorkerCommand } from './recon-worker.js'
import { runClaudeCommand, applyDirective, claudeMdPath } from './claude-cli.js'
import { runCodexCommand } from './codex-cli.js'
import { runEditorCommand, type EditorClientId } from './editors-cli.js'
import { runMonitor } from './monitor.js'
import { runDebugCommand, type DebugDaemonTarget } from './debug-cli.js'
import * as style from './style.js'
import { runSync } from './cli-verbs.js'
import { DivergenceTypeSchema, Provenance, type DivergenceType, type GateRunRecord, type GraphEdge } from '@neat.is/types'
import {
  createHttpClient,
  exitCodeForError,
  formatHuman,
  formatJson,
  HttpError,
  type HttpClient,
  resolveAuthToken,
  runAsk,
  runBlastRadius,
  runDependencies,
  runDiff,
  runDivergences,
  runIncidents,
  runObservedDependencies,
  runPolicies,
  runRootCause,
  runSearch,
  runStaleEdges,
  TransportError,
  type VerbResult,
} from './cli-client.js'
import { resolveProfile, getActiveProfile } from './profiles.js'
import { isLoopbackHost } from './auth.js'

export interface InitOptions {
  scanPath: string
  outPath: string
  // The project's registry name. Defaults to the basename of the scan path
  // when the user didn't pass `--project` (ADR-046 — project naming).
  project: string
  // Whether `project` was set explicitly via `--project`. The flag affects
  // which in-memory graph slot we use: explicit names get isolated slots
  // per ADR-026, the default basename keeps using DEFAULT_PROJECT for
  // back-compat with `neat watch`.
  projectExplicit: boolean
  apply: boolean
  dryRun: boolean
  noInstall: boolean
  // ADR-232 — plan source-edit injection instead of runtime attachment. Only
  // an explicit `--source-edit` sets it.
  sourceEdit?: boolean
  // #2642: the one service directory (absolute) to plan and apply for. The whole repo is still discovered and
  // extracted; the other services and their files are left as they are, and the summary names them.
  only?: string
  // ADR-073 §5 — when true, append the per-type node/edge breakdown after
  // the value-forward findings block. Default false.
  verbose: boolean
}

export interface InitResult {
  // Process exit code. 0 on success, 1 on collision / runtime failure,
  // 2 on misuse (handled before we get here, but documented for completeness).
  exitCode: number
  // Paths the run actually wrote to. Empty in `--dry-run` except for
  // `neat.patch`. Useful for tests asserting "init only wrote X".
  writtenFiles: string[]
}

// `isNpxInvocation` / `commandPrefix` moved to banner.ts so the orchestrator's
// summary can render the same prefix without a cli ↔ orchestrator import cycle.
// Re-exported below alongside the banner helpers.

export function usage(): void {
  const neat = commandPrefix()
  // Only an npx run needs telling how to prefix commands; a global or local
  // install already has `neat` on PATH (#1975).
  if (isNpxInvocation()) {
    console.log('Installed via npx? Prefix commands with `npx neat.is`, or install once: `npm i -g neat.is`.')
    console.log('')
  }
  console.log(`usage: ${neat} <command> [args] [--project <name>]`)
  console.log('')
  console.log(`Run \`${neat}\` with no command from inside your project to go zero-to-graph in one step.`)
  console.log(`On your first run in a terminal, \`${neat}\` opens a short menu — log in to a hosted`)
  console.log(`NEAT, or set up self-hosted here. Run \`${neat} welcome\` to open it again anytime.`)
  console.log(`The run stays in your terminal — query the graph over MCP or the CLI. For a visual`)
  console.log(`dashboard, log in to hosted NEAT.`)
  console.log('')
  console.log(style.heading('lifecycle commands:'))
  console.log('  welcome        Open the first-run menu: log in to a hosted NEAT, or set up')
  console.log('                 self-hosted (print an agent-setup prompt, then build the graph')
  console.log('                 for the current directory).')
  console.log('  init [path]    One-time install: discover, extract, register, plan SDK install (path defaults to .).')
  console.log('                 Snapshot lands in <path>/neat-out/graph.json by default')
  console.log('                 (or <path>/neat-out/<project>.json for non-default).')
  console.log('                 Flags:')
  console.log('                   --apply       run the SDK install patch in place')
  console.log('                   --dry-run     write only neat.patch; do not register or snapshot')
  console.log('                   --no-install  skip SDK install planning entirely')
  console.log('                   --source-edit inject the OTel init into entry points instead of')
  console.log('                                 attaching it at process start (ADR-232)')
  console.log('                   --only <dir>  plan and apply for that one service (relative to <path>);')
  console.log('                                 every other service is left as it is')
  console.log('  watch <path>   Start neat-core, watch <path>, re-extract on changes.')
  console.log('                 PORT (default 8080), OTEL_PORT (4318), HOST (0.0.0.0)')
  console.log('                 control listeners. NEAT_OTLP_GRPC=true also opens 4317.')
  console.log('  monitor        Stream live graph facts to stdout — one line per new')
  console.log('                 fact — as the daemon learns them: fresh divergences')
  console.log('                 (down to the drifting column), integrations that just')
  console.log('                 went stale, new observed runtime dependencies, and')
  console.log('                 freshly-tripped policy violations. Silent when nothing')
  console.log('                 is new; exits clean with no output when no daemon is')
  console.log('                 reachable.')
  console.log('                 Flags:')
  console.log('                   --project <name>   watch a registered project by name')
  console.log('                   --json             emit one JSON object per line')
  console.log('  debug          Pilot-testing switch: `debug on|off|status` records each graph')
  console.log('                 query and steered search to ~/.neat/debug/; `debug watch` shows')
  console.log('                 graph size, spans, query rates and blast-radius severity live;')
  console.log('                 `debug report` says how the agent used NEAT and where it fell short.')
  console.log('  list           The projects on this machine by binding, with orphans, stale rows and')
  console.log('                 MCP servers with no client (alias: ps). --reap stops those servers.')
  console.log('  ps             Alias of list.')
  console.log('  pause <name>   Stop a project\'s daemon until it is started again.')
  console.log('  resume <name>  Bring a paused project back; for a stopped daemon, re-run')
  console.log(`                 \`${neat} <path>\` to start it.`)
  console.log('  uninstall <name>')
  console.log('                 Stop a project\'s daemon and retire it. Does not touch')
  console.log('                 neat-out/, policy.json, or any user file.')
  console.log('  prune          Drop registry entries whose path is gone from disk.')
  console.log('                 Flags: --json   emit the removed list as JSON')
  console.log('  gate           One pass/fail verdict for a change: blast radius bounded, tests')
  console.log('                 green, no new divergence, no known vulnerability introduced.')
  console.log('                 A check that could not run fails. In-process, no daemon.')
  console.log('                 Flags: --base <ref> (default: the fork point with the default')
  console.log('                 branch), --head <ref> (default: the working tree), --tests')
  console.log('                 pass|fail, --max-files <N>, --max-services <N>, --json.')
  console.log('                 Exit 0 passed, 1 did not pass, 2 usage error.')
  console.log('  recon          Run Recon for this commit and exit with its verdict (--wait in CI)')
  console.log('  attach go      Attach OpenTelemetry Go automatic instrumentation (eBPF) to a')
  console.log('                 running Go service, with no source edit. Linux, needs root.')
  console.log('                 Flags: --exe <path> | --pid <n>, --service <dir>.')
  console.log('  security       Scan for known-vulnerability findings, or diff what a')
  console.log('                 change introduced — the engine in-process, no daemon, for CI.')
  console.log('                 Subcommands:')
  console.log('                   scan [path]                              findings + context')
  console.log('                   diff [path] --base <ref> [--head <ref>]  what a change did')
  console.log('                 Flags: --json (result as JSON), --service <name>. Results to')
  console.log('                 stdout, diagnostics to stderr; exit 0 even with findings.')
  console.log('  version        Print the installed @neat.is/core version and exit.')
  console.log('                 Aliases: --version, -v.')
  console.log('  skill          Install or print the Claude Code MCP drop-in.')
  console.log('                 Flags:')
  console.log('                   --print-config   print the JSON snippet to stdout')
  console.log('                   --apply          merge mcpServers.neat into ~/.claude.json, plus')
  console.log('                                    the directive, the search hook and the ship gate')
  console.log('                   --block-ship     with --apply, deny a push or merge until')
  console.log('                                    `neat gate` passes (default: a strong nudge)')
  console.log('  hooks          Wire NEAT into your agent so it queries the graph before')
  console.log('                 grepping. Installs a Claude Code search hook (nudge by default,')
  console.log('                 or a hard gate) and agent-agnostic graph-first guidance.')
  console.log('                 Flags:')
  console.log('                   --apply          install the hook + guidance')
  console.log('                   --gate           with --apply: DENY search until `neat ask`')
  console.log('                                    has run this session (default: nudge-only)')
  console.log('                   --print-hook     print the hook script')
  console.log('                   --print-guide    print the graph-first guidance')
  console.log('                   --print-settings print the settings.json block --apply adds')
  console.log('  claude         Write the query-first directive into ./CLAUDE.md as a `## neat`')
  console.log('                 section so an agent reaches for `neat ask` before Read/Grep/Bash.')
  console.log('                 Subcommands:')
  console.log('                   install     write (or refresh) the `## neat` section')
  console.log('                   uninstall   remove the `## neat` section')
  console.log('                   print       print the directive block to stdout')
  console.log('  codex          Install NEAT into the OpenAI Codex CLI: add [mcp_servers.neat]')
  console.log('                 to ~/.codex/config.toml and the graph-first block to ./AGENTS.md.')
  console.log('                 Plan by default; --apply to write.')
  console.log('                 Flags:')
  console.log('                   --apply          add the MCP server + AGENTS.md block')
  console.log('                   --print-config   print the config.toml table')
  console.log('                   --print-guide    print the AGENTS.md block')
  console.log('  cursor         Wire NEAT into Cursor: add the MCP server to ~/.cursor/mcp.json')
  console.log('                 and the graph-first guidance to ./.cursorrules. Plan by default.')
  console.log('                 Flags:')
  console.log('                   --apply   write the MCP config + rules file (default: plan)')
  console.log('  devin          Wire NEAT into Devin Desktop (Cascade): add the MCP server to')
  console.log('                 ~/.codeium/windsurf/mcp_config.json and the graph-first guidance')
  console.log('                 to ./.windsurfrules. Plan by default.')
  console.log('                 Flags:')
  console.log('                   --apply   write the MCP config + rules file (default: plan)')
  console.log('  gemini         Wire NEAT into the Gemini CLI: add the MCP server to')
  console.log('                 ~/.gemini/settings.json and the graph-first guidance to')
  console.log('                 ./GEMINI.md. Plan by default.')
  console.log('                 Flags:')
  console.log('                   --apply   write the MCP config + rules file (default: plan)')
  console.log('  qwen           Wire NEAT into Qwen Code: add the MCP server to')
  console.log('                 ~/.qwen/settings.json and the graph-first guidance to')
  console.log('                 ./QWEN.md. Plan by default.')
  console.log('                 Flags:')
  console.log('                   --apply   write the MCP config + rules file (default: plan)')
  console.log('  amazonq        Wire NEAT into the Amazon Q Developer CLI: add the MCP server to')
  console.log('                 ~/.aws/amazonq/mcp.json. Plan by default.')
  console.log('                 Flags:')
  console.log('                   --apply   write the MCP config (default: plan)')
  console.log('  roocode        Wire NEAT into Roo Code: add the MCP server to the project\'s')
  console.log('                 ./.roo/mcp.json. Plan by default.')
  console.log('                 Flags:')
  console.log('                   --apply   write the MCP config (default: plan)')
  console.log('  zed            Wire NEAT into Zed: add the MCP server under context_servers in')
  console.log('                 ~/.config/zed/settings.json (comments preserved) and the')
  console.log('                 graph-first guidance to ./.rules. Plan by default.')
  console.log('                 Flags:')
  console.log('                   --apply   write the MCP config + rules file (default: plan)')
  console.log('  opencode       Wire NEAT into OpenCode: add the MCP server under mcp in')
  console.log('                 ~/.config/opencode/opencode.json and the graph-first guidance')
  console.log('                 to ./AGENTS.md. Plan by default.')
  console.log('                 Flags:')
  console.log('                   --apply   write the MCP config + rules file (default: plan)')
  console.log('  crush          Wire NEAT into Crush: add the MCP server under mcp in')
  console.log('                 ~/.config/crush/crush.json and the graph-first guidance')
  console.log('                 to ./AGENTS.md. Plan by default.')
  console.log('                 Flags:')
  console.log('                   --apply   write the MCP config + rules file (default: plan)')
  console.log('  deploy         Detect the deploy substrate, generate NEAT_AUTH_TOKEN,')
  console.log('                 emit a docker-compose / systemd / docker run artifact, and')
  console.log('                 print the OTel env-vars block to paste into your platform.')
  console.log('  sync           Re-run discovery, extraction, and SDK apply against the')
  console.log('                 registered project, then notify the running daemon.')
  console.log('                 Flags:')
  console.log('                   --project <name>   target a registered project by name')
  console.log('                   --to <url>         push the snapshot to a remote daemon')
  console.log('                   --token <token>    bearer token for --to (or $NEAT_REMOTE_TOKEN)')
  console.log('                   --dry-run          run extraction in-memory; do not write')
  console.log('                   --no-instrument    skip the SDK install apply step')
  console.log('                   --source-edit      inject into entry points instead of attaching')
  console.log('                   --json             emit the delta summary as JSON')
  console.log('  connector      Configure OBSERVED connectors — pull (supabase, railway,')
  console.log('                 firebase, cloudflare, neon, cloud-run) and push (vercel,')
  console.log('                 via a trace Drain).')
  console.log('                 Subcommands:')
  console.log('                   add <provider>   add a connector; validates the credential')
  console.log('                                    against the provider first (--skip-validate to skip)')
  console.log('                                    flags: --project <name>, --credential/--token <$VAR|keychain:…>, --token-stdin,')
  console.log('                                    --id <id>, --<option> <value>, --plaintext, --skip-validate')
  console.log('                   list             list configured connectors (credentials redacted)')
  console.log('                   remove <id>      remove a connector by id')
  console.log('                   test <id>        re-check an existing connector\'s credential')
  console.log('                 Credentials default to an env-var reference ($VAR) resolved at')
  console.log('                 run time; the config file is written owner-only (0600).')
  console.log('  up             Start this project\'s daemon, or recover it if it died. Does')
  console.log('                 nothing when it is already running. Flags: --project, --json.')
  console.log('  doctor         Preflight this directory\'s setup — Node version, project,')
  console.log('                 and daemon reachability — and print a fix for anything down.')
  console.log('                 Flags: --json. Exits 0 when all pass, 1 when a check fails.')
  console.log('  login          Connect this machine to a hosted NEAT and make it the default')
  console.log('                 for the CLI and the MCP server. Paste the daemon endpoint +')
  console.log('                 token, or run interactively (the token is read without echo).')
  console.log('                 Flags: --endpoint <url>, --token <token> | --token-stdin, --name <name>, --json.')
  console.log('  logout         Clear the active hosted profile (back to your local daemon);')
  console.log('                 --name <name> removes that profile entirely.')
  console.log('')
  console.log(style.heading('query commands (mirror the MCP tools, ADR-050):'))
  console.log('  ask <question>                   Plain-language door: resolves the question to')
  console.log('                                   nodes and routes it to the right traversal, with')
  console.log('                                   a compact provenance-tagged answer. Reach here first.')
  console.log(`                                   example: ${neat} ask "why is checkout failing?"`)
  console.log('  root-cause <node-id>             Walk inbound edges to find what broke first.')
  console.log(`                                   example: ${neat} root-cause service:<name>`)
  console.log('  blast-radius <node-id>           BFS inbound — the dependents that break if this dies.')
  console.log(`                                   example: ${neat} blast-radius database:<engine>:<host>`)
  console.log('  dependencies <node-id>           Transitive outbound dependencies.')
  console.log('                                   Flags: --depth N (default 3, max 10)')
  console.log(`                                   example: ${neat} dependencies service:<name> --depth 2`)
  console.log('  observed-dependencies <node-id>  OBSERVED-only outbound edges (runtime traffic).')
  console.log(`                                   example: ${neat} observed-dependencies service:<name>`)
  console.log('  incidents [<node-id>]            Recent error events; per-node when an id is given.')
  console.log('                                   Flags: --limit N (default 20)')
  console.log(`                                   example: ${neat} incidents service:<name> --limit 5`)
  console.log('  search <query>                   Semantic (or substring) match on node names/ids.')
  console.log(`                                   example: ${neat} search "checkout"`)
  console.log('  diff --against <snapshot>        Compare the live graph to a saved snapshot.')
  console.log(`                                   example: ${neat} diff --against ./snapshots/baseline.json`)
  console.log('  stale-edges                      Recent OBSERVED → STALE transitions.')
  console.log('                                   Flags: --limit N, --edge-type CALLS|CONNECTS_TO|...')
  console.log(`                                   example: ${neat} stale-edges --edge-type CALLS`)
  console.log('  policies                         Current policy violations.')
  console.log('                                   Flags: --node <id>, --hypothetical-action <json>')
  console.log(`                                   example: ${neat} policies --node service:<name> --json`)
  console.log('  divergences                      Where code (EXTRACTED) and production (OBSERVED) disagree.')
  console.log('                                   Flags: --type <list>, --min-confidence <0..1>, --node <id>')
  console.log(`                                   example: ${neat} divergences --min-confidence 0.7`)
  console.log('')
  console.log('flags:')
  console.log('  --project <name>   Name the project this command targets. Default: the project the current directory belongs to.')
  console.log('  --json             Emit machine-readable JSON instead of human text. Query verbs only.')
  console.log('')
  console.log('exit codes:')
  console.log('  0  success')
  console.log('  1  server error (4xx/5xx body printed to stderr)')
  console.log('  2  misuse (missing args, bad flags) — handled before any network call')
  console.log('  3  environmental — daemon unreachable, or one of ports 8080 / 4318')
  console.log('     is held by another process when `neat <path>` tries to spawn the daemon')
  console.log('')
  console.log('environment:')
  console.log('  NEAT_API_URL    base URL for the core REST API (default http://localhost:8080)')
  console.log('                  alias: NEAT_CORE_URL (the name the MCP server reads)')
  console.log('  NEAT_PROJECT    project name when --project isn\'t passed')
}

/**
 * One verb's help: its block of the usage screen (`neat init --help`), under a
 * `usage:` line for it. Read from usage() itself, so per-verb help and the full
 * screen can never disagree. A verb with no block of its own gets the full screen
 * (#1975).
 */
export function usageFor(verb: string): void {
  const lines: string[] = []
  const print = console.log
  console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')) }
  try {
    usage()
  } finally {
    console.log = print
  }
  const block = verbBlock(lines, verb)
  if (!block) {
    for (const line of lines) console.log(line)
    return
  }
  console.log(`usage: ${commandPrefix()} ${block.join('\n').trimStart()}`)
}

// A verb's block in the usage screen: its own line (two-space indent, the verb,
// then its arguments) and every deeper-indented line after it, up to the next
// verb, heading or blank line. Null when the screen has no block for the verb.
export function verbBlock(lines: readonly string[], verb: string): string[] | null {
  const start = lines.findIndex((l) => l.startsWith(`  ${verb} `) || l === `  ${verb}`)
  if (start === -1) return null
  const block = [lines[start]!]
  for (const l of lines.slice(start + 1)) {
    if (!l.startsWith('   ')) break
    block.push(l)
  }
  return block
}

// Tiny argv parser — pulls `--project <name>`, the v0.2.5 init flags, and
// the v0.2.8 verb flags out of `rest`. Boolean / value flags are surfaced
// unconditionally; per-command validation lives in `main`.
interface ParsedArgs {
  project: string | null
  profile: string | null
  apply: boolean
  dryRun: boolean
  noInstall: boolean
  noInstrument: boolean
  sourceEdit: boolean
  yes: boolean
  verbose: boolean
  printConfig: boolean
  mcpOnly: boolean
  blockShip: boolean
  json: boolean
  depth: number | null
  limit: number | null
  edgeType: string | null
  node: string | null
  since: string | null
  against: string | null
  errorId: string | null
  hypotheticalAction: string | null
  type: string | null
  minConfidence: number | null
  // `neat sync` (ADR-074 §1) — remote daemon URL + bearer token.
  to: string | null
  token: string | null
  // `neat init --only <dir>` (#2642): plan and apply for that one service.
  only: string | null
  positional: string[]
}

// String-valued flags supported across the verb surface. Each entry maps the
// canonical `--flag` name (and its `--flag=` equivalent) to the parsed-args
// field that receives it. Centralising the table keeps misuse diagnostics
// (exit code 2) consistent across verbs.
const STRING_FLAGS = [
  ['--project', 'project'],
  ['--profile', 'profile'],
  ['--depth', 'depth'],
  ['--limit', 'limit'],
  ['--edge-type', 'edgeType'],
  ['--node', 'node'],
  ['--since', 'since'],
  ['--against', 'against'],
  ['--error-id', 'errorId'],
  ['--hypothetical-action', 'hypotheticalAction'],
  ['--type', 'type'],
  ['--min-confidence', 'minConfidence'],
  ['--to', 'to'],
  ['--token', 'token'],
  ['--only', 'only'],
] as const

function parseArgs(rest: string[]): ParsedArgs {
  const positional: string[] = []
  const out: ParsedArgs = {
    project: null,
    profile: null,
    apply: false,
    dryRun: false,
    noInstall: false,
    noInstrument: false,
    sourceEdit: false,
    only: null,
    yes: false,
    verbose: false,
    printConfig: false,
    mcpOnly: false,
    blockShip: false,
    json: false,
    depth: null,
    limit: null,
    edgeType: null,
    node: null,
    since: null,
    against: null,
    errorId: null,
    hypotheticalAction: null,
    type: null,
    minConfidence: null,
    to: null,
    token: null,
    positional: [],
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string

    // Boolean flags first.
    if (arg === '--apply') { out.apply = true; continue }
    if (arg === '--dry-run') { out.dryRun = true; continue }
    if (arg === '--no-install') { out.noInstall = true; continue }
    if (arg === '--no-instrument') { out.noInstrument = true; continue }
    if (arg === '--source-edit') { out.sourceEdit = true; continue }
    if (arg === '--yes' || arg === '-y') { out.yes = true; continue }
    if (arg === '--verbose') { out.verbose = true; continue }
    if (arg === '--print-config') { out.printConfig = true; continue }
    if (arg === '--mcp-only') { out.mcpOnly = true; continue }
    if (arg === '--block-ship') { out.blockShip = true; continue }
    if (arg === '--json') { out.json = true; continue }

    // String/number flags via the shared table.
    let matched = false
    for (const [flag, field] of STRING_FLAGS) {
      if (arg === flag) {
        const next = rest[i + 1]
        if (next === undefined) {
          console.error(`neat: ${flag} requires a value`)
          process.exit(2)
        }
        assignFlag(out, field, next)
        i++
        matched = true
        break
      }
      if (arg.startsWith(`${flag}=`)) {
        assignFlag(out, field, arg.slice(flag.length + 1))
        matched = true
        break
      }
    }
    if (matched) continue
    positional.push(arg)
  }
  out.positional = positional
  return out
}

export { parseArgs }

// Number flags get parsed at assignment time so misuse (`--depth foo`)
// surfaces with exit code 2 before any network call.
function assignFlag(out: ParsedArgs, field: (typeof STRING_FLAGS)[number][1], value: string): void {
  if (field === 'depth' || field === 'limit') {
    const n = Number(value)
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      console.error(`neat: --${field === 'depth' ? 'depth' : 'limit'} must be a positive integer`)
      process.exit(2)
    }
    out[field] = n
    return
  }
  if (field === 'minConfidence') {
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      console.error('neat: --min-confidence must be a number in [0, 1]')
      process.exit(2)
    }
    out.minConfidence = n
    return
  }
  // String fields.
  ;(out as unknown as Record<string, unknown>)[field] = value
}

// Per-type node/edge counts + compat formatting moved into summary.ts as
// part of the value-forward findings block (issue #305 / ADR-073 §5).

// `readPackageVersion` + `printBanner` (and now `commandPrefix` /
// `isNpxInvocation`) live in banner.ts so the orchestrator can print the same
// artwork and command examples without pulling in the whole CLI dispatch (and
// without a cli ↔ orchestrator import cycle). Re-exported here so existing
// importers of `cli.js` (e.g. the banner test, MCP) keep resolving them.
export { printBanner, readPackageVersion, commandPrefix, isNpxInvocation }

function printVersion(): void {
  process.stdout.write(`${readPackageVersion()}\n`)
}

// Color a daemon/registry state by what it means — running reads live (green),
// paused waits (amber), stopped/registered recede (dim), broken alarms (red).
function styleState(state: string): string {
  switch (state) {
    case 'running':
    case 'active':
      return style.ok(state)
    case 'paused':
      return style.warn(state)
    case 'broken':
      return style.error(state)
    case 'stopped':
    case 'registered':
      return style.dim(state)
    default:
      return state
  }
}

// `neat list`, rendered (#1513). One table per binding, each row's daemon state
// and ports from discovery when a daemon is recorded for its path, then the
// findings: orphans, stale rows, shared names, orphaned MCP servers.
function renderMachineInventory(
  inv: MachineInventory,
  daemons: MachineProject[],
  reaped: number[],
  reap: boolean,
): string[] {
  const out: string[] = []
  if (inv.local.length === 0 && inv.hosted.length === 0) {
    out.push('no daemons running and no projects registered. run `neat init <path>` to register one.')
  }
  const byPath = new Map(daemons.map((d) => [d.projectPath, d]))
  const header = ['project', 'id', 'state', 'ports', 'path'].map((h) => style.dim(h))
  const cells = (r: MachineInventory['local'][number]): string[] => {
    // Only a discovery record says anything about a daemon; a legacy registry
    // row folded into discovery doesn't.
    const found = byPath.get(r.path)
    const d = found?.ports ? found : undefined
    const id = r.projectId ?? style.dim('(no .neat/project.json)')
    const state = d ? styleState(d.state) : styleState(r.status === 'broken' ? 'broken' : 'registered')
    const ports = d?.ports ? style.dim(`rest=${d.ports.rest} otlp=${d.ports.otlp}`) : ''
    const where = d?.pid !== undefined ? `${r.path}  ${style.dim(`pid=${d.pid}`)}` : r.path
    return [r.name, id, state, ports, where]
  }
  if (inv.local.length > 0) {
    out.push(style.heading('local'))
    for (const line of style.table([header, ...inv.local.map(cells)])) out.push(line)
  }
  if (inv.hosted.length > 0) {
    out.push(style.heading('hosted'))
    const hostedHeader = ['project', 'id', 'org', 'path'].map((h) => style.dim(h))
    for (const line of style.table([hostedHeader, ...inv.hosted.map((r) => [r.name, r.projectId ?? '', r.org ?? '', r.path])])) {
      out.push(line)
    }
  }
  for (const p of inv.orphans) {
    out.push(`orphan: ${p} has a neat-out/ but no .neat/project.json. run \`neat init\` there to give it an identity.`)
  }
  for (const r of inv.stale) {
    out.push(
      `stale: ${r.name} at ${r.path} — ${r.status === 'broken' ? 'the path is gone' : `its daemon (pid ${r.daemon?.pid}) is not running`}.`,
    )
  }
  for (const d of inv.duplicates) {
    out.push(`name in use ${d.rows.length} times: ${d.name} — ${d.rows.map((r) => `${r.projectId ?? 'no id'} at ${r.path}`).join('; ')}`)
  }
  if (inv.orphanedMcp.length > 0) {
    if (reap) {
      out.push(`stopped ${reaped.length} orphaned MCP server${reaped.length === 1 ? '' : 's'} (pid ${reaped.join(', ')}).`)
    } else {
      out.push(
        `${inv.orphanedMcp.length} MCP server${inv.orphanedMcp.length === 1 ? '' : 's'} with no client (pid ${inv.orphanedMcp
          .map((p) => p.pid)
          .join(', ')}). \`neat list --reap\` stops them.`,
      )
    }
  }
  return out
}

function printDiscoveryReport(opts: InitOptions, services: DiscoveredService[]): void {
  const languages = [...new Set(services.map((s) => s.node.language))].sort()
  const mode = opts.dryRun ? 'dry-run' : opts.apply ? 'apply' : 'patch-only'
  printBanner()
  console.log(style.heading('neat init · discovery'))
  console.log(`scan path: ${opts.scanPath}`)
  console.log(`project:   ${opts.project}`)
  console.log(`mode:      ${mode}`)
  console.log(`services:  ${services.length}`)
  for (const s of services) {
    const where = s.node.repoPath && s.node.repoPath.length > 0 ? s.node.repoPath : '.'
    console.log(`  - ${s.node.name} (${s.node.language}) — ${where}`)
  }
  console.log(`languages: ${languages.length > 0 ? languages.join(', ') : '(none)'}`)
  if (opts.noInstall) {
    console.log('install:   skipped (--no-install): no manifest, start-path or service-name edit is planned or applied')
  } else if (opts.dryRun) {
    console.log('install:   patch will be written to neat.patch; nothing else.')
  } else if (opts.apply) {
    console.log('install:   patch will be applied in place; the summary names any install command left to run.')
  } else {
    console.log('install:   patch will be written to neat.patch for review.')
  }
  console.log('')
}

async function buildPatchSections(
  services: DiscoveredService[],
  project: string,
  sourceEdit?: boolean,
  repoRoot?: string,
  // Every discovered service, when `services` is only the ones to plan (--only, #2642).
  allServices: DiscoveredService[] = services,
): Promise<PatchSection[]> {
  const sections: PatchSection[] = []
  // ADR-322: every service's extracted name, for a start that reaches another
  // service's code (an Nx project).
  const serviceNames = Object.fromEntries(allServices.map((s) => [s.dir, runtimeServiceName(s)]))
  for (const svc of services) {
    const installer = await pickInstaller(svc.dir)
    if (!installer) continue
    // v0.4.1 / refs #339 — pass the registered project name so the per-
    // package `.env.neat` carries `OTEL_SERVICE_NAME=<project>`. The daemon
    // routes spans by registered project name; matching keys end-to-end
    // is what keeps OBSERVED edges landing.
    // Node names the service by its id name (runtimeServiceName); Python takes
    // the same name and its repo-relative directory (planService).
    const plan: InstallPlan = await installer.plan(svc.dir, {
      project,
      sourceEdit,
      serviceName: runtimeServiceName(svc),
      serviceNames,
      repoRoot,
      service: planService(svc),
    })
    // Lib-only + runtime-kind-skipped packages keep a section so the dry-run
    // patch documents the skip and the apply summary counts them (ADR-069 §2,
    // v0.4.4 / #370). Empty plans without either flag are already-instrumented
    // end-to-end and drop out.
    if (isEmptyPlan(plan) && !plan.libOnly && plan.runtimeKind === undefined && plan.attach === undefined) continue
    sections.push({ installer: installer.name, plan })
  }
  return sections
}

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const written: string[] = []

  // ── Step 1: validate path ────────────────────────────────────────────
  const stat = await fs.stat(opts.scanPath).catch(() => null)
  if (!stat || !stat.isDirectory()) {
    console.error(`neat init: ${opts.scanPath} is not a directory`)
    return { exitCode: 2, writtenFiles: written }
  }

  // ── Step 2: discovery (ADR-046 #2 — before any mutation) ─────────────
  const services = await discoverServices(opts.scanPath)
  printDiscoveryReport(opts, services)

  // ── Step 3: plan SDK install (pure data, no fs writes) ───────────────
  // #2642: `--only <dir>` plans one service; every service is still discovered, extracted and named.
  let planned = services
  if (opts.only !== undefined) {
    const only = path.resolve(opts.only)
    const match = services.filter((s) => path.resolve(s.dir) === only)
    if (match.length === 0) {
      const dirs = services.map((s) => path.relative(opts.scanPath, s.dir) || '.').sort()
      console.error(`neat init: --only ${path.relative(opts.scanPath, only) || '.'} is not a service NEAT found. The services are: ${dirs.join(', ') || '(none)'}`)
      return { exitCode: 2, writtenFiles: written }
    }
    planned = match
    const skipped = services.filter((s) => path.resolve(s.dir) !== only).map((s) => path.relative(opts.scanPath, s.dir) || '.').sort()
    console.log(`only:      ${path.relative(opts.scanPath, only) || '.'}; left as they are: ${skipped.join(', ') || '(no other service)'}`)
  }
  const sections = opts.noInstall ? [] : await buildPatchSections(planned, opts.project, opts.sourceEdit, opts.scanPath, services)
  // What a plan can't fix itself (an older .env.neat it won't overwrite,
  // #1964), printed before anything is written so it isn't lost under the summary.
  for (const w of planWarnings(sections.map((s) => s.plan))) console.warn(style.warn(w))
  const patch = renderPatch(sections)
  const patchPath = path.join(opts.scanPath, 'neat.patch')

  // ── Step 4: dry-run shortcut — only neat.patch is allowed to land ────
  if (opts.dryRun) {
    await fs.writeFile(patchPath, patch, 'utf8')
    written.push(patchPath)
    console.log(`dry-run: patch written to ${patchPath}`)
    // ADR-073 §6 — list the planned `.gitignore` write alongside the other
    // planned writes. No file mutation in dry-run; only the announcement.
    const gitignorePath = path.join(opts.scanPath, '.gitignore')
    const gitignoreExists = await fs.stat(gitignorePath).then(() => true).catch(() => false)
    const verb = gitignoreExists ? 'append' : 'create'
    console.log(`dry-run: would ${verb} ${gitignorePath} (add neat-out/)`)
    const existing = await readProjectIdentity(opts.scanPath).catch(() => undefined)
    console.log(
      existing
        ? `dry-run: would keep project identity ${existing.name} (${existing.projectId})`
        : `dry-run: would create ${path.join(opts.scanPath, '.neat', 'project.json')} and .neat/binding.json (local)`,
    )
    const reconFile = path.join(opts.scanPath, '.neat', 'recon.yml')
    // A repository that keeps neat.json gets no starter (ADR-333), so the dry run doesn't announce one.
    const keepsSettingsFile = await fs.stat(path.join(opts.scanPath, 'neat.json')).then(() => true).catch(() => false)
    if (!keepsSettingsFile && !(await fs.stat(reconFile).then(() => true).catch(() => false))) {
      console.log(`dry-run: would create ${reconFile} (Recon's defaults, every key commented) at a repository root`)
    }
    console.log('rerun without --dry-run to register and snapshot.')
    return { exitCode: 0, writtenFiles: written }
  }

  // ── Step 5a: the Recon suite file (recon-suite.md section 10) ────────
  // .neat/recon.yml, committed, pre-configured: the default preset written out with every key
  // commented, so Recon runs exactly as without it and the file is there to edit. Never
  // overwritten. Written before extraction, so a second init reads the same tree (ADR-046 #6).
  // A write failure never fails init: Recon runs the preset without the file.
  try {
    const starter = await ensureReconSuiteStarter(opts.scanPath)
    if (starter) {
      written.push(starter)
      console.log(`recon: wrote ${path.relative(opts.scanPath, starter)} (Recon's defaults, ready to edit; commit it)`)
    }
  } catch (err) {
    console.error(`neat init: could not write .neat/recon.yml (${(err as Error).message}); Recon runs its defaults without it.`)
  }

  // ── Step 5: extraction + snapshot ────────────────────────────────────
  // Use DEFAULT_PROJECT for the in-memory graph slot when --project wasn't
  // explicitly passed; named projects get isolated slots per ADR-026.
  const graphKey = opts.projectExplicit ? opts.project : DEFAULT_PROJECT
  resetGraph(graphKey)
  const graph = getGraph(graphKey)
  // ADR-065 — per-file extraction failures land alongside the snapshot in
  // <projectDir>/neat-out/errors.ndjson. Same file as OTel error events
  // (ADR-033) with a `source: 'extract'` discriminator.
  const projectPaths = pathsForProject(
    graphKey,
    path.join(opts.scanPath, 'neat-out'),
  )
  const errorsPath = path.join(path.dirname(opts.outPath), path.basename(projectPaths.errorsPath))
  const result = await extractFromDirectory(graph, opts.scanPath, { errorsPath })
  await saveGraphToDisk(graph, opts.outPath)
  written.push(opts.outPath)

  // ADR-073 §6 — ensure `neat-out/` is git-ignored. Snapshot just landed on
  // disk; an un-ignored neat-out/ would leak into git history on the next
  // commit. Idempotent: the helper no-ops when the line is already present.
  const gitignoreResult = await ensureNeatOutIgnored(opts.scanPath)
  if (gitignoreResult.action !== 'unchanged') {
    written.push(gitignoreResult.file)
  }

  // ── Step 5b: the project's identity (ADR-273) ───────────────────────
  // .neat/project.json (committed, minted once) and a local .neat/binding.json.
  // A malformed identity file is reported, never overwritten.
  let binding: { binding: 'local' | 'hosted'; org?: string } | undefined
  try {
    const id = await ensureProjectIdentity(opts.scanPath, { name: opts.project, rename: opts.projectExplicit })
    for (const f of id.writtenFiles) written.push(f)
    binding = { binding: id.binding.binding, ...(id.binding.org ? { org: id.binding.org } : {}) }
    console.log(identityReportLine(id))
  } catch (err) {
    if (!(err instanceof ProjectIdentityError)) throw err
    console.error(`neat init: ${err.message}`)
    console.error('neat init: fix or remove that file, then re-run; NEAT will not overwrite a project identity it cannot read.')
    return { exitCode: 1, writtenFiles: written }
  }

  // ── Step 6: register in the machine-level registry ───────────────────
  // Idempotent re-init of the same path under the same name refreshes the
  // entry; collision against a different path exits non-zero (ADR-046 #7).
  const languages = [...new Set(services.map((s) => s.node.language))].sort()
  try {
    await addProject({
      name: opts.project,
      path: opts.scanPath,
      languages,
      status: 'active',
    })
  } catch (err) {
    if (err instanceof ProjectNameCollisionError) {
      console.error(`neat init: ${err.message}`)
      console.error('pass --project <other-name> to register under a different name.')
      return { exitCode: 1, writtenFiles: written }
    }
    throw err
  }

  // Registering leaves every other project as it was, the same as the bare
  // run (ADR-231) — `neat init` and `neat <path>` agree on that.

  // ── Step 7: write or apply patch ─────────────────────────────────────
  // #2420: a service whose apply failed makes init exit 1, after the summary.
  let applyFailed = 0
  if (!opts.noInstall) {
    if (opts.apply) {
      let instrumented = 0
      let alreadyInstrumented = 0
      let libOnly = 0
      let browserBundle = 0
      let reactNative = 0
      let goAttach = 0
      let startUnplaced = 0
      // #2373: one install command per install root that got a package.json edit.
      const installRoots = new Map<string, PackageManagerCommand>()
      const goAttachPrinted = new Set<string>()
      // Install commands left for the operator, per service (ADR-186, ADR-322).
      const followUps: Array<{ dir: string; command: string }> = []
      // Python services instrumented through neat-otel, for the endpoint note (sdk-install.md, "neat-otel's version").
      const pythonAttached: Array<{ dir: string; name: string }> = []
      let failed = 0
      for (const section of sections) {
        const installer = INSTALLERS.find((i) => i.name === section.installer)
        if (!installer) continue
        const outcome = await installer.apply(section.plan)
        // ADR-322: each start-path edit, and each start left alone with why.
        for (const line of startPathReport(section.plan)) console.log(line)
        for (const line of applyReport(outcome)) console.log(line)
        // Go's start path (otelc) reports its own edits; only for a Go plan.
        if (section.plan.language === 'go') {
          for (const line of goStartPathReport(section.plan.entrypointEdits, outcome.writtenFiles)) console.log(line)
        }
        if (outcome.followUpInstall) followUps.push({ dir: section.plan.serviceDir, command: outcome.followUpInstall })
        if (section.plan.language === 'python' && !opts.sourceEdit && (outcome.outcome === 'instrumented' || outcome.outcome === 'already-instrumented')) {
          const svc = services.find((x) => x.dir === section.plan.serviceDir)
          pythonAttached.push({ dir: section.plan.serviceDir, name: section.plan.serviceNameEntry?.name ?? (svc ? runtimeServiceName(svc) : path.basename(section.plan.serviceDir)) })
        }
        if (outcome.outcome === 'failed') {
          failed++
          console.error(`neat init: ${section.plan.serviceDir}: ${outcome.reason ?? 'apply failed'}`)
        }
        if (outcome.outcome === 'instrumented') {
          instrumented++
          for (const f of outcome.writtenFiles) written.push(f)
          if (section.plan.dependencyEdits.some((d) => path.basename(d.file) === 'package.json')) {
            const cmd = await detectPackageManager(section.plan.serviceDir)
            const key = `${cmd.pm}:${cmd.cwd}`
            if (!installRoots.has(key)) installRoots.set(key, cmd)
          }
          for (const e of section.plan.startPath?.edits ?? []) console.log(startPathEditLine(e))
        } else if (outcome.outcome === 'already-instrumented') {
          alreadyInstrumented++
        } else if (outcome.outcome === 'lib-only') {
          libOnly++
          // An app init found nothing to attach to is never skipped in silence (#2711).
          const note = await skippedAppNote(section.plan.serviceDir)
          if (note) console.warn(note)
        } else if (outcome.outcome === 'start-unplaced') {
          startUnplaced++
        } else if (outcome.outcome === 'browser-bundle') {
          browserBundle++
          console.log(`skipping ${section.plan.serviceDir}: browser bundle; browser-OTel support lands in a future release.`)
        } else if (outcome.outcome === 'react-native') {
          reactNative++
          console.log(`skipping ${section.plan.serviceDir}: React Native target; browser-OTel support lands in a future release.`)
        } else if (outcome.outcome === 'go-attach') {
          // ADR-290: a Go module attached by eBPF. Only .env.neat was written.
          goAttach++
          for (const f of outcome.writtenFiles) written.push(f)
          if (!goAttachPrinted.has(section.plan.serviceDir)) {
            goAttachPrinted.add(section.plan.serviceDir)
            console.log(goAttachMessage(section.plan.serviceDir, section.plan.attachDirs ?? [section.plan.serviceDir]))
          }
        }
      }
      if (sections.length > 0) {
        console.log('')
        const parts = [
          `instrumented ${instrumented}`,
          `already-instrumented ${alreadyInstrumented}`,
          `lib-only ${libOnly}`,
        ]
        if (browserBundle > 0) parts.push(`browser-bundle ${browserBundle}`)
        if (reactNative > 0) parts.push(`react-native ${reactNative}`)
        if (goAttach > 0) parts.push(`go-attach ${goAttach}`)
        if (startUnplaced > 0) parts.push(`start-unplaced ${startUnplaced}`)
        if (failed > 0) parts.push(`failed ${failed}`)
        console.log(`apply: ${parts.join(', ')}`)
        applyFailed = failed
        for (const f of followUps) console.log(`neat: dependencies staged in ${f.dir}; run \`${f.command}\` to install them.`)
        // #2373: `neat init --apply` runs no install, so name the repo's own
        // command per install root, and say the lockfile is stale until it runs.
        for (const cmd of installRoots.values()) {
          for (const line of installFollowUpLines(cmd)) console.log(line)
        }
        // ADR-322: which starts now carry the preload, and which are unplaced.
        const startPaths = sections.flatMap((sec) =>
          sec.plan.startPath
            ? [
                {
                  serviceDir: sec.plan.serviceDir,
                  ...sec.plan.startPath,
                  ...(sec.plan.startUnplaced ? { notAttached: sec.plan.startUnplaced.packages } : {}),
                },
              ]
            : [],
        )
        if (startPaths.length > 0) {
          console.log('next: start your app with NEAT attached.')
          for (const line of startPathNextSteps(startPaths)) console.log(line)
        }
        const daemon = await readDaemonRecord(opts.scanPath)
        await printPythonEndpointNotes(pythonAttached, { project: opts.project, ...(daemon ? { otlpPort: daemon.ports.otlp } : {}) })
      }
    } else {
      await fs.writeFile(patchPath, patch, 'utf8')
      written.push(patchPath)
    }
  }

  // ── Step 8: summary + incompatibilities ──────────────────────────────
  // ADR-073 §5 / issue #305 — findings-first: compat violations, top
  // divergences, services without OBSERVED coverage, then the OTel env-vars
  // block. Per-type counts ride behind `--verbose`.
  console.log('')
  console.log(`snapshot: ${opts.outPath}`)
  console.log(`added: ${result.nodesAdded} nodes, ${result.edgesAdded} edges`)
  console.log('')
  // Fold in any recorded incidents from a prior daemon run in this neat-out so
  // symbol/field-grain divergence (ADR-215) shows in the init summary too; the
  // read is best-effort and empty for a fresh extract.
  const summaryIncidents = await readErrorEvents(errorsPath)
  const divergenceResult = computeDivergences(graph, { incidents: summaryIncidents })
  console.log(
    renderValueForwardSummary({
      graph,
      divergences: divergenceResult.divergences,
      verbose: opts.verbose,
      ...(binding ? { binding } : {}),
      notAttached: opts.apply ? sections.filter((s) => s.plan.startUnplaced).map((s) => s.plan.serviceDir) : [],
    }),
  )
  // ADR-065 — loud failure mode banner. Unconditional; 0 is a positive
  // signal. When errors > 0, also surface the sidecar path so the operator
  // can read per-file detail.
  console.log(formatExtractionBanner(result.extractionErrors))
  if (result.extractionErrors > 0) {
    console.log(`errors:   ${errorsPath}`)
  }
  // #1258 — minified files are read and deliberately not parsed. Silent on
  // zero: a repo with no machine output has nothing to say about it.
  const skippedBanner = formatSkippedBanner(result.skippedFiles)
  if (skippedBanner) console.log(skippedBanner)
  // ADR-066 — precision-floor drop banner. Always emitted; 0 is observable
  // as a positive signal that no cross-service heuristic edges grew the
  // graph this pass.
  console.log(formatPrecisionFloorBanner(result.extractedDropped))

  // ADR-065 — NEAT_STRICT_EXTRACTION=1 makes any per-file failure exit
  // non-zero. Default is forgiving (banner only). Exit code 4 keeps
  // misuse (2) and daemon-down (3) distinguishable per the CLI contract.
  if (result.extractionErrors > 0 && isStrictExtractionEnabled()) {
    return { exitCode: 4, writtenFiles: written }
  }
  if (applyFailed > 0) {
    console.error(`neat init: the apply failed for ${applyFailed} service${applyFailed === 1 ? '' : 's'} (named above); exiting 1.`)
    return { exitCode: 1, writtenFiles: written }
  }

  return { exitCode: 0, writtenFiles: written }
}

// ── Claude Code skill (ADR-049 / v0.2.5 step 6) ────────────────────────
//
// The skill is a one-shot MCP-config drop-in. Source of truth for the
// snippet lives here (the @neat.is/claude-skill package's
// claude_code_config.json holds an identical copy for documentation; a
// contract test keeps the two byte-aligned).
//
// The shipped snippet pins no daemon address. The MCP server resolves its own
// daemon (ADR-241/259); a fixed `localhost:8080` here sent every non-default
// daemon's agent nowhere (#1401).
export const CLAUDE_SKILL_CONFIG = {
  mcpServers: {
    neat: {
      type: 'stdio' as const,
      command: 'npx',
      args: ['-y', '@neat.is/mcp'],
    },
  },
}

// The env block an installer writes into mcpServers.neat (ADR-321, superseding
// ADR-259's installer half): no daemon address. The MCP server resolves the project
// it serves from the session's project directory, so one user-level entry serves
// every repo; a pinned NEAT_CORE_URL sent them all to one project's daemon (#2278).
// A bearer this shell carries still rides along, as before (a local daemon records
// none, so none is invented).
export function resolvedMcpEnv(): Record<string, string> {
  const token = resolveAuthToken()
  return token ? { NEAT_AUTH_TOKEN: token } : {}
}

// Merge mcpServers.neat into Claude Code's user config, leaving every other server
// the user wired up untouched. The entry's existing env is migrated (ADR-321): a
// NEAT_CORE_URL an earlier NEAT wrote is removed, one the user set is kept. Shared by
// `neat skill --apply` and `neat claude install`.
export async function writeClaudeMcpEntry(): Promise<{ target: string; env: Record<string, string>; removed?: string; kept?: string }> {
  const target = claudeConfigPath()
  let existing: Record<string, unknown> = {}
  try {
    existing = JSON.parse(await fs.readFile(target, 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`failed to read ${target} — ${(err as Error).message}`)
    }
  }
  const mcp = (existing as { mcpServers?: Record<string, unknown> }).mcpServers ?? {}
  const prior = mcp.neat as { env?: Record<string, unknown> } | undefined
  const migrated = migrateNeatEnv(prior?.env)
  const env = { ...migrated.env, ...resolvedMcpEnv() }
  const entry = { ...CLAUDE_SKILL_CONFIG.mcpServers.neat, env }
  const merged = { ...existing, mcpServers: { ...mcp, neat: entry } }
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, JSON.stringify(merged, null, 2) + '\n', 'utf8')
  return { target, env, ...(migrated.removed ? { removed: migrated.removed } : {}), ...(migrated.kept ? { kept: migrated.kept } : {}) }
}

// What the MCP entry will serve, in one line, never the token itself.
export function describeMcpEnv(written: { env: Record<string, string>; removed?: string; kept?: string }): string {
  if (written.kept) {
    return `kept the NEAT_CORE_URL you set (${written.kept}), so the MCP server talks to that daemon from every project; remove it to have each project's agent read its own graph.`
  }
  const removed = written.removed ? ` It no longer pins ${written.removed}, which sent every project to one daemon.` : ''
  return `the MCP server serves the project each agent session starts in.${removed}`
}

function claudeConfigPath(): string {
  // ~/.claude.json is Claude Code's user-level MCP config. Tests override
  // via NEAT_CLAUDE_CONFIG so they don't touch the real file.
  const override = process.env.NEAT_CLAUDE_CONFIG
  if (override && override.length > 0) return path.resolve(override)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  return path.join(home, '.claude.json')
}

export interface SkillOptions {
  apply: boolean
  printConfig: boolean
  mcpOnly: boolean
  // With --apply: the ship gate denies a push or merge that hasn't passed `neat gate`,
  // instead of the default (forceful) nudge.
  blockShip?: boolean
}

export async function runSkill(opts: SkillOptions): Promise<{ exitCode: number }> {
  const snippet = JSON.stringify(CLAUDE_SKILL_CONFIG, null, 2) + '\n'

  if (opts.printConfig) {
    process.stdout.write(snippet)
    return { exitCode: 0 }
  }

  if (opts.apply) {
    // 1. The MCP server (both modes).
    let written: Awaited<ReturnType<typeof writeClaudeMcpEntry>>
    try {
      written = await writeClaudeMcpEntry()
    } catch (err) {
      console.error(`neat skill: ${(err as Error).message}`)
      return { exitCode: 1 }
    }
    console.log(`neat skill: wrote mcpServers.neat to ${written.target}; ${describeMcpEnv(written)}`)

    if (opts.mcpOnly) {
      console.log('(--mcp-only) left the graph-first directive, the search-nudge hook and the ship gate alone.')
      console.log('restart Claude Code to pick up the new MCP server.')
      return { exitCode: 0 }
    }

    // 2 + 3. The graph-first directive and the PreToolUse nudge hook, so the push
    // to the graph does not depend on a second command. Both idempotent, both
    // merge into existing files and never overwrite the user's own content.
    try {
      const directive = await applyDirective()
      console.log(
        `neat skill: ${directive.action} the \`## neat\` directive in ${directive.file}` +
          `${directive.found ? '' : ' (new section; your other content left intact)'}`,
      )
      const hook = await applyHooks()
      console.log(
        `neat skill: ${hook.alreadyPresent ? 'refreshed' : 'added'} the PreToolUse search-nudge hook (a nudge, not a gate)`,
      )
      console.log(`  hook script: ${hook.scriptPath}`)
      console.log(`  settings:    ${hook.settingsFile} (merged; your other hooks left intact)`)
      console.log(`  guidance:    ${hook.guidePath}`)
      const ship = await applyShipGate({ block: opts.blockShip })
      console.log(
        `neat skill: ${ship.alreadyPresent ? 'refreshed' : 'added'} the ship-gate hook, which runs \`neat gate\` before a git push or gh pr merge ` +
          (ship.block ? '(blocking: a push or merge that has not passed is denied)' : '(a strong nudge: it tells the agent not to ship until the gate passes)'),
      )
      console.log(`  hook script: ${ship.scriptPath}`)
    } catch (err) {
      console.error(
        `neat skill: wrote the MCP server, but the directive/hook step failed: ${(err as Error).message}`,
      )
      console.error('Re-run `neat skill --apply`, or install those by hand with `neat claude install` and `neat hooks --apply`.')
      return { exitCode: 1 }
    }
    console.log('')
    console.log('restart Claude Code to pick up the MCP server, the directive and the hook.')
    console.log('The hook nudges the agent to query NEAT before grepping; it never blocks. For a')
    console.log('hard gate run `neat hooks --apply --gate`; for the MCP server alone, --mcp-only.')
    if (!opts.blockShip) {
      console.log('The ship gate nudges; to deny a push or merge until `neat gate` passes, re-run with --block-ship.')
    }
    return { exitCode: 0 }
  }

  // No --apply: print the plan, change nothing.
  console.log('neat skill: wire NEAT into Claude Code (MCP server, graph-first directive, search-nudge hook)')
  console.log('')
  console.log('--apply writes all four, idempotently, without overwriting your own content:')
  console.log(`  1. mcpServers.neat in ${claudeConfigPath()} (the MCP server)`)
  console.log(`  2. a \`## neat\` section in ${claudeMdPath()} (the graph-first directive)`)
  console.log('  3. the PreToolUse search-nudge hook in ~/.claude/settings.json, with its script')
  console.log('     and guidance under ~/.neat/ (merged, leaving your other hooks intact)')
  console.log('  4. the PreToolUse ship-gate hook, which runs `neat gate` before a git push or')
  console.log('     gh pr merge and tells the agent not to ship until it passes')
  console.log('')
  console.log('  --apply          write all four (restart Claude Code afterward)')
  console.log('  --mcp-only       with --apply, write only the MCP server')
  console.log('  --block-ship     with --apply, deny a push or merge until `neat gate` passes')
  console.log('  --print-config   print the MCP JSON snippet to stdout')
  console.log('')
  console.log('The hook is a nudge, never a gate (`neat hooks --apply --gate` for a hard gate).')
  console.log('See packages/claude-skill/SKILL.md for the tool list.')
  return { exitCode: 0 }
}

// Commands whose handler prints its own usage for -h / --help (and exits 0
// before any side effect); everything else falls back to the global screen.
const OWN_HELP: ReadonlySet<string> = new Set([
  'connector',
  'connect',
  'doctor',
  'project',
  'up',
  'security',
  'login',
  'logout',
  'hooks',
  'debug',
  'claude',
  'codex',
  'cursor',
  'devin',
  'gemini',
  'qwen',
  'amazonq',
  'roocode',
  'zed',
  'opencode',
  'crush',
])

export async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  // First token, for the help/version flag checks. The command dispatch below
  // keys off the first *positional* (flag-stripped) instead, so a bare
  // `npx neat.is --no-instrument` still reaches the orchestrator.
  const cmd0 = argv[0]

  // Internal Sniper confidence seam (docs/contracts/candidate-assessment.md).
  // Callable by the hosted worker, kept out of usage(), QUERY_VERBS and the
  // user-facing CLI contract. Its flags are fixed, so it runs before help.
  if (cmd0 === 'assess') {
    const code = await runAssessCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat gate`: one pass/fail verdict for a change (docs/contracts/no-regression-gate.md,
  // ADR-277). Not a query verb, so it parses its own argv (and its own --help) and runs
  // before the help check. neat-action shells to its checkout form in CI. Exit 1
  // carries a failing verdict.
  if (cmd0 === 'gate') {
    // Under the scan guard (scan-supervisor.ts): a worker process that survives a
    // native parser crash by skipping the file, inside a time budget.
    const code = await runGuarded(argv, () => runGateCommand(argv.slice(1), { post: postGateRun, observed: fetchObservedEdges }))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat recon`: run Recon for this commit and exit with its verdict, for CI (cli-surface.md,
  // `neat recon`; neat#1992). Not a query verb: it parses its own argv and owns its exit codes.
  // The local path runs the gate in-process, under the same scan guard.
  // `neat recon worker`: the process inside a hosted Recon runner VM (recon-worker.md). It owns
  // its argv and exit codes; the runner image's entrypoint calls it with the dispatch and token files.
  if (cmd0 === 'recon' && argv[1] === 'worker') {
    const code = await runReconWorkerCommand(argv.slice(2))
    process.exit(code)
  }
  if (cmd0 === 'recon') {
    const code = await runGuarded(argv, () => runReconCommand(argv.slice(1), { gate: (a, io) => runGateCommand(a, { ...io, post: postGateRun, observed: fetchObservedEdges }) }))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat attach go`: attach eBPF instrumentation to a running Go service with no
  // source edit (cli-surface.md, ADR-290). Parses its own argv, like `gate`.
  if (cmd0 === 'attach') {
    if (argv[1] !== 'go') {
      console.error('usage: neat attach go (--exe <path> | --pid <n>) [--service <dir>]')
      process.exit(2)
    }
    const code = await runGoAttach(argv.slice(2))
    if (code !== 0) process.exit(code)
    return
  }

  // `-h` / `--help` print the usage screen and exit clean — after a verb as well as
  // before one. `neat init --help` used to reach `init`'s positional handling and
  // fail with "<cwd>/--help is not a directory", which is the verb a first-timer is
  // most likely to try it on: the front door's agent prompt tells them to run
  // `init . --apply`. `ask` is the one verb whose argument is free text, and asking
  // NEAT the literal string "--help" is not a question anyone means.
  //
  // A command with its own usage gets it: `neat connector add --help` used to
  // print this whole screen, so the per-command usage below was unreachable
  // (WO-0.8 / Newdryve #3). Every command listed here parses -h/--help itself
  // before doing anything.
  if (argv.some((a) => a === '-h' || a === '--help') && !(typeof cmd0 === 'string' && OWN_HELP.has(cmd0))) {
    // After a verb, that verb's block of the usage screen; on its own, the screen.
    if (typeof cmd0 === 'string' && !cmd0.startsWith('-')) usageFor(cmd0)
    else usage()
    process.exit(0)
  }

  // The dispatcher honors three spellings: --version, -v, version.
  if (cmd0 === '--version' || cmd0 === '-v' || cmd0 === 'version') {
    printVersion()
    process.exit(0)
  }

  // `neat connector <add|list|remove|test>` — the ADR-130 connector on-ramp
  // (docs/contracts/connector-config.md §3). A top-level config command family,
  // not an eleventh query verb; it takes provider-specific flags, so it parses
  // its own argv rather than routing through the shared query-flag table.
  if (cmd0 === 'connector') {
    const code = await runConnectorCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat connect <provider>` — connect a provider to your HOSTED project over OAuth: the console's
  // "Connect" button, from the terminal. It asks the control plane for the provider's consent URL, opens
  // the browser, and polls until the connection lands. Distinct from `neat connector add`, which configures
  // a LOCAL/self-hosted daemon by credential — this talks to the control plane, not a daemon.
  if (cmd0 === 'connect') {
    const code = await runConnectCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat doctor` — a read-only preflight for setup problems (cli-surface.md
  // §neat doctor). A diagnostic command, not a query verb, so it parses its own
  // argv and keeps its own exit-code meaning: 0 all-clear, 1 a check failed, 2
  // misuse. It never exits 3 — a down daemon is a finding it reports, not a
  // fatal error — so the `!== 0` gate carries every code it returns intact.
  if (cmd0 === 'doctor') {
    const code = await runDoctorCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat up` — start or recover this project's daemon (cli-surface.md §neat up).
  // The command a query verb's daemon-down message names. Config-style, off the
  // query allowlist; it resolves its target the way the query verbs do so it can
  // tell a local daemon from one that isn't this machine's to start.
  // `neat project set-local / set-hosted` — this machine's binding to the project
  // (ADR-273, WO-0.7). Config-style, off the query allowlist.
  if (cmd0 === 'project') {
    const code = await runProjectCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat security <scan|diff>` — the daemon-less security engine for CI (ADR-274,
  // cli-surface.md §neat security). A config-style command family off the locked
  // query allowlist: it runs the scan/diff engine in-process (no daemon, no REST),
  // so the neat-action gate runs self-contained on a fresh checkout. Results go to
  // stdout, diagnostics to stderr, exit 0 even with findings.
  if (cmd0 === 'security') {
    // scan and diff run under the scan guard; fix writes files, so it isn't restarted.
    const guarded = argv[1] === 'scan' || argv[1] === 'diff'
    const code = guarded
      ? await runGuarded(argv, () => runSecurityCommand(argv.slice(1)))
      : await runSecurityCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  if (cmd0 === 'up') {
    const code = await runUpCommand(argv.slice(1), {
      resolveTarget: async (opts) => {
        // ADR-273 — `up` starts a daemon for the project, so it reads the project's
        // binding rather than needing one running. An explicit pin still answers
        // the old way.
        const pinned = opts.profile ?? process.env.NEAT_PROFILE ?? process.env.NEAT_API_URL ?? process.env.NEAT_CORE_URL
        if (!legacyRoutingEnabled() && !pinned) {
          const p = await resolveProject(opts.project ? { project: opts.project } : {})
          return p.binding === 'hosted'
            ? { endpoint: `the hosted project in ${p.org}`, local: false, via: 'its hosted binding (.neat/binding.json)' }
            : { endpoint: 'this machine', local: true, via: 'its local binding' }
        }
        const target = await resolveClientTarget(opts)
        const named = opts.profile ?? process.env.NEAT_PROFILE
        return {
          endpoint: target.endpoint,
          local: isLoopbackEndpoint(target.endpoint),
          via:
            target.source === 'profile'
              ? `the \`${named}\` profile`
              : target.source === 'active'
                ? 'your active profile'
                : 'your environment',
        }
      },
    })
    if (code !== 0) process.exit(code)
    return
  }

  // `neat login` / `neat logout` — connect this machine to a hosted NEAT by
  // writing a client profile and setting it active (client-profiles.md §3/§4),
  // so the CLI and the MCP server both resolve there. A config command family,
  // not a query verb; each parses its own argv and keeps its own exit codes.
  if (cmd0 === 'login') {
    const code = await runLoginCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }
  if (cmd0 === 'logout') {
    const code = await runLogoutCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat hooks <--apply|--print-*>` — the Claude Code affordances that make an
  // agent reach for NEAT's graph before it grep-scans. A config command family
  // alongside `neat skill`, not a query verb, so it parses its own argv.
  if (cmd0 === 'hooks') {
    const code = await runHooksCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat debug <on|off|status|watch|report>`: the pilot-testing switch (#878).
  // A config command family off the locked query allowlist; it parses its own
  // argv. `watch` reads the daemon resolved the way `monitor` resolves it.
  if (cmd0 === 'debug') {
    const code = await runDebugCommand(argv.slice(1), { resolveDaemon: resolveDebugDaemon })
    if (code !== 0) process.exit(code)
    return
  }

  // `neat codex <--apply|--print-*>` — one-command install of NEAT into the
  // OpenAI Codex CLI (ADR-163): an `[mcp_servers.neat]` table in
  // ~/.codex/config.toml plus the graph-first block in ./AGENTS.md. Like
  // `neat hooks`, a config command family, not a locked query verb, so it
  // parses its own argv.
  // `neat recon-hook <push|merge> --command <cmd>`: the ship-gate hook's Recon mode asks
  // through this (cli-surface.md, the ship gate; neat#1991). One JSON line; the hook decides.
  if (cmd0 === 'recon-hook') {
    const code = await runReconHookCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  if (cmd0 === 'codex') {
    const code = await runCodexCommand(argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  // `neat claude <install|uninstall|print>` — write the query-first directive
  // into ./CLAUDE.md as a `## neat` section so an agent reaches for `neat ask`
  // before Read/Grep/Bash (ADR-198). Always-on, no manual trigger. A config
  // command family like `neat hooks` / `neat codex`, not a locked query verb, so
  // it parses its own argv.
  if (cmd0 === 'claude') {
    // `install` also wires the MCP server the directive names (#1397, ADR-259).
    const code = await runClaudeCommand(argv.slice(1), async () => {
      const written = await writeClaudeMcpEntry()
      return `wrote mcpServers.neat to ${written.target}; ${describeMcpEnv(written)}`
    })
    if (code !== 0) process.exit(code)
    return
  }

  // `neat cursor` / `neat devin` / `neat gemini` / `neat qwen` / `neat amazonq` /
  // `neat roocode` / `neat zed` / `neat opencode` / `neat crush` — one-command
  // install of NEAT's MCP server (plus graph-first guidance where a client has a
  // single always-on rules file) into the stdio-MCP agent clients that each keep
  // their own config (ADR-164, ADR-172, ADR-176). A config command family like
  // `neat skill` / `neat hooks`, not a locked query verb, so each parses its own
  // argv.
  const EDITOR_VERBS: readonly EditorClientId[] = [
    'cursor',
    'devin',
    'gemini',
    'qwen',
    'amazonq',
    'roocode',
    'zed',
    'opencode',
    'crush',
  ]
  if (typeof cmd0 === 'string' && (EDITOR_VERBS as readonly string[]).includes(cmd0)) {
    const code = await runEditorCommand(cmd0 as EditorClientId, argv.slice(1))
    if (code !== 0) process.exit(code)
    return
  }

  // No positional command — `npx neat.is` (optionally with flags like
  // `--no-instrument`) run from inside a repo. This is the zero-to-graph path
  // (issue #483): run the orchestrator on the current working directory, the
  // same dispatch the explicit `neat <path>` form takes (project name =
  // basename of cwd). We detect "no command" by the absence of any
  // positional after flag-stripping, so a bare `npx neat.is --no-instrument`
  // still lands here instead of treating the flag as a command.
  const argvParsed = parseArgs(argv)
  if (argvParsed.positional.length === 0) {
    // First-run "front door": on a true first run in an interactive terminal,
    // open the welcome menu instead of running the orchestrator blind. Every
    // other case — non-interactive/piped/CI, or a returning user who already
    // has profiles — keeps the exact behaviour below. `shouldShowWelcome` is
    // conservative and never throws: anything uncertain falls through.
    if (await shouldShowWelcome()) {
      const welcomeCode = await runWelcomeFlow(argvParsed)
      if (welcomeCode !== 0) process.exit(welcomeCode)
      return
    }
    const orchestratorCode = await tryOrchestrator(process.cwd(), argvParsed)
    // tryOrchestrator returns null only when its path isn't a directory,
    // which can't happen for process.cwd(); the non-null branch always runs.
    if (orchestratorCode !== null && orchestratorCode !== 0) process.exit(orchestratorCode)
    return
  }

  // From here on, the first positional is the command. Reuse the already-
  // parsed flags and drop the command token from the positional list, so each
  // verb's `parsed.positional[0]` stays the verb's own first argument (e.g.
  // the node-id for `root-cause`), unchanged from the pre-#483 dispatch.
  const cmd = argvParsed.positional[0] as string
  const parsed: ParsedArgs = { ...argvParsed, positional: argvParsed.positional.slice(1) }
  const { positional, apply, dryRun, noInstall } = parsed
  const project = parsed.project ?? DEFAULT_PROJECT

  // `neat welcome` — re-open the first-run front door on demand. The same menu
  // the bare-first-run path shows, always available so a returning user can get
  // back to it (log in, or print the self-hosted setup prompt).
  if (cmd === 'welcome') {
    const code = await runWelcomeFlow(parsed)
    if (code !== 0) process.exit(code)
    return
  }

  if (cmd === 'init') {
    // With no path, the current directory, as the bare `neat` run and NEAT's own printed advice
    // (`re-run \`neat init --apply\``) assume.
    const target = positional[0] ?? '.'
    if (apply && dryRun) {
      console.error('neat init: --apply and --dry-run are mutually exclusive')
      process.exit(2)
    }
    const scanPath = path.resolve(target)
    // ADR-046 — when --project isn't passed, the registry name defaults to
    // the basename of the scan path. The in-memory graph slot stays on
    // DEFAULT_PROJECT (back-compat with existing `neat watch` invocations).
    const projectExplicit = parsed.project !== null
    const projectName = projectExplicit ? project : path.basename(scanPath)
    // Default project keeps writing to graph.json (ADR-026 back-compat);
    // named projects use <project>.json under the same neat-out directory.
    const projectKey = projectExplicit ? project : DEFAULT_PROJECT
    const fallback = pathsForProject(projectKey, path.join(scanPath, 'neat-out')).snapshotPath
    const outPath = path.resolve(process.env.NEAT_OUT_PATH ?? fallback)
    const result = await runInit({
      scanPath,
      // #2642: relative to the scanned path, so `neat init . --only apps/web` and `neat init /repo --only apps/web` agree.
      ...(parsed.only !== null ? { only: path.resolve(scanPath, parsed.only) } : {}),
      outPath,
      project: projectName,
      projectExplicit,
      apply,
      dryRun,
      noInstall,
      sourceEdit: parsed.sourceEdit,
      verbose: parsed.verbose,
    })
    if (result.exitCode !== 0) process.exit(result.exitCode)
    return
  }

  if (cmd === 'watch') {
    const target = positional[0]
    if (!target) {
      console.error('neat watch: missing <path>')
      usage()
      process.exit(2)
    }
    const scanPath = path.resolve(target)
    const stat = await fs.stat(scanPath).catch(() => null)
    if (!stat || !stat.isDirectory()) {
      console.error(`neat watch: ${scanPath} is not a directory`)
      process.exit(2)
    }
    const projectPaths = pathsForProject(project, path.join(scanPath, 'neat-out'))
    const outPath = path.resolve(process.env.NEAT_OUT_PATH ?? projectPaths.snapshotPath)
    const errorsPath = path.resolve(
      process.env.NEAT_ERRORS_PATH ??
        path.join(path.dirname(outPath), path.basename(projectPaths.errorsPath)),
    )
    const staleEventsPath = path.resolve(
      process.env.NEAT_STALE_EVENTS_PATH ??
        path.join(path.dirname(outPath), path.basename(projectPaths.staleEventsPath)),
    )
    // The sequence ledger sits beside the others (recon-flows.md section 2).
    const sessionsPath = path.join(path.dirname(outPath), path.basename(projectPaths.sessionsPath!))

    const embeddingsCachePath = process.env.NEAT_EMBEDDINGS_CACHE_PATH
      ? path.resolve(process.env.NEAT_EMBEDDINGS_CACHE_PATH)
      : undefined

    // ADR-273 §5 — `watch` runs a daemon on this machine; a hosted-bound project
    // isn't this machine's to run.
    try {
      assertLocalBinding(scanPath)
    } catch (err) {
      if (!(err instanceof HostedBindingError)) throw err
      console.error(`neat watch: ${err.message}`)
      process.exit(2)
    }

    const handle: WatchHandle = await startWatch(getGraph(project), {
      scanPath,
      outPath,
      errorsPath,
      sessionsPath,
      staleEventsPath,
      project,
      // Resolve NEAT_HOME so a `neat watch` picks up connectors added to
      // ~/.neat/connectors.json (#871). Same resolution the rest of the CLI uses.
      neatHome: process.env.NEAT_HOME
        ? path.resolve(process.env.NEAT_HOME)
        : path.join(os.homedir(), '.neat'),
      ...(embeddingsCachePath ? { embeddingsCachePath } : {}),
      host: process.env.HOST ?? '0.0.0.0',
      port: Number(process.env.PORT ?? 8080),
      otelPort: Number(process.env.OTEL_PORT ?? 4318),
      otelGrpc: process.env.NEAT_OTLP_GRPC === 'true',
      otelGrpcPort: process.env.NEAT_OTLP_GRPC_PORT
        ? Number(process.env.NEAT_OTLP_GRPC_PORT)
        : undefined,
    })

    // startPersistLoop already wires SIGTERM/SIGINT to flush + exit. Hook in
    // ahead of it so the watcher closes cleanly first; the persist handler's
    // `process.exit(0)` will still run after our stop() resolves.
    let shuttingDown = false
    const shutdown = (signal: NodeJS.Signals): void => {
      if (shuttingDown) return
      shuttingDown = true
      console.log(`neat watch: ${signal} received, stopping…`)
      void handle.stop().catch((err) => {
        console.error('neat watch: shutdown error', err)
      })
    }
    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
    return
  }

  // `list` / `ps` both report the daemons discovered on the machine. ADR-096
  // §6 — discovery reads the lock-free `~/.neat/daemons/` directory and folds
  // in any legacy registry entries no daemon has self-described yet, so a
  // pre-migration install still lists its projects.
  if (cmd === 'list' || cmd === 'ps') {
    // ADR-273 (#1513): the machine index keyed by projectId, refreshed from the
    // `.neat/project.json` at every known path, split by binding, with what the
    // machine holds that it shouldn't: orphans, stale rows, names in use more
    // than once, MCP servers whose client is gone. Listing never kills anything;
    // `--reap` stops the orphaned MCP servers. The daemon columns still come from
    // discovery (ADR-096 §6).
    const reap = positional.includes('--reap')
    const inventory = await machineInventory()
    // Discovery paths are as the daemon wrote them; the index's are resolved.
    const rows = await Promise.all(
      (await listMachineProjects()).map(async (r) => ({ ...r, projectPath: await normalizeProjectPath(r.projectPath) })),
    )
    const reaped = reap ? reapOrphanedMcp(inventory.orphanedMcp) : []
    if (parsed.json) {
      process.stdout.write(JSON.stringify({ ...inventory, ...(reap ? { reaped } : {}) }, null, 2) + '\n')
      return
    }
    for (const line of renderMachineInventory(inventory, rows, reaped, reap)) console.log(line)
    return
  }

  // `pause` stops a project's daemon. Under one-daemon-per-project (ADR-096)
  // that is the per-daemon shutdown driven by the discovery record's pid. While
  // a project still lives only in the legacy registry (the migration window
  // before #508 lands), it falls back to flipping the registry status the
  // multi-project daemon reads.
  if (cmd === 'pause') {
    const name = positional[0]
    if (!name) {
      console.error('neat pause: missing <name>')
      usage()
      process.exit(2)
    }
    const daemon = await findDaemonByProject(name)
    if (daemon) {
      if (daemon.live && signalDaemonStop(daemon.record.pid)) {
        console.log(`paused: ${name} (${daemon.record.projectPath}) — stopped daemon pid ${daemon.record.pid}`)
      } else {
        console.log(`paused: ${name} (${daemon.record.projectPath}) — daemon was not running`)
      }
      return
    }
    try {
      const entry = await setStatus(name, 'paused')
      console.log(`paused: ${entry.name} (${entry.path})`)
    } catch (err) {
      console.error((err as Error).message)
      process.exit(1)
    }
    return
  }

  // `resume` brings a paused project back. Spawning a per-project daemon is the
  // orchestrator's job (`neat <path>`), so against a stopped daemon record we
  // point the operator at it; against a legacy registry entry we flip the
  // status the multi-project daemon reads, preserving the pre-migration shape.
  if (cmd === 'resume') {
    const name = positional[0]
    if (!name) {
      console.error('neat resume: missing <name>')
      usage()
      process.exit(2)
    }
    const daemon = await findDaemonByProject(name)
    if (daemon) {
      if (daemon.live) {
        console.log(`resume: ${name} (${daemon.record.projectPath}) — daemon already running`)
      } else {
        console.log(`resume: ${name} (${daemon.record.projectPath}) — run \`${neatCommand(daemon.record.projectPath)}\` to start its daemon again`)
      }
      return
    }
    try {
      const entry = await setStatus(name, 'active')
      console.log(`resumed: ${entry.name} (${entry.path})`)
    } catch (err) {
      console.error((err as Error).message)
      process.exit(1)
    }
    return
  }

  if (cmd === 'skill') {
    const result = await runSkill({ apply: parsed.apply, printConfig: parsed.printConfig, mcpOnly: parsed.mcpOnly, blockShip: parsed.blockShip })
    if (result.exitCode !== 0) process.exit(result.exitCode)
    return
  }

  // `uninstall` retires a project. Under ADR-096 that means stopping its daemon
  // (via the discovery record's pid) and clearing its discovery file, then
  // dropping any legacy registry row. As before it never touches neat-out/,
  // policy.json, or user files at the project path (ADR-048 #6).
  if (cmd === 'uninstall') {
    const name = positional[0]
    if (!name) {
      console.error('neat uninstall: missing <name>')
      usage()
      process.exit(2)
    }
    const daemon = await findDaemonByProject(name)
    const removed = await removeProject(name)
    if (!daemon && !removed) {
      console.error(`neat uninstall: no project named "${name}"`)
      process.exit(1)
    }
    const projectPath = daemon?.record.projectPath ?? removed?.path ?? '(unknown path)'
    if (daemon) {
      if (daemon.live && signalDaemonStop(daemon.record.pid)) {
        console.log(`uninstall: ${name} — stopped daemon pid ${daemon.record.pid}`)
      }
      // Clear the discovery copy. A live daemon clears its own on graceful stop,
      // but removing it here covers a daemon that crashed without cleanup and
      // makes the verb idempotent against a stale record.
      await removeDaemonRecord(daemon.source)
    }
    console.log(`unregistered: ${name} (${projectPath})`)
    console.log('note: neat-out/, policy.json, and other files at the project path were left in place.')
    return
  }

  if (cmd === 'prune') {
    // #463 — one-shot cleanup of registry entries whose path is gone. Explicit
    // user intent, so it drops any ENOENT entry immediately regardless of the
    // auto-prune TTL. Only definite ENOENT entries go — a project whose path
    // still exists, or one behind a transient stat error, is left alone.
    const removed = await pruneRegistry({ ttlMs: 0 })
    if (parsed.json) {
      console.log(JSON.stringify(removed.map((p) => ({ name: p.name, path: p.path })), null, 2))
      return
    }
    if (removed.length === 0) {
      console.log('nothing to prune — every registered project path still exists.')
      return
    }
    console.log(`pruned ${removed.length} project${removed.length === 1 ? '' : 's'}: ${removed.map((p) => p.name).join(', ')}`)
    return
  }

  if (cmd === 'deploy') {
    // ADR-073 §2 — detect substrate, generate token, emit artifact, print
    // the OTel env-vars block. Token is the only secret printed to stdout;
    // the artifact written to disk names the env-var by reference only.
    const artifact = await runDeploy()
    const block = renderOtelEnvBlock(artifact.token)

    console.log()
    console.log(`Substrate detected: ${artifact.substrate}`)
    if (artifact.artifactPath) {
      console.log(`Artifact written:   ${artifact.artifactPath}`)
    } else {
      console.log('No on-disk artifact — copy the snippet below into your substrate.')
      console.log()
      console.log(artifact.contents)
    }
    console.log()
    console.log('NEAT_AUTH_TOKEN (store this — it will not be printed again):')
    console.log(`  ${artifact.token}`)
    console.log()
    console.log("For your application's deploy platform, set these env vars:")
    console.log(block.split('\n').map((l) => `  ${l}`).join('\n'))
    console.log()
    console.log('To start NEAT, run:')
    console.log(`  ${artifact.startCommand}`)
    return
  }

  if (cmd === 'sync') {
    // ADR-074 §1 — re-runs discovery + extract + SDK apply + daemon notify
    // against the registered project. Skips registry registration, browser
    // open, daemon spawn, and the first-run summary block.
    // Resolve the daemon through the same precedence the query verbs use
    // (client-profiles.md §3, including the sole-daemon shortcut #1381) rather
    // than the bare NEAT_API_URL → loopback fallback sync carried on its own.
    let syncTarget: ClientTarget | undefined
    let daemonDown: string | undefined
    try {
      syncTarget = await resolveClientTarget({
        ...(parsed.project ? { project: parsed.project } : {}),
        ...(parsed.profile ? { profile: parsed.profile } : {}),
      })
    } catch (err) {
      if (!(err instanceof TargetResolutionError)) throw err
      daemonDown = err.message
    }
    const result = await runSync({
      ...(parsed.project ? { project: parsed.project } : {}),
      ...(parsed.to ? { to: parsed.to } : {}),
      ...(parsed.token ? { token: parsed.token } : {}),
      ...(syncTarget ? { daemonUrl: syncTarget.endpoint } : {}),
      ...(daemonDown !== undefined ? { daemonDown } : {}),
      dryRun: parsed.dryRun,
      noInstrument: parsed.noInstrument,
      sourceEdit: parsed.sourceEdit,
      json: parsed.json,
    })
    if (result.exitCode !== 0) process.exit(result.exitCode)
    return
  }

  // `neat monitor` — stream live graph facts to stdout (ADR-159). A
  // lifecycle/config-style verb, not a locked query verb: it resolves the
  // daemon exactly like the query verbs (env → daemon record → loopback) but
  // holds a long-lived SSE connection instead of a one-shot read. Read-only.
  if (cmd === 'monitor') {
    const code = await runMonitorVerb(parsed)
    if (code !== 0) process.exit(code)
    return
  }

  // ── Query verbs (ADR-050) ────────────────────────────────────────────
  // The nine verbs mirror the MCP tool allowlist. Same multi-project
  // routing, same three-part response shape (summary + block + footer),
  // exit codes branch on misuse vs server error vs daemon-down.
  if (QUERY_VERBS.has(cmd)) {
    const code = await runQueryVerb(cmd, parsed)
    if (code !== 0) process.exit(code)
    return
  }

  // ── Bare-path orchestrator (ADR-073 §1) ──────────────────────────────
  // `neat <path>` — when the first positional doesn't match any verb but
  // resolves to a directory, hand the run off to the orchestrator. This is
  // the `npx neat.is <path>` shape from ADR-073: one command, end-to-end.
  const orchestratorCode = await tryOrchestrator(cmd, parsed)
  if (orchestratorCode !== null) {
    if (orchestratorCode !== 0) process.exit(orchestratorCode)
    return
  }

  // The closest command and one line to the rest, not the whole help screen (#2271).
  for (const line of unknownCommandLines(cmd)) console.error(line)
  process.exit(1)
}

// Returns null when the first positional doesn't resolve to a directory
// (so the caller can fall through to the unknown-command error). Returns
// an exit code when the orchestrator ran.
async function tryOrchestrator(
  cmd: string,
  parsed: ParsedArgs,
  overrides: { skipBanner?: boolean } = {},
): Promise<number | null> {
  const scanPath = path.resolve(cmd)
  const stat = await fs.stat(scanPath).catch(() => null)
  if (!stat || !stat.isDirectory()) return null

  const projectExplicit = parsed.project !== null
  const projectName = projectExplicit ? (parsed.project as string) : path.basename(scanPath)
  const result = await runOrchestrator({
    scanPath,
    project: projectName,
    projectExplicit,
    noInstrument: parsed.noInstrument,
    sourceEdit: parsed.sourceEdit,
    yes: parsed.yes,
    ...(overrides.skipBanner ? { skipBanner: true } : {}),
  })
  return result.exitCode
}

// Wire the injectable welcome menu to the real login + orchestrator paths. The
// login option takes the browser method by default; the self-hosted option runs
// the same `tryOrchestrator(process.cwd(), …)` path a bare `neat` uses, so any
// flags the user passed (e.g. `--no-instrument`) still apply. tryOrchestrator returns
// null only for a non-directory path, which process.cwd() never is, so `?? 0`
// is just a total-function guard.
async function runWelcomeFlow(parsed: ParsedArgs): Promise<number> {
  // One orchestrator, shared by the door's local path and by the post-login
  // step's offer to build a graph before pushing it (#1272) — so the instrument
  // question is asked once, through the same overrides seam, wherever the run
  // is started from.
  const runLocal = async (
    cwd: string,
    opts?: { project?: string; noInstrument?: boolean; yes?: boolean; headerShown?: boolean },
  ): Promise<number> =>
    (await tryOrchestrator(
      cwd,
      {
        ...parsed,
        // ADR-232 — the front-door / local-menu run never source-edits, even if
        // `--source-edit` was on the command line. Source-edit stays an explicit
        // choice on a deliberately-typed `neat <path> --source-edit`.
        sourceEdit: false,
        ...(opts?.project !== undefined ? { project: opts.project } : {}),
        ...(opts?.noInstrument !== undefined ? { noInstrument: opts.noInstrument } : {}),
        ...(opts?.yes !== undefined ? { yes: opts.yes } : {}),
      },
      { skipBanner: opts?.headerShown === true },
    )) ?? 0

  return runWelcome({
    login: (loginArgv) => runLoginCommand(loginArgv, { connect: { orchestrator: runLocal } }),
    // What the person chose at the door reaches the orchestrator as the flags they
    // stand for: the name as `--project`, the instrument answer as `--no-instrument`
    // or as `yes` (which keeps the orchestrator's own prompt quiet, since the door
    // already asked). `headerShown` isn't a flag anyone can type — it says the
    // door's wordmark already opened this run, so the orchestrator's banner is skipped.
    orchestrator: runLocal,
    // An explicit flag is an answer; don't ask again.
    instrumentFlagGiven: parsed.noInstrument || parsed.dryRun,
    dryRun: parsed.dryRun,
  })
}

// ── Query verb dispatcher ──────────────────────────────────────────────

export const QUERY_VERBS: Set<string> = new Set([
  'root-cause',
  'blast-radius',
  'dependencies',
  'observed-dependencies',
  'incidents',
  'search',
  'diff',
  'stale-edges',
  'policies',
  // Tenth verb (ADR-060) — amends ADR-050's locked allowlist of nine.
  'divergences',
  // Twelfth verb (ADR-198) — the plain-language door over the whole tool
  // surface. Amends ADR-050's locked allowlist the same way `divergences` did.
  'ask',
])

// ADR-050 #2: --project flag → NEAT_PROJECT env → undefined (server's
// `default` slot). undefined keeps legacy unprefixed routes; explicit names
// route through /projects/:project/... Returns undefined when neither was set,
// which is the signal to resolveProjectForVerb that it should look at the
// registered projects and pick intelligently.
function resolveProjectFlag(parsed: ParsedArgs): string | undefined {
  if (parsed.project) return parsed.project
  const env = process.env.NEAT_PROJECT
  if (env && env.length > 0 && env !== DEFAULT_PROJECT) return env
  return undefined
}

// Thrown when a bare query verb (no --project, no NEAT_PROJECT) can't pick a
// project on its own — either nothing is registered, or several are and none
// is named `default`. Carries an exit code so the dispatcher can surface a
// helpful message instead of letting the request 404 on the `default` slot.
export class ProjectResolutionError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number = 2,
  ) {
    super(message)
    this.name = 'ProjectResolutionError'
  }
}

// What `GET /projects` hands back (registry.ts RegistryEntry passthrough). We
// only read `name`, so keep the shape minimal.
interface RegistryProjectSummary {
  name: string
}

// Decide which project a bare query verb should route to (issue #500). When the
// user passed --project or set NEAT_PROJECT, that wins untouched. Otherwise we
// ask the daemon which projects it has registered and pick:
//
//   • exactly one registered → use it (the one-command `npx neat.is` case, so
//     `neat divergences` "just works" without --project)
//   • a project literally named `default` exists → keep the legacy default
//     routing (return undefined → unprefixed routes the server maps to default)
//   • several registered, none `default` → don't guess; error and list them
//   • none registered → error clearly rather than 404 on `default`
//
// A daemon that can't be reached lets the TransportError propagate, so the verb

// True when an endpoint points at a daemon on this machine — the only case where
// telling the user to start one is right. A bad or relative URL is treated as
// not-loopback, so the hint stays off rather than being offered on a guess.
export function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    // URL.hostname keeps the brackets on an IPv6 literal (`[::1]`), and the
    // loopback set doesn't carry them — strip so a daemon on ::1 is recognised.
    return isLoopbackHost(new URL(endpoint).hostname.replace(/^\[|\]$/g, ''))
  } catch {
    return false
  }
}
// still exits 3 with the existing "is the daemon running?" message.
export async function resolveProjectForVerb(
  client: HttpClient,
  parsed: ParsedArgs,
  cwdProject?: string,
): Promise<string | undefined> {
  const explicit = resolveProjectFlag(parsed)
  if (explicit) return explicit
  // The project the person is standing in (#1157). Known from the registry before any
  // request is made, so there is nothing to ask the daemon — and asking was the bug:
  // the bare verb went to whichever daemon owned the loopback default and took its
  // sole project as the answer, which from a second repo is a different repo's graph.
  if (cwdProject) return cwdProject

  // Bare verb. Let TransportError out (exit 3); only HttpError/parse issues
  // become a resolution error here.
  const projects = await client.get<RegistryProjectSummary[]>('/projects')

  if (projects.some((p) => p.name === DEFAULT_PROJECT)) {
    // Back-compat: a real `default` project exists, so the legacy unprefixed
    // routes resolve. Returning undefined keeps that path.
    return undefined
  }

  if (projects.length === 1) {
    return projects[0]!.name
  }

  if (projects.length === 0) {
    throw new ProjectResolutionError(
      'No projects are registered with the daemon yet. Run `npx neat.is` in a repo to build a graph first, then re-run this command.',
    )
  }

  const names = projects
    .map((p) => p.name)
    .sort()
    .map((n) => `  ${n}`)
    .join('\n')
  throw new ProjectResolutionError(
    `Several projects are registered and none is named "default", so I can't pick one for you.\n` +
      `Pass --project <name> to choose:\n${names}`,
  )
}

// The daemon URL the CLI verbs talk to. Resolution mirrors the client-profiles
// precedence (§3): an explicit env pin wins, then the requested project's own
// per-project daemon (ADR-096 — one daemon per project, each on its own port),
// then the loopback default. `NEAT_API_URL` is the name the verbs have always
// read, so it keeps precedence for existing users; `NEAT_CORE_URL` is honored
// as an alias so a single env var works for both the CLI and the MCP server.
//
// The project step is issue #579: with `--project foo` (or NEAT_PROJECT=foo)
// but no env pin, the verb used to hit the loopback 8080 and append
// `/projects/foo/...`, which lands on whatever daemon happens to own 8080 — a
// different project's daemon, so it 404s. Under one-daemon-per-project the
// project's REST port lives in its discovery record at `~/.neat/daemons/<foo>.json`;
// resolving it there points the verb at the right daemon. A project that has no
// discovery record falls through to loopback, unchanged.
// How `resolveClientTarget` picked its endpoint — for callers that want to
// explain which precedence level won (client-profiles.md §3).
export type ClientTargetSource =
  | 'profile'
  | 'env'
  | 'active'
  | 'daemon-record'
  | 'sole-daemon'
  | 'default'
  // ADR-273: a named project, the nearest .neat/project.json, a legacy registration.
  | 'project'
  | 'cwd'
  | 'legacy'

export interface ClientTarget {
  endpoint: string
  authToken?: string
  source: ClientTargetSource
  // ADR-273 — the project · binding · daemon line, and anything to tell the user.
  line?: string
  notices?: string[]
  // The local daemon's own project name, for the verb's /projects/<name> segment.
  daemonProject?: string
}

// The missing-profile error now lives with the resolver (project-resolve.ts) and is
// re-exported here for the callers and tests that import it from the CLI.
export { UnknownProfileError } from './project-resolve.js'

// Resolve the daemon a read verb talks to *and* the bearer to reach it as one
// decision, so a hosted profile's token always rides with its endpoint and no
// read path can reach a secured daemon without it (client-profiles.md §3 + §6).
// Precedence, falling through on each miss below level 1:
//   1. --profile / NEAT_PROFILE — an explicitly named profile (error if absent)
//   2. NEAT_CORE_URL / NEAT_API_URL (+ NEAT_AUTH_TOKEN) — the env pin CI/prod set
//   3. the store's persisted `active` profile — the `neat login` default
//   4. the requested project's own per-project daemon discovery record (#579)
//   5. loopback
export async function resolveClientTarget(
  opts: { project?: string; profile?: string; cwdProject?: string; cwd?: string } = {},
): Promise<ClientTarget> {
  // ADR-273 (project-identity.md §3–§4): resolve the project, then route by its
  // binding. The logged-in profile no longer routes a local project, and nothing
  // falls back to loopback. NEAT_LEGACY_ROUTING=1 keeps the old chain below for
  // one minor release.
  if (!legacyRoutingEnabled()) {
    const t = await resolveProjectTarget({
      ...(opts.project ? { project: opts.project } : {}),
      ...(opts.profile ? { profile: opts.profile } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    })
    return {
      endpoint: t.endpoint,
      ...(t.authToken ? { authToken: t.authToken } : {}),
      source: t.source,
      line: t.line,
      notices: t.notices,
      ...(t.daemonProject ? { daemonProject: t.daemonProject } : {}),
    }
  }
  process.stderr.write(`${LEGACY_ROUTING_NOTICE}\n`)
  return legacyResolveClientTarget({
    ...(opts.profile ? { profile: opts.profile } : {}),
    ...((opts.project ?? opts.cwdProject) ? { project: opts.project ?? opts.cwdProject } : {}),
  })
}

// The pre-ADR-273 chain, kept behind NEAT_LEGACY_ROUTING=1 (project-identity.md §7).
async function legacyResolveClientTarget(
  opts: { project?: string; profile?: string } = {},
): Promise<ClientTarget> {
  // Level 1 — an explicitly named profile. The flag beats the env var; a name
  // that resolves to nothing is a loud error, not a fall-through.
  const named = opts.profile ?? process.env.NEAT_PROFILE
  if (named && named.length > 0) {
    const profile = await resolveProfile(named)
    if (!profile) throw new UnknownProfileError(named)
    return { endpoint: profile.endpoint, authToken: profile.authToken, source: 'profile' }
  }

  // Level 2 — the explicit env pin. NEAT_API_URL keeps precedence for the verbs
  // that have always read it; NEAT_CORE_URL is honored as an alias.
  const pin = process.env.NEAT_API_URL ?? process.env.NEAT_CORE_URL
  if (pin) return { endpoint: pin, authToken: resolveAuthToken(), source: 'env' }

  // Level 3 — the persisted login default. A malformed or absent store falls
  // through rather than bricking a local read (§3 "never throws below level 1").
  const active = await getActiveProfile().catch(() => undefined)
  if (active) return { endpoint: active.endpoint, authToken: active.authToken, source: 'active' }

  // Level 4 — the requested project's own daemon (#579).
  if (opts.project) {
    const daemon = await findDaemonByProject(opts.project)
    if (daemon) {
      return { endpoint: `http://localhost:${daemon.record.ports.rest}`, source: 'daemon-record' }
    }
  } else {
    // Level 4b (#1381) — no project resolved from the cwd. If exactly one local
    // daemon is running, resolve to it instead of blind loopback, so a verb run
    // from a directory that is not a registered project still reaches the one
    // daemon there is. Zero or several live daemons fall through to loopback,
    // where the caller surfaces an actionable hint (loopbackResolutionHint).
    const live = (await discoverDaemons()).filter((d) => d.live)
    if (live.length === 1) {
      return {
        endpoint: `http://localhost:${live[0]!.record.ports.rest}`,
        source: 'sole-daemon',
      }
    }
  }

  // Level 5 — loopback.
  return { endpoint: 'http://localhost:8080', source: 'default' }
}

// A bare verb (no project, no env pin) that lands on the loopback default did so
// because the sole-daemon shortcut (#1381) could not fire: there are zero or
// several live daemons. Say which, and how to aim the verb, so the agent self-
// corrects instead of silently querying whatever owns :8080.
export async function loopbackResolutionHint(): Promise<string | undefined> {
  const live = (await discoverDaemons()).filter((d) => d.live)
  if (live.length === 0) {
    return 'No NEAT daemon is running. Start one with `npx neat.is` in your project (or `neat up`), then re-run — or set NEAT_API_URL to a daemon.'
  }
  if (live.length > 1) {
    const list = live
      .map((d) => `  ${d.record.project} → http://localhost:${d.record.ports.rest}`)
      .join('\n')
    return (
      'This directory is not a registered NEAT project and several daemons are running, ' +
      'so NEAT cannot pick one. Run from the project directory, pass --project <name>, or set NEAT_API_URL:\n' +
      list
    )
  }
  return undefined
}

// The registered project the working directory belongs to, for a verb that named none
// (#1157). Same registry the bare run writes, read through registry.ts. Never throws —
// an unreadable registry means the verb falls back to asking the daemon, as before.
export async function projectForCwd(cwd: string = process.cwd()): Promise<string | undefined> {
  try {
    return (await findProjectByPath(cwd))?.name
  } catch {
    return undefined
  }
}

// A cwd-derived project names a LOCAL registration, so it only means something to a
// local daemon: the project's own (level 4) or whatever answers on loopback (level 5).
// A named profile, an env pin, or the active login points at a daemon with its own
// project namespace — a hosted tenant knows nothing of this machine's registry — so
// there the verb keeps resolving the way it always has.
export function cwdProjectApplies(source: ClientTargetSource): boolean {
  return (
    source === 'daemon-record' ||
    source === 'sole-daemon' ||
    source === 'default' ||
    source === 'project' ||
    source === 'cwd' ||
    source === 'legacy'
  )
}

// Print what a command is talking to, and any notice, on stderr (ADR-273 §6), so
// stdout stays the answer.
function reportTarget(target: ClientTarget): void {
  for (const n of target.notices ?? []) process.stderr.write(`neat: ${n}\n`)
  if (target.line) process.stderr.write(`${target.line}\n`)
}

// The endpoint half of `resolveClientTarget`, kept for callers and tests that
// only need the URL. Precedence lives in one place — this delegates.
// Post a `neat gate` run to the daemon this directory resolves to (ADR-282 decision
// 8), for GET /gate/verdict. Best-effort and short: a directory with no project, a
// daemon that isn't running, or a refusal only means the run isn't stored. The
// bearer rides with the endpoint it was resolved with, as for every verb.
async function postGateRun(run: GateRunRecord, cwd: string): Promise<{ stored: boolean; reason?: string }> {
  let target: ClientTarget
  try {
    target = await resolveClientTarget({ cwd })
  } catch {
    return { stored: false, reason: 'no daemon for this directory' }
  }
  const project = target.daemonProject
  const url = `${target.endpoint.replace(/\/$/, '')}${project ? `/projects/${encodeURIComponent(project)}` : ''}/gate/runs`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(target.authToken ? { authorization: `Bearer ${target.authToken}` } : {}),
      },
      body: JSON.stringify(run),
      signal: AbortSignal.timeout(3000),
    })
    return res.ok ? { stored: true } : { stored: false, reason: `the daemon answered ${res.status}` }
  } catch {
    return { stored: false, reason: 'the daemon could not be reached' }
  }
}

// The OBSERVED edges the daemon this directory resolves to holds into the given nodes,
// (ADR-291 ruling 3): one GET /graph/edges/:id per node, at most 40 nodes, each bounded.
// Best-effort: a node the daemon doesn't have, or a daemon that doesn't answer, adds
// nothing.
async function fetchObservedEdges(nodeIds: string[], cwd: string): Promise<ObservedEdgeEvidence[]> {
  let target: ClientTarget
  try {
    target = await resolveClientTarget({ cwd })
  } catch {
    return []
  }
  const project = target.daemonProject
  const root = `${target.endpoint.replace(/\/$/, '')}${project ? `/projects/${encodeURIComponent(project)}` : ''}`
  const headers = target.authToken ? { authorization: `Bearer ${target.authToken}` } : undefined
  const seen = new Map<string, ObservedEdgeEvidence>()
  await Promise.all(
    nodeIds.slice(0, 40).map(async (node) => {
      try {
        const res = await fetch(`${root}/graph/edges/${encodeURIComponent(node)}`, { headers, signal: AbortSignal.timeout(3000) })
        if (!res.ok) return
        // Edges into the node only (ADR-291 ruling 3).
        const body = (await res.json()) as { inbound?: GraphEdge[] }
        for (const e of body.inbound ?? []) {
          if (e.provenance === Provenance.OBSERVED && typeof e.id === 'string' && !seen.has(e.id)) seen.set(e.id, { id: e.id, node })
        }
      } catch {
        // Unreachable or slow: no runtime evidence for this node.
      }
    }),
  )
  return [...seen.values()]
}

export async function resolveDaemonUrl(project?: string, profile?: string): Promise<string> {
  return (await resolveClientTarget({ project, profile })).endpoint
}

export async function runQueryVerb(cmd: string, parsed: ParsedArgs): Promise<number> {
  // Resolve the URL against the requested project up front (issue #579). When
  // the project comes from --project / NEAT_PROJECT it's known synchronously, so
  // the client points at that project's daemon before the first call. A bare
  // verb (no project named) resolves nothing here and keeps the loopback default
  // — its project is discovered from /projects below (issue #500).
  const requestedProject = resolveProjectFlag(parsed)
  // No project named → the one this directory is registered as (#1157), so the verb
  // reaches that project's own daemon instead of whichever one owns loopback.
  const cwdProject = requestedProject ? undefined : await projectForCwd()
  // ADR-073 §3 + client-profiles.md §3/§6 — resolve endpoint and bearer as one
  // decision so a hosted profile's token always rides with its endpoint and no
  // verb path can reach a secured daemon without it.
  let target: ClientTarget
  try {
    target = await resolveClientTarget({
      ...(requestedProject ? { project: requestedProject } : {}),
      ...(cwdProject ? { cwdProject } : {}),
      profile: parsed.profile ?? undefined,
    })
  } catch (err) {
    if (err instanceof UnknownProfileError || err instanceof TargetResolutionError) {
      process.stderr.write(`neat ${cmd}: ${err.message}\n`)
      // A resolved-but-unreachable project carries its §6 line; printing it here
      // keeps the CLI and the MCP server saying the same project · binding ·
      // daemon for the same failure.
      if (err instanceof TargetResolutionError && err.line) process.stderr.write(`${err.line}\n`)
      return err instanceof TargetResolutionError && /isn't running/.test(err.message) ? 3 : 2
    }
    throw err
  }
  reportTarget(target)
  // Landed on loopback with no project to go on (#1381): the sole-daemon shortcut
  // couldn't fire, so tell the agent how to aim the verb rather than let it query
  // whatever owns :8080.
  if (target.source === 'default' && !requestedProject && !cwdProject) {
    const hint = await loopbackResolutionHint()
    if (hint) process.stderr.write(`${hint}\n`)
  }
  const client = createHttpClient(target.endpoint, target.authToken)
  const positional = parsed.positional

  // Per-verb arg/flag validation runs first so misuse exits 2 before any
  // network call (ADR-050 #4). Each case builds a thunk that takes the
  // resolved project — we resolve the project (issue #500) only after the verb
  // proves well-formed, since resolution itself hits the daemon's /projects.
  let makeWork: (project: string | undefined) => Promise<VerbResult>
  switch (cmd) {
    case 'root-cause': {
      const node = positional[0]
      if (!node) {
        console.error('neat root-cause: missing <node-id>')
        return 2
      }
      makeWork = (project) => runRootCause(client, {
        errorNode: node,
        ...(parsed.errorId ? { errorId: parsed.errorId } : {}),
        ...(project ? { project } : {}),
      })
      break
    }
    case 'blast-radius': {
      const node = positional[0]
      if (!node) {
        console.error('neat blast-radius: missing <node-id>')
        return 2
      }
      makeWork = (project) => runBlastRadius(client, {
        nodeId: node,
        ...(parsed.depth !== null ? { depth: parsed.depth } : {}),
        ...(project ? { project } : {}),
      })
      break
    }
    case 'dependencies': {
      const node = positional[0]
      if (!node) {
        console.error('neat dependencies: missing <node-id>')
        return 2
      }
      makeWork = (project) => runDependencies(client, {
        nodeId: node,
        ...(parsed.depth !== null ? { depth: parsed.depth } : {}),
        ...(project ? { project } : {}),
      })
      break
    }
    case 'observed-dependencies': {
      const node = positional[0]
      if (!node) {
        console.error('neat observed-dependencies: missing <node-id>')
        return 2
      }
      makeWork = (project) => runObservedDependencies(client, {
        nodeId: node,
        ...(project ? { project } : {}),
      })
      break
    }
    case 'incidents': {
      // node-id is optional — bare `neat incidents` returns the global log.
      makeWork = (project) => runIncidents(client, {
        ...(positional[0] ? { nodeId: positional[0] } : {}),
        ...(parsed.limit !== null ? { limit: parsed.limit } : {}),
        ...(project ? { project } : {}),
      })
      break
    }
    case 'search': {
      const q = positional.join(' ').trim()
      if (!q) {
        console.error('neat search: missing <query>')
        return 2
      }
      makeWork = (project) => runSearch(client, { query: q, ...(project ? { project } : {}) })
      break
    }
    case 'ask': {
      // Free-text question — quoted or not, so `neat ask why is checkout
      // failing` and `neat ask "why is checkout failing"` both work.
      const question = positional.join(' ').trim()
      if (!question) {
        console.error('neat ask: missing <question>')
        return 2
      }
      makeWork = (project) => runAsk(client, { question, ...(project ? { project } : {}) })
      break
    }
    case 'diff': {
      // --against names a snapshot file the core can resolve via
      // loadSnapshotForDiff. --since is reserved for a future date-range
      // mode (the contract lists it as `[--since <date>]`); for MVP, the
      // diff verb requires --against.
      const against = parsed.against ?? parsed.since
      if (!against) {
        console.error('neat diff: --against <snapshot-path> is required')
        return 2
      }
      makeWork = (project) => runDiff(client, {
        againstSnapshot: against,
        ...(project ? { project } : {}),
      })
      break
    }
    case 'stale-edges': {
      makeWork = (project) => runStaleEdges(client, {
        ...(parsed.limit !== null ? { limit: parsed.limit } : {}),
        ...(parsed.edgeType ? { edgeType: parsed.edgeType } : {}),
        ...(project ? { project } : {}),
      })
      break
    }
    case 'policies': {
      let hypothetical: ReturnType<typeof JSON.parse> | undefined
      if (parsed.hypotheticalAction) {
        try {
          hypothetical = JSON.parse(parsed.hypotheticalAction)
        } catch (err) {
          console.error(
            `neat policies: --hypothetical-action must be valid JSON: ${(err as Error).message}`,
          )
          return 2
        }
      }
      makeWork = (project) => runPolicies(client, {
        ...(parsed.node ? { nodeId: parsed.node } : {}),
        ...(hypothetical ? { hypotheticalAction: hypothetical } : {}),
        ...(project ? { project } : {}),
      })
      break
    }
    case 'divergences': {
      let typeFilter: DivergenceType[] | undefined
      if (parsed.type) {
        const parts = parsed.type
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
        const out: DivergenceType[] = []
        for (const p of parts) {
          const r = DivergenceTypeSchema.safeParse(p)
          if (!r.success) {
            console.error(
              `neat divergences: unknown --type "${p}". allowed: ${DivergenceTypeSchema.options.join(', ')}`,
            )
            return 2
          }
          out.push(r.data)
        }
        typeFilter = out
      }
      makeWork = (project) => runDivergences(client, {
        ...(typeFilter ? { type: typeFilter } : {}),
        ...(parsed.minConfidence !== null ? { minConfidence: parsed.minConfidence } : {}),
        ...(parsed.node ? { node: parsed.node } : {}),
        ...(project ? { project } : {}),
      })
      break
    }
    default:
      // Unreachable — QUERY_VERBS gates the dispatch.
      console.error(`neat: unknown query verb "${cmd}"`)
      return 2
  }

  try {
    // Resolve which project to route to (issue #500). When --project /
    // NEAT_PROJECT are set this is a no-op; otherwise it asks the daemon's
    // /projects list and picks the single registered one (or keeps `default`).
    // A TransportError from here means the daemon is down — same exit-3 path as
    // any verb call.
    const project = await resolveProjectForVerb(
      client,
      parsed,
      target.daemonProject ?? (cwdProjectApplies(target.source) ? cwdProject : undefined),
    )
    const result = await makeWork(project)
    if (parsed.json) process.stdout.write(formatJson(result) + '\n')
    else process.stdout.write(formatHuman(result) + '\n')
    return 0
  } catch (err) {
    // Server / transport errors land on stderr per ADR-050 #3 (stderr for
    // diagnostics, stdout for results — never mix). Exit code branches per
    // ADR-050 #4: 1 for HttpError, 3 for TransportError.
    if (err instanceof ProjectResolutionError) {
      // Couldn't pick a project on the user's behalf (none registered, or
      // several and none named `default`). The message already says what to do.
      console.error(`neat ${cmd}: ${err.message}`)
      return err.exitCode
    }
    if (err instanceof HttpError) {
      const detail = err.responseBody.length > 0 ? err.responseBody : err.message
      console.error(`neat ${cmd}: ${detail.trim()}`)
    } else if (err instanceof TransportError) {
      console.error(`neat ${cmd}: ${err.message}. Is the daemon running? (endpoint=${target.endpoint})`)
      // "Is the daemon running?" is a question the user can't act on without
      // knowing the command that starts one, which isn't guessable from here —
      // a self-hoster whose daemon died mid-session reads this as a dead end
      // (#1250). Naming the command changes nothing about the exit code or the
      // reads: the verb still exits 3 and still starts nothing itself.
      // Only for a loopback endpoint. A hosted or remote daemon isn't ours to
      // start, and telling someone to `neat watch` would build a graph on the
      // wrong machine.
      if (isLoopbackEndpoint(target.endpoint)) {
        // A project named on the command line may not be the one in this directory,
        // so the recovery command carries the same name.
        const upCommand = neatCommand(requestedProject ? `up --project ${requestedProject}` : 'up')
        console.error(`neat ${cmd}: run \`${upCommand}\` to start it.`)
      }
    } else {
      console.error(`neat ${cmd}: ${(err as Error).message}`)
    }
    return exitCodeForError(err)
  }
}

// ── Monitor verb (ADR-159) ─────────────────────────────────────────────
//
// Resolves the daemon and project the same way a query verb does, then hands a
// concrete baseUrl + project to runMonitor, which holds the SSE connection.
// The monitor is a silent, ambient stream: a daemon that can't be reached, or a
// bare invocation that can't pick a single project, exits clean (0) with no
// stdout rather than erroring — Claude Code's `monitors/` mechanism reads
// stdout, so nothing there means the agent hears nothing, which is correct.
export async function runMonitorVerb(parsed: ParsedArgs): Promise<number> {
  const requestedProject = resolveProjectFlag(parsed)
  const cwdProject = requestedProject ? undefined : await projectForCwd()
  // The monitor is silent by contract: a bad --profile / NEAT_PROFILE is a
  // config error, but surfacing it here would pollute the stream, so fall to a
  // clean exit the same way an unreachable daemon does (below).
  let target: ClientTarget
  try {
    target = await resolveClientTarget({
      ...(requestedProject ? { project: requestedProject } : {}),
      ...(cwdProject ? { cwdProject } : {}),
      profile: parsed.profile ?? undefined,
    })
  } catch (err) {
    if (err instanceof UnknownProfileError || err instanceof TargetResolutionError) return 0
    throw err
  }
  const client = createHttpClient(target.endpoint, target.authToken)

  let project: string | undefined
  try {
    project = await resolveProjectForVerb(
      client,
      parsed,
      target.daemonProject ?? (cwdProjectApplies(target.source) ? cwdProject : undefined),
    )
  } catch (err) {
    // Daemon down (TransportError) → clean, silent exit. Can't pick a project
    // (several registered, none named default) → a one-line hint on stderr so a
    // human isn't baffled, but stdout stays pristine so the plugin sees nothing.
    if (err instanceof ProjectResolutionError) {
      console.error(`neat monitor: ${err.message}`)
    }
    return 0
  }

  const controller = new AbortController()
  const onSignal = (): void => controller.abort()
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    return await runMonitor({
      baseUrl: target.endpoint,
      project,
      json: parsed.json,
      authToken: target.authToken,
      signal: controller.signal,
    })
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

// `neat debug watch` reads the daemon the monitor would: the same profile, cwd
// project and registry resolution. A daemon it cannot reach is reported in the
// view rather than ending it, since the log half of the view still works.
async function resolveDebugDaemon(opts: { project?: string; profile?: string }): Promise<DebugDaemonTarget | { error: string }> {
  const parsed = parseArgs([
    ...(opts.project ? ['--project', opts.project] : []),
    ...(opts.profile ? ['--profile', opts.profile] : []),
  ])
  const requestedProject = resolveProjectFlag(parsed)
  const cwdProject = requestedProject ? undefined : await projectForCwd()
  let target: ClientTarget
  try {
    target = await resolveClientTarget({
      ...(requestedProject ? { project: requestedProject } : {}),
      ...(cwdProject ? { cwdProject } : {}),
      profile: parsed.profile ?? undefined,
    })
  } catch (err) {
    if (err instanceof UnknownProfileError || err instanceof TargetResolutionError) return { error: err.message }
    throw err
  }
  const client = createHttpClient(target.endpoint, target.authToken)
  try {
    const project = await resolveProjectForVerb(
      client,
      parsed,
      target.daemonProject ?? (cwdProjectApplies(target.source) ? cwdProject : undefined),
    )
    return {
      endpoint: target.endpoint,
      ...(target.authToken ? { authToken: target.authToken } : {}),
      ...(project ? { project } : {}),
    }
  } catch (err) {
    return { error: (err as Error).message }
  }
}

// The last stop for an error nothing else caught. A registry failure — the lock
// held by a live process, a name that isn't registered — is a condition with a
// message that already says what happened and what to do, so it prints as that
// message and nothing else (#1241). Anything else is a bug, and keeps its stack.
export function reportFatal(err: unknown, log: (line: unknown) => void = console.error): number {
  if (err instanceof RegistryError) {
    log(`neat: ${err.message}`)
    return 1
  }
  log(err)
  return 1
}

// Only auto-run when invoked as the CLI entry point. Importing this module
// from tests must not start the parser; otherwise vitest sees a stray
// `process.exit` from `main()` running with no argv. The separator class
// `[\\/]` matches Windows paths too — the bin shim lands as `…\bin\neat`, so a
// forward-slash-only check would leave `main()` unfired and the CLI a no-op.
const entry = process.argv[1] ?? ''
if (/[\\/](?:cli\.(?:cjs|js)|cli|neat|neat\.is)$/.test(entry)) {
  main().catch((err) => {
    process.exit(reportFatal(err))
  })
}
