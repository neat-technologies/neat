import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeGraph, type NeatGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { sandboxCasesProvider, type SandboxCasesEvidence } from '../src/sandbox/cases-provider.js'

// The five faults end to end (sandbox-qa.md section 9, neat-infra#486), and a case held against base
// (neat-infra#485): one app with no dependencies calls a mail API, and each case makes the stub answer
// that call with a 429, 500, 401, a timeout or one slow answer. Real Docker, no route out. Opt in with
// NEAT_DOCKER_E2E=1; it skips without Docker.

// vitest.setup.ts points HOME at a sandbox, where the docker CLI finds no plugins; read the real user's config.
process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')

const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp

/** `onError` is what the app answers when the mail API answers 5xx: the line the head side breaks. */
const app = (onError: number) => `
const http = require('node:http')
async function send() {
  let res
  try {
    res = await fetch('https://api.mail.test/v1/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: 'a@example.test' }), signal: AbortSignal.timeout(8000) })
  } catch {
    return 504
  }
  if (res.status === 429) return 503
  if (res.status === 401) return 500
  if (res.status >= 500) return ${onError}
  return 201
}
http.createServer(async (req, res) => {
  const status = req.url === '/orders' ? await send() : 200
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end('{}')
}).listen(Number(process.env.PORT || 3000), '0.0.0.0')
`

const handled = { '429': 503, '500': 502, '401': 500, timeout: 504, 'slow-once': 201 } as const
const cases = Object.entries(handled).map(([fault, status]) => ({
  name: `order under ${fault}`,
  request: { method: 'POST', path: '/orders', body: {} },
  expect: { status },
  faults: [{ host: 'api.mail.test', method: 'POST', path: '/v1/send', fault }],
  effects: [{ host: 'api.mail.test', method: 'POST', path: '/v1/send', exactly: 1 }],
}))

async function side(onError: number): Promise<{ dir: string; graph: NeatGraph }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-faults-e2e-'))
  await fs.mkdir(path.join(dir, '.neat'))
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'orders', version: '1.0.0', scripts: { start: 'node server.js' } }))
  await fs.writeFile(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'orders', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'orders', version: '1.0.0' } } }))
  await fs.writeFile(path.join(dir, 'server.js'), app(onError))
  await fs.writeFile(path.join(dir, '.neat', 'qa.json'), JSON.stringify({ cases }))
  const graph = makeGraph()
  await extractFromDirectory(graph, dir)
  return { dir, graph }
}

describe.skipIf(!run)('the stub\'s faults in a Recon run (real Docker)', () => {
  let base: Awaited<ReturnType<typeof side>>
  let head: Awaited<ReturnType<typeof side>>
  beforeAll(async () => {
    base = await side(502)
    head = await side(201)
  })
  afterAll(async () => {
    for (const s of [base, head]) if (s) await fs.rm(s.dir, { recursive: true, force: true })
  })
  const gate = async (b: typeof base, h: typeof base) =>
    sandboxCasesProvider().run({ baseDir: b.dir, headDir: h.dir, baseGraph: b.graph, headGraph: h.graph, changedPaths: ['server.js'] })

  it('injects all five, proves each was served, and reports how the app handled it', async () => {
    const r = await gate(base, base)
    expect(r.status, r.detail).toBe('pass')
    expect((r.evidence as SandboxCasesEvidence).cases).toEqual(
      Object.keys(handled).map((fault) => expect.objectContaining({
        name: `order under ${fault}`,
        status: 'pass',
        detail: `held under ${fault} on POST api.mail.test /v1/send`,
        faults: [{ host: 'api.mail.test', method: 'POST', path: '/v1/send', fault, served: true }],
      })),
    )
  }, 900_000)

  it('fails only the case the change broke, because base handles it', async () => {
    const r = await gate(base, head)
    expect(r.status, r.detail).toBe('fail')
    const got = (r.evidence as SandboxCasesEvidence).cases
    expect(got.filter((c) => c.status !== 'pass')).toEqual([expect.objectContaining({ name: 'order under 500', status: 'fail', base: { status: 'pass' } })])
  }, 900_000)

  it('leaves a case that already failed on base unknown, on the repo\'s side', async () => {
    const r = await gate(head, head)
    expect(r, r.detail).toMatchObject({ status: 'unknown', reason: 'failing-on-base' })
  }, 900_000)
})
