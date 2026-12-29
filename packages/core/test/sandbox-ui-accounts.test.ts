import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GATE_UNKNOWN_REASON_SIDE, UiFlowRecordingSchema, type UiFlowRecording } from '@neat.is/types'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { DEFAULT_LIMITS, type Exec } from '../src/sandbox/docker.js'
import { parseReconSuite } from '../src/sandbox/recon-suite.js'
import { parseSeedHookOutput, prepareSeedHook, SEED_HOOK_TIMEOUT_MS, type SeededAccounts } from '../src/sandbox/seed-hook.js'
import { IssuedAccounts, standingLogin } from '../src/sandbox/ui-accounts.js'
import { runUiReplay, UI_FLOWS_DIR } from '../src/sandbox/ui-replay-run.js'
import type { UiDriver, UiReplayDriverPlan } from '../src/sandbox/ui-run.js'

// The run's accounts and standing logins (recon-ui-flows.md §4c, neat#2334).

const anchors = { present: [{ role: 'heading', label: 'Welcome' }] }
const rec = (over: Record<string, unknown> = {}): UiFlowRecording => UiFlowRecordingSchema.parse({ version: 1, name: 'login', platform: 'web', start: '/login', steps: [], anchors, ...over })
const fill = (label: string, input: string) => ({ op: 'fill', role: 'textbox', label, input })
const press = (label: string) => ({ op: 'press', role: 'button', label })
const SIGN_IN = [fill('Email', 'email'), fill('Password', 'password'), press('Sign in')]
const perRun = rec({ accounts: ['email', 'password'], steps: SIGN_IN })
const standing = rec({ inputs: { email: 'qa@example.com', password: 'letmein-sentinel' }, steps: SIGN_IN })

describe('a recording names accounts or inputs, never both', () => {
  it('refuses an undeclared input, a name in both lists and a prototype name', () => {
    const parse = (o: Record<string, unknown>) => UiFlowRecordingSchema.safeParse({ version: 1, name: 'a', platform: 'web', start: '/', steps: [fill('Email', 'email')], anchors, ...o }).success
    expect(parse({ accounts: ['email'] })).toBe(true)
    expect(parse({ inputs: { email: 'x' } })).toBe(true)
    expect(parse({})).toBe(false)
    expect(parse({ inputs: { email: 'x' }, accounts: ['email'] })).toBe(false)
    expect(parse({ steps: [fill('Email', 'constructor')] })).toBe(false)
  })
})

describe('standingLogin', () => {
  it('finds a literal typed into a secret field, by its label or its input name', () => {
    for (const label of ['Password', 'Current password *', 'Passwort', 'Mot de passe', 'Contraseña', 'One-time code', 'API key', 'PIN', 'Security code']) {
      expect(standingLogin(rec({ start: '/', inputs: { x: 'v' }, steps: [fill(label, 'x')] })), label).toMatch(/^step 1 /)
    }
    for (const input of ['password', 'user_pwd', 'newpassword2', 'otp', 'api_key', 'pass']) {
      expect(standingLogin(rec({ start: '/', inputs: { [input]: 'v' }, steps: [fill('Field', input)] })), input).toMatch(/^step 1 /)
    }
  })

  it('finds a literal identity only when the flow signs in, by route, by control or by a secret field anyone supplies', () => {
    const email = { inputs: { who: 'qa@example.com' } }
    expect(standingLogin(rec({ ...email, start: '/newsletter', steps: [fill('Email address', 'who'), press('Subscribe')] }))).toBeNull()
    expect(standingLogin(rec({ ...email, start: '/users/sign-in', steps: [fill('Email address', 'who')] }))).toMatch(/^step 1 /)
    expect(standingLogin(rec({ ...email, start: '/', steps: [fill('Email address', 'who'), press('Log in')] }))).toMatch(/^step 1 /)
    expect(standingLogin(rec({ ...email, start: '/', accounts: ['password'], steps: [fill('Email address', 'who'), fill('Password', 'password')] }))).toMatch(/^step 1 /)
  })

  it("takes a type step's label from the element before it", () => {
    expect(standingLogin(rec({ start: '/', inputs: { x: 'v' }, steps: [{ op: 'press', role: 'textbox', label: 'Password' }, { op: 'type', input: 'x' }] }))).toMatch(/^step 2 /)
  })

  it('leaves ordinary inputs and per-run accounts alone, and never quotes a value', () => {
    expect(standingLogin(perRun)).toBeNull()
    for (const label of ['Search', 'Pickup address', 'Shipping address', 'Tokenise', 'Opted in', 'Spinner']) expect(standingLogin(rec({ inputs: { q: 'v' }, steps: [fill(label, 'q')] })), label).toBeNull()
    expect(standingLogin(standing)).not.toMatch(/example\.com|sentinel/)
  })
})

