import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GateConditionSchema, NodeType, type GateRunRecord } from '@neat.is/types'
import { MultiDirectedGraph } from 'graphology'
import { evaluateGateProviders, type GateConditionProvider, type GateContext, type GateProviderResult } from '../src/gate-providers.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { conditionsOf } from '../src/recon-worker.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'
import { inOrder } from '../src/sandbox/app.js'
import { readPlainFile, writeInCopy } from '../src/sandbox/context.js'
import { planMigrations, planSeed, seedFor } from '../src/sandbox/empty-database.js'
import { exampleSettingsWay, stoppedByKeyAlone } from '../src/sandbox/second-way.js'
import { currentSettingsRun, portSetting, withoutSchemaCommands } from '../src/sandbox/settings-run.js'
import { sandboxOpenApiProvider } from '../src/sandbox/openapi-provider.js'
import { sandboxStepsProvider } from '../src/sandbox/steps-provider.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

/** What a made-up repo needs to work. `broken` never works. */
interface Behaviour {
  needs?: string[]
  database?: boolean
  broken?: boolean
  migrationsFail?: boolean
  /** A setting its migrations stop without. */
  migrationsNeed?: string
  /** What its app prints on stdout, after what it prints on stderr. */
  then?: string
  /** A command its tests call and the image doesn't have. */
  absent?: string
  /** What the app prints when it stops for want of a setting. */
  says?: string
  /** What its app answers at `/x`. */
  answers?: number
  /** The port its app listens on, itself or in a setting. Every port answers when it isn't set. */
  listens?: number | string
  /** How its first runs of the tests, or starts of the app, end whatever else is set; then as the rest says. */
  turns?: Array<'works' | 'broken' | 'refused' | 'killed'>
}
interface Side extends Behaviour {
  example?: string
  files?: Record<string, string>
  scripts?: Record<string, string>
}
async function checkout(side: Side): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-way-'))
  dirs.push(dir)
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'made-up', version: '1.0.0', scripts: { test: 'node --test', start: 'node s.js', build: 'prisma db push && next build', 'db:migrate': 'x', ...side.scripts } }),
    'behaviour.json': JSON.stringify(side),
    ...(side.example === undefined ? {} : { '.env.example': side.example }),
    ...side.files,
  }
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  for (const args of [['init', '-q'], ['add', '-A', '-f'], ['-c', 'user.email=t@neat.local', '-c', 'user.name=t', 'commit', '-qm', 'x']]) expect(spawnSync('git', args, { cwd: dir }).status).toBe(0)
  return dir
}

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, stdout: '', stderr: '', timedOut: false, durationMs: 10, ...over })

/** A Docker that builds a side by reading its context, and runs what `behaviour.json` says it does. */
function docker() {
  const images = new Map<string, { side: Side; env: Record<string, string>; build: string }>()
  const exited = new Map<string, { err: string; out?: string; code?: number }>()
  const turned = new Map<string, number>()
  let answering: Side = {}
  let listening: number | undefined
  const asked: number[] = []
  const log: string[] = []
  const exec: Exec = async (_cmd, args) => {
    const after = (flag: string): string => args[args.indexOf(flag) + 1]!
    if (args[0] === 'build') {
      const dir = args[args.length - 1]!
      const side = await fs.readFile(path.join(dir, 'behaviour.json'), 'utf8').then((t) => JSON.parse(t) as Side, () => ({}))
      const text = await fs.readFile(after('--file'), 'utf8')
      const env = Object.fromEntries([...text.matchAll(/^ENV (\w+)="(.*)"$/gm)].map((m) => [m[1]!, m[2]!]))
      const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8').catch(() => '{"scripts":{}}')) as { scripts: { build: string } }
      images.set(after('--tag'), { side, env, build: pkg.scripts.build })
      return ok()
    }
    if (args[0] === 'logs') {
      const { err = '', out = '' } = exited.get(args[args.length - 1]!) ?? {}
      const timed = (text: string, second: number): string => text.split('\n').slice(0, -1).map((l, i) => `2026-01-01T00:00:0${second}.${String(i).padStart(9, '0')}Z ${l}\n`).join('')
      return ok({ stderr: timed(err, 1), stdout: timed(out, 2) })
    }
    if (args[0] === 'inspect') {
      const name = args[args.length - 1]!
      if (args.join(' ').includes('OOMKilled')) return ok({ stdout: 'false\n' })
      return ok({ stdout: exited.has(name) ? `false ${exited.get(name)!.code ?? 1}\n` : 'true 0\n' })
    }
    if (args[0] === 'image') return ok({ stdout: 'null|{"5432/tcp":{}}\n' })
    if (args[0] !== 'run') return ok()
    const tag = args.find((a) => images.has(a) && a !== after('--name'))
    const at = args.lastIndexOf(tag ?? '')
    const image = tag ? images.get(tag) : images.get(after('--name'))
    const command = args.slice((tag ? at : args.lastIndexOf(after('--name'))) + 1).join(' ')
    if (!image) {
      if (args.some((a) => a.startsWith('postgres:'))) log.push('database')
      const requests = args[args.length - 1]!
      if (requests.startsWith('[')) {
        const port = Number(new URL(args[args.length - 2]!).port)
        asked.push(port)
        if (listening !== undefined && port !== listening) return ok({ stdout: JSON.stringify((JSON.parse(requests) as unknown[]).map(() => ({ status: null }))) })
      }
      return ok({ stdout: requests.startsWith('[') ? JSON.stringify((JSON.parse(requests) as Array<{ path: string }>).map((q) => ({ status: q.path === '/x' ? (answering.answers ?? 200) : 200 }))) : '' })
    }
    const db = after('--network').startsWith('container:')
    if (command.includes('seed')) log.push(`seed ${command}`)
    if (command.includes('seed')) return ok({ code: image.side.scripts?.[command.split(' ').at(-1)!] ? 0 : 1 })
    if (command.includes('db:migrate')) {
      log.push('migrations')
      return ok({ code: image.side.migrationsFail || (image.side.migrationsNeed && !image.env[image.side.migrationsNeed]) ? 1 : 0 })
    }
    if (command.includes('command -v')) return ok({ stdout: `${image.side.absent ?? ''}\n` })
    const app = args.includes('--detach')
    const missing = (image.side.needs ?? []).filter((n) => !image.env[n])
    const key = JSON.stringify(image.side)
    const nth = turned.get(key) ?? 0
    turned.set(key, nth + 1)
    const turn = image.side.turns?.[nth]
    if (turn === 'refused') return log.push(`${app ? 'app' : 'tests'}: refused`), ok({ code: 125 })
    const works = turn ? turn === 'works' : !image.side.broken && missing.length === 0 && (!image.side.database || db)
    if (app) {
      answering = image.side
      const { listens } = image.side
      const given = (name: string): string | undefined => image.env[name] ?? args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1)
      listening = typeof listens === 'string' ? Number(given(listens)) : listens
    }
    log.push(`${app ? 'app' : 'tests'}${Object.keys(image.env).length > 0 ? ' with settings' : ''}${db ? ' on a database' : ''}: ${works}`)
    if (turn === 'killed') return app ? (exited.set(after('--name'), { err: '', code: 137 }), ok()) : ok({ code: 137 })
    if (app && !works) exited.set(after('--name'), missing.length > 0 && !image.side.broken ? { err: image.side.says ?? `Error: ${missing[0]} is required\n`, out: image.side.then } : { err: 'TypeError: x is not a function\n' })
    return ok({ code: app || works ? 0 : 1, stderr: !app && image.side.absent ? `sh: 1: ${image.side.absent}: not found\n` : '' })
  }
  return { exec, log, images, asked }
}

