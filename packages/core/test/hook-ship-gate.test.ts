import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { applyShipGate, shipBlockFlagPath, SHIP_HOOK_FILENAME, SHIP_HOOK_TIMEOUT_S } from '../src/hooks-cli.js'

// The ship gate (no-regression-gate.md, Deniz 2026-11-29): a PreToolUse hook that runs
// `neat gate --json` before a git push or gh pr merge. A pass is a short note. Anything
// else, including a gate that could not run, is a forceful nudge by default and a deny
// with the opt-in.

const here = path.dirname(fileURLToPath(import.meta.url))
const HOOK = path.resolve(here, '../../claude-skill/hooks/neat-ship-gate.mjs')

let home: string
let fakeCli: string

// A stand-in for the neat CLI: prints FAKE_GATE_OUT on stdout, FAKE_GATE_ERR on stderr,
// exits FAKE_GATE_CODE, and records its argv and cwd.
const FAKE = `
const fs = require('node:fs')
fs.writeFileSync(process.env.FAKE_GATE_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }))
fs.appendFileSync(process.env.FAKE_GATE_LOG + '.all', process.argv[2] + '\\n')
const reconOut = process.argv[2] === 'recon-hook' ? process.env.FAKE_RECON_OUT : undefined
if (reconOut) process.stdout.write(reconOut)
else if (process.env.FAKE_GATE_OUT) process.stdout.write(process.env.FAKE_GATE_OUT)
if (process.env.FAKE_GATE_ERR) process.stderr.write(process.env.FAKE_GATE_ERR)
process.exit(reconOut ? 0 : Number(process.env.FAKE_GATE_CODE || 0))
`

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ship-gate-'))
  fakeCli = path.join(home, 'fake-neat.cjs')
  await fs.writeFile(fakeCli, FAKE)
})
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true })
})

type HookOutput = {
  hookSpecificOutput?: { additionalContext?: string; permissionDecision?: string; permissionDecisionReason?: string }
} | null

const passingRun = {
  verdict: { conditions: [{ name: 'tests', status: 'pass', detail: 'ok' }], findings: [], passed: true },
  baseSha: 'abcdef1234567890',
  computedAt: '2026-11-29T00:00:00Z',
}
const failingRun = {
  verdict: {
    conditions: [
      { name: 'blast-radius', status: 'pass', detail: '2 file(s)' },
      { name: 'tests', status: 'unknown', detail: 'no test outcome provided' },
      { name: 'security', status: 'fail', detail: '1 known vulnerability introduced' },
    ],
    findings: [],
    passed: false,
  },
  baseSha: 'abcdef1234567890',
  computedAt: '2026-11-29T00:00:00Z',
}

function run(command: string, env: Record<string, string> = {}, tool = 'Bash'): Promise<HookOutput> {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NEAT_HOME: home,
    NEAT_GATE_CLI: fakeCli,
    FAKE_GATE_LOG: path.join(home, 'gate-call.json'),
    ...env,
  }
  for (const k of ['NEAT_SHIP_BLOCK', 'NEAT_SHIP_GATE', 'NEAT_SHIP_RECON']) if (!(k in env)) delete childEnv[k]
  return new Promise((resolve, reject) => {
    const child = execFile('node', [HOOK], { env: childEnv }, (err, stdout) => {
      if (err) return reject(err)
      resolve(stdout.trim() ? JSON.parse(stdout) : null)
    })
    child.stdin!.end(JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: home }))
  })
}

const out = (code: number, body: unknown) => ({ FAKE_GATE_CODE: String(code), FAKE_GATE_OUT: JSON.stringify(body) })

