import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext, GateProviderResult } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'
import { extractFromDirectory } from '../src/extract.js'
import { sandboxCasesProvider } from '../src/sandbox/cases-provider.js'
import { runReconOracles } from '../src/sandbox/recon-oracle-run.js'
import { sendToSide, withComposeTopology } from '../src/sandbox/compose-run.js'
import { sandboxReplayProvider } from '../src/sandbox/replay-provider.js'
import { coverageOf } from '../src/recon-worker.js'
import { sandboxStepsProvider, type SandboxStepsEvidence } from '../src/sandbox/steps-provider.js'

// steps and replay on a compose topology (sandbox-qa.md section 5), with Docker scripted.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

// api and billing (planned Node), a profiled admin, and a worker whose build fails.
async function checkout(qa?: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-run-'))
  dirs.push(dir)
  // api is built from the checkout's root, so it's the root service.
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'api', scripts: { start: 'node server.js' } }))
  for (const s of ['billing', 'admin']) {
    await fs.mkdir(path.join(dir, s))
    await fs.writeFile(path.join(dir, s, 'package.json'), JSON.stringify({ name: s, scripts: { start: 'node server.js' } }))
  }
  await fs.mkdir(path.join(dir, 'worker'))
  await fs.writeFile(
    path.join(dir, 'compose.yaml'),
    'services:\n  billing:\n    build: ./billing\n    expose: ["3001"]\n  worker:\n    build: ./worker\n  admin:\n    build: ./admin\n    profiles: ["ops"]\n  api:\n    build: .\n    depends_on: [billing]\n',
  )
  if (qa) {
    await fs.mkdir(path.join(dir, '.neat'))
    await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify(qa))
  }
  return dir
}

// Every build passes but worker's (no Dockerfile and nothing to plan); each driver run answers
// with the status `answer` gives for its base URL and path.
function docker(answer: (url: string, p: string) => number = () => 200) {
  const sent: string[] = []
  const exec: Exec = async (_cmd, args) => {
    if (args.includes('/usr/bin/id')) return ok({ stdout: '1000\n' })
    if (args[0] === 'image' && args[1] === 'inspect' && args.includes('{{.Config.User}}')) return ok({ stdout: 'node\n' })
    if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: 'null|null\n' })
    if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
    if (args[0] === 'run' && args[1] === '--name' && args[2]!.startsWith('neat-driver-')) {
      const url = args[args.length - 2]!
      const [r] = JSON.parse(args[args.length - 1]!) as Array<{ path: string }>
      sent.push(`${url}${r!.path}`)
      return ok({ stdout: JSON.stringify([{ status: answer(url, r!.path), type: null }]) + '\n' })
    }
    return ok()
  }
  return { exec, sent }
}

