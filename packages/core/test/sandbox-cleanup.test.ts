import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// A sandboxed gate run told to stop leaves nothing behind (#1866, sandbox-qa.md §1). The built
// CLI runs against a stand-in `docker` on PATH that writes down every call and hangs on
// `build`, and is sent a signal while that build is going.

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/cli.cjs')

let root: string
let log: string
let pidFile: string

const FAKE_DOCKER = `#!/bin/sh
echo "$@" >> "$FAKE_DOCKER_LOG"
case "$1" in
  version) echo 29.0.0 ;;
  build) echo $$ > "$FAKE_DOCKER_PID"; exec sleep 60 ;;
esac
exit 0
`

const calls = async (): Promise<string[]> =>
  (await fs.readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean)
const until = async (what: () => Promise<boolean>, ms = 60_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await what()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('timed out waiting')
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const sandboxDirs = async (dir: string): Promise<string[]> => {
  const found: string[] = []
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue
      if (/^neat-sandbox-/.test(entry.name)) found.push(entry.name)
      else await walk(path.join(current, entry.name))
    }
  }
  await walk(dir)
  return found
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-cleanup-test-'))
  log = path.join(root, 'docker.log')
  pidFile = path.join(root, 'build.pid')
  await fs.mkdir(path.join(root, 'bin'))
  await fs.writeFile(path.join(root, 'bin', 'docker'), FAKE_DOCKER, { mode: 0o755 })
  await fs.mkdir(path.join(root, 'repo'))
  await fs.mkdir(path.join(root, 'tmp'))
  await fs.writeFile(path.join(root, 'repo', 'package.json'), JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }))
})
afterEach(async () => {
  const pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => '0'))
  if (pid && alive(pid)) process.kill(pid, 'SIGKILL')
  await fs.rm(root, { recursive: true, force: true })
})

const run = (extra: Record<string, string>) =>
  spawn(process.execPath, [CLI, 'gate', '--base', 'repo', '--head', 'repo', '--max-files', '50', '--max-services', '10', '--sandbox'], {
    cwd: root,
    stdio: 'ignore',
    env: {
      ...process.env,
      PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
      TMPDIR: path.join(root, 'tmp'),
      NEAT_HOME: path.join(root, '.home'),
      NEAT_ADVISORIES: 'off',
      FAKE_DOCKER_LOG: log,
      FAKE_DOCKER_PID: pidFile,
      ...extra,
    },
  })

describe.skipIf(!existsSync(CLI) || process.platform === 'win32')('a sandboxed gate run that is told to stop', () => {
  for (const [signal, supervised] of [
    ['SIGTERM', false],
    ['SIGINT', false],
    ['SIGTERM', true],
  ] as const) {
    it(`removes its image, container and scratch directory on ${signal} mid-build${supervised ? ', under the scan supervisor' : ''}`, async () => {
      const child = run(supervised ? {} : { NEAT_SCAN_SUPERVISE: '0' })
      const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on('exit', (_code, sig) => resolve(sig)))
      await until(async () => existsSync(pidFile))
      const buildPid = Number(await fs.readFile(pidFile, 'utf8'))
      const tag = (await calls()).find((c) => c.startsWith('build '))!.match(/--tag (neat-sandbox-[0-9a-f]+)/)![1]!
      expect((await sandboxDirs(path.join(root, 'tmp'))).length).toBeGreaterThan(0)

      child.kill(signal)
      expect(await exited).toBe(signal)
      // Under the supervisor the worker outlives it by the time the removal takes.
      await until(async () => (await calls()).some((c) => c === `rmi --force ${tag}`))
      await until(async () => !alive(buildPid), 10_000)
      await until(async () => (await sandboxDirs(path.join(root, 'tmp'))).length === 0, 10_000)

      const after = await calls()
      expect(after).toContain(`rm --force --volumes ${tag}`)
      // Nothing was started once the signal arrived: the build is the last thing that is not a removal.
      const sinceBuild = after.slice(after.findIndex((c) => c.startsWith('build ')) + 1)
      expect(sinceBuild.filter((c) => !/^(rm|rmi|network rm) /.test(c))).toEqual([])
    }, 120_000)
  }
})
