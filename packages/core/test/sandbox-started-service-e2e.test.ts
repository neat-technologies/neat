import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import { extractFromDirectory } from '../src/extract.js'
import { makeGraph } from '../src/graph.js'
import { spawnExec } from '../src/sandbox/docker.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// `routes` in a workspace with three services, one of them started, with the routes real extraction
// finds, in real Docker (neat#2546). Opt in with NEAT_DOCKER_E2E=1.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

const express = (routes: string[]): string => `const app = require('express')()\n${routes.map((r) => `app.get('${r}', (q, s) => s.send('ok'))\n`).join('')}app.listen(process.env.PORT, '0.0.0.0')\n`
const pkg = (name: string): string => JSON.stringify({ name, version: '1.0.0', dependencies: { express: '4.21.2' } })

async function routes(start: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-started-e2e-'))
  dirs.push(dir)
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'], scripts: { start, web: 'node packages/web/s.js', idle: 'node packages/idle/s.js' } }),
    'packages/web/package.json': pkg('web'),
    'packages/web/s.js': express(['/home']),
    'packages/api/package.json': pkg('api'),
    'packages/api/s.js': express(['/orders', '/orders/:id']),
    // Answers everything with a 404, and no route of it can be read.
    'packages/idle/package.json': JSON.stringify({ name: 'idle', version: '1.0.0' }),
    'packages/idle/s.js': "require('http').createServer((q, r) => { r.statusCode = 404; r.end() }).listen(process.env.PORT, '0.0.0.0')\n",
  }
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), text)
  }
  const graph = makeGraph()
  await extractFromDirectory(graph, dir)
  const r = await sandboxRoutesProvider({ exec: spawnExec }).run({ baseDir: dir, headDir: dir, baseGraph: graph, headGraph: graph, changedPaths: [] } as unknown as GateContext)
  console.log(`  ${start}: ${r.status}: ${r.detail}`)
  return r
}

describe.skipIf(!run)('routes of the service that was started, in real Docker', () => {
  it('calls only the routes of the service the command names', async () => {
    expect(await routes('node packages/web/s.js')).toMatchObject({ status: 'pass', evidence: { called: 1, otherServices: { routes: 2, services: ['api'] } } })
  }, 600_000)

  it('does not count a service that answered only 404 when the command does not say which one runs', async () => {
    expect(await routes('npm run web')).toMatchObject({ status: 'pass', evidence: { called: 3, notRunning: ['api'] } })
  }, 600_000)

  it('never passes on routes the started app does not have', async () => {
    expect(await routes('node packages/idle/s.js')).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'none-callable' } })
    expect(await routes('npm run idle')).toMatchObject({ status: 'unknown', reason: 'nothing-judged', evidence: { outcome: 'all-not-found', called: 3 } })
  }, 900_000)
})
