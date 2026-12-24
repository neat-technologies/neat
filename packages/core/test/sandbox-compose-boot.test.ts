import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ComposeService } from '../src/extract/shared.js'
import { composeArgv, isImageReference, literalEnv, planComposeBoot, type PlannedService } from '../src/sandbox/compose-plan.js'
import { bootCompose, serviceRunArgs } from '../src/sandbox/compose-boot.js'
import type { Exec, ExecResult } from '../src/sandbox/docker.js'

// Booting a compose topology (sandbox-qa.md section 7). The planner is pure; the boot runs
// against a fake exec here, and against Docker in the e2e.

const svcs = (s: Record<string, ComposeService>) => s

describe('planComposeBoot', () => {
  it('orders by depends_on, honours image, build, command, entrypoint, expose and literal env, and counts dropped keys', () => {
    const plan = planComposeBoot({
      services: svcs({
        web: { build: { context: './web', target: 'prod' }, depends_on: { api: { condition: 'service_healthy' } }, ports: ['8080:80'], volumes: ['./x:/x'] } as ComposeService,
        api: { image: 'acme/api:1', command: 'node server.js --port "3 0"', environment: { A: '1', B: '${HOST_SECRET}' }, expose: ['3000/tcp'], depends_on: ['db'], healthcheck: {} } as ComposeService,
        db: { image: 'postgres:15', environment: ['POSTGRES_PASSWORD=x', 'HOME_DIR'], env_file: '.env', deploy: {} } as ComposeService,
      }),
      aliasesOf: (n) => (n === 'api' ? ['shop-api'] : []),
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.services.map((s) => s.name)).toEqual(['db', 'api', 'web'])
    const api = plan.services.find((s) => s.name === 'api')!
    expect(api.command).toEqual(['node', 'server.js', '--port', '3 0'])
    expect(api.env).toEqual({ A: '1' })
    expect(api.expose).toEqual([3000])
    expect(api.aliases).toEqual(['api', 'shop-api'])
    expect(plan.services.find((s) => s.name === 'web')!.source).toEqual({ build: { context: './web', target: 'prod' } })
    expect(plan.services.find((s) => s.name === 'db')!.env).toEqual({ POSTGRES_PASSWORD: 'x' })
    expect(plan.envDropped).toBe(2)
    expect(plan.dropped).toEqual({ ports: 1, volumes: 1, healthcheck: 1, env_file: 1 })
    expect(plan.ignored).toBe(1)
  })

  it('leaves out a profiled service unless a case names its profile', () => {
    const services = svcs({ app: { image: 'a' }, seed: { image: 's', profiles: ['seed'] } as ComposeService })
    const off = planComposeBoot({ services })
    expect(off.ok && off.services.map((s) => s.name)).toEqual(['app'])
    expect(off.ok && off.profiled).toEqual(['seed'])
    const on = planComposeBoot({ services, activeProfiles: ['seed'] })
    expect(on.ok && on.services.map((s) => s.name)).toEqual(['app', 'seed'])
  })

  it('splits the memory left after the stub and the driver, capped, and is capacity under 256 MB each', () => {
    const one = planComposeBoot({ services: svcs({ a: { image: 'a' } }) })
    expect(one.ok && one.services[0]!.memoryMb).toBe(2048)
    const many = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`s${i}`, { image: 'x' }]))
    const four = planComposeBoot({ services: many })
    expect(four.ok && four.services[0]!.memoryMb).toBe(1920)
    const crowd = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`s${i}`, { image: 'x' }]))
    expect(planComposeBoot({ services: crowd })).toMatchObject({ ok: false, reason: 'capacity' })
  })

  it('is malformed on a cycle, a service with neither image nor build, or an unreadable command', () => {
    expect(planComposeBoot({ services: svcs({ a: { image: 'a', depends_on: ['b'] }, b: { image: 'b', depends_on: ['a'] } }) })).toMatchObject({ ok: false, reason: 'malformed' })
    expect(planComposeBoot({ services: svcs({ a: {} }) })).toMatchObject({ ok: false, reason: 'malformed' })
    expect(planComposeBoot({ services: svcs({ a: { image: 'a', command: 'echo "unclosed' } as ComposeService }) })).toMatchObject({ ok: false, reason: 'malformed' })
  })

  it('refuses an image that is not an image reference, without echoing it', () => {
    const r = planComposeBoot({ services: svcs({ a: { image: '--privileged' } }) })
    expect(r).toMatchObject({ ok: false, reason: 'malformed' })
    expect(JSON.stringify(r)).not.toContain('--privileged')
    for (const ok of ['postgres:15', 'redis:7-alpine', 'ghcr.io/acme/api:1.2', 'localhost:5000/x/y@sha256:' + 'a'.repeat(64), 'node']) expect(isImageReference(ok)).toBe(true)
    for (const bad of ['-x', '--privileged', 'Postgres', 'a b', 'x;rm', '']) expect(isImageReference(bad)).toBe(false)
  })

  it('counts container_name and hostname as ignored', () => {
    const r = planComposeBoot({ services: svcs({ a: { image: 'a', container_name: 'x', hostname: 'y' } }) })
    expect(r.ok && r.ignored).toBe(2)
  })

  it('pieces: argv splitting and literal env', () => {
    expect(composeArgv(['a', 1])).toEqual(['a', '1'])
    expect(composeArgv("sh -c 'echo hi'")).toEqual(['sh', '-c', 'echo hi'])
    expect(composeArgv('')).toEqual([])
    expect(literalEnv({ A: 1, B: null, C: '$HOME' })).toEqual({ env: { A: '1' }, dropped: 2 })
  })
})

