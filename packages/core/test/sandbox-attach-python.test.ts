import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { NOT_PLACED, planAttach, wrapPythonCommand } from '../src/sandbox/attach.js'
import { bootCompose, type ComposeBootOptions } from '../src/sandbox/compose-boot.js'
import { planComposeBoot } from '../src/sandbox/compose-plan.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { runReconOracles } from '../src/sandbox/recon-oracle-run.js'

// A planned Python service in the oracle run (recon-oracles.md section 2, neat#2139): what its
// layer installs, where the wrapper goes, and what happens when either can't be done.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})
async function checkout(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-attach-py-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  return dir
}
const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
const sh = (script: string) => ['sh', '-c', script]

describe('where the wrapper goes', () => {
  it('starts one launcher under opentelemetry-instrument, leaving the rest of the command as written', () => {
    expect(wrapPythonCommand(['gunicorn', 'app:app'])).toEqual(['opentelemetry-instrument', 'gunicorn', 'app:app'])
    expect(wrapPythonCommand(sh('flask --app main run --port $PORT'))).toEqual(sh('opentelemetry-instrument flask --app main run --port $PORT'))
    expect(wrapPythonCommand(sh('DEBUG="a b" exec python  main.py'))).toEqual(sh('DEBUG="a b" exec opentelemetry-instrument python  main.py'))
  })

  it('leaves a command that is already wrapped alone', () => {
    expect(wrapPythonCommand(sh('opentelemetry-instrument python main.py'))).toEqual(sh('opentelemetry-instrument python main.py'))
  })

  it('places nothing it would have to guess at', () => {
    for (const command of [
      [],
      sh('python manage.py migrate && gunicorn app:app'),
      sh('./start.sh'),
      sh('make serve'),
      sh('uv run python main.py'),
      sh('.venv/bin/python main.py'),
      ['/opt/venv/bin/gunicorn', 'app:app'],
      ['sh', 'start.sh'],
    ]) expect(wrapPythonCommand(command), command.join(' ')).toBeNull()
  })
})

describe('the Python attach', () => {
  const plan = (command: string[]) => planAttach({ runtime: 'python', image: 'img:1', serviceName: 'shop', command })

  it('installs beside the app, constrained to what the image has, and sends traces only, as the JSON the sink reads', () => {
    const a = plan(['python', 'main.py'])
    if (!a.ok) throw new Error('attach')
    expect(a.dockerfile).toMatch(/^FROM img:1\nRUN python -m pip list --format=freeze/)
    const installs = a.dockerfile.match(/[^&]*pip [^&]*install [^&]*/g)!
    expect(installs).toHaveLength(2)
    for (const i of installs) {
      expect(i).toContain('-c /tmp/neat-app.txt')
      // Nothing of the repo's can redirect the fetch (sandbox-qa.md section 1).
      expect(i).toContain('PIP_CONFIG_FILE=/dev/null python -m pip --isolated install')
      expect(i).toContain('--index-url https://pypi.org/simple/')
    }
    expect(a.dockerfile).toContain('neat-otel==0.1.0 ')
    expect(a.optional).toBe(true)
    expect(a.env).toEqual({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://neat-sink:4318',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_SERVICE_NAME: 'shop',
      OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment.name=recon',
      OTEL_BSP_SCHEDULE_DELAY: '200',
      OTEL_TRACES_EXPORTER: 'otlp_json_http',
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_LOGS_EXPORTER: 'none',
    })
  })

  it('says why without quoting the command', () => {
    expect(plan(sh('TOKEN=hunter2 ./run'))).toEqual({ ok: false, reason: NOT_PLACED })
  })
})

