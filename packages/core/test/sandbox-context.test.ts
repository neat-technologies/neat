import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { NodeType } from '@neat.is/types'
import { clearIgnoreCache } from '../src/extract/gitignore.js'
import { BuildContextError, copyBuildContext, envNote, markWrittenFromTree } from '../src/sandbox/context.js'
import { imageRunsAsRoot, labelStages, labelStagesIfSafe, removeBuild, STAGES_NOT_LABELLED, UNPRIVILEGED_USER, type Exec, type ExecResult } from '../src/sandbox/docker.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'

// What a sandbox build may read, and who a booted container runs as (#1777, sandbox-qa.md §1).

const ok = (over: Partial<ExecResult> = {}): ExecResult => ({ code: 0, timedOut: false, stdout: '', stderr: '', durationMs: 5, ...over })

let dir: string
let out: string
const write = async (rel: string, content = 'x'): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
  await fs.writeFile(path.join(dir, rel), content)
}
const copied = async (root: string): Promise<string[]> => {
  const found: string[] = []
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else found.push(path.relative(root, full).split(path.sep).join('/'))
    }
  }
  await walk(root)
  return found.sort()
}

beforeEach(async () => {
  clearIgnoreCache()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-'))
  out = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-sandbox-test-out-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
  await fs.rm(out, { recursive: true, force: true })
})

