// `neat hooks` — install the Claude Code affordances that make an agent reach
// for NEAT's graph before it grep-scans a repo.
//
// Two things ship here, and they cover different audiences:
//
//   1. A PreToolUse search-nudge hook. When the agent calls Grep/Glob (or a
//      Bash grep|rg|find), Claude Code runs the hook, which injects a note
//      steering the agent to NEAT's MCP tools first. It is a gentle nudge —
//      the search still runs. This is a Claude-Code-specific affordance.
//
//   2. Agent-agnostic graph-first guidance (GRAPH_FIRST.md). A markdown block
//      a user pastes into CLAUDE.md / AGENTS.md / .cursorrules so an agent on
//      any harness — not just Claude Code — knows to query the graph first.
//
// Both artifacts live in @neat.is/claude-skill and are read from there at run
// time. `--apply` copies the hook script to a stable ~/.neat/hooks/ path and
// merges a PreToolUse entry into ~/.claude/settings.json without disturbing a
// user's existing hooks. It is idempotent — re-running refreshes the path and
// never double-registers.
//
// This is a config command family (like `neat connector`), not a query verb,
// so it stays off the ADR-050 locked allowlist and parses its own argv.

import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const HOOK_FILENAME = 'neat-search-nudge.mjs'
export const GUIDE_FILENAME = 'GRAPH_FIRST.md'
// The materialised guide gets a lowercased name so it sits tidily beside the
// other ~/.neat state; the package copy keeps the SCREAMING doc name.
export const GUIDE_INSTALL_NAME = 'neat-graph-first.md'
// One matcher covers the dedicated search tools, Bash, and NEAT's own MCP tools;
// the hook self-filters Bash down to grep-family commands and ops probes, so a
// broad Bash match is a cheap no-op. The mcp__neat__ calls are how the hook
// learns the graph was consulted this session (ADR-261).
export const HOOK_MATCHER = 'Grep|Glob|Bash|mcp__neat__.*'

// Same dual-format base-dir idiom banner.ts uses: __dirname in the CJS build,
// import.meta.url in the ESM one (tsup emits both).
function moduleDir(): string {
  return typeof __dirname !== 'undefined'
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url))
}

// Locate a file shipped in @neat.is/claude-skill. The @neat.is/ scope directory
// mirrors the packages/ layout, so a fixed `../../claude-skill` walk lands in
// both the published install (node_modules/@neat.is/{core,claude-skill}/…) and
// the monorepo (packages/{core,claude-skill}/…). The extra candidates are
// belt-and-suspenders for unusual dist depths.
export async function readSkillAsset(rel: string): Promise<string> {
  const here = moduleDir()
  const candidates = [
    path.resolve(here, '../../claude-skill', rel),
    path.resolve(here, '../../../claude-skill', rel),
    path.resolve(here, '../claude-skill', rel),
  ]
  for (const candidate of candidates) {
    try {
      return await fs.readFile(candidate, 'utf8')
    } catch {
      // try the next candidate
    }
  }
  throw new Error(
    `neat hooks: could not find @neat.is/claude-skill/${rel} — is the package installed?`,
  )
}

// ~/.neat, overridable via NEAT_HOME for tests (matches registry.ts).
function neatHome(): string {
  const override = process.env.NEAT_HOME
  if (override && override.length > 0) return path.resolve(override)
  return path.join(os.homedir(), '.neat')
}

// Claude Code's user-level settings file — where hooks live (distinct from
// ~/.claude.json, which holds MCP servers; `neat skill` owns that one).
// Overridable via NEAT_CLAUDE_SETTINGS so tests never touch the real file.
function claudeSettingsPath(): string {
  const override = process.env.NEAT_CLAUDE_SETTINGS
  if (override && override.length > 0) return path.resolve(override)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? os.homedir()
  return path.join(home, '.claude', 'settings.json')
}

function installedHookPath(): string {
  return path.join(neatHome(), 'hooks', HOOK_FILENAME)
}

