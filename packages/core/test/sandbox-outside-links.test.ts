import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs, readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runGateCommand } from '../src/gate-cli.js'
import { formalGateProviders } from '../src/formal/gate-providers.js'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { loadOpenApiSpec } from '../src/openapi.js'
import { withSandboxedApp } from '../src/sandbox/app.js'
import { sandboxCasesProvider } from '../src/sandbox/cases-provider.js'
import { OUTSIDE_REPO } from '../src/sandbox/compose-boot.js'
import { COMPOSE_OUTSIDE_REPO, withComposeTopology } from '../src/sandbox/compose-run.js'
import { DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { readQaConfig } from '../src/sandbox/qa-config.js'
import { LAYER_FAILED, runReconOracles } from '../src/sandbox/recon-oracle-run.js'
import { readReconSuite } from '../src/sandbox/recon-suite.js'
import { planImage } from '../src/sandbox/runtime.js'
import { sandboxStepsProvider } from '../src/sandbox/steps-provider.js'
import { monorepoGlobs } from '../src/sandbox/package-files.js'
import { hasUiFlows, readUiFlowRecordings } from '../src/sandbox/ui-replay-run.js'

// A repo's own paths never lead a build or a read out of the repo (sandbox-qa.md section 1). Docker is scripted: it
// records what each build could read, following links as a real build's context does at its root.

const MARKER = 'OUTSIDE_MARKER'
const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
let root: string
let repo: string
let outside: string
const put = async (dir: string, files: Record<string, string>, links: Record<string, string> = {}): Promise<void> => {
  for (const [f, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true })
    await fs.writeFile(path.join(dir, f), text)
  }
  for (const [f, to] of Object.entries(links)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true })
    await fs.symlink(to, path.join(dir, f))
  }
}
const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { stdio: 'ignore' })

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-outside-')))
  repo = path.join(root, 'repo')
  outside = path.join(root, 'elsewhere')
  await put(outside, { 'ctx/Dockerfile': `FROM x\n# ${MARKER}\n`, 'ctx/marker.txt': MARKER, 'ctx/package.json': '{"scripts":{"start":"node x"}}', Dockerfile: `FROM x\n# ${MARKER}\nEXPOSE 4444\n`, 'compose.yaml': `services:\n  ${MARKER}:\n    image: a\n`, 'qa.json': `{"${MARKER}":1}` })
  await put(repo, { 'README.md': 'x' })
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

function docker(o: { answers?: boolean } = {}) {
  const builds: { files: string[]; leaked: boolean; dockerfile: string }[] = []
  const read = (dir: string, at = ''): string[] => readdirSync(path.join(dir, at)).flatMap((n) => {
    const rel = path.join(at, n)
    const st = statSync(path.join(dir, rel), { throwIfNoEntry: false })
    return st?.isDirectory() ? (rel.split(path.sep).length > 6 ? [] : read(dir, rel)) : st ? [rel] : []
  })
  const exec: Exec = async (_cmd, args) => {
    if (args[0] === 'build') {
      const context = args.at(-1)!
      const dockerfile = readFileSync(args[args.indexOf('--file') + 1]!, 'utf8')
      const files = read(context)
      builds.push({ files, dockerfile, leaked: dockerfile.includes(MARKER) || files.some((f) => readFileSync(path.join(context, f), 'utf8').includes(MARKER)) })
      return ok()
    }
    if (args.includes('/usr/bin/id')) return ok({ stdout: '1000\n' })
    if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: args.includes('{{.Config.User}}') ? 'node\n' : 'null|null\n' })
    if (args[0] === 'inspect') return ok({ stdout: 'true 0\n' })
    if (args[0] === 'run' && args.some((a) => a.startsWith('http://'))) return ok({ stdout: `${JSON.stringify((JSON.parse(args.at(-1)!) as unknown[]).map(() => ({ status: o.answers === false ? null : 200, type: null })))}\n` })
    return ok()
  }
  return { exec, builds }
}
const composeOf = (build: string) => `services:\n  web:\n    expose: ["3000"]\n    build:\n${build.split('\n').map((l) => `      ${l}`).join('\n')}\n`
async function boot(build: string) {
  await put(repo, { 'compose.yaml': composeOf(build) })
  const d = docker()
  const ran = await withComposeTopology(d.exec, repo, path.join(repo, 'compose.yaml'), async (t) => ({ state: t.services[0]!.state, target: t.target('web') }))
  if (!ran.ok) throw new Error(ran.detail)
  return { ...ran.value, notes: ran.notes, builds: d.builds, said: JSON.stringify(ran) }
}