describe('withComposeTopology', () => {
  it('routes to a named service, else the root, and says why a target cannot be judged', async () => {
    const dir = await checkout()
    const { exec } = docker()
    const ran = await withComposeTopology(exec, dir, path.join(dir, 'compose.yaml'), async (t) => ({
      root: t.root,
      api: t.target(),
      billing: t.target('billing'),
      admin: t.target('admin'),
      ghost: t.target('ghost'),
      worker: t.target('worker'),
    }))
    if (!ran.ok) throw new Error(ran.detail)
    const v = ran.value
    expect(v.root).toBe('api')
    expect(v.api).toMatchObject({ ok: true, service: 'api' })
    expect(v.billing).toMatchObject({ ok: true, service: 'billing' })
    expect(v.admin).toMatchObject({ ok: false, reason: 'no-runtime-plan', detail: expect.stringContaining("compose profile NEAT doesn't start (ops)") })
    expect(v.ghost).toMatchObject({ ok: false, reason: 'no-runtime-plan', detail: 'ghost is not a service in the compose topology' })
    expect(v.worker).toMatchObject({ ok: false, reason: 'build-failed' })
  })

  it('says in steps, replay, cases and the Recon checks that a dropped volume may be why a service stopped', async () => {
    const dir = await checkout({ steps: [{ name: 'home', request: { path: '/' } }] })
    await fs.writeFile(path.join(dir, 'compose.yaml'), 'services:\n  api:\n    build: .\n    expose: ["3000"]\n    volumes: ["data:/data"]\nvolumes:\n  data:\n')
    const d = docker()
    const exec: Exec = async (cmd, args, o) => {
      if (args[0] === 'cp') await fs.writeFile(args.at(-1)!, '')
      return args[0] === 'inspect' ? ok({ stdout: 'false\n' }) : args[0] === 'run' && args[1] === '--rm' && !args.includes('/usr/bin/id') ? ok({ code: 1 }) : d.exec(cmd, args, o)
    }
    const note = "api stopped, and NEAT doesn't provide compose volumes, which may be why"
    const why = `api is not ready (service-exited): ${note}`
    await fs.writeFile(path.join(dir, '.neat', 'traffic.json'), JSON.stringify({ requests: [{ method: 'GET', path: '/a' }] }))
    const bare = { baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
    // What a hosted run sends of each: the note, never the detail (recon-worker.md rule 6).
    const sent = (r: GateProviderResult) => coverageOf(r.coverage, r.status)?.note
    const step = await sandboxStepsProvider({ exec }).run(bare)
    expect(step).toMatchObject({ status: 'unknown', reason: 'service-exited', detail: expect.stringContaining(why) })
    expect(sent(step)).toBe(note)
    const replay = await sandboxReplayProvider({ exec }).run(bare)
    expect(replay).toMatchObject({ status: 'unknown', reason: 'service-exited', detail: expect.stringContaining(why) })
    expect(sent(replay)).toBe(note)

    await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ cases: [{ name: 'home', request: { method: 'GET', path: '/' }, expect: { status: 200 } }] }))
    const graph = makeGraph()
    await extractFromDirectory(graph, dir, { announce: false })
    const cases = await sandboxCasesProvider({ exec }).run({ baseDir: dir, headDir: dir, baseGraph: graph, headGraph: graph, changedPaths: [] })
    expect(JSON.stringify(cases.evidence)).toContain(why)
    expect(sent(cases)).toBe(`external hosts stubbed; ${note}`)
    const recon = await runReconOracles({ baseDir: dir, headDir: dir, baseGraph: graph, headGraph: graph, changedPaths: [] }, { exec })
    expect(recon['recon-errors']).toMatchObject({ status: 'unknown', reason: 'service-exited', detail: expect.stringContaining(note) })
    expect(Object.values(recon).map(sent)).toEqual([note, note, note, note])
  })

  it('sends replay traffic to the root service', async () => {
    const dir = await checkout()
    const { exec, sent } = docker()
    const r = await sendToSide(exec, dir, [{ method: 'GET', path: '/a' }], { exec, limits: { memoryMb: 512, cpus: 1, pids: 256, timeoutSeconds: 60 } as never })
    expect(r).toMatchObject({ ok: true, value: [{ status: 200 }] })
    expect(sent).toEqual([expect.stringMatching(/^http:\/\/api:3000\/a$/)])
  })
})

describe('steps on a compose topology', () => {
  const ctx = (dir: string): GateContext => ({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })

  it('sends each step to its service, else the root, and fails on a failing step', async () => {
    const dir = await checkout({
      steps: [
        { name: 'home', request: { path: '/' } },
        { name: 'charge', service: 'billing', request: { path: '/charge' }, expect: { status: 200 } },
      ],
    })
    const { exec, sent } = docker((url) => (url.includes('billing') ? 503 : 200))
    const r = await sandboxStepsProvider({ exec }).run(ctx(dir))
    expect(sent).toEqual([expect.stringMatching(/\/\/api:3000\/$/), expect.stringMatching(/\/\/billing:3001\/charge$/)])
    expect(r.status).toBe('fail')
  })

  it('is unknown, naming the step, for a service it cannot judge, while the other steps still run', async () => {
    const dir = await checkout({
      steps: [
        { name: 'home', request: { path: '/' } },
        { name: 'ops', service: 'admin', request: { path: '/ops' } },
        { name: 'job', service: 'worker', request: { path: '/job' } },
      ],
    })
    const { exec, sent } = docker()
    const r = await sandboxStepsProvider({ exec }).run(ctx(dir))
    expect(sent).toHaveLength(1)
    expect(r.status).toBe('unknown')
    expect(r.detail).toContain("ops: admin only runs under a compose profile NEAT doesn't start (ops)")
    expect((r.evidence as SandboxStepsEvidence).unjudged).toEqual([{ name: 'ops', service: 'admin' }, { name: 'job', service: 'worker' }])
    // A service that only runs under a compose profile NEAT doesn't start: the repo's to change, so no Re-run
    // (ruled by the orchestrator, 2026-12-18; neat#2238, every unknown has a reason).
    expect(r.reason).toBe('no-runtime-plan')
  })
})