// The persisted gate flag. Its mere existence flips the hook from nudge to gate
// mode (the hook reads the same path under NEAT_HOME). `--apply --gate` writes
// it; `--apply` without `--gate` removes it; NEAT_SEARCH_GATE=0/1 overrides at
// run time. Exported so the gate tests can assert the flag's presence.
export function gateFlagPath(): string {
  return path.join(neatHome(), 'hooks', 'gate-enabled')
}

interface PreToolUseEntry {
  matcher?: string
  hooks?: Array<{ type?: string; command?: string; timeout?: number }>
}

// True when this settings entry is our search-nudge — keyed on the script
// filename in the command, so a user who moved the file still gets refreshed
// rather than duplicated.
function isNeatSearchEntry(entry: PreToolUseEntry): boolean {
  return (entry.hooks ?? []).some(
    (h) => typeof h.command === 'string' && h.command.includes(HOOK_FILENAME),
  )
}

function neatHookEntry(command: string): PreToolUseEntry {
  return { matcher: HOOK_MATCHER, hooks: [{ type: 'command', command }] }
}

// The shell command Claude Code runs. Quoted so a home dir with spaces works.
function hookCommand(scriptPath: string): string {
  return `node "${scriptPath}"`
}

export interface HooksOptions {
  apply: boolean
  printHook: boolean
  printGuide: boolean
  printSettings: boolean
  // Opt into the hard-gate mode (ADR-198). With `--apply --gate` the hook denies
  // Grep/Glob/grep-Bash until `neat ask` has run this session; plain `--apply`
  // keeps the default nudge. Optional — absent/false is the default nudge.
  gate?: boolean
  // The ship gate's Recon mode (cli-surface.md, neat#1991): `true` turns it on (and installs the
  // ship-gate hook if it isn't), `false` turns it off, absent leaves it as it is. Opt-in only:
  // a plain --apply, `neat skill --apply` and `neat init` never change it.
  recon?: boolean
}

export interface HookApplyReport {
  scriptPath: string
  settingsFile: string
  guidePath: string
  gate: boolean
  // The PreToolUse entry was already present (refreshed in place) versus newly added.
  alreadyPresent: boolean
}

// Install the PreToolUse search-nudge hook: materialise the script, drop the
// guidance, and merge the entry into ~/.claude/settings.json without disturbing a
// user's other hooks. Idempotent (refreshes its own entry in place). Shared by
// `neat hooks --apply` and `neat skill --apply` (#1705), so the one hook installer
// is never duplicated. Throws on an unreadable settings file; the caller reports it.
export async function applyHooks(opts: { gate?: boolean } = {}): Promise<HookApplyReport> {
  const hookScript = await readSkillAsset(`hooks/${HOOK_FILENAME}`)
  const guide = await readSkillAsset(GUIDE_FILENAME)

  // 1. Materialise the hook script to a stable, upgrade-surviving path.
  const scriptPath = installedHookPath()
  await fs.mkdir(path.dirname(scriptPath), { recursive: true })
  await fs.writeFile(scriptPath, hookScript, { mode: 0o755 })

  // 2. Drop the agent-agnostic guidance beside it for easy reference.
  const guidePath = path.join(neatHome(), GUIDE_INSTALL_NAME)
  await fs.writeFile(guidePath, guide, 'utf8')

  // 3. Merge the PreToolUse entry into ~/.claude/settings.json, leaving any
  //    hooks the user wired by hand in place.
  const settingsFile = claudeSettingsPath()
  let settings: Record<string, unknown> = {}
  try {
    settings = JSON.parse(await fs.readFile(settingsFile, 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`failed to read ${settingsFile}: ${(err as Error).message}`)
    }
  }

  const hooks = (settings.hooks ?? {}) as Record<string, unknown>
  const preToolUse = Array.isArray(hooks.PreToolUse) ? [...(hooks.PreToolUse as PreToolUseEntry[])] : []
  const command = hookCommand(scriptPath)
  const existingIdx = preToolUse.findIndex(isNeatSearchEntry)
  const alreadyPresent = existingIdx >= 0
  if (alreadyPresent) {
    preToolUse[existingIdx] = neatHookEntry(command)
  } else {
    preToolUse.push(neatHookEntry(command))
  }

  const merged = { ...settings, hooks: { ...hooks, PreToolUse: preToolUse } }
  await fs.mkdir(path.dirname(settingsFile), { recursive: true })
  await fs.writeFile(settingsFile, JSON.stringify(merged, null, 2) + '\n', 'utf8')

  // 4. Persist the mode. `--gate` writes the flag the hook reads to switch to
  //    hard-gate; a plain apply clears it so the mode reflects the flags given
  //    (deterministic + idempotent). NEAT_SEARCH_GATE=0/1 overrides at run time.
  const flag = gateFlagPath()
  if (opts.gate) {
    await fs.mkdir(path.dirname(flag), { recursive: true })
    await fs.writeFile(flag, '1\n', 'utf8')
  } else {
    await fs.rm(flag, { force: true })
  }

  return { scriptPath, settingsFile, guidePath, gate: !!opts.gate, alreadyPresent }
}

