import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { withSandboxedApp } from '../src/sandbox/app.js'
import { browserDockerfile, findBrowsers, planImage, planTests, PLAYWRIGHT_NODE_IMAGE, splitForBrowsers, withBuildStep } from '../src/sandbox/runtime.js'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// The planned Node image (sandbox-qa.md section 3, neat#2375): an app that starts from its start
// script gets the package's build first, and tests that drive a browser get one, installed with
// the repo's own Playwright in a layer of its own. Docker is a scripted Exec that keeps every
// Dockerfile it is asked to build.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

function recordingDocker(opts: { failBrowsers?: boolean; noImages?: boolean } = {}) {
  const dockerfiles: string[] = []
  const runs: string[][] = []
  const exec: Exec = async (_cmd, args) => {
    if (opts.noImages && (args[0] === 'pull' || args[0] === 'image')) return ok({ code: 1 })
    if (args[0] === 'build') {
      const file = args[args.indexOf('--file') + 1]!
      const text = await fs.readFile(file, 'utf8')
      dockerfiles.push(text)
      if (opts.failBrowsers && text.includes('install-deps')) return ok({ code: 1 })
      return ok()
    }
    if (args[0] === 'inspect') return ok({ stdout: args.includes('{{.State.OOMKilled}}') ? 'false\n' : 'true 0\n' })
    if (args[0] === 'run') {
      runs.push(args)
      if (!args.includes('--detach')) return ok({ stdout: JSON.stringify([{ status: 200 }]) + '\n' })
    }
    return ok()
  }
  return { exec, dockerfiles, runs }
}