const routes = (): GateContext['headGraph'] => {
  const g = new MultiDirectedGraph()
  g.addNode('route:x', { id: 'route:x', type: NodeType.RouteNode, name: 'GET /x', service: 'made-up', method: 'GET', pathTemplate: '/x', path: 's.js' })
  return g as unknown as GateContext['headGraph']
}
type Wrap = (exec: Exec) => Exec
type Check = 'tests' | 'routes' | 'openapi' | 'steps'
const provide = (check: Check, exec: Exec): GateConditionProvider =>
  ({
    tests: () => sandboxTestsProvider({ exec }),
    routes: () => sandboxRoutesProvider({ exec }),
    openapi: () => sandboxOpenApiProvider({ exec, policies: [{ id: 'spec', name: 'spec', severity: 'error', onViolation: 'block', rule: { type: 'openapi', spec: 'openapi.yaml' } }] }),
    steps: () => sandboxStepsProvider({ exec }),
  })[check]()
const ASKED = {
  'openapi.yaml': "openapi: 3.0.3\ninfo: { title: x, version: '1' }\npaths:\n  /x:\n    get:\n      responses: { '200': { description: ok } }\n",
  '.neat/qa.json': JSON.stringify({ steps: [{ name: 'reads x', request: { method: 'GET', path: '/x' }, expect: { status: 200 } }] }),
}
async function gate(check: Check, base: Side, head: Side, changedPaths: string[] = [], o: { wrap?: Wrap; prepare?: (ctx: GateContext) => Promise<void>; provider?: (exec: Exec) => GateConditionProvider } = {}) {
  const { exec: plain, log, images, asked } = docker()
  const exec = o.wrap ? o.wrap(plain) : plain
  const ctx = { baseDir: await checkout(base), headDir: await checkout(head), baseGraph: routes(), headGraph: routes(), changedPaths } as unknown as GateContext
  await o.prepare?.(ctx)
  const { evaluated } = await evaluateGateProviders([o.provider?.(exec) ?? provide(check, exec)], ctx, { again: exampleSettingsWay({ exec }) })
  const c = evaluated[0]!.condition
  // Whatever the check and the status: the field is there exactly when the note says what it ran with, and reaches the verdict and the callback.
  const note = c.coverage?.note ?? ''
  const says = /(?:ran with|started once with|starts with) \S/.test(note)
  expect(c.ranWith, note).toEqual(says ? ['example-settings', ...(note.includes('an empty Postgres') ? ['empty-database'] : [])] : undefined)
  expect(c.setBeforeDeploy !== undefined, note).toBe(c.status === 'pass' && note.includes('before you deploy'))
  const verdict = { conditions: [GateConditionSchema.parse(c)], findings: [], passed: false }
  expect(verdict.conditions[0]!.ranWith).toEqual(c.ranWith)
  expect(verdict.conditions[0]!.setBeforeDeploy).toEqual(c.setBeforeDeploy)
  const sent = conditionsOf({ verdict } as unknown as GateRunRecord)[0]!
  expect([sent.ranWith, sent.setBeforeDeploy]).toEqual([c.ranWith, c.setBeforeDeploy])
  return { ...c, log, images, asked }
}

const EXAMPLE = 'DATABASE_URL=postgres://<USER>:<PASS>@localhost:5432/<DB>\nMODE=dev\nAUTH_SECRET=\n'

describe('the tests check with a repo’s example settings (neat#2485)', () => {
  it('passes a change nothing could judge before, and says what it ran with', async () => {
    const side: Side = { example: EXAMPLE, needs: ['MODE', 'AUTH_SECRET'], database: true }
    const r = await gate('tests', side, side)
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toBe("ran with .env.example and an empty Postgres; after the repo's own migrations; NEAT made up `AUTH_SECRET`")
    expect(r.log).toEqual(['tests: false', 'tests: false', 'database', 'migrations', 'tests with settings on a database: true', 'database', 'migrations', 'tests with settings on a database: true'])
  })

  it('fails a break on the same repo, on every run', async () => {
    const side: Side = { example: EXAMPLE, needs: ['MODE'], database: true }
    const r = await gate('tests', side, { ...side, broken: true })
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toMatch(/they pass on base, and fail again on a second run/)
    // Head's first run and its second each had a database of their own.
    expect(r.log.filter((l) => l === 'database')).toHaveLength(3)
  })

  it('names a command the sandbox lacks only when base, run with the same settings, found it', async () => {
    const base = { needs: ['APP_MODE'], example: 'APP_MODE=test\n' }
    const onlyHead = await gate('tests', base, { ...base, broken: true, absent: 'jq' })
    expect(onlyHead.status).toBe('fail')
    expect(onlyHead.detail).toContain('`jq`')
    const both = await gate('tests', { ...base, absent: 'jq' }, { ...base, broken: true, absent: 'jq' })
    expect(both.status).toBe('fail')
    expect(both.detail).not.toContain('jq')
  })

  it('fails migrations that work on base and not on head', async () => {
    const side: Side = { example: EXAMPLE, database: true }
    const r = await gate('tests', side, { ...side, migrationsFail: true })
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toContain("the repo's own migrations failed on an empty database")
  })

  it('stays unknown, with the reason it had, when base still gets nowhere', async () => {
    const side: Side = { example: EXAMPLE, broken: true }
    const r = await gate('tests', side, side)
    expect(r).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
    expect(r.detail).toContain('NEAT also tried .env.example and an empty Postgres')
    expect(r.coverage).toBeUndefined()
  })

  it.each<[string, Side, Side, string, string[]]>([
    ['a pass', { example: EXAMPLE }, { example: EXAMPLE }, 'pass', ['tests: true']],
    ['a fail', { example: EXAMPLE }, { example: EXAMPLE, broken: true }, 'fail', ['tests: false', 'tests: true', 'tests: false']],
    ['a repo with no example', { broken: true }, { broken: true }, 'unknown', ['tests: false', 'tests: false']],
  ])('runs nothing more for %s', async (_what, base, head, status, log) => {
    const r = await gate('tests', base, head)
    expect(r.status, r.detail).toBe(status)
    expect(r.log).toEqual(log)
    expect(r.detail).not.toMatch(/ran with|also tried/)
  })

  it('passes a change that adds a setting, and names it to set before deploying', async () => {
    const r = await gate('tests', { example: 'MODE=dev\n' }, { example: 'MODE=dev\nNEW_MODE=fast\n', needs: ['NEW_MODE'] })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toBe('needs `NEW_MODE` set before you deploy; ran with .env.example')
  })

  it('does the same on top of the settings base needed', async () => {
    const side: Side = { example: EXAMPLE, needs: ['MODE'], database: true }
    const r = await gate('tests', side, { ...side, example: `${EXAMPLE}NEW_MODE=fast\n`, needs: ['MODE', 'NEW_MODE'] })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toContain('needs `NEW_MODE` set before you deploy')
  })

  it('stays a fail that names an outside key the change adds, and never hides a break beside it', async () => {
    for (const broken of [false, true]) {
      const r = await gate('tests', { example: 'MODE=dev\n' }, { example: 'MODE=dev\nMAIL_API_KEY=\n', needs: ['MAIL_API_KEY'], broken })
      expect(r.status, r.detail).toBe('fail')
      expect(r.coverage?.note).toBe("needs `MAIL_API_KEY`, which NEAT doesn't make up, and that may be why")
    }
  })

  it('stays a fail when the example does not name the setting, and says which the code reads', async () => {
    const files = { 'a.js': 'module.exports = process.env.NEW_MODE\n' }
    const r = await gate('tests', { example: 'MODE=dev\n' }, { example: 'MODE=dev\n', needs: ['NEW_MODE'], files }, ['a.js'])
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toContain("this change's code reads `NEW_MODE` from the environment")
  })

  it('names at most three settings and fits what the control plane takes', async () => {
    const names = [1, 2, 3, 4, 5].map((i) => `NEW_${i}_${'X'.repeat(50)}`)
    const r = await gate('tests', { example: 'A=1\n' }, { example: `A=1\n${names.map((n) => `${n}=v\n`).join('')}`, needs: names })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage!.note.length).toBeLessThanOrEqual(200)
    expect(r.coverage!.note).toMatch(/^needs `NEW_1_X+`, `NEW_2_X+` and 3 more set before you deploy/)
  })
})