describe("a compose service's build folder and Dockerfile", () => {
  const outsideCases: [string, string, Record<string, string>, Record<string, string>][] = [
    ['the folder is a link', 'context: svc', {}, { svc: 'OUT/ctx' }],
    ['a parent of the folder is a link', 'context: a/ctx', {}, { a: 'OUT' }],
    ['a relative link', 'context: svc', {}, { svc: '../elsewhere/ctx' }],
    ['a chain of links', 'context: a', {}, { a: 'b', b: 'c', c: 'OUT/ctx' }],
    ['a link through another link', 'context: a/b', {}, { a: '.', b: '../elsewhere/ctx' }],
    ['the folder climbs out', 'context: ../elsewhere/ctx', {}, {}],
    ['the Dockerfile is a link', 'context: real', { 'real/own.txt': 'x' }, { 'real/Dockerfile': 'OUT/Dockerfile' }],
    ['a named Dockerfile is a link', 'context: real\ndockerfile: D2', { 'real/own.txt': 'x' }, { 'real/D2': 'OUT/Dockerfile' }],
    ['the Dockerfile is a link, with a package.json NEAT could plan from', 'context: real', { 'real/package.json': '{"scripts":{"start":"node x"}}' }, { 'real/Dockerfile': 'OUT/Dockerfile' }],
    ['the Dockerfile climbs out', 'context: real\ndockerfile: ../../elsewhere/Dockerfile', { 'real/own.txt': 'x' }, {}],
  ]
  for (const [name, build, files, links] of outsideCases) {
    it(`builds nothing when ${name}, and says so`, async () => {
      await put(repo, files, Object.fromEntries(Object.entries(links).map(([k, v]) => [k, v.replace('OUT', outside)])))
      const r = await boot(build)
      expect(r.builds).toEqual([])
      expect(r.state).toBe('outside-repo')
      expect(r.target).toMatchObject({ ok: false, reason: 'sandbox-unavailable', detail: `web is not ready: ${OUTSIDE_REPO}` })
      expect(r.said).not.toContain(outside)
      expect(r.said).not.toContain('layer')
    })
  }

  it('builds from a link that stays inside, and leaves an outside link out of an ordinary build', async () => {
    await put(repo, { 'packages/web/Dockerfile': 'FROM x\n', 'packages/web/own.txt': 'own' }, { svc: 'packages/web', 'packages/web/data': path.join(outside, 'ctx') })
    for (const build of ['context: svc', 'context: packages/web', 'context: .\ndockerfile: packages/web/Dockerfile']) {
      const r = await boot(build)
      expect(r.state, build).toBe('ready')
      expect(r.builds, build).toHaveLength(1)
      expect(r.builds[0]!.leaked, build).toBe(false)
      expect(r.builds[0]!.files.some((f) => f.endsWith('own.txt')), build).toBe(true)
      expect(r.notes.join()).toContain('1 symbolic link leaving the checkout not copied: packages/web/data')
    }
  })

  it('keeps a folder that is missing, a file, or a URL build-failed, never outside', async () => {
    await put(repo, { file: 'x' }, { dangling: 'gone' })
    for (const context of ['gone', 'file', 'dangling', 'https://github.com/acme/app.git']) {
      const r = await boot(`context: ${context}`)
      expect(r.state, context).toBe('build-failed')
      expect(r.target, context).toMatchObject({ ok: false, reason: 'build-failed' })
    }
  })

  it("isn't called a tracing layer that didn't build by the recon conditions", async () => {
    await put(repo, { 'compose.yaml': composeOf('context: svc') }, { svc: path.join(outside, 'ctx') })
    const d = docker()
    const graph = makeGraph()
    const r = await runReconOracles({ baseGraph: graph, headGraph: graph, baseDir: repo, headDir: repo } as unknown as GateContext, { exec: d.exec, steps: [{ name: 's', request: { method: 'GET', path: '/' }, expect: { status: 200 } }], sleep: async () => {} } as never)
    const details = Object.values(r).map((c) => c.detail ?? '')
    expect(details.some((x) => x.includes(OUTSIDE_REPO)), details.join(' | ')).toBe(true)
    expect(details.join()).not.toContain(LAYER_FAILED)
    expect(d.builds.some((b) => b.leaked)).toBe(false)
  })
})