describe('the filtered copy a build reads', () => {
  it('leaves out env files, version control, installed dependencies and everything git ignores', async () => {
    await write('.gitignore', 'secrets.txt\nprivate/\n*.pem\n')
    for (const rel of [
      'server.js',
      'src/app.js',
      'newfile.js',
      '.env',
      '.env.local',
      'config/.env.production',
      'secrets.txt',
      'private/key',
      'certs/server.pem',
      'node_modules/dep/index.js',
      'packages/a/node_modules/dep/index.js',
      '.venv/bin/python',
    ]) {
      await write(rel)
    }
    await copyBuildContext(dir, path.join(out, 'ctx'))
    expect(await copied(path.join(out, 'ctx'))).toEqual(['.gitignore', 'newfile.js', 'server.js', 'src/app.js'])
  })

  it('does not let the repo\'s own .dockerignore bring an env file back', async () => {
    await write('.dockerignore', '*\n!.env\n!server.js\n')
    await write('.env', 'TOKEN=abc')
    await write('server.js')
    await copyBuildContext(dir, path.join(out, 'ctx'))
    expect(await copied(path.join(out, 'ctx'))).toEqual(['.dockerignore', 'server.js'])
  })

  it('reads a nested .gitignore, and keeps a path with a newline in its name out when ignored', async () => {
    await write('pkg/.gitignore', 'local.json\n')
    await write('pkg/local.json')
    await write('pkg/index.js')
    await write('.gitignore', 'odd*\n')
    await write('odd\nname.key')
    await copyBuildContext(dir, path.join(out, 'ctx'))
    expect(await copied(path.join(out, 'ctx'))).toEqual(['.gitignore', 'pkg/.gitignore', 'pkg/index.js'])
  })

  it('copies no env file from a directory git does not know, and only the examples from one the gate wrote from a commit', async () => {
    for (const rel of ['.env', '.env.example', 'tests/api/.env']) await write(rel)
    expect(await copyBuildContext(dir, path.join(out, 'plain'))).toMatchObject({ envCopied: [], envLeftOut: [] })
    expect(await copied(path.join(out, 'plain'))).toEqual([])
    markWrittenFromTree(dir)
    expect(await copyBuildContext(dir, path.join(out, 'tree'))).toMatchObject({ envCopied: ['.env.example'], envLeftOut: ['.env', 'tests/api/.env'] })
    expect(await copied(path.join(out, 'tree'))).toEqual(['.env.example'])
  })

  it('copies a symbolic link that stays inside as a link, and leaves out and names one that leads outside', async () => {
    const outside = path.join(out, 'host-secret')
    await fs.writeFile(outside, 'secret')
    await write('real/a.txt')
    for (const [name, target] of [['stays', 'real/a.txt'], ['real/up', '../real'], ['absolute', outside], ['climbs', '../x'], ['here', '.'], ['through', 'here/../..'], ['dangling', 'gone']] as const) await fs.symlink(target, path.join(dir, name))
    const report = await copyBuildContext(dir, path.join(out, 'ctx'))
    expect(await copied(path.join(out, 'ctx'))).toEqual(['dangling', 'here', 'real/a.txt', 'real/up', 'stays'])
    for (const kept of ['stays', 'real/up', 'here', 'dangling']) expect((await fs.lstat(path.join(out, 'ctx', kept))).isSymbolicLink(), kept).toBe(true)
    expect(report.linksLeftOut).toEqual(['absolute', 'climbs', 'through'])
    expect(envNote(report)).toBe('3 symbolic links leaving the checkout not copied: absolute, climbs, through')
    expect(envNote(report)).not.toContain(out)
  })

  describe('in a git checkout', () => {
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' })
    }
    let savedGlobal: string | undefined
    beforeEach(() => {
      savedGlobal = process.env.GIT_CONFIG_GLOBAL
    })
    afterEach(() => {
      if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = savedGlobal
    })

    it('leaves out a path ignored only through .git/info/exclude', async () => {
      git('init', '-q')
      await fs.appendFile(path.join(dir, '.git', 'info', 'exclude'), 'local-token.txt\nscratch/\nodd*\n')
      for (const rel of ['server.js', 'local-token.txt', 'sub/local-token.txt', 'scratch/notes/key', 'odd\nname.key']) await write(rel)
      await copyBuildContext(dir, path.join(out, 'ctx'))
      expect(await copied(path.join(out, 'ctx'))).toEqual(['server.js'])
    })

    it('leaves out a path ignored only through the global excludes file', async () => {
      const excludes = path.join(out, 'global-ignore')
      const config = path.join(out, 'gitconfig')
      await fs.writeFile(excludes, '*.pem\n')
      await fs.writeFile(config, `[core]\n\texcludesFile = ${excludes}\n`)
      process.env.GIT_CONFIG_GLOBAL = config
      git('init', '-q')
      for (const rel of ['server.js', 'deploy.pem', 'certs/server.pem']) await write(rel)
      await copyBuildContext(dir, path.join(out, 'ctx'))
      expect(await copied(path.join(out, 'ctx'))).toEqual(['server.js'])
    })

    it('copies the committed examples only, never a real env file by any name, and says both', async () => {
      git('init', '-q')
      const kept = ['.env.example', 'app/.env.local.template']
      const left = ['.env', '.env.example.local', '.env.test', 'app/.env.production', 'test/fixtures/.env']
      for (const rel of [...kept, ...left]) await write(rel)
      git('add', '-A', '-f')
      await write('.env.sample', 'untracked')
      await write('.env.local', 'untracked')
      const report = await copyBuildContext(dir, path.join(out, 'ctx'))
      expect(await copied(path.join(out, 'ctx'))).toEqual(kept)
      expect(report.envLeftOut).toEqual(left)
      expect(envNote(report)).toBe('2 committed example env files used in the sandbox: .env.example, app/.env.local.template; 5 committed env files left out of the sandbox: .env, .env.example.local, .env.test, app/.env.production, test/fixtures/.env')
    })

    it('says so on a check that never mentions env files itself, and once on one that does', async () => {
      git('init', '-q')
      await write('.env.example')
      git('add', '-A', '-f')
      const note = '1 committed example env file used in the sandbox: .env.example'
      const provider = (name: string, detail: string) => ({
        name, required: true, run: async () => {
          await copyBuildContext(dir, path.join(out, name))
          return { name, status: 'unknown' as const, detail }
        },
      })
      const ctx = { baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] }
      const { evaluated } = await evaluateGateProviders([provider('silent', 'no'), provider('says', `no; ${note}`)], ctx)
      expect(evaluated.map((e) => e.condition.detail)).toEqual([`no; ${note}`, `no; ${note}`])
    })

    it("leaves out a linked worktree's .git file, which names a host path", async () => {
      git('init', '-q')
      await write('server.js')
      git('add', '-A')
      git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qm', 'x')
      const linked = path.join(out, 'linked')
      git('worktree', 'add', '-q', linked)
      await copyBuildContext(linked, path.join(out, 'ctx'))
      expect(await copied(path.join(out, 'ctx'))).toEqual(['server.js'])
    })

    it('still copies an untracked file git does not ignore', async () => {
      git('init', '-q')
      await write('.gitignore', 'dist/\n')
      for (const rel of ['server.js', 'newfile.js', 'dist/out.js']) await write(rel)
      await copyBuildContext(dir, path.join(out, 'ctx'))
      expect(await copied(path.join(out, 'ctx'))).toEqual(['.gitignore', 'newfile.js', 'server.js'])
    })
  })
})