describe('a check that boots the app, with example settings (neat#2485)', () => {
  it('starts it on both sides, on a database, with the build’s schema command left out', async () => {
    const side: Side = { example: EXAMPLE, needs: ['AUTH_SECRET'], database: true }
    const r = await gate('routes', side, side)
    expect(r.status, r.detail).toBe('pass')
    expect(r.detail).toContain("the build script's schema commands were left out")
    expect([...r.images.values()].map((i) => i.build)).toContain('next build')
  })

  it('runs nothing more when head starts today', async () => {
    const r = await gate('routes', { example: EXAMPLE }, { example: EXAMPLE })
    expect(r.status).toBe('pass')
    expect(r.log).toEqual(['app: true'])
  })

  it('fails migrations only head breaks', async () => {
    const side: Side = { example: EXAMPLE, database: true }
    const r = await gate('routes', side, { ...side, migrationsFail: true })
    expect(r.status, r.detail).toBe('fail')
    expect(r.reason).toBeUndefined()
  })

  it('passes a change that adds a setting, and names it', async () => {
    const r = await gate('routes', { example: 'A=1\n' }, { example: 'A=1\nNEW_MODE=fast\n', needs: ['NEW_MODE'] })
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toContain('needs `NEW_MODE` set before you deploy')
  })

  it('is unknown when the app stops only at an outside key the change adds', async () => {
    const r = await gate('routes', { example: 'A=1\n' }, { example: 'A=1\nMAIL_API_KEY=\n', needs: ['MAIL_API_KEY'] })
    expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited' })
    expect(r.coverage?.note).toBe("needs `MAIL_API_KEY` to start: NEAT doesn't make up keys for outside services")
  })

  it.each<[string, Side]>([
    ['it also breaks for another reason', { says: 'Error: MAIL_API_KEY is required\nError: relation "users" does not exist\n' }],
    ['it breaks for another reason and never names the key', { broken: true }],
    ['the same line says something else is wrong', { says: "Error: MAIL_API_KEY missing: Cannot find module './mail'\n" }],
    ['the same line says so in other words', { says: 'Error: MAIL_API_KEY missing, users table gone\n' }],
    ['the next line says so without calling it an error', { says: 'Error: MAIL_API_KEY is required\nrelation "users" does not exist\n' }],
    ['another setting is missing too', { says: 'Error: MAIL_API_KEY and OTHER_MODE are required\n' }],
    ['it only mentions the key', { says: 'using MAIL_API_KEY from the environment\n' }],
    ['it says nothing', { says: '' }],
  ])('is a fail that mentions the key when %s', async (_what, more) => {
    const r = await gate('routes', { example: 'A=1\n' }, { example: 'A=1\nMAIL_API_KEY=\n', needs: ['MAIL_API_KEY'], ...more })
    expect(r.status, r.detail).toBe('fail')
    expect(r.coverage?.note).toContain('`MAIL_API_KEY`')
  })

  it('never fails a change that does nothing, or that only names a key its app runs without', async () => {
    const warns: Side = { example: 'A=1\n', needs: ['MAIL_API_KEY'], says: 'MAIL_API_KEY is not set\nlistening\n' }
    expect((await gate('routes', warns, warns)).status).toBe('unknown')
    const works: Side = { example: 'A=1\n' }
    const named: Side = { example: 'A=1\nMAIL_API_KEY=\n' }
    expect((await gate('routes', works, named)).status).toBe('pass')
    // A machine too busy to start either app, once head has failed to start twice.
    let boots = 0
    const r = await gate('routes', works, { ...named, broken: true }, [], {
      wrap: (exec) => async (c, a, o) => (a[0] === 'run' && a.includes('--detach') && !a.some((x) => x.startsWith('postgres:')) && ++boots === 4 ? ok({ code: 1 }) : exec(c, a, o)),
    })
    expect(boots).toBe(4)
    expect(r.status, r.detail).toBe('unknown')
  })

  it('stays as it is today when the example does not add the key', async () => {
    const r = await gate('routes', { example: 'A=1\nMAIL_API_KEY=\n' }, { example: 'A=1\nMAIL_API_KEY=\n', needs: ['MAIL_API_KEY'] })
    expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited' })
  })
})

describe('an image NEAT gives another user', () => {
  const from = (user: string): Pick<Side, 'files' | 'scripts'> => ({ files: { Dockerfile: `FROM node:22-slim\nCOPY . .\n${user && `USER ${user}\n`}CMD ["node","s.js"]\n` }, scripts: { start: undefined as unknown as string } })
  /** Says which user each image asks for, as Docker does. */
  const asks: Wrap = (exec) => {
    const users = new Map<string, string>()
    return async (cmd, args, o) => {
      if (args[0] === 'build') users.set(args[args.indexOf('--tag') + 1]!, /^USER (\w+)/m.exec(await fs.readFile(args[args.indexOf('--file') + 1]!, 'utf8'))?.[1] ?? '')
      if (args[0] === 'image' && args.includes('{{.Config.User}}')) return ok({ stdout: `${users.get(args.at(-1)!) ?? ''}\n` })
      return exec(cmd, args, o)
    }
  }
  const why = "NEAT runs this change's image as another user than it asks for, and not base's; that may be why"
  const adds: Side = { example: 'A=1\nMAIL_API_KEY=\n', needs: ['MAIL_API_KEY'], says: 'list not found\n' }
  // The base's user, head's, and whether NEAT changed head's only.
  it.each([['1000', 'app', true], ['1000', '', true], ['1000', '1001', false], ['', '', false], ['app', '1000', false]])('never fails a head that stops when only head got one: base "%s", head "%s"', async (base, head, only) => {
    const r = await gate('routes', { example: 'A=1\n', ...from(base) }, { ...adds, ...from(head) }, [], { wrap: asks })
    expect([r.status, r.reason], r.detail).toEqual(only ? ['unknown', 'sandbox-unavailable'] : ['fail', undefined])
    if (only) {
      expect(r.coverage?.note).toBe(`${why}; ran with .env.example`)
      expect(r.detail).toContain(why)
    } else expect(r.detail).not.toContain(why)
  })

  it('never fails a head that starts and then errors, either', async () => {
    for (const [user, status] of [['app', 'unknown'], ['1001', 'fail']] as const) {
      // Neither starts without the settings.
      const r = await gate('routes', { example: 'A=1\n', turns: ['broken'], ...from('1000') }, { example: 'A=1\n', turns: ['broken'], answers: 500, ...from(user) }, [], { wrap: asks })
      expect(r.status, r.detail).toBe(status)
    }
  })
})

