import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { matchToolingEntry, skipToolingProcess, TOOLING_PROCESSES } from '../src/tooling.js'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))

// Paths as they exist on disk, so the unit checks don't depend on this machine.
const asWritten = (p: string) => p

describe('tooling skip list (sdk-install.md, Node tooling skip list)', () => {
  it('every entry names a tool, a path and a source', () => {
    expect(TOOLING_PROCESSES.length).toBeGreaterThan(0)
    for (const p of TOOLING_PROCESSES) {
      expect(p.tool).toBeTruthy()
      expect(p.entry).not.toMatch(/^\//)
      expect(p.entry).not.toContain('\\')
      expect(p.source).toMatch(/^https:\/\//)
    }
  })

  it.each([
    ['/usr/local/lib/node_modules/npm/bin/npm-cli.js', 'npm'],
    ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js', 'npm'],
    ['/repo/node_modules/.pnpm/nx@20.8.4/node_modules/nx/bin/nx.js', 'nx (17 to 21)'],
    ['/repo/node_modules/nx/dist/bin/nx.js', 'nx (22 and later)'],
    ['/repo/node_modules/nx/src/daemon/server/start.js', 'nx daemon (17 to 21)'],
    ['/repo/node_modules/pnpm/bin/pnpm.cjs', 'pnpm (8 to 10)'],
    ['/repo/.yarn/releases/yarn-4.5.0.cjs', 'yarn berry (yarnPath)'],
    ['/repo/node_modules/turbo/bin/turbo', 'turbo'],
    ['/repo/node_modules/typescript/bin/tsc', 'tsc'],
    ['/repo/node_modules/nodemon/bin/nodemon.js', 'nodemon (the watcher; the app it forks starts)'],
  ])('skips the tooling entry %s', (argv1, tool) => {
    expect(matchToolingEntry(argv1, undefined, asWritten)?.tool).toBe(tool)
  })

  it.each([
    // The app itself.
    '/repo/dist/main.js',
    '/repo/src/server.ts',
    // Nx runs the app under this shim for `nx serve` (@nx/js:node): it must start.
    '/repo/node_modules/@nx/js/src/executors/node/node-with-require-overrides.js',
    '/repo/node_modules/@nx/js/dist/src/executors/node/node-with-require-overrides.js',
    // Nx's executor host can run an executor that hosts the app in-process.
    '/repo/node_modules/nx/bin/run-executor.js',
    // ts-node and tsx run the app in their own process.
    '/repo/node_modules/ts-node/dist/bin.js',
    '/repo/node_modules/tsx/dist/cli.mjs',
    // Matching is at a path-segment boundary, not a bare suffix.
    '/repo/node_modules/my-npm/bin/npm-cli.js',
    '/repo/vendor/npm/bin/npm-cli.js',
  ])('starts in %s', (argv1) => {
    expect(matchToolingEntry(argv1, undefined, asWritten)).toBeUndefined()
  })

  it('no argv[1] (a REPL or -e) starts', () => {
    expect(skipToolingProcess({ argv: ['node'], env: {} })).toBe(false)
  })

  it('NEAT_OTEL_FORCE=1 starts in a listed process', () => {
    const argv = ['node', '/usr/lib/node_modules/npm/bin/npm-cli.js']
    expect(skipToolingProcess({ argv, env: {}, realpath: asWritten })).toBe(true)
    expect(skipToolingProcess({ argv, env: { NEAT_OTEL_FORCE: '1' }, realpath: asWritten })).toBe(false)
  })

  it('NEAT_OTEL_DEBUG=1 says which entry was skipped, in one line', () => {
    const lines: string[] = []
    const argv = ['node', '/usr/lib/node_modules/npm/bin/npm-cli.js']
    skipToolingProcess({ argv, env: { NEAT_OTEL_DEBUG: '1' }, realpath: asWritten, log: (l) => lines.push(l) })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('node_modules/npm/bin/npm-cli.js')
    skipToolingProcess({ argv, env: {}, realpath: asWritten, log: (l) => lines.push(l) })
    expect(lines).toHaveLength(1)
  })

  it('resolves a symlinked bin and a missing extension before matching', () => {
    const real = '/repo/node_modules/npm/bin/npm-cli.js'
    const links: Record<string, string> = { '/repo/node_modules/.bin/npm': real, '/repo/node_modules/npm/bin/npm-cli.js': real }
    const realpath = (p: string) => {
      if (links[p]) return links[p]
      throw new Error('ENOENT')
    }
    expect(matchToolingEntry('/repo/node_modules/.bin/npm', undefined, realpath)?.tool).toBe('npm')
    expect(matchToolingEntry('/repo/node_modules/npm/bin/npm-cli', undefined, realpath)?.tool).toBe('npm')
  })
})

// A process started as `node <dir>/node_modules/npm/bin/npm-cli.js` with the
// preload in NODE_OPTIONS, the way `.env.neat` hands it on. The fake npm makes
// an outbound call (a span, if the SDK started) and then forks the app, which
// must still start: NODE_OPTIONS is left in place for it.
describe('tooling skip, end to end', () => {
  let dir: string
  let npmCli: string
  let npmLink: string

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'neat-tooling-'))
    const bin = path.join(dir, 'node_modules', 'npm', 'bin')
    mkdirSync(bin, { recursive: true })
    mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true })
    npmCli = path.join(bin, 'npm-cli.js')
    copyFileSync(path.join(FIXTURES, 'app.cjs'), path.join(dir, 'app.cjs'))
    writeFileSync(
      npmCli,
      [
        "const http = require('node:http')",
        "const { fork } = require('node:child_process')",
        "const path = require('node:path')",
        "console.log('TOOL_REGISTERED=' + Boolean(globalThis[Symbol.for('neat.otel.registered')]))",
        'const server = http.createServer((req, res) => res.end("ok"))',
        'server.listen(0, () => {',
        "  http.get('http://127.0.0.1:' + server.address().port + '/tool-call', (res) => {",
        '    res.resume()',
        "    res.on('end', () => {",
        '      server.close()',
        "      const child = fork(path.join(__dirname, '..', '..', '..', 'app.cjs'), { stdio: 'inherit' })",
        "      child.on('exit', (code) => process.exit(code ?? 1))",
        '    })',
        '  })',
        '})',
        '',
      ].join('\n'),
    )
    npmLink = path.join(dir, 'node_modules', '.bin', 'npm')
    symlinkSync(path.relative(path.dirname(npmLink), npmCli), npmLink)
  })

  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  function run(entry: string, flag: '--require' | '--import', extra: Record<string, string> = {}) {
    const register = path.join(PKG_ROOT, flag === '--require' ? 'register.cjs' : 'register.mjs')
    const env: Record<string, string | undefined> = {
      ...process.env,
      NODE_OPTIONS: `${flag} ${register}`,
      OTEL_TRACES_EXPORTER: 'console',
      OTEL_SERVICE_NAME: 'neat-otel-node-test',
      OTEL_LOG_LEVEL: 'error',
      NEAT_OTEL_FORCE: undefined,
      NEAT_OTEL_DEBUG: undefined,
      ...extra,
    }
    const res = spawnSync(process.execPath, [entry], { encoding: 'utf8', env, cwd: dir })
    return { status: res.status, out: (res.stdout ?? '') + '\n' + (res.stderr ?? '') }
  }

  it.each(['--require', '--import'] as const)('%s: no SDK in the tool, and the app it forks still starts', (flag) => {
    const { status, out } = run(npmCli, flag, { NEAT_OTEL_DEBUG: '1' })
    expect(status).toBe(0)
    expect(out).toContain('TOOL_REGISTERED=false')
    // The tool's own call made no span; the app's did, stamped with its call site.
    expect(out).not.toContain('/tool-call')
    expect(out).toContain('/hello')
    expect(out).toContain('code.file.path')
    expect(out.match(/\[neat\] not starting tracing in npm/g)).toHaveLength(1)
  })

  it('matches through the node_modules/.bin symlink', () => {
    const { out } = run(npmLink, '--require')
    expect(out).toContain('TOOL_REGISTERED=false')
    expect(out).not.toContain('/tool-call')
  })

  it('NEAT_OTEL_FORCE=1 starts the SDK in the tool', () => {
    const { out } = run(npmCli, '--require', { NEAT_OTEL_FORCE: '1' })
    expect(out).toContain('TOOL_REGISTERED=true')
    expect(out).toContain('/tool-call')
  })
})