describe('what the build is handed', () => {
  const record = (): { exec: Exec; calls: string[][]; contexts: string[][] } => {
    const calls: string[][] = []
    const contexts: string[][] = []
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args])
      if (args[0] === 'build') contexts.push(await copied(args[args.length - 1]!))
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      if (args[0] === 'run' && !args.includes('--detach') && args.includes('--network') && args[args.indexOf('--network') + 1] !== 'none') {
        return ok({ stdout: JSON.stringify((JSON.parse(args[args.length - 1]!) as unknown[]).map(() => 200)) + '\n' })
      }
      return ok()
    }
    return { exec, calls, contexts }
  }
  const ctx = (): GateContext => {
    const headGraph = makeGraph()
    headGraph.addNode('route:svc:GET /', { id: 'route:svc:GET /', type: NodeType.RouteNode, name: '/', service: 'svc', method: 'GET', pathTemplate: '/' } as never)
    return { baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph, changedPaths: [] }
  }

  it('is the filtered copy for the tests check, a planned app and a repo Dockerfile alike, and never the checkout', async () => {
    await write('package.json', JSON.stringify({ scripts: { test: 'node --test', start: 'node server.js' } }))
    await write('.env', 'TOKEN=abc')
    const tests = record()
    await sandboxTestsProvider({ exec: tests.exec }).run(ctx())
    const planned = record()
    await sandboxRoutesProvider({ exec: planned.exec }).run(ctx())
    await write('package.json', '{}')
    await write('Dockerfile', 'FROM node:20-slim\nCOPY . .\nCMD ["node", "server.js"]\n')
    const own = record()
    await sandboxRoutesProvider({ exec: own.exec }).run(ctx())
    for (const run of [tests, planned, own]) {
      const build = run.calls.find((c) => c[1] === 'build')!
      expect(build[build.length - 1]!.startsWith(dir)).toBe(false)
      expect(build[build.indexOf('--file') + 1]!.startsWith(dir)).toBe(false)
      expect(run.contexts[0]).not.toContain('.env')
      expect(run.contexts[0]).toContain('package.json')
    }
  })

  it('makes no copy and no build when git cannot answer inside a git checkout, and every check reports unknown', async () => {
    // A `.git` git does not accept, standing in for dubious ownership or a damaged checkout.
    await write('.git/HEAD', 'not a repository')
    await write('package.json', JSON.stringify({ scripts: { test: 'node --test', start: 'node server.js' } }))
    await write('.gitignore', 'dist/\n')
    await write('local-token.txt')
    await expect(copyBuildContext(dir, path.join(out, 'ctx'))).rejects.toBeInstanceOf(BuildContextError)
    expect(await fs.stat(path.join(out, 'ctx')).catch(() => null)).toBeNull()

    const tests = record()
    const testsResult = await sandboxTestsProvider({ exec: tests.exec }).run(ctx())
    expect(testsResult.status).toBe('unknown')
    expect(testsResult.detail).toMatch(/git could not say which files are ignored \(.*not a git repository/)
    expect((testsResult.evidence as { outcome: string }).outcome).toBe('context-failed')
    const routes = record()
    const routesResult = await sandboxRoutesProvider({ exec: routes.exec }).run(ctx())
    expect(routesResult.status).toBe('unknown')
    expect(routesResult.detail).toMatch(/git could not say which files are ignored/)
    for (const run of [tests, routes]) expect(run.calls.some((c) => c[1] === 'build')).toBe(false)
  })

  it('still reads .gitignore alone for a directory that is not a git checkout', async () => {
    await write('.gitignore', 'dist/\n')
    for (const rel of ['server.js', 'dist/out.js']) await write(rel)
    await copyBuildContext(dir, path.join(out, 'ctx'))
    expect(await copied(path.join(out, 'ctx'))).toEqual(['.gitignore', 'server.js'])
  })
})

