import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Stub the orchestrator so `main()`'s bare-invocation path is observable
// without standing up a daemon or touching disk. The bare path resolves
// `process.cwd()` (always a real directory) and hands off to runOrchestrator
// — we assert the hand-off, not the orchestration.
const runOrchestrator = vi.fn(async () => ({
  exitCode: 0,
  steps: {
    discovery: { services: 1, languages: ['typescript'] },
    extraction: { nodesAdded: 0, edgesAdded: 0 },
    gitignore: 'unchanged' as const,
    apply: { instrumented: 0, alreadyInstrumented: 0, libOnly: 0, skipped: true },
    daemon: 'skipped' as const,
    browser: 'skipped' as const,
  },
}))

vi.mock('../src/orchestrator.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/orchestrator.js')>()
  return { ...actual, runOrchestrator }
})

describe('bare `npx neat.is` invocation (issue #483)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>
  let logSpy: ReturnType<typeof vi.spyOn>
  const origArgv = process.argv

  beforeEach(() => {
    runOrchestrator.mockClear()
    // process.exit must not actually exit the test runner — throw a sentinel
    // the test can catch so control flow stops where `main()` would have.
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`__exit__:${code ?? 0}`)
    }) as never)
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    exitSpy.mockRestore()
    logSpy.mockRestore()
    process.argv = origArgv
  })

  it('no command → runs the orchestrator on cwd, does not print usage', async () => {
    // argv[1] is a neutral path: the module's auto-run guard only fires for a
    // `cli.cjs`/`neat` entry, so importing cli.js here doesn't kick off a
    // stray main() of its own.
    process.argv = ['node', '/tmp/test-runner']
    const { main } = await import('../src/cli.js')
    await main()

    expect(runOrchestrator).toHaveBeenCalledTimes(1)
    const arg = runOrchestrator.mock.calls[0]![0] as { scanPath: string }
    expect(arg.scanPath).toBe(process.cwd())
    // usage() leads with the npx-prefix header line — its absence proves we
    // didn't fall into the help branch.
    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n')
    expect(printed).not.toContain('Prefix commands with')
  })

  it('`-h` → prints usage, never touches the orchestrator', async () => {
    process.argv = ['node', '/tmp/test-runner', '-h']
    const { main } = await import('../src/cli.js')
    await expect(main()).rejects.toThrow('__exit__:0')

    expect(runOrchestrator).not.toHaveBeenCalled()
    // The full screen's section heading: the npx line only shows in an npx run (#1975).
    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n')
    expect(printed).toContain('lifecycle commands:')
  })

  it('`--help` → prints usage, never touches the orchestrator', async () => {
    process.argv = ['node', '/tmp/test-runner', '--help']
    const { main } = await import('../src/cli.js')
    await expect(main()).rejects.toThrow('__exit__:0')

    expect(runOrchestrator).not.toHaveBeenCalled()
  })

  it('`init --help` prints usage instead of reading --help as the path (#1243)', async () => {
    // `init` takes a positional path, and the flag was reaching that handling:
    // "neat init: <cwd>/--help is not a directory". It is the verb a first-timer is
    // most likely to try `--help` on, because the front door's agent prompt tells
    // them to run `init . --apply`.
    process.argv = ['node', '/tmp/test-runner', 'init', '--help']
    const { main } = await import('../src/cli.js')
    await expect(main()).rejects.toThrow('__exit__:0')

    // Only init's own block of the usage screen (#1975): its usage line and its
    // flags, not the other verbs or the section headings.
    const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n')
    expect(printed).toMatch(/^usage: (npx neat\.is|neat) init \[path\]/)
    expect(printed).toContain('--apply')
    expect(printed).not.toContain('lifecycle commands:')
    expect(printed).not.toContain('watch <path>')
  })

  it('a command with its own usage answers --help with it, not the global screen (WO-0.8 #3)', async () => {
    // `neat connector add --help` used to print the whole 200-line screen, so the
    // connector family's own usage was unreachable from --help.
    for (const argv of [['connector', 'add', '--help'], ['connect', 'supabase', '--help']]) {
      logSpy.mockClear()
      process.argv = ['node', '/tmp/test-runner', ...argv]
      const { main } = await import('../src/cli.js')
      await main()
      const printed = logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n')
      expect(printed).toContain(`usage: neat ${argv[0]}`)
      expect(printed).not.toContain('Prefix commands with')
    }
  })

  it('a verb with other flags still answers --help', async () => {
    process.argv = ['node', '/tmp/test-runner', 'init', '.', '--apply', '--help']
    const { main } = await import('../src/cli.js')
    await expect(main()).rejects.toThrow('__exit__:0')

    expect(runOrchestrator).not.toHaveBeenCalled()
  })
})

describe('usage() command-prefix awareness (issue #483)', () => {
  const origEnv = { ...process.env }
  const origArgv = process.argv
  let logSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    logSpy.mockRestore()
    process.env = { ...origEnv }
    process.argv = origArgv
  })

  function lines(): string {
    return logSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n')
  }

  it('renders the `npx neat.is` prefix under the npx signal', async () => {
    delete process.env.npm_execpath
    process.env.npm_command = 'exec'
    const { usage } = await import('../src/cli.js')
    usage()
    const out = lines()
    expect(out).toContain('npx neat.is root-cause')
    expect(out).toContain('Prefix commands with `npx neat.is`')
  })

  it('says nothing about npx outside an npx run (#1975)', async () => {
    // A global or `npm install --prefix` install has `neat` on PATH already; the
    // "Installed via npx?" line is only for an npx run.
    delete process.env.npm_command
    delete process.env.npm_execpath
    process.argv = ['/usr/local/bin/node', '/opt/shop/node_modules/.bin/neat', '--help']
    const { usage } = await import('../src/cli.js')
    usage()
    expect(lines()).not.toContain('Installed via npx?')
  })

  it('a verb with no block of its own gets the whole screen (#1975)', async () => {
    const { usageFor } = await import('../src/cli.js')
    usageFor('no-such-verb')
    expect(lines()).toContain('lifecycle commands:')
  })

  it('renders the bare `neat` prefix for a global install', async () => {
    delete process.env.npm_command
    delete process.env.npm_execpath
    process.argv = ['/usr/local/bin/node', '/usr/local/bin/neat', '--help']
    const { usage } = await import('../src/cli.js')
    usage()
    const out = lines()
    expect(out).toContain('example: neat root-cause')
    expect(out).not.toContain('npx neat.is root-cause')
  })
})