describe('an app that says what stopped it', () => {
  const on = (text: string, stream: 'stdout' | 'stderr' = 'stderr', at = 0) => text.split('\n').slice(0, -1).map((l, i) => ({ text: l, at: at + i, stream }))
  it.each([
    'Error: NEW_KEY is required\n    at Object.<anonymous> (/app/s.js:3:9)\n\nNode.js v22.1.0\n',
    "> x@1.0.0 start\n> node s.js\n\n/app/s.js:1\nif (!process.env.NEW_KEY) throw new Error('NEW_KEY is required')\n                          ^\n\nError: NEW_KEY is required\n    at x (/app/s.js:1:33)\n\nNode.js v26.1.0\nnpm error Lifecycle script `start` failed with error:\nnpm error code 1\nnpm error path /app\nnpm error command failed\nnpm error command sh -c node s.js\n",
    'Invalid environment variables: {\n  NEW_KEY: [ "Required" ]\n}\n',
    'Invalid environment variables:\n  NEW_KEY\n',
    'KeyError: NEW_KEY not set\n',
    "KeyError: 'NEW_KEY'\n",
    'Missing required environment variable: NEW_KEY\n',
    'Error: Please provide a valid NEW_KEY in the environment\n',
    'Missing NEW_KEY\n ELIFECYCLE  Command failed with exit code 1.\n',
    'Missing NEW_KEY\nerror Command failed with exit code 1.\ninfo Visit https://yarnpkg.com/en/docs/cli/run for documentation about this command.\n',
  ])('is read as the key alone: %j', (out) => expect(stoppedByKeyAlone(on(out), ['NEW_KEY'])).toBe(true))

  it('counts a line of the other stream too close to order as after the key', () => {
    const key = on('NEW_KEY is not set\n', 'stderr', 1_000_000)
    const said = (at: number) => on('starting\n', 'stdout', at)
    expect(stoppedByKeyAlone([...said(900_000), ...key], ['NEW_KEY'])).toBe(true)
    expect(stoppedByKeyAlone([...said(1_000_000), ...key], ['NEW_KEY'])).toBe(false)
    expect(stoppedByKeyAlone([...said(995_000), ...key], ['NEW_KEY'])).toBe(false)
  })

  it.each([
    'Error: MY_NEW_KEY is required\n',
    'Error: NEW_KEY is required\nWarning: could not load ./x\n',
    "TypeError: Cannot read properties of undefined (reading 'NEW_KEY')\n",
    'Invalid environment variables: {\n  NEW_KEY: [ "Required" ],\n  OTHER_KEY: [ "Required" ]\n}\n',
    '',
    // An app that warns about the key and carries on to another break.
    'NEW_KEY is not set\nnpm error Missing script: "serve"\nnpm error\n',
    'NEW_KEY is not set\n ELIFECYCLE  TypeError: x is not a function\n',
    'npm error Missing script: "serve"\nNEW_KEY is not set\n',
    'Missing NEW_KEY\nSegmentation fault (core dumped)\n',
    'Missing NEW_KEY\nPort 3000 is already in use\n',
    'Missing NEW_KEY\nKilled\n',
    'NEW_KEY is not set\nDatabase schema is out of date\n',
    'NEW_KEY is not set\nlistening on 3000\n',
    // Brackets and frames that aren't part of that error.
    'NEW_KEY is not set\n}\n',
    'Invalid environment variables: {\n  NEW_KEY: [ "Required" ]\n}\n}\n',
    'NEW_KEY is not set\nNode.js v26.1.0\n    at x (/app/s.js:1:33)\n',
    'NEW_KEY is not set\nnpm error code 1\nNEW_KEY is not set\n',
  ])('is not: %j', (out) => expect(stoppedByKeyAlone(on(out), ['NEW_KEY'])).toBe(false))
})

describe('what an app printed, in order', () => {
  it('joins the two streams by when Docker recorded each line', () => {
    expect(inOrder('2026-01-01T00:00:01.5Z b\n2026-01-01T00:00:03Z d\n', '2026-01-01T00:00:01.25Z a\n2026-01-01T00:00:02.000001Z   c\n')!.map((l) => l.text)).toEqual(['a', 'b', '  c', 'd'])
    expect(inOrder('', '')).toEqual([])
  })
  it('gives no answer for a line with no time', () => expect(inOrder('b\n', '2026-01-01T00:00:01Z a\n')).toBeNull())
})

