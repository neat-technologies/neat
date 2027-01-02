import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import { buildApi } from '../src/api.js'
import { runInit } from '../src/cli.js'
import { extractFromDirectory } from '../src/extract.js'
import type { NeatGraph } from '../src/graph.js'
import { setIndexLookup } from '../src/installers/index.js'
import { NEXT_INSTRUMENTATION_TS, OTEL_INIT_CJS } from '../src/installers/templates.js'

// #2663: GET /instrumentation answers from what the installer wrote. Each case
// runs the real `neat init --apply` and asks the route before and after.

let repo: string
let home: string
let prevHome: string | undefined

beforeEach(async () => {
  repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-wiring-')))
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-wiring-home-'))
  prevHome = process.env.NEAT_HOME
  process.env.NEAT_HOME = home
  setIndexLookup(async () => ({ unreachable: 'no network in this test' }))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  setIndexLookup(undefined)
  if (prevHome === undefined) delete process.env.NEAT_HOME
  else process.env.NEAT_HOME = prevHome
  for (const d of [repo, home]) await fs.rm(d, { recursive: true, force: true })
})

async function write(files: Record<string, string | object>): Promise<void> {
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(repo, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, typeof body === 'string' ? body : `${JSON.stringify(body, null, 2)}\n`)
  }
}

async function init(sourceEdit = false): Promise<void> {
  const res = await runInit({
    scanPath: repo,
    outPath: path.join(repo, 'neat-out', 'graph.json'),
    project: 'wiring',
    projectExplicit: true,
    apply: true,
    dryRun: false,
    noInstall: false,
    verbose: false,
    ...(sourceEdit ? { sourceEdit } : {}),
  })
  expect(res.exitCode).toBe(0)
}

interface Answer {
  engaged: boolean | null
  diagnosis?: { reason: string; fixCommand?: string; detail: string }
  services: { service: string; wired: boolean | null; reason?: string }[]
}

async function ask(url = '/instrumentation'): Promise<Answer> {
  const graph = new MultiDirectedGraph() as NeatGraph
  await extractFromDirectory(graph, repo)
  const app = await buildApi({ graph, scanPath: repo })
  try {
    const res = await app.inject({ method: 'GET', url })
    expect(res.statusCode).toBe(200)
    return res.json() as Answer
  } finally {
    await app.close()
  }
}

const node = (name: string, extra: object = {}): object => ({
  name,
  version: '1.0.0',
  scripts: { start: 'node server.js' },
  dependencies: { express: '^4.19.0' },
  ...extra,
})
const SERVER = "require('express')().listen(3000)\n"

const SHAPES: Record<string, Record<string, string | object>> = {
  'a plain Node service': { 'package.json': node('api'), 'server.js': SERVER },
  'a Node service with a Dockerfile': {
    'package.json': node('api'),
    'package-lock.json': { name: 'api', lockfileVersion: 3, packages: {} },
    'server.js': SERVER,
    Dockerfile: 'FROM node:20\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\nCMD ["node", "server.js"]\n',
  },
  'a Next.js app': {
    'package.json': { name: 'web', version: '1.0.0', scripts: { dev: 'next dev', start: 'next start' }, dependencies: { next: '15.1.0', react: '19.0.0' } },
    'next.config.mjs': 'const nextConfig = {}\nexport default nextConfig\n',
    'app/page.js': 'export default function Page() { return null }\n',
  },
  'a Go service': {
    'go.mod': 'module example.com/api\n\ngo 1.26.0\n',
    'main.go': 'package main\n\nimport "net/http"\n\nfunc main() { http.ListenAndServe(":8080", nil) }\n',
    Dockerfile: 'FROM golang:1.26\nWORKDIR /src\nCOPY . .\nRUN go build -o /app .\nCMD ["/app"]\n',
  },
  'a Python service': {
    'requirements.txt': 'flask==3.0.0\n',
    Procfile: 'web: gunicorn app:app\n',
    'app.py': 'from flask import Flask\napp = Flask(__name__)\n',
  },
}

