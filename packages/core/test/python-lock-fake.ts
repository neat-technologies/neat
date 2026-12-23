import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { CommandResult } from '../src/installers/package-manager.js'

// A stand-in for `uv` and `poetry`, so installer tests never resolve against
// PyPI. `--version` answers like the real tool; a lock appends the package
// entry the real tool would write, so a second plan sees a locked project.
export interface FakeLock {
  calls: Array<{ argv: string[]; cwd: string }>
  run: (argv: readonly string[], cwd: string) => Promise<CommandResult>
}

export function fakeLockTools(
  opts: { missing?: string[]; poetryVersion?: string; lockExit?: number; append?: string } = {},
): FakeLock {
  const calls: FakeLock['calls'] = []
  return {
    calls,
    run: async (argv, cwd) => {
      calls.push({ argv: [...argv], cwd })
      const tool = argv[0]!
      if (opts.missing?.includes(tool)) return { exitCode: 127, stdout: '', stderr: `spawn ${tool} ENOENT` }
      if (argv[1] === '--version') {
        return { exitCode: 0, stdout: tool === 'uv' ? 'uv 0.9.26' : `Poetry (version ${opts.poetryVersion ?? '2.1.3'})`, stderr: '' }
      }
      if (argv[1] === 'lock') {
        if (opts.lockExit) return { exitCode: opts.lockExit, stdout: '', stderr: 'error: resolution failed' }
        const lockfile = path.join(cwd, tool === 'uv' ? 'uv.lock' : 'poetry.lock')
        await fs.appendFile(lockfile, opts.append ?? '\n[[package]]\nname = "neat-otel"\n')
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' }
    },
  }
}