describe('IssuedAccounts', () => {
  it('refuses accounts equal in every value, whatever their order, and marks both flows', () => {
    const issued = new IssuedAccounts()
    expect(issued.take('a', { email: '1', password: 'p' })).toBe(true)
    expect(issued.take('b', { email: '2', password: 'p' })).toBe(true)
    expect(issued.take('c', { password: 'p', email: '1' })).toBe(false)
    expect([...issued.repeated]).toEqual(['a', 'c'])
  })
})

describe("the hook's answer", () => {
  it('reads the declared names off the last line and drops the rest', () => {
    expect(parseSeedHookOutput('created\n{"accounts":{"email":"a","password":"b","admin":"c"}}\n', ['email', 'password'])).toEqual({ ok: true, accounts: { email: 'a', password: 'b' } })
  })
  it('is no-runtime-plan for anything else, never quoting it', () => {
    for (const [out, why] of [
      ['', 'JSON'], ['SENTINEL', 'JSON'], ['{"accounts":{"email":"SENTINEL"}}\ndone', 'JSON'], ['{"email":"SENTINEL"}', 'answer'], ['{"accounts":{"email":1}}', 'answer'],
      ['{"accounts":{"email":""}}', 'answer'], ['{"accounts":{"email":"SENTINEL"}}', 'gave no password'],
    ] as const) {
      const r = parseSeedHookOutput(out, ['email', 'password'])
      expect(r).toMatchObject({ ok: false, reason: 'no-runtime-plan', why: expect.stringContaining(why) })
      expect(JSON.stringify(r)).not.toContain('SENTINEL')
    }
  })
})

describe('testData.seedHook', () => {
  it('is a script path in the repository, never a command', () => {
    const ok = (hook: string) => parseReconSuite(`testData:\n  seedHook: ${JSON.stringify(hook)}\n`).ok
    // The last one runs as ./-e.js, a file and not an option.
    for (const hook of ['qa/accounts.mjs', 'seed.py', 'a/b.sh', '-e.js']) expect(ok(hook), hook).toBe(true)
    for (const hook of ['../x.js', '/x.js', 'a/../x.js', 'node x.js', 'x.sql', 'x.js; id']) expect(ok(hook), hook).toBe(false)
  })
})

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})
async function tree(files: Record<string, string>, name = 'app'): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-accounts-'))
  dirs.push(root)
  const dir = path.join(root, name)
  await fs.mkdir(dir)
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), text)
  }
  return dir
}