// ── the ship gate (no-regression-gate.md, Deniz 2026-11-29) ───────────────────
//
// A second PreToolUse hook, on Bash. When the agent runs `git push` or
// `gh pr merge`, it runs `neat gate --json` and, on anything but a pass, tells the
// agent forcefully not to ship. A nudge by default; `--block-ship` makes it deny.

export const SHIP_HOOK_FILENAME = 'neat-ship-gate.mjs'
export const SHIP_HOOK_MATCHER = 'Bash'
// Seconds Claude Code gives the hook: the gate extracts the base and the head.
export const SHIP_HOOK_TIMEOUT_S = 600

export function shipBlockFlagPath(): string {
  return path.join(neatHome(), 'hooks', 'ship-block-enabled')
}

/** The flag that turns on the ship gate's Recon mode (cli-surface.md, neat#1991). Opt-in only. */
export function shipReconFlagPath(): string {
  return path.join(neatHome(), 'hooks', 'ship-recon-enabled')
}

function shipGateConfigPath(): string {
  return path.join(neatHome(), 'hooks', 'ship-gate.json')
}

function isNeatShipEntry(entry: PreToolUseEntry): boolean {
  return (entry.hooks ?? []).some((h) => typeof h.command === 'string' && h.command.includes(SHIP_HOOK_FILENAME))
}

function shipHookEntry(command: string): PreToolUseEntry {
  return { matcher: SHIP_HOOK_MATCHER, hooks: [{ type: 'command', command, timeout: SHIP_HOOK_TIMEOUT_S }] }
}

export interface ShipGateApplyReport {
  scriptPath: string
  settingsFile: string
  block: boolean
  alreadyPresent: boolean
}

/**
 * Install the ship-gate hook: materialise the script, record which `neat` CLI it should run (the one
 * doing the install, so the hook never depends on PATH), merge its PreToolUse entry into
 * ~/.claude/settings.json beside the user's other hooks, and set the mode. Idempotent: a re-run
 * refreshes the entry in place. `block` writes the flag that turns the nudge into a deny; without it
 * the flag is removed, so the mode always matches the flags given.
 */