describe('the ship-gate hook', () => {
  it('stays silent and runs nothing on a command that does not ship', async () => {
    expect(await run('git status && npm test')).toBeNull()
    expect(await run('git push', {}, 'Grep')).toBeNull()
    await expect(fs.stat(path.join(home, 'gate-call.json'))).rejects.toThrow()
  })

  it('runs `neat gate --json` in the agent cwd before a push, and clears a pass', async () => {
    const o = await run('git push origin feature', out(0, passingRun))
    expect(o?.hookSpecificOutput?.additionalContext).toMatch(/^NEAT gate passed .*abcdef1.*Clear to push/)
    expect(o?.hookSpecificOutput?.permissionDecision).toBeUndefined()
    const call = JSON.parse(await fs.readFile(path.join(home, 'gate-call.json'), 'utf8'))
    expect(call.argv).toEqual(['gate', '--json'])
    expect(await fs.realpath(call.cwd)).toBe(await fs.realpath(home))
  })

  it('leads with the fail, lists each condition not passing, and names the opt-in, without denying', async () => {
    const o = await run('cd app && git push', out(1, failingRun))
    const note = o!.hookSpecificOutput!.additionalContext!
    expect(note.split('\n')[0]).toBe('NEAT GATE DID NOT PASS. Do not push this change.')
    expect(note).toContain('  - tests: not run. no test outcome provided')
    expect(note).toContain('  - security (dependency advisories only): fail. 1 known vulnerability introduced')
    expect(note).not.toContain('blast-radius')
    expect(note).toContain('`neat skill --apply --block-ship`')
    expect(note).toContain('NEAT_SHIP_BLOCK=1')
    expect(o!.hookSpecificOutput!.permissionDecision).toBeUndefined()
  })

  it('denies a merge that has not passed when ship blocking is on', async () => {
    const o = await run('gh pr merge 12 --squash', { ...out(1, failingRun), NEAT_SHIP_BLOCK: '1' })
    expect(o!.hookSpecificOutput!.permissionDecision).toBe('deny')
    expect(o!.hookSpecificOutput!.permissionDecisionReason!.split('\n')[0]).toBe('NEAT GATE DID NOT PASS. Do not merge this change.')
    expect(o!.hookSpecificOutput!.permissionDecisionReason).toContain('NEAT_SHIP_BLOCK=0')
  })

  it('reads the installed block flag, and NEAT_SHIP_BLOCK=0 overrides it', async () => {
    await fs.mkdir(path.join(home, 'hooks'), { recursive: true })
    await fs.writeFile(path.join(home, 'hooks', 'ship-block-enabled'), '1\n')
    expect((await run('git push', out(1, failingRun)))!.hookSpecificOutput!.permissionDecision).toBe('deny')
    expect((await run('git push', { ...out(1, failingRun), NEAT_SHIP_BLOCK: '0' }))!.hookSpecificOutput!.permissionDecision).toBeUndefined()
  })

  it('fails closed when the gate gives no verdict', async () => {
    const o = await run('git push', { FAKE_GATE_CODE: '2', FAKE_GATE_ERR: 'neat gate: no default branch found to compare against. Pass --base <ref>\n' })
    const note = o!.hookSpecificOutput!.additionalContext!
    expect(note.split('\n')[0]).toBe('NEAT GATE COULD NOT RUN, so this change has not passed. Do not push it.')
    expect(note).toContain('no default branch found')
  })

  it('fails closed when a pass exit carries no readable verdict', async () => {
    const o = await run('git push', { FAKE_GATE_CODE: '0', FAKE_GATE_OUT: 'not json' })
    expect(o!.hookSpecificOutput!.additionalContext!).toMatch(/^NEAT GATE COULD NOT RUN/)
  })

  it('is off entirely with NEAT_SHIP_GATE=0', async () => {
    expect(await run('git push', { ...out(1, failingRun), NEAT_SHIP_GATE: '0' })).toBeNull()
  })
})

