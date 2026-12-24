import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { buildImage, createInternalNetwork, removeBuild, removeContainer, removeNetwork, spawnExec } from '../src/sandbox/docker.js'
import { SHARED_CLAIM_FROM, attachDockerfile, otlpEnv, ownPreloadOf, versionBelow } from '../src/sandbox/recon-oracle-run.js'
import { planImage } from '../src/sandbox/runtime.js'
import { readSink, startSink } from '../src/sandbox/sink.js'

// The sandbox attaches its own otel-node to a Node app whose start already loads the app's own copy,
// unless that copy is locked below 0.13.12 (neat#2448). Proven here in real Docker on `neat init` output:
// the four starts the 0.13.12 release check found crashing (#2429), each in its ES-module form
// (`--import`) and its CommonJS form (`--require`), with the app's own copy at 0.13.10, 0.13.12 and
// 0.14.1. Each is booted the way the sandbox decides for it (ownPreloadOf on its own lockfile) and must
// boot, answer, and export exactly one server span per request, with its route. Opt in with
// NEAT_DOCKER_E2E=1; it needs network for the builds.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const exec = spawnExec
const id = randomBytes(6).toString('hex')
const tags: string[] = []
const containers: string[] = []
const networks: string[] = []
const dirs: string[] = []
const docker = (args: string[], timeoutMs = 120_000) => exec('docker', args, { timeoutMs })
const CLI = path.resolve(__dirname, '..', 'dist', 'cli.cjs')

const VERSIONS = (process.env.NEAT_E2E_OWN_VERSIONS ?? '0.13.10,0.13.12,0.14.1').split(',')
const FORMS = (process.env.NEAT_E2E_OWN_FORMS ?? 'esm,cjs').split(',') as Array<'esm' | 'cjs'>
const CASES: Array<{ name: string; scripts: Record<string, string>; command: string; placed: string }> = [
  { name: 'an explicit npm run start:prod', scripts: { build: 'echo built', 'start:prod': 'node dist/index.js' }, command: 'npm run start:prod', placed: 'start:prod' },
  { name: 'a start that chains a build and npm run start:prod', scripts: { build: 'echo built', 'start:prod': 'node dist/index.js', start: 'npm run build && npm run start:prod' }, command: 'npm start', placed: 'start:prod' },
  { name: 'a start that sets NODE_ENV and runs start:prod', scripts: { 'start:prod': 'node dist/index.js', start: 'NODE_ENV=production npm run start:prod' }, command: 'npm start', placed: 'start:prod' },
  { name: 'an explicit npm start over a start that carries it', scripts: { start: 'node dist/index.js' }, command: 'npm start', placed: 'start' },
]
const SERVER = {
  esm: "import express from 'express'\nconst app = express()\napp.get('/orders/:id', (req, res) => res.json({ id: req.params.id }))\napp.listen(Number(process.env.PORT), () => console.log('listening'))\n",
  cjs: "const express = require('express')\nconst app = express()\napp.get('/orders/:id', (req, res) => res.json({ id: req.params.id }))\napp.listen(Number(process.env.PORT), () => console.log('listening'))\n",
}

afterAll(async () => {
  for (const c of containers) await removeContainer(exec, c)
  for (const n of networks) await removeNetwork(exec, n)
  for (const t of [...tags].reverse()) await removeBuild(exec, t, id)
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

const scratch = async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-attach-always-'))
  dirs.push(d)
  return d
}

// What `neat init --apply` makes of an app with these scripts: its package.json scripts, afterwards.
async function initScripts(root: string, form: 'esm' | 'cjs', scripts: Record<string, string>): Promise<Record<string, string>> {
  const repo = await fs.mkdtemp(path.join(root, 'init-'))
  await fs.mkdir(path.join(repo, 'dist'), { recursive: true })
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'shop', private: true, ...(form === 'esm' ? { type: 'module' } : {}), scripts, dependencies: { express: '4.21.2' } }))
  await fs.writeFile(path.join(repo, 'dist', 'index.js'), SERVER[form])
  await fs.mkdir(path.join(repo, 'src'))
  await fs.writeFile(path.join(repo, 'src', 'index.js'), SERVER[form])
  expect(spawnSync('git', ['init', '-q'], { cwd: repo }).status).toBe(0)
  const init = spawnSync(process.execPath, [CLI, 'init', '.', '--apply'], { cwd: repo, stdio: 'pipe', env: { ...process.env, NEAT_HOME: path.join(root, 'home'), NEAT_INDEX_CHECK: 'off' }, timeout: 120_000 })
  expect(init.status, String(init.stdout) + String(init.stderr)).toBe(0)
  return (JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
}