describe('on a compose topology', () => {
  async function boot(service: Record<string, unknown>, attachFails = false) {
    const dir = await checkout({ 'api/requirements.txt': 'flask\n' })
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'build' && attachFails && args[args.indexOf('--tag') + 1]!.endsWith('-otel')) return ok({ code: 1 })
      if (args[0] === 'image' && args.includes('{{.Config.User}}')) return ok({ stdout: 'sandbox\n' })
      if (args[0] === 'image') return ok({ stdout: 'null|null\n' })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      if (args.includes('/usr/bin/id')) return ok({ stdout: '1000\n' })
      return ok()
    }
    const plan = planComposeBoot({ services: { api: { build: './api', ...service } } as never })
    if (!plan.ok) throw new Error('plan')
    const attach: ComposeBootOptions['attach'] = planAttach
    const booted = await bootCompose({ exec, checkout: dir, services: plan.services, attach, sleep: async () => {} })
    await booted.teardown()
    const run = calls.find((c) => c[0] === 'run' && c[1] === '--detach')!
    return { api: booted.services[0]!, run }
  }

  it('runs the wrapped command as the planned image\'s own user, whose packages those are', async () => {
    const { api, run } = await boot({ command: ['gunicorn', 'app:app'] })
    expect(api).toMatchObject({ state: 'ready', attached: true, planned: 'python' })
    expect(run.slice(-3)).toEqual(['opentelemetry-instrument', 'gunicorn', 'app:app'])
    expect(run).toEqual(expect.arrayContaining(['OTEL_SERVICE_NAME=api', 'OTEL_TRACES_EXPORTER=otlp_json_http']))
    expect(run[run.indexOf('--user') + 1]).toBe('1000:1000')
  })

  it('starts the service without its layer when the command can\'t be placed or the layer doesn\'t build', async () => {
    const unplaced = await boot({ command: ['make', 'serve'] })
    expect(unplaced.api).toMatchObject({ state: 'ready', unattached: NOT_PLACED })
    expect(unplaced.run.slice(-2)).toEqual(['make', 'serve'])
    const unbuilt = await boot({ command: ['gunicorn', 'app:app'] }, true)
    expect(unbuilt.api).toMatchObject({ state: 'ready', unattached: 'neat-otel did not install beside its dependencies' })
    expect(unbuilt.run.some((a) => a.startsWith('OTEL_') || a === 'opentelemetry-instrument')).toBe(false)
  })
})

