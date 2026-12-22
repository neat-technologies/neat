import { afterEach, describe, expect, it, vi } from 'vitest'
import { TOP_LEVEL_COMMANDS, suggestCommand, unknownCommandLines } from '../src/cli-suggest.js'
import { neatCommand } from '../src/invocation.js'
import { usage } from '../src/cli.js'

// An unknown command names the closest real one, with the prefix that works for
// how NEAT was invoked, and never dumps the whole help screen (#2271).

const envKeys = ['npm_command', 'npm_execpath'] as const
const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]))
afterEach(() => {
  for (const k of envKeys) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})
const asNpx = () => {
  process.env.npm_command = 'exec'
}
const asGlobal = () => {
  delete process.env.npm_command
  delete process.env.npm_execpath
}

describe('suggestCommand', () => {
  it('points investigate, the MCP tool, at ask from the terminal', () => {
    asNpx()
    expect(suggestCommand('investigate')).toBe('npx neat.is ask "<question>"')
    asGlobal()
    expect(suggestCommand('investigate')).toBe('neat ask "<question>"')
  })

  it('names the nearest command for a typo', () => {
    asGlobal()
    expect(suggestCommand('incident')).toBe('neat incidents')
    expect(suggestCommand('dependancies')).toBe('neat dependencies')
    expect(suggestCommand('doctr')).toBe('neat doctor')
  })

  it('suggests nothing when no command is close', () => {
    asGlobal()
    expect(suggestCommand('frobnicate')).toBeUndefined()
    expect(suggestCommand('xyz')).toBeUndefined()
  })
})

describe('unknownCommandLines', () => {
  it('is three short lines at most, and points at --help with a working prefix', () => {
    asNpx()
    const lines = unknownCommandLines('investigate')
    expect(lines).toEqual([
      'neat: unknown command "investigate"',
      'did you mean `npx neat.is ask "<question>"`?',
      'run `npx neat.is --help` for every command.',
    ])
    expect(unknownCommandLines('frobnicate')).toHaveLength(2)
  })
})

describe('neatCommand', () => {
  it('renders a command with the prefix that works', () => {
    asNpx()
    expect(neatCommand('up')).toBe('npx neat.is up')
    expect(neatCommand()).toBe('npx neat.is')
    asGlobal()
    expect(neatCommand('up')).toBe('neat up')
  })
})

describe('TOP_LEVEL_COMMANDS', () => {
  it('lists every command usage() documents, and nothing it does not', () => {
    asGlobal()
    const out: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      out.push(a.join(' '))
    })
    try {
      usage()
    } finally {
      log.mockRestore()
    }
    // A command line in usage() starts with two spaces and the command word, then its
    // description (or an argument) after more spaces.
    const documented = new Set(
      out
        .flatMap((block) => block.split('\n'))
        .map((l) => /^ {2}([a-z][a-z-]+)(?: [<[a-z-]|\s{2,}|$)/.exec(l)?.[1])
        .filter((w): w is string => w !== undefined),
    )
    expect([...documented].sort()).toEqual([...TOP_LEVEL_COMMANDS].sort())
  })
})
