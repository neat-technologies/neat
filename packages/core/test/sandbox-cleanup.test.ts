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

// `build` starts a second process, as the real client hands a build to a plugin, which would
// tag the image a few seconds on. `images` reports one labelled leftover until it is removed,
// and `rmi` takes a second, so a supervisor that left without waiting would be caught.
const FAKE_DOCKER = `#!/bin/sh
echo "$@" >> "$FAKE_DOCKER_LOG"
case "$1" in
  version) echo 29.0.0 ;;
  build)
    # With FAKE_HANG_ON set, only the build whose Dockerfile holds that text hangs; the rest pass.
    if [ -n "$FAKE_HANG_ON" ]; then
      file=""; tag=""; prev=""
      for a in "$@"; do [ "$prev" = "--file" ] && file="$a"; [ "$prev" = "--tag" ] && tag="$a"; prev="$a"; done
      grep -q -- "$FAKE_HANG_ON" "$file" || exit 0
      echo "hang $tag" >> "$FAKE_DOCKER_LOG"
    fi
    (sleep 4; echo "late tag" >> "$FAKE_DOCKER_LOG") & echo $$ > "$FAKE_DOCKER_PID"; sleep 60 ;;
  run) case "$*" in *--detach*) ;; *) echo '[{"status":200}]' ;; esac ;;
  images) [ -e "$FAKE_DOCKER_LOG.gone" ] || echo abc123def456 ;;
  rmi) sleep 1; case "$*" in *abc123def456*) touch "$FAKE_DOCKER_LOG.gone" ;; esac; echo "done $@" >> "$FAKE_DOCKER_LOG" ;;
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

      const id = tag.slice('neat-sandbox-'.length)
      expect((await calls()).find((c) => c.startsWith('build '))).toContain(`--label neat-sandbox=${id}`)

      child.kill(signal)
      expect(await exited).toBe(signal)
      // The process is gone only once the removal is: under the supervisor too, which waits
      // for its worker.
      const atExit = await calls()
      expect(atExit).toContain(`done rmi --force ${tag}`)
      expect(atExit).toContain('done rmi --force abc123def456')
      expect(atExit).toContain(`rm --force --volumes ${tag}`)
      expect(alive(buildPid)).toBe(false)
      expect(await sandboxDirs(path.join(root, 'tmp'))).toEqual([])

      // The build's second process went with it, so nothing is tagged afterwards.
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      const after = await calls()
      expect(after).not.toContain('late tag')
      // Nothing was started once the signal arrived: after the build there are only removals
      // and the listings that find what to remove.
      const sinceBuild = after.slice(after.findIndex((c) => c.startsWith('build ')) + 1)
      expect(sinceBuild.filter((c) => !/^(done rmi|rm|rmi|network rm|ps --all --quiet --filter|images --all --quiet --filter) /.test(c))).toEqual([])
    }, 120_000)
  }

  // Each stage that builds an image of its own registers it before the build starts, so a stop
  // mid-build removes it (neat#2375): the browser base, the app image with its build step, and
  // the attach layer.
  for (const [stage, marker, setup] of [
    ['the browser base', 'install-deps', async () => {
      await fs.writeFile(path.join(root, 'repo', 'package.json'), JSON.stringify({ name: 'app', scripts: { test: 'node --test' }, devDependencies: { '@playwright/test': '1.50.0' } }))
      await fs.writeFile(path.join(root, 'repo', 'page.test.js'), "const { chromium } = require('playwright-core')\n")
      await fs.writeFile(path.join(root, 'repo', 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n\npackages:\n\n  playwright-core@1.50.0:\n    resolution: {integrity: sha512-x}\n")
    }],
    ['the app image with its build step', 'run build', async () => {
      await fs.writeFile(path.join(root, 'repo', 'package.json'), JSON.stringify({ name: 'app', dependencies: { express: '4.21.2' }, scripts: { start: 'node server.js', build: 'node build.js' } }))
      await fs.writeFile(path.join(root, 'repo', 'server.js'), "const express = require('express')\nconst app = express()\napp.get('/health', (req, res) => res.send('ok'))\napp.listen(process.env.PORT)\n")
    }],
    ['the attach layer', 'neat-otel', async () => {
      await fs.writeFile(path.join(root, 'repo', 'package.json'), JSON.stringify({ name: 'app', dependencies: { express: '4.21.2' }, scripts: { start: 'node server.js' } }))
      await fs.writeFile(path.join(root, 'repo', 'server.js'), "const express = require('express')\nconst app = express()\napp.get('/health', (req, res) => res.send('ok'))\napp.listen(process.env.PORT)\n")
    }],
  ] as const) {
    it(`removes ${stage}'s image when stopped mid-build`, async () => {
      await setup()
      const child = run({ NEAT_SCAN_SUPERVISE: '0', FAKE_HANG_ON: marker })
      const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on('exit', (_code, sig) => resolve(sig)))
      await until(async () => existsSync(pidFile), 90_000)
      const hung = (await calls()).find((c) => c.startsWith('hang '))!.slice('hang '.length)
      child.kill('SIGTERM')
      expect(await exited).toBe('SIGTERM')
      const removed = (await calls()).filter((c) => c.startsWith('done rmi --force ')).join(' ')
      expect(removed.split(' ')).toContain(hung)
      expect(await sandboxDirs(path.join(root, 'tmp'))).toEqual([])
    }, 150_000)
  }
})