describe('one app, with Docker scripted', () => {
  const SPAN = JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'shop' } }] }, scopeSpans: [{ spans: [{ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'GET /pay', kind: 2, startTimeUnixNano: '1', endTimeUnixNano: '2' }] }] }] })
  const app = (start: string) => checkout({ 'requirements.txt': 'flask\n', '.neat/qa.json': JSON.stringify({ app: { start }, steps: [{ name: 'pay', request: { path: '/pay' } }] }) })

  async function run(baseStart: string, headStart: string, failBuild: (nth: number) => boolean = () => false) {
    const [baseDir, headDir] = [await app(baseStart), await app(headStart)]
    const starts: string[] = []
    let layers = 0
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'build' && args[args.indexOf('--tag') + 1]!.endsWith('-otel')) return ok({ code: failBuild(layers++) ? 1 : 0 })
      if (args[0] === 'run' && args.some((a) => a.startsWith('neat-sandbox-app-')) && args[1] === '--detach') starts.push(args.at(-1)!)
      if (args[0] === 'cp') {
        await fs.writeFile(args[2]!, args[1]!.endsWith('/truncated') ? '0' : `${SPAN}\n`)
        return ok()
      }
      if (args[0] === 'inspect') return ok({ stdout: args[2]!.includes('OOMKilled') ? 'true false\n' : 'true 0\n' })
      if (args.at(-2)?.startsWith('http://')) return ok({ stdout: `${JSON.stringify((JSON.parse(args.at(-1)!) as unknown[]).map(() => ({ status: 200 })))}\n` })
      return ok()
    }
    const ctx: GateContext = { baseDir, headDir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
    return { starts, results: await runReconOracles(ctx, { exec, sleep: async () => {} }) }
  }

  it('starts both sides attached', async () => {
    const { starts, results } = await run('python main.py', 'python main.py')
    expect(starts).toEqual(['opentelemetry-instrument python main.py', 'opentelemetry-instrument python main.py'])
    expect(results['recon-errors']).toMatchObject({ status: 'pass' })
    expect(results['recon-errors'].coverage).toBeUndefined()
  })

  it('names an app it could not attach, on every condition that would have read its spans', async () => {
    const { starts, results } = await run('make serve', 'make serve')
    expect(starts).toEqual(['make serve', 'make serve'])
    expect(results['recon-errors'].coverage?.note).toContain(NOT_PLACED)
  })

  it('compares nothing when one side ran attached and the other did not', async () => {
    const { results } = await run('python main.py', 'python main.py', (nth) => nth === 1)
    for (const name of ['recon-errors', 'recon-divergences', 'recon-observed-breaks'] as const) {
      expect(results[name]).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
    }
    expect(results['recon-connectors'].status).toBe('pass')
  })

  it("starts both sides by base's app.start, so a change to it can't leave one side unattached (neat#2548)", async () => {
    const { starts, results } = await run('python main.py', 'python migrate.py && python main.py')
    expect(starts).toEqual(['opentelemetry-instrument python main.py', 'opentelemetry-instrument python main.py'])
    expect(results['recon-errors'].status).toBe('pass')
  })

  describe('when it does not start under the wrapper', () => {
    const WRAPPED = 'opentelemetry-instrument python main.py'
    /** An app that exits (or never listens) when `dies` says so of its start command, on one app or a compose topology. */
    async function starts(dies: (start: string, nth: number) => boolean, o: { compose?: boolean; hangs?: boolean } = {}, of?: () => Promise<string>) {
      const make = of ?? (() => o.compose
        ? checkout({
            'api/requirements.txt': 'flask\n',
            'compose.yaml': JSON.stringify({ services: { api: { build: './api', command: ['sh', '-c', 'python main.py'], expose: ['3000'] } } }),
            '.neat/qa.json': JSON.stringify({ steps: [{ name: 'pay', request: { path: '/pay' } }] }),
          })
        : app('python main.py'))
      const [baseDir, headDir] = [await make(), await make()]
      const started: string[] = []
      const sinks: string[] = []
      let dead = false
      const exec: Exec = async (_cmd, args) => {
        if (args.includes('/usr/bin/id')) return ok({ stdout: '1000\n' })
        if (args[0] === 'run' && args.includes('--detach')) {
          if (args.at(-1)!.includes('main.py')) {
            dead = dies(args.at(-1)!, started.length)
            started.push(args.at(-1)!)
          } else sinks.push(args[args.indexOf('--name') + 1]!)
          return ok()
        }
        if (args[0] === 'cp') {
          await fs.writeFile(args[2]!, args[1]!.endsWith('/truncated') ? '0' : `${SPAN}\n`)
          return ok()
        }
        if (args[0] === 'image') return ok({ stdout: args.includes('{{.Config.User}}') ? 'sandbox\n' : 'null|null\n' })
        if (args[0] === 'inspect') {
          const running = !dead || o.hangs === true
          if (args[2]!.includes('OOMKilled')) return ok({ stdout: `${running} false\n` })
          return ok({ stdout: args[2]!.includes('ExitCode') ? `${running} ${running ? 0 : 1}\n` : `${running}\n` })
        }
        if (args[0] === 'run' && dead && started.length > 0 && args.includes('-e')) return ok({ code: 1 })
        if (args.at(-2)?.startsWith('http://')) return ok({ stdout: `${JSON.stringify((JSON.parse(args.at(-1)!) as unknown[]).map(() => ({ status: 200 })))}\n` })
        return ok()
      }
      const ctx: GateContext = { baseDir, headDir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
      return { started, sinks, results: await runReconOracles(ctx, { exec, sleep: async () => {} }) }
    }
    const wrapped = (start: string) => start.includes('opentelemetry-instrument')

    for (const compose of [false, true]) {
      const where = compose ? 'on a compose topology' : 'as one app'
      it(`boots both sides again without the layer, ${where}, and never calls it the repo's exit`, async () => {
        const { started, sinks, results } = await starts(wrapped, { compose })
        expect(started).toEqual([WRAPPED, 'python main.py', WRAPPED, 'python main.py'])
        // Nothing of the failed start is in what's judged: each boot has its own sink.
        expect(new Set(sinks).size).toBe(4)
        expect(results['recon-errors'].status).toBe('pass')
        expect(results['recon-errors'].coverage?.note).toContain('it did not start with neat-otel attached')
        for (const r of Object.values(results)) expect(r.reason).toBeUndefined()
      })

      it(`says the repo's app exited, ${where}, only once it has exited without the layer`, async () => {
        const { started, results } = await starts(() => true, { compose })
        expect(started).toEqual([WRAPPED, 'python main.py'])
        expect(results['recon-errors']).toMatchObject({ status: 'unknown', reason: 'service-exited' })
      })

      it(`compares nothing, ${where}, when only one side starts under it`, async () => {
        const { started, results } = await starts((start, nth) => nth > 0 && wrapped(start), { compose })
        expect(started).toEqual([WRAPPED, WRAPPED, 'python main.py'])
        expect(results['recon-errors']).toMatchObject({ status: 'unknown', reason: 'no-run-spans' })
      })
    }

    it('boots only the part that failed again when app.start runs beside a compose file (neat#2548)', async () => {
      const make = () => checkout({
        'requirements.txt': 'flask\n',
        'api/requirements.txt': 'flask\n',
        'compose.yaml': JSON.stringify({ services: { api: { build: './api', command: ['sh', '-c', 'python api_main.py'], expose: ['3000'] } } }),
        '.neat/qa.json': JSON.stringify({ app: { start: 'python main.py' }, steps: [{ name: 'pay', request: { path: '/pay' } }, { name: 'api', service: 'api', request: { path: '/' } }] }),
      })
      const { started, results } = await starts((start) => wrapped(start) && start.includes('api_main'), {}, make)
      const side = [WRAPPED, 'opentelemetry-instrument python api_main.py', 'python api_main.py']
      expect(started).toEqual([...side, ...side])
      expect(results['recon-errors'].coverage?.note).toContain('api (it did not start with neat-otel attached)')
      expect(results['recon-errors'].status).toBe('pass')
    })

    it('does the same for one that never gets ready', async () => {
      const { started, results } = await starts(wrapped, { compose: true, hangs: true })
      expect(started).toHaveLength(4)
      expect(results['recon-errors'].status).toBe('pass')
    })
  })
})