describe('serviceRunArgs', () => {
  const s: PlannedService = {
    name: 'db', source: { image: 'postgres:15' }, entrypoint: ['docker-entrypoint.sh', '-x'], command: ['postgres'],
    env: { POSTGRES_PASSWORD: 'x' }, expose: [], aliases: ['db', 'database'], dependsOn: [], memoryMb: 512, cpus: 1,
  }
  it('runs on the network with its aliases, unprivileged with a 65534 tmpfs per declared volume, and mounts or publishes nothing', () => {
    const a = serviceRunArgs({ service: s, image: 'img', name: 'c', network: 'net', user: '65534:65534', tmpfs: ['/var/lib/postgresql/data'], id: 'i', limits: { pids: 512 } })
    expect(a).toEqual(expect.arrayContaining(['--network', 'net', '--network-alias', 'db', '--network-alias', 'database', '--user', '65534:65534', '--tmpfs', '/var/lib/postgresql/data:uid=65534,gid=65534', '--env', 'POSTGRES_PASSWORD=x', '--memory', '512m']))
    for (const banned of ['-v', '--volume', '--mount', '-p', '--publish', '--privileged', '--env-file']) expect(a).not.toContain(banned)
    // --entrypoint takes one executable; the rest goes before the command.
    expect(a.slice(a.indexOf('--entrypoint'))).toEqual(['--entrypoint', 'docker-entrypoint.sh', 'img', '-x', 'postgres'])
  })
})

