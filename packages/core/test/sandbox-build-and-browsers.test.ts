import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { withSandboxedApp } from '../src/sandbox/app.js'
import { browserDockerfile, findBrowsers, planImage, planTests, withBuildStep } from '../src/sandbox/runtime.js'
import { sandboxTestsProvider, type SandboxTestsEvidence } from '../src/sandbox/tests-provider.js'

// The planned Node image (sandbox-qa.md section 3, neat#2375): an app that starts from its start
// script gets the package's build first, and tests that drive a browser get one, installed with
// the repo's own Playwright in a layer of its own. Docker is a scripted Exec that keeps every
// Dockerfile it is asked to build.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

function recordingDocker(opts: { failBrowsers?: boolean } = {}) {
  const dockerfiles: string[] = []
  const runs: string[][] = []
  const exec: Exec = async (_cmd, args) => {
    if (args[0] === 'build') {
      const file = args[args.indexOf('--file') + 1]!
      const text = await fs.readFile(file, 'utf8')
      dockerfiles.push(text)
      if (opts.failBrowsers && text.includes('playwright install')) return ok({ code: 1 })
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

describe('browsers for tests that drive one', () => {
  it('finds the workspace that tests with Playwright, and the browsers its config names', async () => {
    await write('package.json', { scripts: { test: 'pnpm -r test' } })
    await write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n')
    await write('apps/api/package.json', { name: 'api', scripts: { test: 'node --test' } })
    await write('apps/site/package.json', { name: 'site', scripts: { test: 'node --test' }, devDependencies: { '@playwright/test': '1.50.0' } })
    expect(await findBrowsers(dir)).toEqual({ dir: 'apps/site', bin: 'playwright', browsers: ['chromium'] })
    await write('apps/site/playwright.config.ts', "projects: [{ use: devices['Desktop Firefox'] }, { use: devices['Desktop Safari'] }]")
    expect(await findBrowsers(dir)).toEqual({ dir: 'apps/site', bin: 'playwright', browsers: ['chromium', 'firefox', 'webkit'] })
  })

  it('gives no browser to a repo with no Playwright, or one whose Playwright package has no tests', async () => {
    await write('package.json', { scripts: { test: 'node --test' }, dependencies: { express: '4' } })
    expect(await findBrowsers(dir)).toBeNull()
    await write('package.json', { scripts: { e2e: 'playwright test' }, devDependencies: { playwright: '1.50.0' } })
    expect(await findBrowsers(dir)).toBeNull()
  })

  it('uses playwright-core when that is the only Playwright package', async () => {
    await write('package.json', { scripts: { test: 'node --test' }, dependencies: { 'playwright-core': '1.50.0' } })
    expect(await findBrowsers(dir)).toEqual({ dir: '.', bin: 'playwright-core', browsers: ['chromium'] })
  })

  it("installs with the repo's own Playwright as root, then returns to the unprivileged user", () => {
    expect(browserDockerfile('img:1', { dir: 'apps/site', bin: 'playwright', browsers: ['chromium'] })).toBe(
      'FROM img:1\nUSER root\nENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright\nRUN cd apps/site && npx --no-install playwright install --with-deps chromium\nUSER node\n',
    )
  })

  it('runs the tests in the browser layer, offline as always', async () => {
    await write('package.json', { scripts: { test: 'node --test' }, devDependencies: { '@playwright/test': '1.50.0' } })
    const docker = recordingDocker()
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r.status).toBe('pass')
    expect(docker.dockerfiles).toHaveLength(2)
    expect(docker.dockerfiles[1]).toContain('npx --no-install playwright install --with-deps chromium')
    const run = docker.runs[0]!
    expect(run[run.indexOf('--network') + 1]).toBe('none')
    expect(run.some((a) => /^neat-sandbox-[0-9a-f]+-browsers$/.test(a))).toBe(true)
  })

  it('is unknown on NEAT\'s side, never a fail, when the browsers cannot be installed', async () => {
    await write('package.json', { scripts: { test: 'node --test' }, devDependencies: { '@playwright/test': '1.50.0' } })
    const docker = recordingDocker({ failBrowsers: true })
    const r = await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(r).toMatchObject({ status: 'unknown', reason: 'sandbox-unavailable' })
    expect((r.evidence as SandboxTestsEvidence).outcome).toBe('browser-unavailable')
    expect(r.detail).toContain('chromium for playwright in .')
    expect(docker.runs).toHaveLength(0)
  })

  it('gives a repo with no Playwright the one image it had', async () => {
    await write('package.json', { scripts: { test: 'node --test' } })
    const docker = recordingDocker()
    await sandboxTestsProvider({ exec: docker.exec }).run(ctx())
    expect(docker.dockerfiles).toHaveLength(1)
  })
})