describe('what the review of the second way found (neat#2496)', () => {
  const linked = (name: string, to: string) => async (ctx: GateContext): Promise<void> => {
    await fs.rm(path.join(ctx.headDir, name), { force: true })
    await fs.symlink(to, path.join(ctx.headDir, name))
    spawnSync('git', ['add', '-A'], { cwd: ctx.headDir })
  }
  const outside = async (text: string): Promise<string> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-outside-'))
    dirs.push(dir)
    await fs.writeFile(path.join(dir, 'file'), text)
    return path.join(dir, 'file')
  }

  it('never writes through a link the repo put in its checkout', async () => {
    const ignore = await outside('HOST FILE\n')
    const side: Side = { example: 'MODE=dev\n', needs: ['MODE'] }
    await gate('tests', side, side, [], { prepare: linked('.dockerignore', ignore) })
    expect(await fs.readFile(ignore, 'utf8')).toBe('HOST FILE\n')

    const text = JSON.stringify({ name: 'v', scripts: { start: 'node s.js', test: 'x', build: 'prisma db push && x' } })
    const pkg = await outside(text)
    const db: Side = { example: EXAMPLE, needs: ['MODE'], database: true }
    await gate('routes', db, db, [], { prepare: linked('package.json', pkg) })
    expect(await fs.readFile(pkg, 'utf8')).toBe(text)
  })

  it('replaces a link in the file’s place and refuses a linked folder on the way', async () => {
    const file = await outside('HOST FILE\n')
    const copy = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-copy-'))
    dirs.push(copy)
    await fs.symlink(file, path.join(copy, '.env'))
    await fs.symlink(path.dirname(file), path.join(copy, 'dir'))
    expect(await readPlainFile(copy, '.env')).toBeNull()
    expect(await readPlainFile(copy, 'dir/file')).toBeNull()
    await writeInCopy(copy, '.env', 'A=1\n')
    expect(await readPlainFile(copy, '.env')).toBe('A=1\n')
    await writeInCopy(copy, 'new/folder/x', 'x')
    expect(await readPlainFile(copy, 'new/folder/x')).toBe('x')
    for (const rel of ['dir/file', 'dir/new', '../x', 'new']) await expect(writeInCopy(copy, rel, 'x'), rel).rejects.toThrow('could not be written')
    expect(await fs.readFile(file, 'utf8')).toBe('HOST FILE\n')
    expect(await fs.readdir(path.dirname(file))).toEqual(['file'])
  })

  it('is a fail when the other stream says something after the key', async () => {
    const r = await gate('routes', { example: 'A=1\n' }, { example: 'A=1\nMAIL_API_KEY=\n', needs: ['MAIL_API_KEY'], says: 'MAIL_API_KEY is not set\n', then: 'Database schema is out of date\n' })
    expect(r.status, r.detail).toBe('fail')
    expect(r.coverage?.note).toContain('`MAIL_API_KEY`')
  })

  /** Head's `nth` migration run ends this way; base's comes first. */
  const migration = (nths: number[], end: Partial<ExecResult>): Wrap => (exec) => {
    let n = 0
    return async (c, a, o) => (a[0] === 'run' && a.join(' ').includes('db:migrate') && nths.includes(++n) ? ok(end) : exec(c, a, o))
  }
  it.each<[string, Partial<ExecResult>]>([
    ['Docker could not start', { code: 125 }],
    ['ran out of time', { code: null, timedOut: true }],
    ['was killed', { code: 137 }],
  ])('never fails a change for a migration that %s', async (_what, end) => {
    const side: Side = { example: EXAMPLE, needs: ['MODE'], database: true }
    for (const check of ['tests', 'routes'] as const) {
      const r = await gate(check, side, side, [], { wrap: migration([2], end) })
      expect(r.status, r.detail).toBe('unknown')
    }
  })
  it('runs a failed migration again on a new database before it counts', async () => {
    const side: Side = { example: EXAMPLE, needs: ['MODE'], database: true }
    for (const check of ['tests', 'routes'] as const) {
      const once = await gate(check, side, side, [], { wrap: migration([2], { code: 1 }) })
      expect(once.status, once.detail).toBe('pass')
      const twice = await gate(check, side, side, [], { wrap: migration([2, 3], { code: 1 }) })
      expect(twice.status, twice.detail).toBe('fail')
    }
  })

  it('says so when the app starts on base with the settings and not with the change', async () => {
    const side: Side = { example: EXAMPLE, needs: ['MODE'], database: true }
    const r = await gate('routes', side, { ...side, broken: true })
    expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited' })
    expect(r.coverage?.note).toBe("base's app starts with .env.example and an empty Postgres, and this change's does not; after the repo's own migrations; NEAT made up `AUTH_SECRET`")
    expect(r.detail).toContain("base's app starts with them, and this change's does not")
  })

  it('does not pass a flaky break because the change also added a setting', async () => {
    let n = 0
    const third: Wrap = (exec) => async (c, a, o) => {
      const r = await exec(c, a, o)
      return a[0] === 'run' && r.code === 1 && ++n === 3 ? { ...r, code: 0 } : r
    }
    const r = await gate('tests', { example: 'A=1\n' }, { example: 'A=1\nLOG_LEVEL=info\n', broken: true }, [], { wrap: third })
    expect(n).toBe(4)
    expect(r.status, r.detail).toBe('fail')
  })

  it('does not pass one that is lucky twice either: without the setting it passes too', async () => {
    let n = 0
    const later: Wrap = (exec) => async (c, a, o) => {
      const r = await exec(c, a, o)
      return a[0] === 'run' && r.code === 1 && ++n >= 3 ? { ...r, code: 0 } : r
    }
    const r = await gate('tests', { example: 'A=1\n' }, { example: 'A=1\nLOG_LEVEL=info\n', broken: true }, [], { wrap: later })
    expect(n).toBe(5)
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'quarantined' })
    expect(r.detail).toContain('that made no difference')
    expect(r.detail).not.toContain('still did not work')
  })

  it('does not fail a change that renames or removes the seed script', async () => {
    const side: Side = { example: EXAMPLE, needs: ['MODE'], database: true, scripts: { seed: 'x' } }
    const renamed = await gate('tests', side, { ...side, scripts: { 'db:seed': 'x' } })
    expect(renamed.status, renamed.detail).toBe('pass')
    expect(renamed.log.filter((l) => l.startsWith('seed'))).toEqual(['seed npm run seed', 'seed npm run db:seed'])
    const removed = await gate('tests', side, { ...side, scripts: {} })
    expect(removed.status, removed.detail).toBe('pass')
  })

  it('does not make the database every Postgres already has', async () => {
    const example = 'DATABASE_URL=postgres://u:p@localhost/app\nADMIN_URL=postgres://u:p@localhost/postgres\nOTHER_URL=postgres://u:p@localhost/other\n'
    const made: string[] = []
    const side: Side = { example, needs: ['DATABASE_URL'], database: true }
    const r = await gate('tests', side, side, [], { wrap: (exec) => async (c, a, o) => (a[0] === 'exec' && a.includes('createdb') ? (made.push(a.at(-1)!), ok()) : exec(c, a, o)) })
    expect(r.status, r.detail).toBe('pass')
    expect(made).toEqual(['other', 'other'])
  })
})