describe('the tracking check after the real neat init --apply', () => {
  for (const [shape, files] of Object.entries(SHAPES)) {
    it(`${shape}: false before, true after`, async () => {
      await write(files)
      const before = await ask()
      expect(before.engaged).toBe(false)
      expect(before.diagnosis?.fixCommand).toBe('neat init --apply')
      expect(before.services.map((s) => s.wired)).toEqual([false])

      await init()
      const after = await ask()
      expect(after.services).toEqual([{ service: before.services[0]!.service, wired: true }])
      expect(after).toEqual({ engaged: true, services: after.services })
    })
  }

  it('--source-edit: true once the generated file starts the SDK', async () => {
    await write(SHAPES['a plain Node service']!)
    await init(true)
    expect((await ask()).engaged).toBe(true)
  })

  it('names the service that is left when only one of two is wired', async () => {
    await write({
      'api/package.json': node('api'),
      'api/server.js': SERVER,
      'worker/package.json': node('worker'),
      'worker/server.js': SERVER,
    })
    await init()
    expect((await ask()).engaged).toBe(true)
    await write({ 'worker/package.json': node('worker') })
    const res = await ask()
    expect(res.engaged).toBe(false)
    expect(res.diagnosis?.reason).toContain('worker')
    expect(res.diagnosis?.reason).not.toContain('api')
    expect(Object.fromEntries(res.services.map((s) => [s.service, s.wired]))).toEqual({ api: true, worker: false })
  })
})

describe('what does and does not count as wired', () => {
  it('a file that only has a hook name does not count', async () => {
    await write({ ...SHAPES['a plain Node service'], 'instrumentation-utils.ts': 'export const x = 1\n' })
    expect((await ask()).engaged).toBe(false)
  })

  it("another tracer's hook does not count", async () => {
    await write({ ...SHAPES['a plain Node service'], 'instrumentation.js': "const { NodeSDK } = require('@opentelemetry/sdk-node')\nnew NodeSDK({}).start()\n" })
    expect((await ask()).engaged).toBe(false)
  })

  it('a library on its own is never reported as not wired', async () => {
    await write({
      'package.json': { name: 'lib', version: '1.0.0', main: 'index.js', dependencies: { lodash: '^4.17.0' } },
      'index.js': 'module.exports = {}\n',
    })
    expect(await ask()).toEqual({ engaged: null, services: [] })
  })

  it('a library beside a wired service is left out', async () => {
    await write({
      'api/package.json': node('api'),
      'api/server.js': SERVER,
      'lib/package.json': { name: 'lib', version: '1.0.0', main: 'index.js', dependencies: { lodash: '^4.17.0' } },
      'lib/index.js': 'module.exports = {}\n',
    })
    await init()
    expect(await ask()).toEqual({ engaged: true, services: [{ service: 'api', wired: true }] })
  })

  it("the package declared with no start loading it is can't tell", async () => {
    await write({
      'package.json': node('api', { scripts: { start: 'node migrate.js && node server.js' }, dependencies: { '@neat.is/otel-node': '^0.14.0' } }),
      'server.js': SERVER,
    })
    const res = await ask()
    expect(res.engaged).toBe(null)
    expect(res.diagnosis).toBeUndefined()
    expect(res.services[0]!.reason).toContain('no start command loads it')
  })

  it("a start the planner can't place is can't tell", async () => {
    await write({ 'package.json': node('api', { scripts: { start: 'node migrate.js && node server.js' } }), 'server.js': SERVER })
    expect((await ask()).services.map((s) => s.wired)).toEqual([null])
  })

  it("a wired script beside a container start NEAT can't place is can't tell", async () => {
    await write(SHAPES['a plain Node service']!)
    await init()
    expect((await ask()).engaged).toBe(true)
    await write({ Dockerfile: 'FROM node:20\nWORKDIR /app\nCOPY . .\nCMD node migrate.js && node server.js\n' })
    const res = await ask()
    expect(res.engaged).toBe(null)
    expect(res.services[0]!.reason).toContain('Dockerfile')
  })

  it("a start that loads a package the manifest doesn't declare is can't tell", async () => {
    await write({
      'package.json': node('api', { scripts: { start: 'node --require @neat.is/otel-node/register server.js' } }),
      'server.js': SERVER,
    })
    expect((await ask()).services.map((s) => s.wired)).toEqual([null])
  })

  it("a Next.js app whose hook is in stays wired when only next.config's list is short", async () => {
    await write(SHAPES['a Next.js app']!)
    await init()
    await write({ 'next.config.mjs': SHAPES['a Next.js app']!['next.config.mjs']! })
    expect((await ask()).engaged).toBe(true)
  })

  it("a generated file that only imports the SDK's, or sits in another package, doesn't count", async () => {
    await write({
      ...SHAPES['a plain Node service'],
      'instrumentation.ts': NEXT_INSTRUMENTATION_TS,
      'tools/package.json': { name: 'tools' },
      'tools/otel-init.cjs': OTEL_INIT_CJS,
    })
    expect((await ask()).services.find((s) => s.service === 'api')?.wired).toBe(false)
  })

  it("one service that can't be told keeps the project at can't tell", async () => {
    await write({ 'api/package.json': node('api'), 'api/server.js': SERVER, 'job/package.json': node('job'), 'job/server.js': SERVER })
    await init()
    await write({ 'job/package.json': node('job', { scripts: { start: 'node a.js && node server.js' } }) })
    expect((await ask()).engaged).toBe(null)
  })

  it('a Python start that is wrapped without neat-otel, or the reverse', async () => {
    await write({ 'requirements.txt': 'flask==3.0.0\n', Procfile: 'web: opentelemetry-instrument gunicorn app:app\n' })
    expect((await ask()).services.map((s) => s.wired)).toEqual([null])
    await write({ 'requirements.txt': 'flask==3.0.0\nneat-otel\n', Procfile: 'web: gunicorn app:app\n' })
    expect((await ask()).services.map((s) => s.wired)).toEqual([false])
  })

  it('Rails is wired by its initializer and gems; PHP is never more than can\'t tell', async () => {
    await write({
      'shop/Gemfile': "source 'https://rubygems.org'\ngem 'rails'\n",
      'shop/config/application.rb': 'module Shop; end\n',
      'site/composer.json': { name: 'a/site', type: 'project', require: {} },
      'site/public/index.php': '<?php\n',
    })
    const wired = async () => Object.fromEntries((await ask()).services.map((s) => [s.service, s.wired]))
    const before = await wired()
    await init()
    const after = await wired()
    expect(Object.values(before)).toEqual(Object.keys(before).map(() => false))
    expect(Object.values(after).sort()).toEqual([null, true].sort())
  })
})

