import { afterEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  caCopyArgs,
  caScript,
  STUB_LIMITS,
  stubControlArgs,
  stubDockerfile,
  stubRunArgs,
  TRUST_ENV,
  trustLayerDockerfile,
  writeStubContext,
} from '../src/sandbox/stub-container.js'
import { CONTROL_BODY_LIMIT, controlServer } from '../src/sandbox/stub-entry.js'
import { createStub } from '../src/sandbox/stub-server.js'
import type { StubPlan } from '../src/sandbox/stub-plan.js'

// The stub container (sandbox-qa.md section 8). No Docker here: the CA script runs under the
// host's openssl, and the control server runs in-process. The image run is the e2e.

const run = promisify(execFile)
const plan: StubPlan = { hosts: [{ host: 'api.stripe.com' }, { host: 'hooks.slack.com', observedErrorStatus: 503 }], unservable: [], fixtures: [] }
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})
const tmp = async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-stub-ct-'))
  dirs.push(d)
  return d
}

describe('the run CA', () => {
  it('makes a CA and one leaf naming every host, drops the CA key, and leaves the leaf key readable', async () => {
    const dir = await tmp()
    await run('sh', ['-c', caScript(plan.hosts.map((h) => h.host), dir)])
    const files = (await fs.readdir(dir)).sort()
    expect(files).toEqual(['ca.pem', 'stub.key', 'stub.pem'])
    await run('openssl', ['verify', '-CAfile', path.join(dir, 'ca.pem'), path.join(dir, 'stub.pem')])
    const text = (await run('openssl', ['x509', '-in', path.join(dir, 'stub.pem'), '-noout', '-ext', 'subjectAltName'])).stdout
    expect(text).toContain('DNS:api.stripe.com')
    expect(text).toContain('DNS:hooks.slack.com')
    // Readable by the stub's unprivileged user (experiment 4: a 0600 key failed with EACCES).
    expect((await fs.stat(path.join(dir, 'stub.key'))).mode & 0o777).toBe(0o444)
  })

  it('still signs a leaf when the run has no external host, naming only the stub itself', async () => {
    const dir = await tmp()
    await run('sh', ['-c', caScript([], dir)])
    await run('openssl', ['verify', '-CAfile', path.join(dir, 'ca.pem'), path.join(dir, 'stub.pem')])
    const text = (await run('openssl', ['x509', '-in', path.join(dir, 'stub.pem'), '-noout', '-ext', 'subjectAltName'])).stdout
    expect(text).toContain('DNS:neat-stub')
  })

  it('refuses a host that is not a hostname, so nothing reaches the shell', () => {
    expect(() => caScript(['api.stripe.com; rm -rf /'])).toThrow()
    expect(() => caScript(['10.0.0.1'])).toThrow()
  })
})