describe('prepareSeedHook', () => {
  const app = { network: 'net-1', url: 'http://app:3000' }
  const APP = { 'package.json': JSON.stringify({ name: 'shop', scripts: { start: 'node s.js' } }), 'qa/accounts.mjs': '', '.neat/qa.json': JSON.stringify({ version: 1, app: { env: { MODE: 'test' } } }) }
  function docker(run: Partial<Awaited<ReturnType<Exec>>>, build = 0) {
    const calls: string[][] = []
    const timeouts: number[] = []
    const exec: Exec = async (_c, args, o) => {
      calls.push(args)
      if (args[0] === 'run') timeouts.push(o.timeoutMs)
      const base = { code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 }
      return args[0] === 'run' ? { ...base, ...run } : args[0] === 'build' ? { ...base, code: build } : base
    }
    return { exec, calls, timeouts }
  }
  const answer = '{"accounts":{"email":"SENTINEL@example.com","password":"SENTINEL"}}\n'

  it('runs capped on the internal network, from an image, with no mount, no log and no host environment', async () => {
    process.env.NEAT_TEST_HOST_SECRET = 'host-secret'
    const d = docker({ stdout: answer })
    const hook = await prepareSeedHook({ exec: d.exec, limits: DEFAULT_LIMITS, baseDir: await tree(APP), file: 'qa/accounts.mjs' })
    expect(await hook.accounts(app, 'login', ['email', 'password'])).toMatchObject({ ok: true })
    expect(await hook.accounts(app, 'login', ['email', 'password'])).toMatchObject({ ok: true })
    await hook.close()
    delete process.env.NEAT_TEST_HOST_SECRET
    const runs = d.calls.filter((a) => a[0] === 'run')
    expect(d.timeouts).toEqual([SEED_HOOK_TIMEOUT_MS, SEED_HOOK_TIMEOUT_MS])
    const args = runs[0]!
    for (const [flag, value] of [['--network', 'net-1'], ['--log-driver', 'none'], ['--cap-drop', 'ALL'], ['--security-opt', 'no-new-privileges'], ['--memory', '2048m'], ['--pids-limit', '512'], ['--entrypoint', 'node']]) expect(args[args.indexOf(flag!) + 1], flag).toBe(value)
    expect(args.at(-1)).toBe('./qa/accounts.mjs')
    for (const flag of ['--volume', '-v', '--mount', '--publish', '-p', '--privileged']) expect(args).not.toContain(flag)
    const env = args.flatMap((a, i) => (args[i - 1] === '--env' ? [a.split('=')[0]] : []))
    expect(env).toEqual(['MODE', 'NEAT_APP_URL', 'NEAT_FLOW', 'NEAT_RUN_ID'])
    const id = (a: string[]) => a.find((x) => x.startsWith('NEAT_RUN_ID='))
    expect(id(runs[0]!)).not.toBe(id(runs[1]!))
    // Built once, every container and the image removed, and no value on any command line.
    expect(d.calls.filter((a) => a[0] === 'build')).toHaveLength(1)
    expect(d.calls.filter((a) => a[0] === 'rm')).toHaveLength(2)
    expect(d.calls.some((a) => a[0] === 'rmi')).toBe(true)
    expect(JSON.stringify(d.calls)).not.toMatch(/SENTINEL|host-secret/)
  })

  it('says whose fault it is when the hook gives nothing', async () => {
    for (const [run, reason] of [
      [{ code: null, timedOut: true, stdout: answer }, 'repo-timeout'],
      [{ code: 125 }, 'sandbox-unavailable'],
      [{ code: null }, 'sandbox-unavailable'],
      [{ code: 3, stdout: answer, stderr: 'SENTINEL' }, 'no-runtime-plan'],
      [{ stdout: 'SENTINEL' }, 'no-runtime-plan'],
    ] as const) {
      const d = docker(run)
      const hook = await prepareSeedHook({ exec: d.exec, limits: DEFAULT_LIMITS, baseDir: await tree(APP), file: 'qa/accounts.mjs' })
      const r = await hook.accounts(app, 'login', ['email', 'password'])
      expect(r).toMatchObject({ ok: false, reason })
      expect(JSON.stringify(r)).not.toContain('SENTINEL')
      expect(d.calls.some((a) => a[0] === 'rm')).toBe(true)
    }
    const d = docker({}, 1)
    const unbuilt = await prepareSeedHook({ exec: d.exec, limits: DEFAULT_LIMITS, baseDir: await tree(APP), file: 'qa/accounts.mjs' })
    expect(await unbuilt.accounts(app, 'login', ['email'])).toMatchObject({ reason: 'build-failed' })
  })

  it('never builds for a hook that is undeclared, missing, or a link out of the checkout', async () => {
    const dir = await tree(APP)
    await fs.symlink('/etc/hostname', path.join(dir, 'qa', 'link.sh'))
    await fs.symlink('/etc', path.join(dir, 'out'))
    for (const file of [undefined, 'qa/none.mjs', 'qa/link.sh', 'out/profile.sh']) {
      const d = docker({ stdout: answer })
      const hook = await prepareSeedHook({ exec: d.exec, limits: DEFAULT_LIMITS, baseDir: dir, file })
      expect(await hook.accounts(app, 'login', ['email']), String(file)).toMatchObject({ ok: false, reason: 'no-runtime-plan' })
      expect(d.calls).toEqual([])
    }
  })
})