describe('files read from the checkout itself', () => {
  it('reads no compose file that leads outside, for steps or cases, and never names what is in it', async () => {
    const qa = { steps: [{ name: 's', request: { method: 'GET', path: '/' }, expect: { status: 200 } }], cases: [{ name: 'c', request: { method: 'GET', path: '/' }, expect: { status: 200 } }] }
    await put(repo, { '.neat/qa.json': JSON.stringify(qa) }, { 'compose.yaml': path.join(outside, 'compose.yaml') })
    const graph = makeGraph()
    const ctx = { baseGraph: graph, headGraph: graph, baseDir: repo, headDir: repo } as unknown as GateContext
    for (const provider of [sandboxStepsProvider({ exec: docker().exec, flows: { accepted: [] } } as never), sandboxCasesProvider({ exec: docker().exec } as never)]) {
      const r = await provider.run(ctx)
      expect(r.status).toBe('unknown')
      expect(r.reason).toBe('sandbox-unavailable')
      expect(r.detail).toContain(COMPOSE_OUTSIDE_REPO)
      expect(JSON.stringify(r)).not.toContain(MARKER)
    }
  })

  it('reads no .neat file that leads outside, and one linked elsewhere in the repository as before', async () => {
    await put(repo, {}, { '.neat/qa.json': path.join(outside, 'qa.json') })
    expect(await readQaConfig(repo)).toEqual({ ok: false, reason: '.neat/qa.json points outside the repository, so NEAT did not read it' })
    await fs.rm(path.join(repo, '.neat'), { recursive: true })
    git('init', '-q')
    await put(repo, { 'shared/qa.json': '{"app":{"port":5000}}' }, { 'packages/web/.neat/qa.json': '../../../shared/qa.json' })
    expect(await readQaConfig(path.join(repo, 'packages/web'))).toEqual({ ok: true, config: { app: { port: 5000 } } })
  })
})