describe('applyShipGate', () => {
  let settingsFile: string
  const prevHome = process.env.NEAT_HOME
  const prevSettings = process.env.NEAT_CLAUDE_SETTINGS

  beforeEach(async () => {
    settingsFile = path.join(home, 'settings.json')
    process.env.NEAT_HOME = home
    process.env.NEAT_CLAUDE_SETTINGS = settingsFile
  })
  afterEach(() => {
    if (prevHome === undefined) delete process.env.NEAT_HOME
    else process.env.NEAT_HOME = prevHome
    if (prevSettings === undefined) delete process.env.NEAT_CLAUDE_SETTINGS
    else process.env.NEAT_CLAUDE_SETTINGS = prevSettings
  })

  it('installs the script and one Bash entry beside other hooks, idempotently, and records the CLI', async () => {
    const other = { matcher: 'Edit', hooks: [{ type: 'command', command: 'echo mine' }] }
    await fs.writeFile(settingsFile, JSON.stringify({ theme: 'dark', hooks: { PreToolUse: [other] } }))

    const first = await applyShipGate({ cli: fakeCli })
    expect(first.alreadyPresent).toBe(false)
    expect(first.block).toBe(false)
    const second = await applyShipGate({ cli: fakeCli })
    expect(second.alreadyPresent).toBe(true)

    const settings = JSON.parse(await fs.readFile(settingsFile, 'utf8'))
    expect(settings.theme).toBe('dark')
    expect(settings.hooks.PreToolUse).toHaveLength(2)
    expect(settings.hooks.PreToolUse[0]).toEqual(other)
    const entry = settings.hooks.PreToolUse[1]
    expect(entry.matcher).toBe('Bash')
    expect(entry.hooks[0].command).toContain(SHIP_HOOK_FILENAME)
    expect(entry.hooks[0].timeout).toBe(SHIP_HOOK_TIMEOUT_S)
    expect((await fs.stat(first.scriptPath)).isFile()).toBe(true)
    const recorded = JSON.parse(await fs.readFile(path.join(home, 'hooks', 'ship-gate.json'), 'utf8'))
    expect(recorded.cli).toBe(path.resolve(fakeCli))
  })

  it('writes the block flag with block, and removes it on a plain re-apply', async () => {
    await applyShipGate({ block: true, cli: fakeCli })
    expect((await fs.stat(shipBlockFlagPath())).isFile()).toBe(true)
    await applyShipGate({ cli: fakeCli })
    await expect(fs.stat(shipBlockFlagPath())).rejects.toThrow()
  })
})