let dir: string
const write = async (name: string, body: unknown): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
  await fs.writeFile(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
}
const ctx = (): GateContext => ({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-plan-build-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('the build before start', () => {
  it('plans the package build only when the package has both a start and a build script', async () => {
    await write('pnpm-lock.yaml', '')
    await write('package.json', { scripts: { start: 'next start', build: 'next build' } })
    expect(await planImage(dir)).toMatchObject({ ok: true, plan: { startCommand: ['pnpm', 'start'], buildCommand: ['pnpm', 'run', 'build'] } })
    await write('package.json', { scripts: { build: 'tsc' } })
    expect(await planImage(dir)).toMatchObject({ ok: true, plan: { startCommand: null, buildCommand: null } })
    await write('package.json', { scripts: { start: 'node server.js' } })
    expect(await planImage(dir)).toMatchObject({ ok: true, plan: { buildCommand: null } })
  })

  it('appends the build after the install, and leaves the Dockerfile alone with no build', () => {
    expect(withBuildStep('FROM x\nRUN npm ci\n', ['npm', 'run', 'build'])).toBe('FROM x\nRUN npm ci\nRUN npm run build\n')
    expect(withBuildStep('FROM x\nRUN npm ci\n', null)).toBe('FROM x\nRUN npm ci\n')
  })

  it('builds the app before a start from its start script, and the tests image never builds', async () => {
    await write('package.json', { scripts: { start: 'next start', build: 'next build', test: 'node --test' } })
    const docker = recordingDocker()
    const booted = await withSandboxedApp(dir, { exec: docker.exec, limits: DEFAULT_LIMITS }, async () => 'up')
    expect(booted).toMatchObject({ ok: true, value: 'up' })
    expect(docker.dockerfiles[0]).toMatch(/RUN npm install --no-audit --no-fund\n(LABEL [^\n]*\n)?RUN npm run build\n$/)
    const tests = await planTests(dir)
    expect(tests.ok && tests.plan.dockerfile).not.toContain('run build')
  })

  it('takes a .neat/qa.json start as written, with no build added', async () => {
    await write('package.json', { scripts: { start: 'next start', build: 'next build' } })
    await write('.neat/qa.json', { app: { start: 'node server.js' } })
    const docker = recordingDocker()
    await withSandboxedApp(dir, { exec: docker.exec, limits: DEFAULT_LIMITS }, async () => 'up')
    expect(docker.dockerfiles[0]).not.toContain('run build')
  })
})

const PNPM_LOCK = (v: string) => `lockfileVersion: '9.0'\n\npackages:\n\n  playwright-core@${v}:\n    resolution: {integrity: sha512-x}\n\n  playwright@${v}:\n    dependencies:\n      playwright-core: ${v}\n`

describe('browsers for tests that drive one', () => {
  it('finds the workspace that tests with Playwright, the browsers its config names, and the locked version', async () => {
    await write('package.json', { scripts: { test: 'pnpm -r test' } })
    await write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n')
    await write('pnpm-lock.yaml', PNPM_LOCK('1.50.0'))
    await write('apps/api/package.json', { name: 'api', scripts: { test: 'node --test' } })
    await write('apps/site/package.json', { name: 'site', scripts: { test: 'node --test' }, devDependencies: { '@playwright/test': '^1.50.0' } })
    expect(await findBrowsers(dir)).toEqual({ browsers: ['chromium'], version: '1.50.0', why: null })
    await write('apps/site/playwright.config.ts', "projects: [{ use: devices['Desktop Firefox'] }, { use: devices['Desktop Safari'] }]")
    expect(await findBrowsers(dir)).toEqual({ browsers: ['chromium', 'firefox', 'webkit'], version: '1.50.0', why: null })
  })

  it('reads the version from npm and Yarn lockfiles too', async () => {
    await write('package.json', { scripts: { test: 'node --test' }, devDependencies: { playwright: '1.49.1' } })
    await write('package-lock.json', { packages: { '': {}, 'node_modules/playwright-core': { version: '1.49.1' } } })
    expect(await findBrowsers(dir)).toMatchObject({ version: '1.49.1' })
    await fs.rm(path.join(dir, 'package-lock.json'))
    await write('yarn.lock', '"playwright-core@npm:1.49.1":\n  version: 1.49.1\n  resolution: "playwright-core@npm:1.49.1"\n')
    expect(await findBrowsers(dir)).toMatchObject({ version: '1.49.1' })
  })

  it('accepts only one strict exact version from the lockfile, and says why otherwise', async () => {
    await write('package.json', { scripts: { test: 'node --test' }, devDependencies: { playwright: '1' } })
    expect(await findBrowsers(dir)).toMatchObject({ version: null, why: expect.stringContaining('no lockfile') })
    await write('pnpm-lock.yaml', PNPM_LOCK('1.50.0') + PNPM_LOCK('1.51.0').split('packages:')[1])
    expect(await findBrowsers(dir)).toMatchObject({ version: null, why: expect.stringContaining('more than one') })
    for (const hostile of ['1.50.0 && curl x', '1.50.0$(id)', 'latest', '^1.50.0', '1.50']) {
      await write('package-lock.json', { packages: { 'node_modules/playwright-core': { version: hostile } } })
      await fs.rm(path.join(dir, 'pnpm-lock.yaml'), { force: true })
      expect(await findBrowsers(dir)).toMatchObject({ version: null })
    }
    expect(() => browserDockerfile('FROM img:1\n', { browsers: ['chromium'], version: '1.50.0;id', why: null })).toThrow()
  })

  it('gives no browser to a repo with no Playwright, or one whose Playwright package has no tests', async () => {
    await write('package.json', { scripts: { test: 'node --test' }, dependencies: { express: '4' } })
    expect(await findBrowsers(dir)).toBeNull()
    await write('package.json', { scripts: { e2e: 'playwright test' }, devDependencies: { playwright: '1.50.0' } })
    expect(await findBrowsers(dir)).toBeNull()
  })

  it("builds the browsers into a base image before the repo enters, with NEAT's own fetched Playwright", () => {
    const text = browserDockerfile('FROM node:22-slim\n', { browsers: ['chromium'], version: '1.50.0', why: null })
    expect(text).toBe(
      [
        'FROM node:22-slim',
        'USER root',
        // Its own Node: on 26, an older playwright-core never finishes unpacking (neat#2504).
        `COPY --from=${PLAYWRIGHT_NODE_IMAGE} /usr/local/bin/node /opt/neat-node`,
        'RUN test ! -e /opt/neat-playwright && install -d -o root -g root -m 0755 /opt/neat-playwright && cd /opt/neat-playwright && : > /opt/neat-playwright/.npm-globalconfig && npm install --no-save --no-package-lock --no-audit --no-fund --prefix /opt/neat-playwright --userconfig=/dev/null --globalconfig=/opt/neat-playwright/.npm-globalconfig --registry=https://registry.npmjs.org/ --@neat.is:registry=https://registry.npmjs.org/ --strict-ssl=true --proxy=null --https-proxy=null --ignore-scripts playwright-core@1.50.0 && /opt/neat-node /opt/neat-playwright/node_modules/playwright-core/cli.js install-deps chromium && PLAYWRIGHT_BROWSERS_PATH=/ms-playwright /opt/neat-node /opt/neat-playwright/node_modules/playwright-core/cli.js install chromium && rm -rf /opt/neat-playwright /opt/neat-node && chmod -R a+rX /ms-playwright',
        'ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright',
        '',
      ].join('\n'),
    )
    // Nothing of the repo's: the one COPY is from the official Node image, by digest.
    expect(text.match(/^COPY .*/gm)).toEqual([`COPY --from=${PLAYWRIGHT_NODE_IMAGE} /usr/local/bin/node /opt/neat-node`])
    expect(PLAYWRIGHT_NODE_IMAGE).toMatch(/^node:24-slim@sha256:[a-f0-9]{64}$/)
    expect(text).not.toContain('/tmp')
  })

  it('never runs a root step after the repo has entered the image, in any planned chain (sandbox-qa.md section 1)', async () => {
    // Every chain NEAT plans: the browser base then the tests image, and the app image (with its
    // build) then the attach layer. Once a COPY of the checkout has happened, no USER root may follow.
    await write('package.json', { scripts: { start: 'next start', build: 'next build', test: 'node --test' }, devDependencies: { '@playwright/test': '1.50.0' } })
    await write('pnpm-lock.yaml', PNPM_LOCK('1.50.0'))
    const tests = await planTests(dir)
    const app = await planImage(dir)
    if (!tests.ok || !app.ok) throw new Error('no plan')
    const split = splitForBrowsers(tests.plan.dockerfile, 'browsers')!
    const npm = splitForBrowsers(tests.plan.dockerfile.replace(/^RUN pnpm install .*$/m, 'RUN npm ci'), 'browsers')!
    expect(npm.tests).toContain('COPY --from=installed')
    const { attachDockerfile } = await import('../src/sandbox/recon-oracle-run.js')
    const chains = [
      [browserDockerfile(split.base, tests.plan.browsers!), split.tests],
      [browserDockerfile(npm.base, tests.plan.browsers!), npm.tests],
      [withBuildStep(app.plan.dockerfile, app.plan.buildCommand), attachDockerfile('app')],
    ]
    for (const chain of chains) {
      let repoIn = false
      let user = 'root'
      for (const line of chain.join('\n').split('\n')) {
        // Node from the official image is not the repo's; every other COPY counts as its code.
        if (/^COPY /.test(line) && line !== `COPY --from=${PLAYWRIGHT_NODE_IMAGE} /usr/local/bin/node /opt/neat-node`) repoIn = true
        const u = line.match(/^USER (\S+)/)
        if (u) user = u[1]!
        if (repoIn) expect(user, `root after the repo's COPY: ${line}`).not.toBe('root')
      }
      expect(repoIn).toBe(true)
    }
  })

  it('installs once for the tests and the app, and gives the app no browser (neat#2562)', async () => {
    await write('package.json', { scripts: { start: 'next start', build: 'next build', test: 'node --test' }, devDependencies: { '@playwright/test': '1.50.0' } })
    await write('package-lock.json', { packages: { 'node_modules/playwright-core': { version: '1.50.0' } } })
    const docker = recordingDocker()
    await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    await withSandboxedApp(dir, { exec: docker.exec, limits: DEFAULT_LIMITS }, async () => 'up')
    const steps = (text: string): string[] => text.split('\n').filter((l) => l !== '' && !l.startsWith('LABEL ')).map((l) => l.replace(' AS installed', ''))
    const [browsers, tests, app] = docker.dockerfiles.map(steps)
    const install = app!.indexOf('RUN npm ci --no-audit --no-fund')
    expect(install).toBeGreaterThan(0)
    // Docker takes a step from the cache only when every step before it is the same.
    expect(tests!.slice(0, install + 1)).toEqual(app!.slice(0, install + 1))
    expect(tests!.filter((l) => l.startsWith('RUN ')).length).toBe(app!.filter((l) => l.startsWith('RUN ')).length - 1)
    const root = app!.indexOf('USER node')
    expect(browsers!.slice(0, root)).toEqual(app!.slice(0, root))
    expect(app!.join('\n')).not.toMatch(/playwright|browsers/)
  })

  it("installs a pnpm repo on the browser base itself, since a copy loses pnpm's links", async () => {
    await write('package.json', { scripts: { test: 'node --test' } })
    await write('pnpm-lock.yaml', PNPM_LOCK('1.50.0'))
    const plan = await planTests(dir)
    if (!plan.ok) throw new Error('no plan')
    const split = splitForBrowsers(plan.plan.dockerfile, 'browsers')!
    expect(split.tests).toMatch(/^FROM browsers\nUSER node\n/)
    expect(split.tests).toContain('RUN pnpm install --frozen-lockfile\n')
    expect(split.tests).not.toContain('--from=')
  })

  it("splits only a planned Node image, and keeps the variables set after the repo's copy", async () => {
    await write('package.json', { scripts: { test: 'node --test' } })
    const plan = await planTests(dir)
    if (!plan.ok) throw new Error('no plan')
    const split = splitForBrowsers(plan.plan.dockerfile.replace('COPY --chown=node:node . .\n', (c) => `${c}ENV A="1"\n`), 'browsers')!
    expect(split.base).not.toMatch(/USER node|COPY|ENV A/)
    expect(split.tests.split('\nFROM browsers\n')[1]).toBe(
      'ENV A="1"\nWORKDIR /app\nUSER node\nCOPY --from=installed --chown=node:node /home/node /home/node\nCOPY --from=installed --chown=node:node /app /app\n',
    )
    expect(splitForBrowsers('FROM python:3.12-slim\nRUN x\n', 'browsers')).toBeNull()
  })

  it("is unknown, and says so, when the image of NEAT's own Node can't be fetched", async () => {
    await write('package.json', { scripts: { test: 'playwright test' }, devDependencies: { '@playwright/test': '1.50.0' } })
    await write('pnpm-lock.yaml', PNPM_LOCK('1.50.0'))
    const docker = recordingDocker({ noImages: true })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(r.detail).toContain("could not fetch the Node image it installs the tests' browsers with")
    expect(docker.dockerfiles).toEqual([])
  })

  it('runs the tests in the browser layer, offline as always', async () => {
    await write('package.json', { scripts: { test: 'node --test' }, devDependencies: { '@playwright/test': '1.50.0' } })
    await write('pnpm-lock.yaml', PNPM_LOCK('1.50.0'))
    const docker = recordingDocker()
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(docker.dockerfiles).toHaveLength(2)
    expect(docker.dockerfiles[0]).toContain('playwright-core@1.50.0')
    expect(docker.dockerfiles[1]).toMatch(/^FROM neat-sandbox-[0-9a-f]+-browsers\n/)
    const run = docker.runs[0]!
    expect(run[run.indexOf('--network') + 1]).toBe('none')
    expect(run.some((a) => /^neat-sandbox-[0-9a-f]+$/.test(a))).toBe(true)
  })

  it("is unknown on NEAT's side, never a fail, when the browsers cannot be installed", async () => {
    await write('package.json', { scripts: { test: 'node --test' }, devDependencies: { '@playwright/test': '1.50.0' } })
    await write('pnpm-lock.yaml', PNPM_LOCK('1.50.0'))
    const docker = recordingDocker({ failBrowsers: true })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('browser-unavailable')
    expect(r.detail).toContain('chromium for Playwright 1.50.0')
    expect(docker.runs).toHaveLength(0)
  })

  it("is unknown on NEAT's side, with no browser build, when the lockfile gives no valid version", async () => {
    await write('package.json', { scripts: { test: 'node --test' }, devDependencies: { '@playwright/test': '1.50.0' } })
    const docker = recordingDocker()
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect(r.detail).toContain('no lockfile')
    expect(docker.dockerfiles).toHaveLength(0)
    expect(docker.runs).toHaveLength(0)
  })

  it('gives a repo with no Playwright the one image it had', async () => {
    await write('package.json', { scripts: { test: 'node --test' } })
    const docker = recordingDocker()
    await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(docker.dockerfiles).toHaveLength(1)
  })
})