// The rules every check's second way is held to, in one place in the code (`upheld`), and here for each check.
const CHECKS: Check[] = ['tests', 'routes', 'openapi', 'steps']
describe.each(CHECKS)('what holds for every check’s second way: %s', (check) => {
  const RAN = 'ran with .env.example and an empty Postgres'
  const needy: Side = { example: EXAMPLE, needs: ['MODE'], database: true, files: ASKED }
  const plain: Side = { example: 'A=1\n', files: ASKED }
  const adds = (more: Side): Side => ({ ...plain, example: 'A=1\nNEW_MODE=fast\n', ...more })
  // Head's runs before the setting is tried: the tests run twice before they fail.
  const failed: NonNullable<Side['turns']> = check === 'tests' ? ['broken', 'broken'] : ['broken']
  const broken = check === 'tests' ? { broken: true } : { answers: 500 }

  it('never fails a change that does nothing when the same thing fails on base', async () => {
    for (const more of [broken, { answers: 404 }]) {
      const r = await gate(check, { ...needy, ...more }, { ...needy, ...more })
      expect(r.status, r.detail).not.toBe('fail')
    }
  })

  it('passes a change that does nothing, and fails one that breaks what base passed, both saying what they ran with', async () => {
    const same = await gate(check, needy, needy)
    expect(same.status, same.detail).toBe('pass')
    const broke = await gate(check, needy, { ...needy, ...broken })
    expect(broke.status, broke.detail).toBe('fail')
    for (const r of [same, broke]) {
      expect(r.coverage?.note).toContain(RAN)
      expect(r.detail).toContain(RAN)
      expect(r.ranWith).toEqual(['example-settings', 'empty-database'])
    }
  })

  it('files no fail from a check that says nothing about base', async () => {
    // Under settings this one fails head and never looks at base.
    const silent = (exec: Exec): GateConditionProvider => {
      const real = provide(check, exec)
      return {
        ...real,
        run: async (ctx) => {
          const r = await real.run(ctx)
          if (check === 'tests' && currentSettingsRun() && r.status === 'fail') delete currentSettingsRun()!.onBase
          return currentSettingsRun() && r.status !== 'unknown' && ctx.headDir !== ctx.baseDir ? ({ name: check, status: 'fail', detail: 'it fails', evidence: {} } as GateProviderResult) : r
        },
      }
    }
    const r = await gate(check, needy, { ...needy, ...(check === 'tests' ? { broken: true } : {}) }, [], { provider: silent })
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'base-unrun', ranWith: ['example-settings', 'empty-database'] })
    expect(r.coverage?.note).toContain(RAN)
  })

  it('passes on a setting the change adds after two passes with it and a failure without it', async () => {
    const r = await gate(check, plain, adds({ needs: ['NEW_MODE'] }))
    expect(r.status, r.detail).toBe('pass')
    expect(r.coverage?.note).toContain('needs `NEW_MODE` set before you deploy; ran with .env.example')
    expect(r.setBeforeDeploy).toEqual(['NEW_MODE'])
    expect(r.log.slice(-3).map((l) => l.replace(/^\w+/, ''))).toEqual([' with settings: true', ' with settings: true', ': false'])
  })

  it('gives no pass whose settings it can not name', async () => {
    const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `NEW_${i}`)
    const long = 'N'.repeat(65)
    for (const [names, note] of [
      [many(20), undefined],
      [many(21), 'passes with 21 new settings, but NEAT can list only 20'],
      [['newMode'], "passes with `newMode` set, but NEAT can't list that name"],
      [['NEW_MODE', long], `passes with \`${'N'.repeat(64)}\` set, but NEAT can't list that name`],
      [['newMode', 'newKind'], "passes with `newMode` and `newKind` set, but NEAT can't list those names"],
    ] as const) {
      const r = await gate(check, plain, adds({ example: `A=1\n${names.map((n) => `${n}=v\n`).join('')}`, needs: [...names] }))
      expect(r, r.detail).toMatchObject(note ? { status: 'unknown', reason: 'sandbox-unavailable' } : { status: 'pass', setBeforeDeploy: names })
      if (!note) continue
      expect(r.setBeforeDeploy).toBeUndefined()
      expect(r.detail).toContain('it passes only with settings this change adds')
      // A check's own note may follow.
      expect(r.coverage?.note.startsWith(`${note}; ran with .env.example`), r.coverage?.note).toBe(true)
    }
  })

  it('does not credit the setting for a head that only failed at first', async () => {
    const r = await gate(check, plain, adds({ turns: failed }))
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'quarantined' })
    expect(r.coverage?.note).toBe('it passed with `NEW_MODE` and without, so that made no difference; ran with .env.example')
  })

  it.each(['refused', 'killed'] as const)('takes a last run that was %s for no answer', async (end) => {
    const r = await gate(check, plain, adds({ turns: [...failed, 'works', 'works', end, end] }))
    expect(r.status, r.detail).toBe('unknown')
    expect(r.detail).toContain('a last run without it gave no answer')
    expect(r.coverage?.note).toBe('it passed with `NEW_MODE`, and a run without gave no answer; ran with .env.example')
  })

  it('keeps the first answer when a second run with the setting does not pass', async () => {
    const r = await gate(check, plain, adds({ turns: [...failed, 'works', 'broken'] }))
    expect(r.status, r.detail).toBe(check === 'tests' ? 'fail' : 'unknown')
    expect(r.detail).toContain('it passed once and not a second time')
  })

  it('says both the setting and what base needed when a change adds one and still breaks', async () => {
    const r = await gate(check, needy, { ...needy, example: `${EXAMPLE}NEW_MODE=fast\n`, needs: ['MODE', 'NEW_MODE'], ...broken })
    expect(r.status, r.detail).toBe('fail')
    expect(r.coverage?.note).toContain(RAN)
    expect(r.coverage!.note.length).toBeLessThanOrEqual(200)
    expect(r.detail).toContain('NEW_MODE')
  })

  it('says both the outside key and what base needed when a change adds one and still breaks', async () => {
    const r = await gate(check, needy, { ...needy, example: `${EXAMPLE}MAIL_API_KEY=\n`, broken: true })
    expect(r.status, r.detail).toBe('fail')
    expect(r.coverage?.note).toContain('`MAIL_API_KEY`')
    expect(r.coverage?.note).toContain(RAN)
  })

  it('passes a change whose migrations read the setting it adds too, and fails one whose migrations want an outside key', async () => {
    const mode = await gate(check, needy, { ...needy, example: `${EXAMPLE}NEW_MODE=fast\n`, migrationsNeed: 'NEW_MODE' })
    expect(mode.status, mode.detail).toBe('pass')
    expect(mode.coverage?.note).toContain(`needs \`NEW_MODE\` set before you deploy; ${RAN}`)
    const key = await gate(check, needy, { ...needy, example: `${EXAMPLE}MAIL_API_KEY=\n`, migrationsNeed: 'MAIL_API_KEY' })
    expect(key.status, key.detail).toBe('fail')
    expect(key.detail).toContain('migrations')
    expect(key.coverage?.note).toContain('`MAIL_API_KEY`')
    expect(key.coverage?.note).toContain(RAN)
  })

  it('never says a value', async () => {
    const secret: Side = { example: 'TOKEN=s3cretvalue\nSHORT=zq9\n', needs: ['TOKEN'], files: ASKED }
    const names: Wrap = (exec) => async (c, a, o) => {
      const r = await exec(c, a, o)
      return a[0] === 'run' && r.code === 1 ? { ...r, stdout: 'TAP version 13\nnot ok 1 - connects with s3cretvalue and zq9\n# tests 1\n# fail 1\n' } : r
    }
    const { images: _images, log: _log, ...r } = await gate(check, secret, { ...secret, ...broken }, [], { wrap: names })
    expect(r.status, r.detail).toBe('fail')
    expect(JSON.stringify(r)).not.toMatch(/s3cretvalue|zq9/)
    if (check === 'tests') expect(r.detail).toContain('connects with (TOKEN) and (SHORT)')
  })
})