describe("the ship-gate hook's Recon mode (cli-surface.md, neat#1991)", () => {
  const recon = (decision: unknown) => ({ NEAT_SHIP_RECON: '1', FAKE_GATE_CODE: '0', FAKE_GATE_OUT: JSON.stringify(decision) })
  const runView = { where: 'local', runId: '0123456789abcdef', status: 'running', verdict: 'in-flight', blocks: true, subject: { scope: 'full' }, conditions: [], directives: [] }

  it('asks `neat recon-hook` with the command as one argument, never `neat gate`, and clears a pass on this subject', async () => {
    const cmd = 'cd app && git push origin main'
    const o = await run(cmd, recon({ decision: 'passed', scope: 'full', runId: 'r1' }))
    expect(o?.hookSpecificOutput?.additionalContext).toMatch(/^NEAT Recon passed for exactly this change \(scope full\), run r1\. Clear to push\./)
    const call = JSON.parse(await fs.readFile(path.join(home, 'gate-call.json'), 'utf8'))
    expect(call.argv).toEqual(['recon-hook', 'push', '--command', cmd])
  })

  it('says a run in flight blocks, and a missing verdict starts a run, both as the strong nudge', async () => {
    const flight = (await run('gh pr merge 12', recon({ decision: 'in-flight', scope: 'full', runId: 'r2' })))!.hookSpecificOutput!.additionalContext!
    expect(flight.split('\n')[0]).toBe('NEAT RECON IS STILL RUNNING. Do not merge this change yet.')
    const started = (await run('git push', recon({ decision: 'started', scope: 'blast-radius', view: runView })))!.hookSpecificOutput!.additionalContext!
    expect(started.split('\n')[0]).toBe('NEAT RECON HAS NOT PASSED for this change. Do not push this change.')
    expect(started).toContain('one has started (scope blast-radius): run 0123456789abcdef')
    expect(started).toContain('This is a nudge')
  })

  it('lists the failing conditions and the directives, and starts nothing for a change that already failed', async () => {
    const note = (await run('git push', recon({
      decision: 'not-passed',
      scope: 'full',
      verdict: 'failed',
      runId: 'r3',
      view: { ...runView, runId: 'r3', status: 'completed', verdict: 'failed', conditions: [{ name: 'routes', status: 'fail', source: 'oracle' }], directives: [{ code: 'dns', nodes: ['service:api'], locus: null }] },
    })))!.hookSpecificOutput!.additionalContext!
    expect(note).toContain('  - routes: fail')
    expect(note).toContain('  - [dns] service:api')
    expect(note).toContain('No run was started')
  })

  it('fails closed when the helper gives no answer, and denies when ship blocking is on', async () => {
    const broken = (await run('git push', { NEAT_SHIP_RECON: '1', FAKE_GATE_CODE: '1', FAKE_GATE_ERR: 'boom' }))!.hookSpecificOutput!.additionalContext!
    expect(broken.split('\n')[0]).toBe('NEAT RECON COULD NOT RUN, so this change has not passed. Do not push it.')
    const denied = await run('git push', { ...recon({ decision: 'could-not-run', why: 'no daemon' }), NEAT_SHIP_BLOCK: '1' })
    expect(denied?.hookSpecificOutput?.permissionDecision).toBe('deny')
    expect(denied?.hookSpecificOutput?.permissionDecisionReason).toContain('no daemon')
  })

  // A hosted-bound project (Jed on #2294): only a hosted run on exactly this subject that didn't
  // pass gets the not-passed note; every other answer lets the command run, block or not, and
  // `neat gate` never runs in its place. The fake CLI would fail the gate if it ran.
  describe('on a hosted-bound project', () => {
    const hosted = (decision: unknown, block = true) => ({
      NEAT_SHIP_RECON: '1',
      ...(block ? { NEAT_SHIP_BLOCK: '1' } : {}),
      FAKE_RECON_OUT: JSON.stringify(decision),
      ...out(1, failingRun),
    })
    const commands = async () => (await fs.readFile(path.join(home, 'gate-call.json.all'), 'utf8')).trim().split('\n')
    const allowed = async (command: string, decision: unknown): Promise<string> => {
      const o = await run(command, hosted(decision))
      expect(o!.hookSpecificOutput!.permissionDecision).toBeUndefined()
      expect(await commands()).toEqual(['recon-hook'])
      await fs.rm(path.join(home, 'gate-call.json.all'))
      return o!.hookSpecificOutput!.additionalContext!
    }

    it('clears a pass on this subject', async () => {
      expect(await allowed('git push', { decision: 'passed', where: 'hosted', scope: 'full', runId: 'rcn_1' })).toBe(
        'NEAT Recon passed on hosted for exactly this commit (scope full), run rcn_1. Clear to push.',
      )
    })

    it("lets a run in flight, or no verdict yet, through, and says the pull request's Recon check will judge it", async () => {
      const flight = await allowed('gh pr merge 3', { decision: 'in-flight', where: 'hosted', scope: 'full', runId: 'rcn_2' })
      expect(flight).toBe("NEAT Recon is still running on hosted for this commit (scope full), run rcn_2. The merge goes ahead: the pull request's Recon check will judge it.")
      const none = await allowed('git push', { decision: 'none', where: 'hosted', scope: 'blast-radius' })
      expect(none).toBe("Hosted NEAT Recon has no verdict for this commit yet (scope blast-radius). The push goes ahead: the pull request's Recon check will judge it.")
    })

    it('says push first for a dirty or unpushed tree, and lets it through', async () => {
      const dirty = await allowed('git push', { decision: 'not-on-hosted', where: 'hosted', scope: 'blast-radius', why: 'dirty' })
      expect(dirty).toMatch(/^Hosted NEAT Recon hasn't seen this change: the working tree has changes that are not committed/)
      expect(dirty).toContain('Commit and push first')
      const unpushed = await allowed('git push', { decision: 'not-on-hosted', where: 'hosted', scope: 'blast-radius', why: 'unpushed' })
      expect(unpushed).toMatch(/^Hosted NEAT Recon hasn't seen this commit: it isn't on the remote yet/)
      expect(unpushed).toContain('push first')
    })

    it('lets an error reading hosted through, naming why, never as a verdict', async () => {
      const login = await allowed('git push', {
        decision: 'could-not-run',
        where: 'hosted',
        why: 'this project is hosted, but no control-plane credentials are set: run `neat login`, or set NEAT_API_KEY (and NEAT_CP_PROJECT_ID)',
      })
      expect(login).toMatch(/^NEAT couldn't read hosted Recon's verdict for this change: .*run `neat login`/)
      expect(login).toContain('This is not a verdict, so the push goes ahead')
      const down = await allowed('git push', { decision: 'could-not-run', where: 'hosted', why: 'could not reach https://api.neat.is: fetch failed' })
      expect(down).toContain('could not reach https://api.neat.is')
      // An answer this hook doesn't know, from a hosted read, still never denies.
      expect(await allowed('git push', { decision: 'something-new', where: 'hosted' })).toMatch(/^NEAT couldn't read hosted Recon's verdict/)
    })

    it("denies a failed run on exactly this subject when blocking is on, with that run's conditions and directives", async () => {
      const view = {
        where: 'hosted',
        runId: 'rcn_3',
        status: 'completed',
        verdict: 'failed',
        blocks: true,
        subject: { scope: 'full' },
        conditions: [{ name: 'routes', status: 'fail', source: 'oracle' }, { name: 'tests', status: 'pass', source: 'oracle' }],
        directives: [{ code: 'dns', nodes: ['service:api'], locus: null }],
      }
      const decision = { decision: 'not-passed', where: 'hosted', scope: 'full', verdict: 'failed', runId: 'rcn_3', view }
      const denied = await run('git push origin main', hosted(decision))
      expect(denied!.hookSpecificOutput!.permissionDecision).toBe('deny')
      const reason = denied!.hookSpecificOutput!.permissionDecisionReason!
      expect(reason.split('\n')[0]).toBe('NEAT RECON HAS NOT PASSED for this change. Do not push this change.')
      expect(reason).toContain("Hosted Recon's verdict for exactly this commit is failed (scope full), run rcn_3.")
      expect(reason).toContain('  - routes: fail')
      expect(reason).not.toContain('  - tests')
      expect(reason).toContain('  - [dns] service:api')
      expect(reason).toContain('No run was started')
      expect(await commands()).toEqual(['recon-hook'])
      // Without blocking it is the strong nudge, as for a local project.
      const nudged = await run('git push origin main', hosted({ ...decision, verdict: 'unknown', view: { ...view, verdict: 'unknown', reason: 'budget' } }, false))
      expect(nudged!.hookSpecificOutput!.permissionDecision).toBeUndefined()
      expect(nudged!.hookSpecificOutput!.additionalContext).toContain("Hosted Recon's verdict for exactly this commit is unknown (budget)")
    })
  })

  it('reads the opt-in flag, and NEAT_SHIP_RECON=0 goes back to `neat gate`', async () => {
    await fs.mkdir(path.join(home, 'hooks'), { recursive: true })
    await fs.writeFile(path.join(home, 'hooks', 'ship-recon-enabled'), '1\n')
    await run('git push', { FAKE_GATE_CODE: '0', FAKE_GATE_OUT: JSON.stringify({ decision: 'passed', scope: 'blast-radius' }) })
    expect(JSON.parse(await fs.readFile(path.join(home, 'gate-call.json'), 'utf8')).argv[0]).toBe('recon-hook')
    await run('git push', { NEAT_SHIP_RECON: '0', ...out(0, passingRun) })
    expect(JSON.parse(await fs.readFile(path.join(home, 'gate-call.json'), 'utf8')).argv).toEqual(['gate', '--json'])
  })
})
