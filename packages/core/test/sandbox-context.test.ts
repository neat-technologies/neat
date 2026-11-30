import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { NodeType } from '@neat.is/types'
import { buildIgnoreFile } from '../src/sandbox/context.js'
import { imageRunsAsRoot, UNPRIVILEGED_USER, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// What a sandbox build may read, and who a booted container runs as (#1777, sandbox-qa.md §1).

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('the build ignore file', () => {
  const git = (stdout: string, code = 0): Exec => async () => ok({ stdout, code })

  it('always ends with the fixed list, so env files stay out whatever the repo says', async () => {
    await fs.writeFile(path.join(dir, '.dockerignore'), 'docs\n!.env\n')
    const lines = (await buildIgnoreFile(git(''), dir)).split('\n')
    expect(lines.slice(0, 2)).toEqual(['docs', '!.env'])
    expect(lines.indexOf('**/.env')).toBeGreaterThan(lines.indexOf('!.env'))
    expect(lines).toContain('**/.env.*')
    expect(lines).toContain('.git')
  })

  it('adds every path git ignores, as a literal pattern', async () => {
    const lines = (await buildIgnoreFile(git('secrets.txt\0build/\0we[ir]d*.pem\0#notes\0'), dir)).split('\n')
    expect(lines).toContain('secrets.txt')
    expect(lines).toContain('build')
    expect(lines).toContain('we\\[ir\\]d\\*.pem')
    expect(lines).toContain('\\#notes')
  })

  it('drops a cut-off last entry, and falls back to the fixed list when git cannot answer', async () => {
    expect((await buildIgnoreFile(git('a.key\0half-a-pa'), dir)).split('\n')).not.toContain('half-a-pa')
    const notARepo = await buildIgnoreFile(git('', 128), dir)
    expect(notARepo.split('\n')[0]).toBe('.git')
    const noGit: Exec = async () => {
      throw new Error('spawn git ENOENT')
    }
    expect(await buildIgnoreFile(noGit, dir)).toBe(notARepo)
  })
})

describe('who a container runs as', () => {
  it('reads root from an image with no user, a root user, or no answer', async () => {
    const image = (stdout: string, code = 0): Exec => async () => ok({ stdout, code })
    expect(await imageRunsAsRoot(image('\n'), 'i')).toBe(true)
    expect(await imageRunsAsRoot(image('root\n'), 'i')).toBe(true)
    expect(await imageRunsAsRoot(image('0:0\n'), 'i')).toBe(true)
    expect(await imageRunsAsRoot(image('', 1), 'i')).toBe(true)
    expect(await imageRunsAsRoot(image('node\n'), 'i')).toBe(false)
    expect(await imageRunsAsRoot(image('1000:1000\n'), 'i')).toBe(false)
  })

  const boot = async (user: string): Promise<string[][]> => {
    const calls: string[][] = []
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args])
      if (args[0] === 'image') return ok({ stdout: `${user}\n` })
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      if (args[0] === 'run' && !args.includes('--detach')) {
        return ok({ stdout: JSON.stringify((JSON.parse(args[args.length - 1]!) as unknown[]).map(() => 200)) + '\n' })
      }
      return ok()
    }
    const headGraph = makeGraph()
    headGraph.addNode('route:svc:GET /', { id: 'route:svc:GET /', type: NodeType.RouteNode, name: '/', service: 'svc', method: 'GET', pathTemplate: '/' } as never)
    const ctx: GateContext = { baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph, changedPaths: [] }
    await sandboxRoutesProvider({ exec }).run(ctx)
    return calls
  }
  const userOf = (call: string[] | undefined): string | undefined => (call && call.includes('--user') ? call[call.indexOf('--user') + 1] : undefined)

  it('forces an unprivileged user on a repo Dockerfile that would run as root, and leaves a declared one alone', async () => {
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:20-slim\nEXPOSE 8000\nCMD ["node", "server.js"]\n')
    const asRoot = await boot('')
    expect(userOf(asRoot.find((c) => c.includes('--detach')))).toBe(UNPRIVILEGED_USER)
    const declared = await boot('app')
    expect(userOf(declared.find((c) => c.includes('--detach')))).toBeUndefined()
  })

  it('builds a repo Dockerfile from a copy with our ignore file beside it, never from the checkout', async () => {
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:20-slim\nCMD ["node", "server.js"]\n')
    const calls = await boot('')
    const build = calls.find((c) => c[1] === 'build')!
    const dockerfile = build[build.indexOf('--file') + 1]!
    expect(dockerfile.startsWith(dir)).toBe(false)
    expect(build[build.length - 1]).toBe(dir)
  })

  it('runs the request container capped and unprivileged', async () => {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js' } }))
    const calls = await boot('')
    const driver = calls.find((c) => c[1] === 'run' && !c.includes('--detach'))!
    for (const flag of ['--memory', '--memory-swap', '--cpus', '--pids-limit', '--cap-drop', '--security-opt']) expect(driver).toContain(flag)
    expect(userOf(driver)).toBe('node')
  })
})
