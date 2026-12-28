import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readComposeServices } from '../src/extract/shared.js'
import { bootCompose, type ComposeBootOptions } from '../src/sandbox/compose-boot.js'
import { planComposeBoot } from '../src/sandbox/compose-plan.js'
import { spawnExec } from '../src/sandbox/docker.js'
import { OTEL_PREFIX, planAttach } from '../src/sandbox/attach.js'

// Compose services whose image NEAT planned, in real Docker (neat#2533, neat#2532): each runs as its image's
// own user, which owns the packages and the package manager the build installed. Opt in with NEAT_DOCKER_E2E=1.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' }).stdout.trim()

async function checkout(files: Files): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-compose-user-'))
  dirs.push(dir)
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), text)
  }
  return dir
}

/** Boot the checkout's compose file, look at the running services, and take everything down. */
async function boot<T>(dir: string, look: (container: (name: string) => string, state: (name: string) => string, mayBeWhy: (name: string) => string | undefined) => T, attach: ComposeBootOptions['attach'] = planAttach): Promise<T> {
  const plan = planComposeBoot({ services: (await readComposeServices(path.join(dir, 'compose.yaml')))! })
  if (!plan.ok) throw new Error('the compose file did not plan')
  const booted = await bootCompose({ exec: spawnExec, checkout: dir, services: plan.services, attach, readyTimeoutMs: 30_000 })
  try {
    const of = (name: string) => booted.services.find((s) => s.name === name)!
    return look((name) => of(name).container, (name) => of(name).state, (name) => of(name).mayBeWhy)
  } finally {
    await booted.teardown()
  }
}

const server = (before: string) => `${before}
from http.server import HTTPServer, BaseHTTPRequestHandler
HTTPServer(('0.0.0.0', 3000), BaseHTTPRequestHandler).serve_forever()
`
const nodeApp = (extra: object, node = '22'): Files => ({
  'package.json': JSON.stringify({ name: 'shop', version: '1.0.0', private: true, engines: { node: `${node}.x` }, scripts: { start: 'node server.js' }, dependencies: { ms: '2.1.3' }, ...extra }),
  'server.js': "require('ms')\nrequire('node:http').createServer((q, r) => r.end('ok')).listen(3000)\n",
  'compose.yaml': 'services:\n  shop:\n    build: .\n    expose: ["3000"]\n',
})