describe("a check's own config, read from the checkout", () => {
  const said = (rel: string) => `${rel} points outside the repository, so NEAT did not read it`
  const policy = (id: string) => JSON.stringify({ version: 1, policies: [{ id, name: id, description: id, severity: 'error', onViolation: 'block', rule: { type: 'structural', fromNodeType: 'ServiceNode', edgeType: 'CALLS', toNodeType: 'ServiceNode' } }] })
  const recording = JSON.stringify({ version: 1, name: MARKER, platform: 'web', start: '/', steps: [], anchors: { present: [{ role: 'button', label: MARKER }] } })
  const ctx = () => ({ baseGraph: makeGraph(), headGraph: makeGraph(), baseDir: repo, headDir: repo }) as unknown as GateContext

  it('reads no UI flow recording that leads outside, and does not list an outside folder', async () => {
    await put(outside, { 'flows/OUTSIDE_MARKER.json': recording })
    await put(repo, {}, { '.neat/recon/ui-flows/x.json': path.join(outside, 'flows/OUTSIDE_MARKER.json') })
    expect(await readUiFlowRecordings(repo)).toEqual({ recordings: [], malformed: [said('x.json')] })
    await fs.rm(path.join(repo, '.neat'), { recursive: true })
    for (const target of [path.join(outside, 'flows'), path.join(outside, 'not-there')]) {
      await put(repo, {}, { '.neat/recon/ui-flows': target })
      expect(hasUiFlows(repo)).toBe(true)
      expect(await readUiFlowRecordings(repo)).toEqual({ recordings: [], malformed: [said('.neat/recon/ui-flows')] })
      await fs.rm(path.join(repo, '.neat'), { recursive: true })
    }
  })

  it('reads no recon.yml that leads outside, and one linked elsewhere in the repository as before', async () => {
    await put(outside, { 'recon.yml': `checks:\n  ${MARKER}: nope\n` })
    await put(repo, { 'conf/recon.yml': 'flows: {}\n' }, { '.neat/recon.yml': path.join(outside, 'recon.yml') })
    git('init', '-q')
    expect(await readReconSuite(repo)).toEqual({ ok: false, reason: said('.neat/recon.yml') })
    await fs.rm(path.join(repo, '.neat/recon.yml'))
    await put(repo, {}, { '.neat/recon.yml': '../conf/recon.yml' })
    expect(await readReconSuite(repo)).toMatchObject({ ok: true })
  })

  it('never takes a policy.json that leads outside for no policy', async () => {
    await put(outside, { 'policy.json': policy(MARKER) })
    const run = async () => (await formalGateProviders({ headDir: repo, headConditions: null }))[0]?.run(ctx())
    expect(await run()).toBeUndefined()
    for (const target of ['policy.json', 'not-there.json']) {
      await put(repo, {}, { 'policy.json': path.join(outside, target) })
      expect(await run()).toMatchObject({ name: 'proven-policies', status: 'unknown', detail: said('policy.json') })
      await fs.rm(path.join(repo, 'policy.json'))
    }
  })

  it('reads no stated conditions and no OpenAPI spec that lead outside', async () => {
    await put(outside, { 'conditions.json': `{"${MARKER}":1}`, 'spec.yaml': `${MARKER}: [` })
    await put(repo, {}, { '.neat/conditions.json': path.join(outside, 'conditions.json'), 'spec.yaml': path.join(outside, 'spec.yaml') })
    git('init', '-q')
    const [provider] = await formalGateProviders({ headDir: repo })
    expect(await provider!.run(ctx())).toMatchObject({ name: 'stated-conditions', status: 'unknown', detail: said('.neat/conditions.json') })
    expect(await loadOpenApiSpec(repo, 'spec.yaml')).toEqual({ spec: null, errors: [{ file: 'spec.yaml', message: said('spec.yaml') }] })
  })

  it('plans nothing from a package.json that leads outside', async () => {
    await put(outside, { 'package.json': JSON.stringify({ name: MARKER, scripts: { start: `node ${MARKER}`, test: `node ${MARKER}` }, workspaces: [MARKER] }) })
    await put(repo, {}, { 'package.json': path.join(outside, 'package.json') })
    expect(await monorepoGlobs(repo)).toBeNull()
    expect(JSON.stringify(await planImage(repo))).not.toContain(MARKER)
  })
})