describe('the image and its run', () => {
  it('installs openssl in the build, runs unprivileged, and serves from the bundled entry', () => {
    const d = stubDockerfile()
    // Pinned by digest (sandbox-qa.md section 1).
    expect(d).toMatch(/^FROM node:20-slim@sha256:[0-9a-f]{64}\n/)
    expect(d).toContain('apt-get install -y --no-install-recommends openssl')
    expect(d).toContain('USER 65534:65534')
    expect(d).toContain('CMD ["node", "/stub/stub-entry.cjs", "serve"]')
  })

  it('writes the build context: Dockerfile, entry, plan and CA script', async () => {
    const dir = await tmp()
    const entry = path.join(await tmp(), 'stub-entry.cjs')
    await fs.writeFile(entry, '// entry')
    await writeStubContext(dir, plan, entry)
    expect((await fs.readdir(dir)).sort()).toEqual(['Dockerfile', 'ca.sh', 'plan.json', 'stub-entry.cjs'])
    expect(JSON.parse(await fs.readFile(path.join(dir, 'plan.json'), 'utf8'))).toEqual(plan)
  })

  it('runs on the run network with an alias per host, 256 MB and half a CPU, mounting and publishing nothing', () => {
    const args = stubRunArgs({ image: 'neat-stub-x', name: 'neat-stub-1', network: 'neat-net', plan })
    expect(args).toEqual(expect.arrayContaining(['--network', 'neat-net', '--network-alias', 'api.stripe.com', '--network-alias', 'hooks.slack.com', '--user', '65534:65534', '--cap-drop', 'ALL']))
    expect(args).toEqual(expect.arrayContaining(['--memory', `${STUB_LIMITS.memoryMb}m`, '--cpus', '0.5']))
    for (const banned of ['-v', '--volume', '--mount', '-p', '--publish', '--privileged']) expect(args).not.toContain(banned)
    expect(args.at(-1)).toBe('neat-stub-x')
  })

  it('makes a service trust the CA through a thin layer, both Python variables included', () => {
    const d = trustLayerDockerfile('postgres:15')
    expect(d).toMatch(/^FROM postgres:15\n/)
    expect(d).toContain('COPY --chmod=0444 ca.pem /neat-ca.pem')
    for (const [k, v] of Object.entries(TRUST_ENV)) expect(d).toContain(`ENV ${k}=${v}`)
    expect(Object.keys(TRUST_ENV).sort()).toEqual(['NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'SSL_CERT_FILE'])
    expect(d).not.toMatch(/USER|CMD|ENTRYPOINT/)
  })

  it('reaches the control port through docker exec, and copies the CA out with docker cp', () => {
    expect(stubControlArgs('s', 'case', { faults: [] })).toEqual(['exec', 's', 'node', '/stub/stub-entry.cjs', 'ctl', 'case', '{"faults":[]}'])
    expect(stubControlArgs('s', 'log')).toEqual(['exec', 's', 'node', '/stub/stub-entry.cjs', 'ctl', 'log'])
    expect(caCopyArgs('s', '/tmp/ca.pem')).toEqual(['cp', 's:/stub/certs/ca.pem', '/tmp/ca.pem'])
    // hash takes its values on stdin: none on the command line.
    expect(stubControlArgs('s', 'hash', { values: ['secret@x.io'] })).toEqual(['exec', '-i', 's', 'node', '/stub/stub-entry.cjs', 'ctl', 'hash'])
  })
})

describe('the control server', () => {
  it('starts a case, serves its fault, and reads the log back', async () => {
    const stub = createStub({ plan })
    const front = http.createServer(stub.handler)
    const ctl = controlServer(stub)
    await Promise.all([new Promise<void>((r) => front.listen(0, '127.0.0.1', r)), new Promise<void>((r) => ctl.listen(0, '127.0.0.1', r))])
    const f = `http://127.0.0.1:${(front.address() as AddressInfo).port}`
    const c = `http://127.0.0.1:${(ctl.address() as AddressInfo).port}`
    try {
      expect((await fetch(`${c}/case`, { method: 'POST', body: JSON.stringify({ faults: [{ host: 'api.stripe.com', fault: '500' }] }) })).status).toBe(200)
      // fetch drops a Host header, so send this one with http.request.
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(`${f}/v1/charges`, { headers: { host: 'api.stripe.com' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
        req.on('error', reject)
        req.end()
      })
      expect(status).toBe(500)
      const log = (await (await fetch(`${c}/log`)).json()) as { rows: Array<{ host: string; status: number; fault?: string }>; truncated: boolean }
      expect(log.rows).toMatchObject([{ host: 'api.stripe.com', status: 500, fault: '500' }])
      expect(log.truncated).toBe(false)
      expect((await fetch(`${c}/reset`, { method: 'POST' })).status).toBe(200)
      expect(((await (await fetch(`${c}/log`)).json()) as { rows: unknown[] }).rows).toEqual([])
      expect((await fetch(`${c}/nope`)).status).toBe(404)
      // Expected recipients hashed with the run's key, trimmed as the stub trims a body's.
      const h = (await (await fetch(`${c}/hash`, { method: 'POST', body: JSON.stringify({ values: [' a@x.io ', 'a@x.io'] }) })).json()) as { hashes: string[] }
      expect(h.hashes[0]).toBe(h.hashes[1])
      expect(h.hashes[0]).toBe(stub.hashRecipient('a@x.io'))
      expect((await fetch(`${c}/hash`, { method: 'POST', body: JSON.stringify({ values: [1] }) })).status).toBe(400)
      expect((await fetch(`${c}/case`, { method: 'POST', body: 'not json' })).status).toBe(400)
      // The body is capped; an oversized one is refused and the case isn't changed.
      expect((await fetch(`${c}/case`, { method: 'POST', body: 'x'.repeat(CONTROL_BODY_LIMIT + 1) })).status).toBe(413)
    } finally {
      front.close()
      ctl.close()
    }
  })
})