export async function applyShipGate(opts: { block?: boolean; cli?: string } = {}): Promise<ShipGateApplyReport> {
  const script = await readSkillAsset(`hooks/${SHIP_HOOK_FILENAME}`)
  const scriptPath = path.join(neatHome(), 'hooks', SHIP_HOOK_FILENAME)
  await fs.mkdir(path.dirname(scriptPath), { recursive: true })
  await fs.writeFile(scriptPath, script, { mode: 0o755 })

  const cli = opts.cli ?? process.argv[1]
  if (cli && (await fs.stat(cli).then((s) => s.isFile(), () => false))) {
    await fs.writeFile(shipGateConfigPath(), JSON.stringify({ cli: path.resolve(cli) }, null, 2) + '\n', 'utf8')
  } else {
    await fs.rm(shipGateConfigPath(), { force: true })
  }

  const settingsFile = claudeSettingsPath()
  let settings: Record<string, unknown> = {}
  try {
    settings = JSON.parse(await fs.readFile(settingsFile, 'utf8'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`failed to read ${settingsFile}: ${(err as Error).message}`)
    }
  }
  const hooks = (settings.hooks ?? {}) as Record<string, unknown>
  const preToolUse = Array.isArray(hooks.PreToolUse) ? [...(hooks.PreToolUse as PreToolUseEntry[])] : []
  const entry = shipHookEntry(hookCommand(scriptPath))
  const existingIdx = preToolUse.findIndex(isNeatShipEntry)
  const alreadyPresent = existingIdx >= 0
  if (alreadyPresent) preToolUse[existingIdx] = entry
  else preToolUse.push(entry)
  await fs.mkdir(path.dirname(settingsFile), { recursive: true })
  await fs.writeFile(settingsFile, JSON.stringify({ ...settings, hooks: { ...hooks, PreToolUse: preToolUse } }, null, 2) + '\n', 'utf8')

  const flag = shipBlockFlagPath()
  if (opts.block) await fs.writeFile(flag, '1\n', 'utf8')
  else await fs.rm(flag, { force: true })

  return { scriptPath, settingsFile, block: !!opts.block, alreadyPresent }
}

/**
 * Turn the ship gate's Recon mode on or off. On installs the ship-gate hook too (keeping its
 * block setting as it is), since Recon mode is a mode of that hook.
 */
export async function applyShipRecon(on: boolean): Promise<void> {
  const flag = shipReconFlagPath()
  if (!on) {
    await fs.rm(flag, { force: true })
    return
  }
  const block = await fs.stat(shipBlockFlagPath()).then(() => true, () => false)
  await applyShipGate({ block })
  await fs.mkdir(path.dirname(flag), { recursive: true })
  await fs.writeFile(flag, '1\n', 'utf8')
}

export async function runHooks(opts: HooksOptions): Promise<{ exitCode: number }> {
  if (opts.printHook) {
    process.stdout.write(await readSkillAsset(`hooks/${HOOK_FILENAME}`))
    return { exitCode: 0 }
  }

  if (opts.printGuide) {
    process.stdout.write(await readSkillAsset(GUIDE_FILENAME))
    return { exitCode: 0 }
  }

  if (opts.printSettings) {
    // Show the block a manual installer would paste, pointing at the path
    // `--apply` would materialise.
    const block = {
      hooks: { PreToolUse: [neatHookEntry(hookCommand(installedHookPath()))] },
    }
    process.stdout.write(JSON.stringify(block, null, 2) + '\n')
    return { exitCode: 0 }
  }

  if (opts.recon !== undefined && !opts.apply) {
    console.error('neat hooks: --recon and --no-recon go with --apply')
    return { exitCode: 2 }
  }

  if (opts.apply) {
    let report: HookApplyReport
    try {
      report = await applyHooks({ gate: opts.gate })
      if (opts.recon !== undefined) await applyShipRecon(opts.recon)
    } catch (err) {
      console.error(`neat hooks: ${(err as Error).message}`)
      return { exitCode: 1 }
    }
    if (opts.recon === true) {
      console.log('neat hooks: Recon mode is on for the ship-gate hook. Before a git push or gh pr merge, it checks')
      console.log("  this change's Recon verdict and starts a run when there's none; it never runs Docker itself.")
      console.log('  On a hosted project it asks hosted for this commit and starts nothing there.')
      console.log('  Turn it off with `neat hooks --apply --no-recon`, or NEAT_SHIP_RECON=0.')
      console.log('')
    } else if (opts.recon === false) {
      console.log('neat hooks: Recon mode is off; the ship-gate hook runs `neat gate`.')
      console.log('')
    }

    const mode = report.gate ? 'GATE (deny search until you ask the graph)' : 'nudge (search still runs)'
    console.log(`neat hooks: installed the search hook in ${report.gate ? 'gate' : 'nudge'} mode`)
    console.log(`  script:   ${report.scriptPath}`)
    console.log(`  settings: ${report.settingsFile} (PreToolUse → ${HOOK_MATCHER})`)
    console.log(`  guidance: ${report.guidePath}`)
    console.log(`  mode:     ${mode}`)
    console.log('')
    if (opts.gate) {
      console.log('restart Claude Code to load the hook. A Grep/Glob or Bash grep is now DENIED')
      console.log('until you run `neat ask "<question>"` (or the ask MCP tool) once this session;')
      console.log('after that, search is allowed as a fallback. Set NEAT_SEARCH_GATE=0 to fall')
      console.log('back to nudge-only without re-running.')
    } else {
      console.log('restart Claude Code to load the hook. On a Grep/Glob or a Bash grep,')
      console.log('your agent will now be nudged to query NEAT first (the search still runs).')
      console.log('Re-run with --gate to hard-force the graph-first orientation.')
    }
    console.log('')
    console.log('The hook is Claude-Code-specific. For agents on other harnesses, paste')
    console.log(`the guidance above into your project instructions (CLAUDE.md / AGENTS.md).`)
    return { exitCode: 0 }
  }

  usage()
  return { exitCode: 0 }
}