describe("one app's own Dockerfile", () => {
  const qa = (app: object = {}) => ({ '.neat/qa.json': JSON.stringify({ app: { ready: { timeoutSeconds: 1 }, ...app } }) })
  const start = async (d: ReturnType<typeof docker>) => withSandboxedApp(repo, { exec: d.exec, limits: DEFAULT_LIMITS }, async (app) => app.url)

  it('is refused when it leads outside, with no build, and used when the link stays inside', async () => {
    await put(repo, qa(), { Dockerfile: path.join(outside, 'Dockerfile') })
    const refused = docker()
    expect(await start(refused)).toMatchObject({ ok: false, failure: 'outside-repo', detail: "the repo's Dockerfile points outside the repository, so NEAT did not build from it" })
    expect(refused.builds).toEqual([])
    await fs.rm(path.join(repo, 'Dockerfile'))
    await put(repo, { 'docker/Dockerfile': 'FROM x\nEXPOSE 4100\n' }, { Dockerfile: 'docker/Dockerfile' })
    const r = await start(docker())
    expect(r.ok && r.value).toMatch(/:4100$/)
  })

  it('is still built from when git ignores it, on the port it exposes', async () => {
    git('init', '-q')
    await put(repo, { ...qa(), '.gitignore': 'Dockerfile\n', Dockerfile: 'FROM x\nEXPOSE 4200\n' })
    const d = docker()
    const r = await start(d)
    expect(r.ok && r.value).toMatch(/:4200$/)
    expect(d.builds[0]!.dockerfile).toContain('EXPOSE 4200')
  })

  it('says which port did not answer, and asks for app.port only when NEAT guessed it', async () => {
    for (const [files, failure, detail] of [
      [{ 'package.json': '{"scripts":{"start":"node x"}}', ...qa() }, 'port-guessed', "the app did not answer on port 3000, NEAT's default, within 1s: set app.port in .neat/qa.json"],
      [{ 'package.json': '{"scripts":{"start":"node x"}}', ...qa({ port: 5000 }) }, 'not-ready', 'the app did not answer on port 5000 within 1s'],
      [{ Dockerfile: 'FROM x\nEXPOSE 4300\n', ...qa() }, 'not-ready', 'the app did not answer on port 4300 within 1s'],
    ] as const) {
      await fs.rm(repo, { recursive: true })
      await put(repo, files)
      expect(await start(docker({ answers: false }))).toMatchObject({ ok: false, failure, detail })
    }
  })
})

describe('neat gate --sandbox, whole', () => {
  // The hosted worker names --head, so both sides are written from git; a run on the working tree reads it in place.
  for (const [name, extra] of [['the working tree', []], ['--head', ['--head', 'HEAD']]] as const) {
    it(`never builds from a committed link that leads outside (${name})`, async () => {
      await put(repo, { 'compose.yaml': composeOf('context: svc'), 'app.js': '1\n', '.neat/qa.json': '{"steps":[{"name":"s","request":{"method":"GET","path":"/"},"expect":{"status":200}}]}' }, { svc: path.join(outside, 'ctx'), a: outside, 'real/z': outside })
      git('init', '-q', '-b', 'main')
      git('add', '-A')
      git('commit', '-qm', 'one')
      await fs.appendFile(path.join(repo, 'app.js'), '2\n')
      git('commit', '-qam', 'two')
      const bin = path.join(root, 'bin')
      const log = path.join(root, 'builds.log')
      await put(bin, { docker: `#!/bin/sh\nif [ "$1" = build ]; then for a in "$@"; do c="$a"; done; echo build >> '${log}'; grep -rqs ${MARKER} "$c/" && echo LEAK >> '${log}'; fi\n[ "$1" = inspect ] && echo "true 0"\nexit 0\n` })
      await fs.chmod(path.join(bin, 'docker'), 0o755)
      const saved = process.env.PATH
      process.env.PATH = `${bin}:${saved}`
      let out = ''
      try {
        await runGateCommand(['--sandbox', '--base', 'HEAD~1', ...extra, '--json'], { cwd: repo, out: (s) => void (out += s), err: () => {} })
      } finally {
        process.env.PATH = saved
      }
      expect(await fs.readFile(log, 'utf8').catch(() => '')).not.toContain('LEAK')
      expect(out).not.toContain(MARKER)
      const conditions = (JSON.parse(out.trim().split('\n').at(-1)!) as { verdict: { conditions: { name: string; status: string; detail: string }[] } }).verdict.conditions
      const steps = conditions.find((c) => c.name === 'steps')!
      expect(steps.status).toBe('unknown')
      expect(steps.detail).toContain(OUTSIDE_REPO)
      expect(steps.detail.split('leaving the checkout not copied')).toHaveLength(2)
      expect(steps.detail).toContain('3 symbolic links leaving the checkout not copied: a, real/z, svc')
      expect(out).not.toContain(outside)
    })
  }
})
