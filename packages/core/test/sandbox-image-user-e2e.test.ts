import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph } from '../src/graph.js'
import { coverageOf } from '../src/recon-worker.js'
import { sandboxStepsProvider } from '../src/sandbox/steps-provider.js'

// An image that asks for a user NEAT doesn't let it keep, in real Docker (neat#2547): whose side its exit
// is on, and what the check says. Opt in with NEAT_DOCKER_E2E=1.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

const NOTE = 'NEAT runs this image as an unprivileged user, not the one it asks for; that may be why it stopped.'

/** A server that stops when its list isn't there, as an app would say it: with the path, or without. */
async function steps(o: { list: string; make?: string; says?: string; user?: string; compose?: boolean }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-image-user-'))
  dirs.push(dir)
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), text)
  }
  await write('server.js', `const { existsSync } = require('node:fs')
const list = ${o.list}
if (!existsSync(list)) { console.error(${o.says ?? "'list not found: ' + list"}); process.exit(1) }
require('node:http').createServer((q, r) => r.end('ok')).listen(3000)
`)
  await write('Dockerfile', `FROM node:22-alpine\n${o.make ? `RUN ${o.make}\n` : ''}WORKDIR /srv/app\nCOPY . .\nEXPOSE 3000\n${o.user ? `USER ${o.user}\n` : ''}CMD ["node", "server.js"]\n`)
  await write('.neat/qa.json', JSON.stringify({ steps: [{ name: 'home', request: { path: '/' }, expect: { status: 200 } }] }))
  if (o.compose) await write('compose.yaml', 'services:\n  shop:\n    build: .\n    expose: ["3000"]\n')
  const r = await sandboxStepsProvider().run({ baseDir: dir, headDir: dir, baseGraph: makeGraph(), headGraph: makeGraph(), changedPaths: [] })
  return { status: r.status, reason: r.reason, note: coverageOf(r.coverage, r.status)?.note }
}

describe.skipIf(!run)('an app whose image asks for a user NEAT changes, in real Docker', () => {
  const inRoot = 'mkdir -p /root/.c && echo a > /root/.c/list'
  for (const compose of [false, true]) {
    const note = compose ? `${NOTE} (shop)` : NOTE
    const where = compose ? 'as a compose service' : 'as one app'
    it(`starts when its file is outside the home folder, ${where}`, async () => {
      expect(await steps({ list: "'/srv/c/list'", make: 'mkdir -p /srv/c && echo a > /srv/c/list', compose })).toMatchObject({ status: 'pass', note: undefined })
    }, 600_000)
    it(`is NEAT's side when it names a file in /root that is there, ${where}`, async () => {
      expect(await steps({ list: "'/root/.c/list'", make: inRoot, compose })).toEqual({ status: 'unknown', reason: 'sandbox-unavailable', note })
    }, 600_000)
    it(`stays the repo's, with the note, when it looks in its home folder and says no path, ${where}`, async () => {
      expect(await steps({ list: "require('node:os').homedir() + '/.c/list'", says: "'list not found'", make: inRoot, compose })).toEqual({ status: 'unknown', reason: 'service-exited', note })
    }, 600_000)
    it(`stays the repo's when the file it names in /root was never there, ${where}`, async () => {
      expect(await steps({ list: "'/root/.c/list'", compose })).toEqual({ status: 'unknown', reason: 'service-exited', note })
    }, 600_000)
    it(`says nothing of the user when the image's own is a number, ${where}`, async () => {
      expect(await steps({ list: "'/root/.c/list'", make: inRoot, user: '1000', compose })).toEqual({ status: 'unknown', reason: 'service-exited', note: undefined })
    }, 600_000)
  }
  it("is NEAT's side for a file in the home folder of a user the image names", async () => {
    expect(await steps({ list: "'/home/app/list'", make: 'adduser -D app && echo a > /home/app/list && chown app /home/app/list && chmod 700 /home/app', user: 'app' })).toEqual({ status: 'unknown', reason: 'sandbox-unavailable', note: NOTE })
  }, 600_000)
})