describe('coverage gaps on a wired project', () => {
  it('a library init loads through the service map is not a gap', async () => {
    await write({
      'package.json': node('api', { dependencies: { express: '^4.19.0', '@prisma/client': '^6.0.0' } }),
      'server.js': SERVER,
      'prisma/schema.prisma': 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\ngenerator client {\n  provider = "prisma-client-js"\n}\n',
    })
    await init()
    expect(await fs.readFile(path.join(repo, '.neat', 'services.json'), 'utf8')).toContain('@prisma/instrumentation')
    const res = await ask()
    expect(res.engaged).toBe(true)
    expect(res.diagnosis).toBeUndefined()
  })

  it('a gap never sends a project with no hook file to neat_apply_extension', async () => {
    await write({ 'package.json': node('api', { dependencies: { hono: '^4.0.0' } }), 'server.js': SERVER })
    await init()
    const res = await ask()
    expect(res.engaged).toBe(true)
    expect(res.diagnosis?.reason).toContain('hono')
    expect(res.diagnosis?.fixCommand).toBeUndefined()
    expect(JSON.stringify(res)).not.toContain('neat_apply_extension')
  })

  it('a library added after init, which a re-run would load, says neat init', async () => {
    await write({ 'package.json': node('api'), 'server.js': SERVER })
    await init()
    const file = path.join(repo, 'package.json')
    const pkg = JSON.parse(await fs.readFile(file, 'utf8'))
    pkg.dependencies['@prisma/client'] = '^6.0.0'
    await fs.writeFile(file, JSON.stringify(pkg))
    const res = await ask()
    expect(res.engaged).toBe(true)
    expect(res.diagnosis?.fixCommand).toBe('neat init --apply')
  })
})

describe('the check only reads', () => {
  it('asks no index and changes no file', async () => {
    await write({ ...SHAPES['a plain Node service'], 'py/requirements.txt': 'flask\n', 'py/Procfile': 'web: gunicorn app:app\n' })
    await init()
    const snapshot = async () => {
      const out: Record<string, string> = {}
      for (const e of await fs.readdir(repo, { recursive: true, withFileTypes: true })) {
        if (e.isFile()) out[path.join(e.parentPath, e.name)] = await fs.readFile(path.join(e.parentPath, e.name), 'utf8')
      }
      return out
    }
    const before = await snapshot()
    const lookup = vi.fn(async () => ({ unreachable: 'asked' }))
    setIndexLookup(lookup)
    const fetched = vi.spyOn(globalThis, 'fetch')
    await ask()
    await ask('/extend/describe')
    expect(lookup).not.toHaveBeenCalled()
    expect(fetched).not.toHaveBeenCalled()
    expect(await snapshot()).toEqual(before)
  })
})