describe('the second way’s smaller rules (neat#2496)', () => {
  it('has none for steps on a compose topology', async () => {
    const side: Side = { example: 'MODE=dev\n', needs: ['MODE'], files: { ...ASKED, 'compose.yaml': 'services:\n  app:\n    build: .\n' } }
    const { exec, log } = docker()
    const ctx = { baseDir: await checkout(side), headDir: await checkout(side), baseGraph: routes(), headGraph: routes(), changedPaths: [] } as unknown as GateContext
    const first: GateProviderResult = { name: 'steps', status: 'unknown', reason: 'service-exited', detail: 'a service exited' }
    const r = await exampleSettingsWay({ exec })(provide('steps', exec), ctx, first)
    expect(r).toEqual({ ...first, detail: "a service exited; NEAT did not try the repo's example settings, since these steps run on the compose file's services and those don't get them" })
    expect(log).toEqual([])
  })

  it('does not fail a route only head has', async () => {
    const side: Side = { example: 'MODE=dev\n', needs: ['MODE'], files: ASKED }
    const r = await gate('routes', side, { ...side, answers: 500 }, [], { prepare: async (ctx) => void (ctx.baseGraph = new MultiDirectedGraph() as unknown as GateContext['baseGraph']) })
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'base-unrun' })
  })

  it('holds a handler that serves every method to the same rules, with settings (neat#2527)', async () => {
    const side: Side = { example: 'MODE=dev\n', needs: ['MODE'], files: ASKED }
    const every = (): GateContext['headGraph'] => {
      const g = routes()
      g.mergeNodeAttributes('route:x', { name: 'ALL /x', method: 'ALL' } as never)
      return g
    }
    const onBoth = await gate('routes', side, { ...side, answers: 500 }, [], { prepare: async (ctx) => void ((ctx.baseGraph = every()), (ctx.headGraph = every())) })
    expect(onBoth, onBoth.detail).toMatchObject({ status: 'fail', ranWith: ['example-settings'] })
    expect(onBoth.detail).toContain('/x (serves every method; NEAT called it with GET)')
    const onHead = await gate('routes', side, { ...side, answers: 500 }, [], { prepare: async (ctx) => void ((ctx.baseGraph = new MultiDirectedGraph() as unknown as GateContext['baseGraph']), (ctx.headGraph = every())) })
    expect(onHead, onHead.detail).toMatchObject({ status: 'pass', coverage: { empty: 'nothing-to-check' }, ranWith: ['example-settings'] })
    expect(onHead.coverage?.note).toContain('no answer to judge')
  })

  it('never fails a change for a workspace it deletes', async () => {
    const mk = async (dir: string, names: string[]) => {
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'], scripts: { test: 'npm test --workspaces' } }))
      for (const w of names) {
        await fs.mkdir(path.join(dir, 'packages', w), { recursive: true })
        await fs.writeFile(path.join(dir, 'packages', w, 'package.json'), JSON.stringify({ name: w, version: '1.0.0', scripts: { test: 'node --test' } }))
      }
      spawnSync('git', ['add', '-A', '-f'], { cwd: dir })
    }
    for (const scope of ['full', 'blast-radius'] as const) {
      const alone: string[] = []
      // Only the deleted workspace's tests pass: `web` fails on both sides.
      const wrap: Wrap = (exec) => async (c, a, o) => {
        const s = a.join(' ')
        if (a[0] !== 'run' || !a.includes('--memory') || a.includes('--detach')) return exec(c, a, o)
        const onlyOld = s.includes('-w old') && !s.includes('-w web')
        if (onlyOld) alone.push(s)
        return ok({ code: onlyOld ? 0 : 1 })
      }
      const r = await gate('tests', { example: 'MODE=dev\n' }, { example: 'MODE=dev\n' }, ['packages/old/package.json'], {
        wrap,
        provider: (exec) => sandboxTestsProvider({ exec, scope }),
        prepare: async (ctx) => {
          await mk(ctx.baseDir, ['web', 'old'])
          await mk(ctx.headDir, ['web'])
        },
      })
      expect(r.status, `${scope}: ${r.detail}`).toBe('unknown')
      expect(alone).toEqual([])
    }
  })

  it('does not read an example file that ends in local', async () => {
    const side: Side = { needs: ['MODE'], files: { '.env.example.local': 'MODE=mine\n', 'env-example-dev-local': 'MODE=mine\n' } }
    const r = await gate('tests', side, side)
    expect(r.status).toBe('unknown')
    expect(r.detail).not.toContain('also tried')
  })

  it('does not fail an operation, or a spec, only head has', async () => {
    const side: Side = { example: 'MODE=dev\n', needs: ['MODE'], files: ASKED }
    // Base answers 404 for it, which head's spec allows.
    const both = "openapi: 3.0.3\ninfo: { title: x, version: '1' }\npaths:\n  /x:\n    get:\n      responses: { '200': { description: ok }, '404': { description: none } }\n"
    for (const spec of [undefined, both.replace('/x', '/other')]) {
      const files = { '.neat/qa.json': ASKED['.neat/qa.json'], ...(spec ? { 'openapi.yaml': spec } : {}) }
      const r = await gate('openapi', { ...side, files, answers: 404 }, { ...side, files: { ...ASKED, 'openapi.yaml': both }, answers: 500 })
      expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'base-unrun' })
    }
  })

  it.each(['routes', 'openapi', 'steps'] as const)('says it was base that did not start again: %s', async (check) => {
    const side: Side = { example: 'MODE=dev\n', needs: ['MODE'], files: ASKED }
    // Base starts without settings, then with them, then not when the check asks it.
    const r = await gate(check, { ...side, turns: ['broken', 'works', 'broken'] }, { ...side, answers: 500 })
    expect(r.status, r.detail).toBe('unknown')
    expect(r.coverage?.note).toContain("base's app started once with .env.example, and not a second time")
    expect(r.detail).not.toContain("this change's does not")
  })

  it('leaves the first run as it is: the same copy, build and command, with an example file and a .dockerignore that drops tests', async () => {
    const files = { ...ASKED, '.dockerignore': 'tests\n**/*.test.js\n.env\n', 'tests/a.test.js': '' }
    for (const check of CHECKS) {
      const seen = async (example: string | undefined): Promise<string[]> => {
        const calls: string[] = []
        const wrap: Wrap = (exec) => async (c, a, o) => {
          if (a[0] === 'build') {
            const copy = a.at(-1)!
            expect(await fs.readFile(path.join(copy, '.dockerignore'), 'utf8')).toBe(files['.dockerignore'])
            expect(await readPlainFile(copy, '.env')).toBeNull()
            calls.push(await fs.readFile(a[a.indexOf('--file') + 1]!, 'utf8'))
          }
          calls.push(a.join(' '))
          return exec(c, a, o)
        }
        const side: Side = { files, ...(example === undefined ? {} : { example }) }
        const r = await gate(check, side, side, [], { wrap })
        expect(r.status, r.detail).toBe('pass')
        return calls.map((l) => l.replace(/[0-9a-f]{12}/g, 'ID').replace(/neat-(?:sandbox|way)-[\w-]+/g, 'NAME').replace(/\/\S*NAME\S*/g, 'PATH'))
      }
      expect(await seen(EXAMPLE)).toEqual(await seen(undefined))
    }
  })
})

describe('a second look', () => {
  const check = (name: string, run: () => Promise<GateProviderResult>): GateConditionProvider => ({ name, required: true, run })
  const failing = (name: string) => check(name, async () => ({ name, status: 'fail', detail: 'first' }))

  it('comes after every check has answered', async () => {
    const order: string[] = []
    const p = (name: string) => check(name, async () => (order.push(name), { name, status: 'fail', detail: 'first' }))
    await evaluateGateProviders([p('a'), p('b')], {} as GateContext, { again: async (q) => (order.push(`again ${q.name}`), null) })
    expect(order).toEqual(['a', 'b', 'again a', 'again b'])
  })

  it('never costs a check its answer: no time, a throw, or a look that hangs', async () => {
    const run = async (again: () => Promise<GateProviderResult | null>, leftMs: number) =>
      (await evaluateGateProviders([failing('a')], {} as GateContext, { again, deadline: Date.now() + leftMs, minStartMs: 100 })).evaluated[0]!.condition
    let asked = 0
    expect(await run(async () => (asked++, null), 20_050)).toMatchObject({ status: 'fail', detail: 'first' })
    expect(asked).toBe(0)
    expect(await run(async () => Promise.reject(new Error('x')), 60_000)).toMatchObject({ status: 'fail', detail: 'first' })
    expect(await run(() => new Promise(() => undefined), 20_300)).toMatchObject({ status: 'fail', detail: 'first' })
  })
})

describe('a build script without its schema commands', () => {
  it.each([
    ['prisma generate && prisma db push && next build', 'prisma generate && next build'],
    ['npx prisma migrate deploy --schema=./prisma/schema.prisma && next build', 'next build'],
    ['drizzle-kit push', 'true'],
  ])('%s', (from, to) => expect(withoutSchemaCommands(from)).toBe(to))
  it.each(['next build', 'prisma db push || true && next build', 'prisma db push; next build', 'node x.js $(prisma db push)', 'prisma db push & next build'])('leaves %s as it is', (s) => expect(withoutSchemaCommands(s)).toBeNull())
})

describe('head started a second time in routes, with settings (neat#2510)', () => {
  /** `/x` answers these in turn: head, base, head again. With `dies`, head's app exits at its second start. */
  const answers = (statuses: number[], dies = false): Wrap => {
    let asked = 0
    return (exec) => async (c, a, o) => {
      const last = a[a.length - 1]!
      if (a[0] === 'run' && last.startsWith('[') && last.includes('"/x"')) return ok({ stdout: JSON.stringify([{ status: statuses[asked++] }]) })
      if (dies && asked === 2 && a[0] === 'inspect' && !a.join(' ').includes('OOMKilled')) return ok({ stdout: 'false 1\n' })
      return exec(c, a, o)
    }
  }
  const side: Side = { example: EXAMPLE, needs: ['MODE'], database: true }

  it('gives the second start a new database, and fails a route that errors both times', async () => {
    const r = await gate('routes', side, side, [], { wrap: answers([500, 200, 500]) })
    expect(r.status, r.detail).toBe('fail')
    expect(r.detail).toContain('errored again on a second start: GET /x')
    expect(r.coverage?.note).toContain('ran with .env.example and an empty Postgres')
    // Base to see whether it starts, head, base, head again.
    expect(r.log.filter((l) => l === 'database')).toHaveLength(4)
    expect(r.log.filter((l) => l === 'migrations')).toHaveLength(4)
    expect(r.log.slice(-3)).toEqual(['database', 'migrations', 'app with settings on a database: true'])
  })

  it('keeps what routes says of an error that did not come again', async () => {
    const r = await gate('routes', side, side, [], { wrap: answers([500, 200, 200]) })
    expect(r).toMatchObject({ status: 'unknown', reason: 'quarantined' })
    expect(r.detail).toContain('GET /x')
    expect(r.coverage?.note).toContain('ran with .env.example and an empty Postgres')
  })

  it.each<[string, Side, Side]>([
    ['with settings', side, { ...side, example: `${EXAMPLE}NEW_MODE=fast\nMAIL_API_KEY=\n` }],
    ['without any', { example: 'A=1\n' }, { example: 'A=1\nNEW_MODE=fast\nMAIL_API_KEY=\n' }],
  ])('never reads a head whose second start fails as one that does not start, %s', async (_what, base, head) => {
    const r = await gate('routes', base, head, [], { wrap: answers([500, 200], true) })
    expect(r).toMatchObject({ status: 'unknown', reason: 'service-exited' })
    expect(r.detail).toContain("GET /x; head's app could not be started a second time")
    expect(r.detail).not.toMatch(/does not$|NEW_MODE|MAIL_API_KEY/)
    // Nothing more was started after it.
    expect(r.log.filter((l) => l.startsWith('app'))).toHaveLength(base === side ? 6 : 3)
  })
})