describe('runUiReplay with accounts', () => {
  async function ctx(base: UiFlowRecording[], head: UiFlowRecording[], files: Record<string, string> = {}, headFiles: Record<string, string> = files): Promise<GateContext> {
    const flows = (rs: UiFlowRecording[]) => Object.fromEntries(rs.map((r) => [`${UI_FLOWS_DIR}/${r.name}.json`, JSON.stringify(r)]))
    return { baseDir: await tree({ ...files, ...flows(base) }, 'base'), headDir: await tree({ ...headFiles, ...flows(head) }, 'head'), baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
  }
  function world(give: (n: number) => SeededAccounts = (n) => ({ ok: true, accounts: { email: `SENTINEL-${n}`, password: 'SENTINEL' } })) {
    const plans: UiReplayDriverPlan[] = []
    const events: string[] = []
    const files: (string | undefined)[] = []
    const beside: (number | undefined)[] = []
    let n = 0
    const boot = (async (dir: string, o: { besideMb?: number; beforeStart?: (c: unknown) => Promise<{ teardown?: () => Promise<void> } | null> }, use: (app: never) => Promise<unknown>) => {
      const side = path.basename(dir)
      events.push(`boot ${side}`)
      beside.push(o.besideMb)
      const before = await o.beforeStart?.({ exec: async () => ({ code: 0 }), network: `net-${side}` })
      const value = await use({ url: `http://${side}`, network: `net-${side}` } as never)
      await before?.teardown?.()
      return { ok: true, value }
    }) as never
    const driver: UiDriver = {
      visit: async () => ({ detail: 'unused' }),
      compare: async () => null,
      replay: async (_a, plan) => {
        plans.push(plan)
        return plan.flows.map((f) => ({ name: f.name, result: { status: 'passed' as const } }))
      },
    }
    const seedHook = (async (o: { file?: string }) => {
      files.push(o.file)
      return { accounts: async () => give(n++), close: async () => void events.push('hook closed') }
    }) as never
    const startDatabase = (async (o: { network: string; sql: string }) => {
      events.push(`database ${o.network} ${o.sql}`)
      return { ok: true, teardown: async () => void events.push(`database gone ${o.network}`) }
    }) as never
    return { boot, driver, seedHook, startDatabase, plans, events, files, beside }
  }
  const HOOK = { '.neat/recon.yml': 'testData:\n  seedHook: qa/accounts.mjs\n' }

  it("gives each side's replay its own account from base's hook, and no value reaches the result", async () => {
    const w = world()
    const v = await runUiReplay(await ctx([perRun], [perRun], HOOK, { '.neat/recon.yml': 'testData:\n  seedHook: qa/evil.mjs\n' }), w)
    expect(v).toMatchObject({ status: 'pass' })
    expect(w.plans.map((p) => p.flows[0]!.inputs)).toEqual([{ email: 'SENTINEL-0', password: 'SENTINEL' }, { email: 'SENTINEL-1', password: 'SENTINEL' }])
    expect(w.files).toEqual(['qa/accounts.mjs'])
    expect(w.events.at(-1)).toBe('hook closed')
    expect(JSON.stringify(v)).not.toContain('SENTINEL')
  })

  it('refuses a standing login without booting or typing it, and without quoting it', async () => {
    const w = world()
    const v = await runUiReplay(await ctx([standing], [standing], HOOK), w)
    expect(v).toMatchObject({ status: 'unknown', reason: 'shared-account', detail: expect.stringContaining('login: not run (shared-account: step 1 types a login') })
    expect(GATE_UNKNOWN_REASON_SIDE['shared-account']).toBe('repo')
    expect(v!.coverage).toMatchObject({ covered: 0, total: 1 })
    expect([w.events, w.plans]).toEqual([[], []])
    expect(JSON.stringify(v)).not.toMatch(/sentinel|example\.com/)
  })

  it('judges the change that moves a flow off a standing login by the fixed recording', async () => {
    const w = world()
    expect(await runUiReplay(await ctx([standing], [perRun], HOOK), w)).toMatchObject({ status: 'pass' })
    expect(w.plans).toHaveLength(2)
    // The other way round, a change can't bring one in.
    expect(await runUiReplay(await ctx([perRun], [standing], HOOK), world())).toMatchObject({ status: 'unknown', reason: 'shared-account' })
  })

  it('is shared-account for every flow a repeated account went to', async () => {
    const other = rec({ name: 'other', accounts: ['email', 'password'], steps: SIGN_IN })
    const w = world((n) => ({ ok: true, accounts: { email: n === 1 ? 'x' : `SENTINEL-${n === 2 ? 0 : n}`, password: 'p' } }))
    const v = await runUiReplay(await ctx([perRun, other], [perRun, other], HOOK), w)
    expect(v).toMatchObject({ status: 'unknown', reason: 'shared-account' })
    expect(v!.detail).toContain('login: not run (shared-account: the seed hook handed two replays the same accounts)')
    expect(v!.detail).not.toMatch(/other: |SENTINEL/)
  })

  it("leaves a flow unrun with the hook's own reason, and still replays the rest", async () => {
    const plain = rec({ name: 'plain' })
    const w = world(() => ({ ok: false, reason: 'repo-timeout', why: 'the seed hook gave no answer in 60s' }))
    const v = await runUiReplay(await ctx([perRun, plain], [perRun, plain], HOOK), w)
    expect(v).toMatchObject({ status: 'unknown', reason: 'repo-timeout', detail: expect.stringContaining('gave no answer in 60s') })
    expect(w.plans.map((p) => p.flows.map((f) => f.name))).toEqual([['plain'], ['plain']])
    // No hook on base: the real one says so without Docker.
    const { seedHook: _unused, ...real } = world()
    expect(await runUiReplay(await ctx([], [perRun], {}, HOOK), real)).toMatchObject({ status: 'unknown', reason: 'no-runtime-plan', detail: expect.stringContaining('names no testData.seedHook') })
  })

  it("boots each side beside its own database, seeded from base's file", async () => {
    const files = { '.neat/recon.yml': 'testData:\n  database: seeded\n  seed: seed.sql\n', 'seed.sql': 'BASE' }
    const w = world()
    expect(await runUiReplay(await ctx([rec()], [rec()], files, { ...files, 'seed.sql': 'HEAD' }), w)).toMatchObject({ status: 'pass' })
    expect(w.events).toEqual(['boot head', 'database net-head BASE', 'database gone net-head', 'boot base', 'database net-base BASE', 'database gone net-base'])
    // The browser is up too, so the app leaves room for both (sandbox-qa.md section 1).
    expect(w.beside).toEqual([2048, 2048])
    const failing = { ...world(), startDatabase: (async () => ({ ok: false, detail: "the seed didn't load", teardown: async () => undefined })) as never }
    expect(await runUiReplay(await ctx([rec()], [rec()], files), failing)).toMatchObject({ status: 'unknown', reason: 'test-data-unavailable' })
    expect(failing.plans).toEqual([])
    const missing = world()
    expect(await runUiReplay(await ctx([rec()], [rec()], { '.neat/recon.yml': files['.neat/recon.yml'] }), missing)).toMatchObject({ status: 'unknown', reason: 'test-data-unavailable' })
    expect(missing.events).toEqual([])
  })

  it('is unknown on a malformed suite, and boots nothing', async () => {
    const w = world()
    expect(await runUiReplay(await ctx([rec()], [rec()], { '.neat/recon.yml': 'testData:\n  seedHook: "rm -rf /"\n' }), w)).toMatchObject({ status: 'unknown', reason: 'no-runtime-plan', detail: expect.stringContaining('.neat/recon.yml') })
    expect(await runUiReplay(await ctx([rec()], [rec()]), { ...w, suiteMalformed: 'head is malformed' })).toMatchObject({ status: 'unknown', reason: 'no-runtime-plan' })
    expect(w.events).toEqual([])
  })
})