describe('bootCompose with a fake exec', () => {
  const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1, ...over })
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
  })

  it('pulls and builds, adds the trust layer, starts in order, probes readiness, and tears everything down', async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    await fs.mkdir(path.join(checkout, 'web'))
    await fs.writeFile(path.join(checkout, 'web', 'Dockerfile'), 'FROM node:20-slim\n')
    const ca = path.join(checkout, 'ca.pem')
    await fs.writeFile(ca, 'PEM')
    const calls: string[][] = []
    // Match db by its whole tag suffix: the boot's id is random hex, so a bare `includes('db')` also
    // matches web's tag whenever the id holds `db`.
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect' && args.includes('{{.Config.User}}')) return ok({ stdout: '\n' })
      if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: /-\d+-db(-trust)?$/.test(args.at(-1)!) || args.at(-1) === 'postgres:15' ? '{"/var/lib/postgresql/data":{}}|{"5432/tcp":{}}\n' : 'null|{"3000/tcp":{}}\n' })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      return ok()
    }
    const plan = planComposeBoot({ services: svcs({ web: { build: './web', depends_on: ['db'] }, db: { image: 'postgres:15' } }) })
    if (!plan.ok) throw new Error('plan')
    const boot = await bootCompose({ exec, checkout, services: plan.services, caPath: ca, sleep: async () => {} })
    expect(boot.services.map((s) => [s.name, s.state])).toEqual([['db', 'ready'], ['web', 'ready']])
    const verbs = calls.map((c) => c[0] + (c[0] === 'image' ? ' ' + c[1] : ''))
    // The driver image first (the probe's), then postgres; web's build and both trust layers.
    expect(verbs.filter((v) => v === 'pull' || v === 'build')).toEqual(['pull', 'pull', 'build', 'build', 'build'])
    // web's Dockerfile went through stage labelling, from outside the context.
    const webBuild = calls.find((c) => c[0] === 'build' && c.at(-2)?.endsWith('-1-web'))!
    expect(webBuild[webBuild.indexOf('--file') + 1]).toMatch(/Dockerfile-1-web$/)
    const runs = calls.filter((c) => c[0] === 'run' && c[1] === '--detach')
    expect(runs.map((r) => r[r.indexOf('--name') + 1]!.split('-').at(-1))).toEqual(['db', 'web'])
    expect(runs[0]).toEqual(expect.arrayContaining(['--user', '65534:65534', '--tmpfs', '/var/lib/postgresql/data:uid=65534,gid=65534']))
    // Every service runs FROM its trust layer.
    expect(runs.every((r) => r.some((a) => a.endsWith('-trust')))).toBe(true)
    const probes = calls.filter((c) => c[0] === 'run' && c[1] === '--rm')
    expect(probes.map((p) => p.slice(-3, -1))).toEqual([['db', '5432'], ['web', '3000']])
    calls.length = 0
    await boot.teardown()
    // Every container and built image removed, and a sweep by this boot's label for stages and probes.
    expect(calls.some((c) => c[0] === 'ps' && c.some((a) => a.startsWith('label=neat-sandbox=')))).toBe(true)
    expect(calls.some((c) => c[0] === 'images' && c.some((a) => a.startsWith('label=neat-sandbox=')))).toBe(true)
    expect(calls.some((c) => c[0] === 'rmi' && c.includes('postgres:15'))).toBe(false)
    expect(calls.some((c) => c[0] === 'network' && c[1] === 'rm')).toBe(true)
  })

  it('plans an image for a build context with no Dockerfile, runs its start command on PORT, and says it was planned', async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    await fs.mkdir(path.join(checkout, 'api'))
    await fs.writeFile(path.join(checkout, 'api', 'package.json'), JSON.stringify({ name: 'api', scripts: { start: 'node server.js' } }))
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect' && args.includes('{{.Config.User}}')) return ok({ stdout: 'node\n' })
      if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: 'null|null\n' })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      return ok()
    }
    const plan = planComposeBoot({ services: svcs({ api: { build: './api' } }) })
    if (!plan.ok) throw new Error('plan')
    const boot = await bootCompose({ exec, checkout, services: plan.services, sleep: async () => {} })
    expect(boot.services).toEqual([expect.objectContaining({ name: 'api', state: 'ready', port: 3000, planned: 'node' })])
    const build = calls.find((c) => c[0] === 'build')!
    expect(build[build.indexOf('--file') + 1]).toMatch(/Dockerfile-0-api$/)
    // The planned Dockerfile was built, from outside the context: never the context's own.
    expect(build[build.indexOf('--file') + 1]!.startsWith(path.join(checkout, 'api'))).toBe(false)
    const run = calls.find((c) => c[0] === 'run' && c[1] === '--detach')!
    expect(run).toEqual(expect.arrayContaining(['--env', 'PORT=3000']))
    expect(run.slice(-2)).toEqual(['npm', 'start'])
    await boot.teardown()
  })

  it('attaches a planned Node service with a layer FROM its image and the OTLP variables, and no other service', async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    await fs.mkdir(path.join(checkout, 'api'))
    await fs.writeFile(path.join(checkout, 'api', 'package.json'), JSON.stringify({ name: 'api', scripts: { start: 'node server.js' } }))
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect' && args.includes('{{.Config.User}}')) return ok({ stdout: 'node\n' })
      if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: 'null|{"6379/tcp":{}}\n' })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      return ok()
    }
    const plan = planComposeBoot({ services: svcs({ api: { build: './api', depends_on: ['cache'] }, cache: { image: 'redis:7' } }) })
    if (!plan.ok) throw new Error('plan')
    const attach = { dockerfile: (image: string) => `FROM ${image}\nRUN true\n`, env: (name: string) => ({ OTEL_SERVICE_NAME: name, NODE_OPTIONS: '--require x' }) }
    const boot = await bootCompose({ exec, checkout, services: plan.services, attach, sleep: async () => {} })
    expect(boot.services.find((s) => s.name === 'api')).toMatchObject({ attached: true, planned: 'node' })
    expect(boot.services.find((s) => s.name === 'cache')!.attached).toBeUndefined()
    const runs = calls.filter((c) => c[0] === 'run' && c[1] === '--detach')
    const apiRun = runs.find((r) => r.some((a) => a.endsWith('-api')))!
    const cacheRun = runs.find((r) => r.some((a) => a.endsWith('-cache')))!
    expect(apiRun).toEqual(expect.arrayContaining(['--env', 'OTEL_SERVICE_NAME=api', '--env', 'NODE_OPTIONS=--require x']))
    expect(apiRun.some((a) => a.endsWith('-api-otel'))).toBe(true)
    expect(cacheRun.some((a) => a.startsWith('OTEL_') || a.startsWith('NODE_OPTIONS'))).toBe(false)
    await boot.teardown()
  })

  it("adds no layer and no second preload to a planned service whose own start loads otel-node with a copy below 0.13.12 (neat#2397, neat#2448)", async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    await fs.mkdir(path.join(checkout, 'api'))
    await fs.writeFile(path.join(checkout, 'api', 'package.json'), JSON.stringify({ name: 'api', scripts: { start: 'node --import @neat.is/otel-node/register server.js' } }))
    // Its own copy is locked below 0.13.12, too old to share the claim (neat#2448).
    await fs.writeFile(path.join(checkout, 'api', 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@neat.is/otel-node': { version: '0.13.10' } } }))
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect' && args.includes('{{.Config.User}}')) return ok({ stdout: 'node\n' })
      if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: 'null|null\n' })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      return ok()
    }
    const plan = planComposeBoot({ services: svcs({ api: { build: './api' } }) })
    if (!plan.ok) throw new Error('plan')
    const { otlpEnv, startCarriesPreload } = await import('../src/sandbox/recon-oracle-run.js')
    const attach = { dockerfile: (image: string) => `FROM ${image}\nRUN true\n`, env: otlpEnv, ownPreload: startCarriesPreload }
    const boot = await bootCompose({ exec, checkout, services: plan.services, attach, sleep: async () => {} })
    expect(boot.services.find((s) => s.name === 'api')).toMatchObject({ attached: true, planned: 'node' })
    // No attach image was built, and the run sets where to send spans without a preload of its own.
    expect(calls.some((c) => c[0] === 'build' && c.some((a) => a.endsWith('-api-otel')))).toBe(false)
    const apiRun = calls.find((c) => c[0] === 'run' && c[1] === '--detach' && c.some((a) => a.endsWith('-api')))!
    expect(apiRun).toEqual(expect.arrayContaining(['--env', 'OTEL_EXPORTER_OTLP_ENDPOINT=http://neat-sink:4318', '--env', 'OTEL_SERVICE_NAME=api']))
    expect(apiRun.some((a) => a.startsWith('NODE_OPTIONS='))).toBe(false)
    await boot.teardown()
  })

  it("reads a preload the service's compose entrypoint carries, with its command after it with a copy below 0.13.12 (neat#2397, neat#2448)", async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    await fs.mkdir(path.join(checkout, 'api'))
    await fs.writeFile(path.join(checkout, 'api', 'package.json'), JSON.stringify({ name: 'api', scripts: { start: 'node server.js' } }))
    // Its own copy is locked below 0.13.12, too old to share the claim (neat#2448).
    await fs.writeFile(path.join(checkout, 'api', 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@neat.is/otel-node': { version: '0.13.10' } } }))
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect' && args.includes('{{.Config.User}}')) return ok({ stdout: 'node\n' })
      if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: 'null|null\n' })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      return ok()
    }
    const plan = planComposeBoot({ services: svcs({ api: { build: './api', entrypoint: ['node', '--import', '@neat.is/otel-node/register'], command: ['server.js'] } }) })
    if (!plan.ok) throw new Error('plan')
    const { otlpEnv, startCarriesPreload } = await import('../src/sandbox/recon-oracle-run.js')
    const boot = await bootCompose({ exec, checkout, services: plan.services, attach: { dockerfile: (image: string) => `FROM ${image}\nRUN true\n`, env: otlpEnv, ownPreload: startCarriesPreload }, sleep: async () => {} })
    expect(calls.some((c) => c[0] === 'build' && c.some((a) => a.endsWith('-api-otel')))).toBe(false)
    const apiRun = calls.find((c) => c[0] === 'run' && c[1] === '--detach' && c.some((a) => a.endsWith('-api')))!
    expect(apiRun.some((a) => a.startsWith('NODE_OPTIONS='))).toBe(false)
    expect(apiRun).toEqual(expect.arrayContaining(['--env', 'OTEL_EXPORTER_OTLP_ENDPOINT=http://neat-sink:4318']))
    await boot.teardown()
  })

  it('attaches to a planned service whose own start loads a current otel-node, as to any other (neat#2448)', async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    await fs.mkdir(path.join(checkout, 'api'))
    await fs.writeFile(path.join(checkout, 'api', 'package.json'), JSON.stringify({ name: 'api', scripts: { start: 'node --import @neat.is/otel-node/register server.js' } }))
    await fs.writeFile(path.join(checkout, 'api', 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/@neat.is/otel-node': { version: '0.14.1' } } }))
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect' && args.includes('{{.Config.User}}')) return ok({ stdout: 'node\n' })
      if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: 'null|null\n' })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      return ok()
    }
    const plan = planComposeBoot({ services: svcs({ api: { build: './api' } }) })
    if (!plan.ok) throw new Error('plan')
    const { otlpEnv, startCarriesPreload } = await import('../src/sandbox/recon-oracle-run.js')
    const boot = await bootCompose({ exec, checkout, services: plan.services, attach: { dockerfile: (image: string) => `FROM ${image}\nRUN true\n`, env: otlpEnv, ownPreload: startCarriesPreload }, sleep: async () => {} })
    expect(calls.some((c) => c[0] === 'build' && c.some((a) => a.endsWith('-api-otel')))).toBe(true)
    const apiRun = calls.find((c) => c[0] === 'run' && c[1] === '--detach' && c.some((a) => a.endsWith('-api')))!
    expect(apiRun.some((a) => a.startsWith('NODE_OPTIONS=--import /home/node/.neat-otel/'))).toBe(true)
    await boot.teardown()
  })

  it('probes the port compose moved a planned service to with a literal PORT', async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    await fs.mkdir(path.join(checkout, 'api'))
    await fs.writeFile(path.join(checkout, 'api', 'package.json'), JSON.stringify({ name: 'api', scripts: { start: 'node server.js' } }))
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'inspect' && args.includes('{{.Config.User}}')) return ok({ stdout: 'node\n' })
      if (args[0] === 'image' && args[1] === 'inspect') return ok({ stdout: 'null|null\n' })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      return ok()
    }
    const plan = planComposeBoot({ services: svcs({ api: { build: './api', environment: { PORT: '8080' } } }) })
    if (!plan.ok) throw new Error('plan')
    const boot = await bootCompose({ exec, checkout, services: plan.services, sleep: async () => {} })
    expect(boot.services).toEqual([expect.objectContaining({ name: 'api', state: 'ready', port: 8080 })])
    const probe = calls.find((c) => c[0] === 'run' && c[1] === '--rm')!
    expect(probe.slice(-3, -1)).toEqual(['api', '8080'])
    const run = calls.find((c) => c[0] === 'run' && c[1] === '--detach')!
    expect(run).toEqual(expect.arrayContaining(['--env', 'PORT=8080']))
    expect(run).not.toContain('PORT=3000')
    await boot.teardown()
  })

  it('marks a planned service with no start command as build-failed, and a context with nothing to plan the same', async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    await fs.mkdir(path.join(checkout, 'lib'))
    await fs.writeFile(path.join(checkout, 'lib', 'package.json'), JSON.stringify({ name: 'lib' }))
    await fs.mkdir(path.join(checkout, 'docs'))
    const exec: Exec = async (_cmd, args) => (args[0] === 'inspect' ? ok({ stdout: 'true\n' }) : ok({ stdout: 'null|null\n' }))
    const plan = planComposeBoot({ services: svcs({ lib: { build: './lib' }, docs: { build: './docs' } }) })
    if (!plan.ok) throw new Error('plan')
    const boot = await bootCompose({ exec, checkout, services: plan.services, sleep: async () => {} })
    expect(boot.services.map((s) => [s.name, s.state]).sort()).toEqual([['docs', 'build-failed'], ['lib', 'build-failed']])
    expect(boot.notes.join(' ')).toMatch(/lib: its planned node image has no start command/)
    expect(boot.notes.join(' ')).toMatch(/docs: no Dockerfile, and no image could be planned/)
    await boot.teardown()
  })

  it('marks a failed build, and a dependent that never started, without starting them', async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    const exec: Exec = async (_cmd, args) => (args[0] === 'pull' ? ok({ code: 1 }) : ok({ stdout: 'true\n' }))
    const plan = planComposeBoot({ services: svcs({ app: { image: 'a', depends_on: ['db'] }, db: { image: 'missing:1' } }) })
    if (!plan.ok) throw new Error('plan')
    const boot = await bootCompose({ exec, checkout, services: plan.services, sleep: async () => {} })
    expect(boot.services.map((s) => [s.name, s.state])).toEqual([['db', 'build-failed'], ['app', 'build-failed']])
    await boot.teardown()
  })

  it('reads a port that never answers as repo-timeout, and an exited container as service-exited', async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    let running = 'true'
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'image' && args.includes('{{.Config.User}}')) return ok({ stdout: '1000\n' })
      if (args[0] === 'image') return ok({ stdout: 'null|{"80/tcp":{}}\n' })
      if (args[0] === 'run' && args[1] === '--rm') return ok({ code: 1 })
      if (args[0] === 'inspect') return ok({ stdout: `${running}\n` })
      return ok()
    }
    const plan = planComposeBoot({ services: svcs({ a: { image: 'a' } }) })
    if (!plan.ok) throw new Error('plan')
    expect((await bootCompose({ exec, checkout, services: plan.services, sleep: async () => {} })).services[0]!.state).toBe('repo-timeout')
    running = 'false'
    expect((await bootCompose({ exec, checkout, services: plan.services, sleep: async () => {} })).services[0]!.state).toBe('service-exited')
  })

  it('keeps two services whose names differ only in case apart', async () => {
    const checkout = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-co-'))
    dirs.push(checkout)
    const calls: string[][] = []
    const exec: Exec = async (_cmd, args) => {
      calls.push(args)
      if (args[0] === 'image' && args.includes('{{.Config.User}}')) return ok({ stdout: '1000\n' })
      if (args[0] === 'image') return ok({ stdout: 'null|null\n' })
      return ok({ stdout: 'true\n' })
    }
    const plan = planComposeBoot({ services: svcs({ API: { image: 'a' }, api: { image: 'b' } }) })
    if (!plan.ok) throw new Error('plan')
    await bootCompose({ exec, checkout, services: plan.services, sleep: async () => {} })
    const names = calls.filter((c) => c[0] === 'run' && c[1] === '--detach').map((c) => c[c.indexOf('--name') + 1])
    expect(new Set(names).size).toBe(2)
  })
})