it('reads no schema or migrations through a linked folder', async () => {
  const away = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-outside-'))
  const dir = await checkout({ scripts: { 'db:migrate': 'prisma migrate dev' } })
  dirs.push(away)
  await fs.writeFile(path.join(away, 'schema.prisma'), 'datasource db {\n provider = "postgresql"\n}\n')
  await fs.symlink(away, path.join(dir, 'prisma'))
  expect(await planMigrations(dir)).toBeNull()
  await fs.unlink(path.join(dir, 'prisma'))
  await fs.cp(away, path.join(dir, 'prisma'), { recursive: true })
  expect(await planMigrations(dir)).toEqual(['node_modules/.bin/prisma', 'db', 'push'])
})

describe('the port an app takes from its example settings (section 11)', () => {
  const side: Side = { example: 'APP_PORT=3001\nMODE=dev\n', needs: ['MODE'] }

  it.each([
    ['its own setting', 'APP_PORT', 3001],
    ['the `PORT` NEAT gives it', 'PORT', 3001],
    // Compose only publishes on APP_PORT, and the app has its own port written in.
    ['its own code', 3000, 3000],
  ] as const)('asks an app that takes its port from %s', async (_from, listens, answers) => {
    const r = await gate('routes', { ...side, listens }, { ...side, listens })
    expect(r.status, r.detail).toBe('pass')
    expect(r.asked.at(-1)).toBe(answers)
  })

  it('still fails a break in an app on that port', async () => {
    const r = await gate('routes', { ...side, listens: 'APP_PORT' }, { ...side, listens: 'APP_PORT', answers: 500 })
    expect(r.status, r.detail).toBe('fail')
  })

  it('names the setting, never its value, when neither port answers', async () => {
    const qa = { '.neat/qa.json': JSON.stringify({ app: { ready: { timeoutSeconds: 1 } } }) }
    const r = await gate('routes', { ...side, listens: 9999, files: qa }, { ...side, listens: 9999, files: qa })
    expect(r.status).toBe('unknown')
    expect(r.asked).toContain(3000)
    expect(r.detail).not.toContain('3001')
    expect(r.coverage?.note ?? '').not.toContain('3001')
  })

  it('never asks another port than the one the repo declares', async () => {
    const files = { '.neat/qa.json': JSON.stringify({ app: { port: 4000 } }) }
    const r = await gate('routes', { ...side, listens: 4000, files }, { ...side, listens: 4000, files })
    expect(r.status, r.detail).toBe('pass')
    expect(new Set(r.asked)).toEqual(new Set([4000]))
  })

  it.each([
    [{ APP_PORT: '3001' }, { name: 'APP_PORT', port: 3001 }],
    [{ APP_PORT: '4000', API_PORT: '4000' }, { name: 'APP_PORT', port: 4000 }],
    [{ API_PORT: '4000', WEB_PORT: '3000' }, null],
    [{ APP_PORT: '' }, null],
    [{ APP_PORT: '0' }, null],
    [{ APP_PORT: '70000' }, null],
    [{ APP_PORT: '3001:3000' }, null],
    [{ REDIS_PORT: '6379', DB_PORT: '5432', SMTP_PORT: '25' }, null],
  ])('reads %j as %j', (env, port) => expect(portSetting(env as Record<string, string>)).toEqual(port))
})

describe('Prisma’s own config file (section 11)', () => {
  const PRISMA = 'node_modules/.bin/prisma'
  const schema = { 'prisma/schema.prisma': 'datasource db {\n provider = "postgresql"\n}\n' }
  const migrated = { ...schema, 'prisma/migrations/1_a/migration.sql': 'select 1;' }
  const config = (seed = ''): string => `export default defineConfig({ schema: './schema.prisma', migrations: { path: './migrations'${seed} } })\n`
  const SEED = ", seed: 'tsx prisma/seed.ts'"
  const repo = (files: Record<string, string>, pkg: object = {}): Promise<string> => checkout({ files: { 'package.json': JSON.stringify({ name: 'made-up', ...pkg }), ...files } })

  it('is passed when Prisma would not find it, and only then', async () => {
    const inFolder = { 'prisma/prisma.config.ts': config() }
    expect(await planMigrations(await repo({ ...migrated, ...inFolder }))).toEqual([PRISMA, 'migrate', 'deploy', '--config', 'prisma/prisma.config.ts'])
    expect(await planMigrations(await repo({ ...schema, 'prisma/prisma.config.mjs': config() }))).toEqual([PRISMA, 'db', 'push', '--config', 'prisma/prisma.config.mjs'])
    for (const found of ['prisma.config.ts', '.config/prisma.ts']) expect(await planMigrations(await repo({ ...migrated, ...inFolder, [found]: config() }))).toEqual([PRISMA, 'migrate', 'deploy'])
    expect(await planMigrations(await repo(migrated))).toEqual([PRISMA, 'migrate', 'deploy'])
  })

  it('is passed to the seed only when the seed is in it', async () => {
    const file = 'prisma/prisma.config.ts'
    const inPackage = { prisma: { seed: 'tsx seed.ts' } }
    expect(await planSeed(await repo({ [file]: config(SEED) }))).toEqual([PRISMA, 'db', 'seed', '--config', file])
    expect(await planSeed(await repo({ 'prisma.config.ts': config(SEED) }))).toEqual([PRISMA, 'db', 'seed'])
    // Given the file, Prisma would ignore the seed in package.json and still exit 0.
    expect(await planSeed(await repo({ [file]: config() }, inPackage))).toEqual([PRISMA, 'db', 'seed'])
    expect(await planSeed(await repo({ [file]: `// seed: 'x'\n/* seed: 'y' */\n${config()}` }))).toBeNull()
  })

  it('is each side’s own', async () => {
    const base = await repo({ 'prisma/prisma.config.ts': config(SEED) })
    expect(await seedFor(base, await repo({ 'prisma.config.ts': config(SEED) }))).toEqual([PRISMA, 'db', 'seed'])
    expect(await seedFor(base, await repo({ 'prisma/prisma.config.js': config(SEED) }))).toEqual([PRISMA, 'db', 'seed', '--config', 'prisma/prisma.config.js'])
    expect(await seedFor(base, await repo({}))).toBeNull()
  })

  it('is never read through a link out of the repository', async () => {
    const away = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-outside-'))
    dirs.push(away)
    await fs.writeFile(path.join(away, 'c.ts'), config(SEED))
    const dir = await repo(migrated)
    await fs.symlink(path.join(away, 'c.ts'), path.join(dir, 'prisma/prisma.config.ts'))
    expect(await planMigrations(dir)).toEqual([PRISMA, 'migrate', 'deploy'])
    expect(await planSeed(dir)).toBeNull()
  })
})