describe('who a container runs as', () => {
  it('trusts only a numeric, non-zero uid', async () => {
    const image = (stdout: string, code = 0): Exec => async () => ok({ stdout, code })
    for (const user of ['', 'root', '0', '0:0', 'app', 'node:node']) expect(await imageRunsAsRoot(image(`${user}\n`), 'i')).toBe(true)
    expect(await imageRunsAsRoot(image('', 1), 'i')).toBe(true)
    expect(await imageRunsAsRoot(image('1000\n'), 'i')).toBe(false)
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
    await sandboxRoutesProvider({ exec }).run({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph, changedPaths: [] })
    return calls
  }
  const userOf = (call: string[] | undefined): string | undefined => (call && call.includes('--user') ? call[call.indexOf('--user') + 1] : undefined)

  it('forces an unprivileged user on a repo Dockerfile unless it declares a numeric one', async () => {
    await write('Dockerfile', 'FROM node:20-slim\nEXPOSE 8000\nCMD ["node", "server.js"]\n')
    for (const user of ['', 'root', 'app']) expect(userOf((await boot(user)).find((c) => c.includes('--detach')))).toBe(UNPRIVILEGED_USER)
    expect(userOf((await boot('1001')).find((c) => c.includes('--detach')))).toBeUndefined()
  })

  it('runs the request container capped and unprivileged', async () => {
    await write('package.json', JSON.stringify({ scripts: { start: 'node server.js' } }))
    const driver = (await boot('')).find((c) => c[1] === 'run' && !c.includes('--detach'))!
    for (const flag of ['--memory', '--memory-swap', '--cpus', '--pids-limit', '--cap-drop', '--security-opt']) expect(driver).toContain(flag)
    expect(userOf(driver)).toBe('node')
  })
})

describe('what a build is marked with, and how it is found again', () => {
  it('puts a label after every FROM, and nowhere inside a continued instruction or a here-document', () => {
    const dockerfile = [
      '# FROM a comment',
      'FROM node:20-slim AS build',
      'RUN psql -c "SELECT 1 \\',
      'FROM t"',
      'RUN <<EOF',
      'FROM inside a here-document',
      'EOF',
      'from \\',
      '  alpine',
      'COPY --from=build /a /a',
    ].join('\n')
    expect(labelStages(dockerfile, 'abc').split('\n')).toEqual([
      '# FROM a comment',
      'FROM node:20-slim AS build',
      'LABEL neat-sandbox=abc',
      'RUN psql -c "SELECT 1 \\',
      'FROM t"',
      'RUN <<EOF',
      'FROM inside a here-document',
      'EOF',
      'from \\',
      '  alpine',
      'LABEL neat-sandbox=abc',
      'COPY --from=build /a /a',
    ])
  })

  it('writes the label into the Dockerfile it builds and passes it to the build, for a planned image and a repo Dockerfile', async () => {
    await write('package.json', JSON.stringify({ scripts: { test: 'node --test' } }))
    await write('Dockerfile', 'FROM node:20-slim\nCOPY . .\nCMD ["node", "server.js"]\n')
    const ctx: GateContext = (() => {
      const headGraph = makeGraph()
      headGraph.addNode('route:svc:GET /', { id: 'route:svc:GET /', type: NodeType.RouteNode, name: '/', service: 'svc', method: 'GET', pathTemplate: '/' } as never)
      return { baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph, changedPaths: [] }
    })()
    for (const provider of [sandboxTestsProvider, sandboxRoutesProvider]) {
      const seen: Array<{ args: string[]; dockerfile: string }> = []
      const exec: Exec = async (_cmd, args) => {
        if (args[0] === 'build') seen.push({ args, dockerfile: await fs.readFile(args[args.indexOf('--file') + 1]!, 'utf8') })
        if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
        if (args[0] === 'run' && !args.includes('--detach') && args.includes('--network') && args[args.indexOf('--network') + 1] !== 'none') {
          return ok({ stdout: JSON.stringify((JSON.parse(args[args.length - 1]!) as unknown[]).map(() => 200)) + '\n' })
        }
        return ok()
      }
      await provider({ exec }).run(ctx)
      expect(seen).toHaveLength(1)
      const label = seen[0]!.args[seen[0]!.args.indexOf('--label') + 1]!
      expect(label).toMatch(/^neat-sandbox=[0-9a-f]{12}$/)
      expect(seen[0]!.dockerfile.split('\n')[1]).toBe(`LABEL ${label}`)
      expect(seen[0]!.args[seen[0]!.args.indexOf('--tag') + 1]).toBe(`neat-sandbox-${label.split('=')[1]}`)
    }
  })

  // #1890, #1891: a Dockerfile the reader can't follow for certain is built as written.
  it('leaves a Dockerfile it cannot parse safely exactly as written', () => {
    const unsafe: Record<string, string> = {
      'two here-documents on one line': 'FROM alpine\nCOPY <<A <<B /d/\na\nA\nFROM b\nB\nRUN true\n',
      'a here-string': 'FROM alpine\nRUN cat <<<word\nFROM busybox\n',
      'a shift in arithmetic': 'FROM alpine\nRUN echo $((1<<4))\nFROM busybox\n',
      'an escape directive': '# escape=`\nFROM mcr.microsoft.com/windows/servercore:ltsc2022\nRUN echo a `\n  b\n',
      'a continuation into a blank line': 'FROM alpine\nRUN echo a \\\n\n  b\nFROM busybox\n',
      'a continuation into a comment': 'FROM alpine\nRUN echo a \\\n# note\n  b\n',
      'a continuation at the end of the file': 'FROM alpine\nRUN echo a \\',
    }
    for (const [shape, dockerfile] of Object.entries(unsafe)) {
      expect(labelStagesIfSafe(dockerfile, 'abc'), shape).toEqual({ dockerfile, labelled: false })
    }
    const plain = 'FROM node:20-slim AS build\nRUN npm ci \\\n  --omit=dev\nFROM node:20-slim\nCOPY --from=build /a /a\n'
    expect(labelStagesIfSafe(plain, 'abc')).toEqual({ dockerfile: labelStages(plain, 'abc'), labelled: true })
    expect(labelStagesIfSafe(plain, 'abc').dockerfile.match(/LABEL neat-sandbox=abc/g)).toHaveLength(2)
  })

  it('builds an unsafe repo Dockerfile as written and says the stages are not labelled', async () => {
    const source = 'FROM node:20-slim\nCOPY <<A <<B /d/\na\nA\nFROM b\nB\nCMD ["node", "server.js"]\n'
    await write('Dockerfile', source)
    const headGraph = makeGraph()
    headGraph.addNode('route:svc:GET /', { id: 'route:svc:GET /', type: NodeType.RouteNode, name: '/', service: 'svc', method: 'GET', pathTemplate: '/' } as never)
    const ctx: GateContext = { baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph, changedPaths: [] }
    const built: string[] = []
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'build') {
        built.push(await fs.readFile(args[args.indexOf('--file') + 1]!, 'utf8'))
        expect(args).toContain('--label')
      }
      if (args[0] === 'inspect') return ok({ stdout: 'true\n' })
      if (args[0] === 'run' && !args.includes('--detach') && args.includes('--network') && args[args.indexOf('--network') + 1] !== 'none') {
        return ok({ stdout: JSON.stringify((JSON.parse(args[args.length - 1]!) as unknown[]).map(() => 200)) + '\n' })
      }
      return ok()
    }
    const out = await sandboxRoutesProvider({ exec }).run(ctx)
    expect(built).toEqual([source])
    expect(out.status).toBe('pass')
    expect(out.detail).toContain(STAGES_NOT_LABELLED)
  })

  it('removes the tagged image and then everything else that carries the label', async () => {
    const calls: string[] = []
    let layers = ['aaa', 'bbb']
    const exec: Exec = async (_cmd, args) => {
      calls.push(args.join(' '))
      if (args[0] === 'ps') return ok({ stdout: 'c1\n' })
      if (args[0] === 'images') return ok({ stdout: layers.join('\n') })
      if (args[0] === 'rmi' && args.includes('aaa')) layers = []
      return ok()
    }
    await removeBuild(exec, 'neat-sandbox-abc', 'abc')
    expect(calls).toEqual([
      'ps --all --quiet --filter label=neat-sandbox=abc',
      'rm --force --volumes c1',
      'rmi --force neat-sandbox-abc',
      'images --all --quiet --filter label=neat-sandbox=abc',
      'rmi --force aaa bbb',
      'images --all --quiet --filter label=neat-sandbox=abc',
    ])
  })
})