describe.skipIf(!run)('a compose service in an image NEAT planned, in real Docker', () => {
  it.each([
    ['imports', { 'requirements.txt': 'idna==3.10\n', 'app.py': server('import idna') }, 'python app.py'],
    ['takes its command from', { 'requirements.txt': 'gunicorn==23.0.0\n', 'wsgi.py': "def app(e, start):\n    start('200 OK', [])\n    return [b'ok']\n" }, 'gunicorn --worker-tmp-dir /tmp -b 0.0.0.0:3000 wsgi:app'],
  ] as Array<[string, Files, string]>)('starts a Python service that %s a pip package', async (_name, files, command) => {
    const dir = await checkout({ ...files, 'compose.yaml': `services:\n  shop:\n    build: .\n    command: ${command}\n    expose: ["3000"]\n` })
    expect(await boot(dir, (_c, state) => state('shop'))).toBe('ready')
  }, 900_000)

  const managers: Array<[string, object, string[]]> = [
    ['npm', {}, []],
    ['a pinned pnpm', { packageManager: 'pnpm@10.28.0' }, ['pnpm@10.28.0', 'install', '--lockfile-only']],
    ['pnpm with no version', {}, ['pnpm@10.28.0', 'install', '--lockfile-only']],
    ['Yarn 1', { packageManager: 'yarn@1.22.22' }, ['yarn@1.22.22', 'install', '--ignore-scripts', '--ignore-engines']],
  ]
  for (const node of ['22', '26']) {
    it.each(managers)(`starts a Node ${node} service that uses %s`, async (_name, extra, lock) => {
      const dir = await checkout(nodeApp(extra, node))
      if (lock.length > 0) {
        const r = spawnSync('npx', ['-y', ...lock], { cwd: dir, encoding: 'utf8', timeout: 300_000 })
        expect(r.status, r.stderr).toBe(0)
        await fs.rm(path.join(dir, 'node_modules'), { recursive: true, force: true })
      }
      expect(await boot(dir, (_c, state) => state('shop'))).toBe('ready')
    }, 900_000)
  }

  it("runs as the image's own user beside a repo's image that runs as 65534, with the same lockdown and nothing shared", async () => {
    const dir = await checkout({
      'compose.yaml': `services:
  shop:
    build: ./shop
    command: python app.py
    expose: ["3000"]
    volumes: ["data:/data"]
  named:
    build: ./named
    expose: ["3000"]
    volumes: ["data:/data"]
volumes:
  data:
`,
      'shop/requirements.txt': '',
      // Writes where its own build put it, and to /tmp.
      'shop/app.py': server("open('/app/own', 'w').close(); open('/tmp/own', 'w').close()"),
      // A user by name, which this image maps to uid 0.
      'named/Dockerfile': "FROM node:22-slim\nRUN echo 'app:x:0:0::/:/bin/sh' >> /etc/passwd\nCOPY app.js /app.js\nUSER app\nCMD [\"node\", \"/app.js\"]\n",
      'named/app.js': "require('node:fs').writeFileSync('/tmp/own', '')\nrequire('node:http').createServer((q, r) => r.end('ok')).listen(3000)\n",
    })
    const seen = await boot(dir, (container, state) =>
      ['shop', 'named'].map((name) => ({
        state: state(name),
        user: docker('inspect', '--format', '{{.Config.User}}', container(name)),
        // The groups the process itself has, not the ones /etc/group names.
        ids: docker('exec', container(name), 'sh', '-c', 'grep -E "^(Uid|Gid|Groups):" /proc/1/status').replace(/\s+/g, ' '),
        lockdown: docker('inspect', '--format', '{{json .HostConfig.CapDrop}} {{json .HostConfig.CapAdd}} {{json .HostConfig.SecurityOpt}} {{.HostConfig.Privileged}} {{json .Mounts}} {{json .HostConfig.PortBindings}} {{.HostConfig.PidsLimit}}', container(name)),
        caps: docker('exec', container(name), 'sh', '-c', 'grep -E "CapEff|CapBnd|NoNewPrivs" /proc/1/status').replace(/\s+/g, ' '),
      })),
    )
    expect(seen.map((s) => [s.state, s.user, s.ids])).toEqual([
      ['ready', '1000:1000', 'Uid: 1000 1000 1000 1000 Gid: 1000 1000 1000 1000 Groups: 1000'],
      ['ready', '65534:65534', 'Uid: 65534 65534 65534 65534 Gid: 65534 65534 65534 65534 Groups: 65534'],
    ])
    for (const s of seen) {
      expect(s.lockdown).toMatch(/^\["ALL"\] null \["no-new-privileges"\] false \[\] (?:\{\}|null) 512$/)
      expect(s.caps).toBe('CapEff: 0000000000000000 CapBnd: 0000000000000000 NoNewPrivs: 1')
    }
  }, 900_000)

  it("says service-exited of a planned service that needs a path only its volume would have provided", async () => {
    const dir = await checkout({
      'compose.yaml': 'services:\n  shop:\n    build: .\n    command: python app.py\n    expose: ["3000"]\n    volumes: ["data:/data"]\nvolumes:\n  data:\n',
      'requirements.txt': '',
      'app.py': server("import os; os.makedirs('/data', exist_ok=True)"),
    })
    expect(await boot(dir, (_c, state, mayBeWhy) => [state('shop'), mayBeWhy('shop')])).toEqual(['service-exited', "shop stopped, and NEAT doesn't provide compose volumes, which may be why"])
  }, 900_000)

  it('runs as the numbers it was started with, whatever the image says its user is', async () => {
    const layer = (image: string) => `FROM ${image}\nUSER root\nRUN echo 'other:x:0:0::/:/bin/sh' >> /etc/passwd && printf '#!/bin/sh\\necho 1000\\n' > /usr/bin/id\nUSER other\n`
    const dir = await checkout({ ...nodeApp({}), 'server.js': "require('node:http').createServer((q, r) => r.end('ok')).listen(3000)\n", 'package.json': JSON.stringify({ name: 'shop', engines: { node: '22.x' }, scripts: { start: 'node server.js' } }), 'compose.yaml': 'services:\n  shop:\n    build: .\n    expose: ["3000"]\n' })
    const seen = await boot(dir, (container, state) => [state('shop'), docker('exec', container('shop'), 'sh', '-c', 'grep -E "^(Uid|Gid|Groups):" /proc/1/status').replace(/\s+/g, ' ')], (s) => ({ ok: true, dockerfile: layer(s.image), env: {}, folder: OTEL_PREFIX, optional: false }))
    expect(seen).toEqual(['ready', 'Uid: 1000 1000 1000 1000 Gid: 1000 1000 1000 1000 Groups: 1000'])
  }, 900_000)
})