function usage(): void {
  console.log('neat hooks — wire NEAT into your agent so it queries the graph before grepping')
  console.log('')
  console.log('  --apply          install the Claude Code search hook and write the')
  console.log('                   graph-first guidance to ~/.neat/, merging into')
  console.log('                   ~/.claude/settings.json without touching your other hooks')
  console.log('  --gate           with --apply, enable hard-gate mode: DENY Grep/Glob/grep-Bash')
  console.log('                   until `neat ask` has run this session (default is nudge-only).')
  console.log('                   Toggle off at run time with NEAT_SEARCH_GATE=0.')
  console.log('  --recon          with --apply, turn on the ship-gate hook\'s Recon mode: before a git push')
  console.log('                   or gh pr merge, it checks this change\'s Recon verdict (opt-in)')
  console.log('  --no-recon       with --apply, turn Recon mode off')
  console.log('  --print-hook     print the hook script to stdout')
  console.log('  --print-guide    print the agent-agnostic graph-first guidance to stdout')
  console.log('  --print-settings print the settings.json PreToolUse block --apply would add')
  console.log('')
  console.log('By default the hook is a gentle, non-blocking nudge — searches still run.')
  console.log('--gate turns it into a hard forcing mechanism. It is Claude-Code-specific;')
  console.log('other harnesses get the same steer from the graph-first guidance.')
}

// Parse this command family's own argv and dispatch. Mirrors runConnectorCommand
// — a config command, not a locked query verb.
export async function runHooksCommand(args: string[]): Promise<number> {
  const conflict = (): number => {
    console.error('neat hooks: --recon and --no-recon together')
    return 2
  }
  const opts: HooksOptions = {
    apply: false,
    printHook: false,
    printGuide: false,
    printSettings: false,
    gate: false,
  }
  for (const arg of args) {
    switch (arg) {
      case '--apply':
        opts.apply = true
        break
      case '--gate':
        opts.gate = true
        break
      case '--recon':
        if (opts.recon === false) return conflict()
        opts.recon = true
        break
      case '--no-recon':
        if (opts.recon === true) return conflict()
        opts.recon = false
        break
      case '--print-hook':
        opts.printHook = true
        break
      case '--print-guide':
        opts.printGuide = true
        break
      case '--print-settings':
        opts.printSettings = true
        break
      case '-h':
      case '--help':
        usage()
        return 0
      default:
        console.error(`neat hooks: unknown flag "${arg}"`)
        usage()
        return 2
    }
  }
  try {
    const { exitCode } = await runHooks(opts)
    return exitCode
  } catch (err) {
    console.error((err as Error).message)
    return 1
  }
}
