import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_LIMITS, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { withSandboxedApp } from '../src/sandbox/app.js'
import { planImage, withBuildStep } from '../src/sandbox/runtime.js'

// The planned Node image (sandbox-qa.md section 3, neat#2375): an app that starts from its start
// script gets the package's build first. Docker is a scripted Exec that keeps every Dockerfile it is
// asked to build.

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

function recordingDocker() {
  const dockerfiles: string[] = []
  const runs: string[][] = []
  const exec: Exec = async (_cmd, args) => {
    if (args[0] === 'build') {
      const file = args[args.indexOf('--file') + 1]!
      const text = await fs.readFile(file, 'utf8')
      dockerfiles.push(text)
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

  it('builds the app before a start from its start script', async () => {
    await write('package.json', { scripts: { start: 'next start', build: 'next build', test: 'node --test' } })
    const docker = recordingDocker()
    const booted = await withSandboxedApp(dir, { exec: docker.exec, limits: DEFAULT_LIMITS }, async () => 'up')
    expect(booted).toMatchObject({ ok: true, value: 'up' })
    expect(docker.dockerfiles[0]).toMatch(/RUN npm install --no-audit --no-fund\n(LABEL [^\n]*\n)?RUN npm run build\n$/)
  })

  it('takes a .neat/qa.json start as written, with no build added', async () => {
    await write('package.json', { scripts: { start: 'next start', build: 'next build' } })
    await write('.neat/qa.json', { app: { start: 'node server.js' } })
    const docker = recordingDocker()
    await withSandboxedApp(dir, { exec: docker.exec, limits: DEFAULT_LIMITS }, async () => 'up')
    expect(docker.dockerfiles[0]).not.toContain('run build')
  })
})

describe('the user each step runs as', () => {
  it('never runs a root step after the repo has entered the image, in the planned chain (sandbox-qa.md section 1)', async () => {
    // The app image with its build, then the attach layer. Once a COPY of the checkout has happened, no USER root may follow.
    await write('package.json', { scripts: { start: 'next start', build: 'next build' } })
    const app = await planImage(dir)
    if (!app.ok) throw new Error('no plan')
    const { attachDockerfile } = await import('../src/sandbox/recon-oracle-run.js')
    let repoIn = false
    let user = 'root'
    for (const line of [withBuildStep(app.plan.dockerfile, app.plan.buildCommand), attachDockerfile('app')].join('\n').split('\n')) {
      if (/^COPY /.test(line)) repoIn = true
      const u = line.match(/^USER (\S+)/)
      if (u) user = u[1]!
      if (repoIn) expect(user, `root after the repo's COPY: ${line}`).not.toBe('root')
    }
    expect(repoIn).toBe(true)
  })
})