// Server spans for the route at the sink, read once the count stops moving.
async function settledServerSpans(sink: string, root: string): Promise<number> {
  const count = async () => {
    let n = 0
    for (const line of ((await readSink(exec, sink, root))?.text ?? '').split('\n').filter(Boolean)) {
      for (const rs of JSON.parse(line).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const sp of ss.spans ?? []) {
        if (sp.kind === 2 && (sp.attributes ?? []).some((at: { key: string; value?: { stringValue?: string } }) => at.key === 'http.route' && at.value?.stringValue === '/orders/:id')) n++
      }
    }
    return n
  }
  let last = -1
  let same = 0
  for (let i = 0; i < 30 && same < 2; i++) {
    const n = await count()
    same = n === last ? same + 1 : 0
    last = n
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  if (same < 2) throw new Error(`server-span count never settled at the sink (last read ${last})`)
  return last
}

describe.skipIf(!run)('the sandbox attaches to an app that loads its own otel-node, in real Docker (neat#2448)', () => {
  for (const form of FORMS) {
    for (const version of VERSIONS) {
      it(`${form === 'esm' ? '--import' : '--require'}, the app's own copy at ${version}: each start boots, answers and exports one routed span per request, attached or not as the sandbox decides`, async () => {
        const root = await scratch()
        const placed = await Promise.all(CASES.map((c) => initScripts(root, form, c.scripts)))
        // `neat init` wrote NEAT's preload, in the form the app's module type needs, where the start runs.
        CASES.forEach((c, i) => expect(placed[i]![c.placed]).toMatch(form === 'esm' ? /--import @neat\.is\/otel-node\/register/ : /--require @neat\.is\/otel-node\/register/))

        // One app image with the app's own otel-node at this version, then the sandbox's attach layer on it.
        const repo = path.join(root, 'app')
        await fs.mkdir(path.join(repo, 'dist'), { recursive: true })
        const manifest = (scripts: Record<string, string>) =>
          JSON.stringify({ name: 'shop', private: true, ...(form === 'esm' ? { type: 'module' } : {}), scripts, dependencies: { express: '4.21.2', '@neat.is/otel-node': version } })
        await fs.writeFile(path.join(repo, 'package.json'), manifest(placed[0]!))
        await fs.writeFile(path.join(repo, 'dist', 'index.js'), SERVER[form])
        expect(spawnSync('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund'], { cwd: repo, stdio: 'pipe' }).status).toBe(0)
        const planned = await planImage(repo)
        if (!planned.ok) throw new Error(planned.reason)
        const tag = `neat-e2e-${id}-own-${form}-${version.replace(/\./g, '-')}`
        tags.push(tag)
        const pf = path.join(root, 'app.Dockerfile')
        await fs.writeFile(pf, planned.plan.dockerfile)
        expect((await buildImage(exec, { contextDir: repo, dockerfile: pf, tag, id, timeoutMs: 600_000 })).code).toBe(0)
        const layer = path.join(root, 'attach')
        await fs.mkdir(layer)
        await fs.writeFile(path.join(layer, 'Dockerfile'), attachDockerfile(tag))
        tags.push(`${tag}-otel`)
        expect((await buildImage(exec, { contextDir: layer, dockerfile: path.join(layer, 'Dockerfile'), tag: `${tag}-otel`, id, timeoutMs: 600_000 })).code).toBe(0)

        const network = `neat-e2e-ownnet-${id}-${form}-${version.replace(/\./g, '-')}`
        expect(await createInternalNetwork(exec, network)).toBe(true)
        networks.push(network)

        for (const [i, c] of CASES.entries()) {
          // What the sandbox decides for this start, from the app's own lockfile: attach, unless the app's
          // own copy is too old to share the claim.
          await fs.writeFile(path.join(repo, 'package.json'), manifest(placed[i]!))
          const skip = (await ownPreloadOf(repo, { command: [c.command] })).carries
          expect(skip, `${c.name}: skips only below ${SHARED_CLAIM_FROM}`).toBe(versionBelow(version, SHARED_CLAIM_FROM))
          // Each start's own scripts, as `neat init` wrote them, on the image the sandbox would run.
          const caseDir = path.join(root, `case-${i}`)
          await fs.mkdir(caseDir)
          await fs.writeFile(path.join(caseDir, 'package.json'), manifest(placed[i]!))
          await fs.writeFile(path.join(caseDir, 'Dockerfile'), `FROM ${skip ? tag : `${tag}-otel`}\nCOPY package.json /app/package.json\n`)
          const caseTag = `${tag}-otel-c${i}`
          tags.push(caseTag)
          expect((await buildImage(exec, { contextDir: caseDir, dockerfile: path.join(caseDir, 'Dockerfile'), tag: caseTag, id, timeoutMs: 300_000 })).code).toBe(0)
          // A sink of its own per start, so each count starts at zero.
          const sink = await startSink(exec, network, `${id}${form[0]}${version.replace(/\./g, '')}${i}`)
          containers.push(sink!)
          const name = `neat-e2e-own-${id}-${form}-${version.replace(/\./g, '-')}-${i}`
          containers.push(name)
          const env = { ...otlpEnv('shop', { ownPreload: skip }), PORT: '3000' }
          const started = await docker(['run', '--detach', '--name', name, '--network', network, '--network-alias', `app${i}`, ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), caseTag, 'sh', '-c', c.command])
          expect(started.code, started.stderr).toBe(0)
          let answer = ''
          for (let t = 0; t < 40 && !answer.includes('"id":"7"'); t++) {
            answer = (await docker(['run', '--rm', '--network', network, 'node:22-slim', 'node', '-e', `fetch('http://app${i}:3000/orders/7').then((r) => r.text()).then((t) => console.log(t)).catch((e) => console.log('ERR', e.message))`])).stdout
            if (!answer.includes('"id":"7"')) await new Promise((resolve) => setTimeout(resolve, 1500))
          }
          const logs = await docker(['logs', name])
          expect(answer, `${c.name}: ${logs.stdout}${logs.stderr}`).toContain('"id":"7"')
          expect(`${logs.stdout}${logs.stderr}`).not.toContain('ERR_INVALID_RETURN_PROPERTY_VALUE')
          expect(await settledServerSpans(sink!, root), `${c.name}: one request, one routed server span`).toBe(1)
          await removeContainer(exec, name)
        }
      }, 1_800_000)
    }
  }
})
