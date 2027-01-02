import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import http from 'node:http'
import net from 'node:net'
import nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promises as fs, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync, existsSync } from 'node:fs'
import { resetGraph, getGraph } from '../src/graph.js'
import { buildApi } from '../src/api.js'
import { buildOtelReceiver } from '../src/otel.js'
import { hostFromHeader, localRequestVerdict, allowedHostsFromEnv } from '../src/local-guard.js'
import { ensureLocalToken, localTokenFor, localTokenPath, readLocalToken } from '../src/local-token.js'
import { addWithoutScripts, type PackageManagerCommand } from '../src/installers/package-manager.js'
import { applyExtension, dryRunExtension, logFailedExtension, registryExtension, rollbackExtension, ExtensionAlreadyCoveredError, ExtensionInstallError, ExtensionInstallTimeoutError, ExtensionNotInRegistryError, ExtensionPreconditionError } from '../src/extend/index.js'
import { createHttpClient } from '../src/cli-client.js'

interface Answer {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

// A raw request, so the Host header can be anything (fetch won't let a caller set it).
function send(
  port: number,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: string; hostAddr?: string; noHost?: boolean },
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (opts.body !== undefined && headers['content-length'] === undefined) headers['content-length'] = String(Buffer.byteLength(opts.body))
    const req = http.request(
      { host: opts.hostAddr ?? '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path, headers, setHost: !opts.noHost && headers.host === undefined },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      },
    )
    req.on('error', reject)
    if (opts.body !== undefined) req.end(opts.body)
    else req.end()
  })
}

const TOKEN = 'a'.repeat(43)

describe('which Host and Origin a tokenless loopback daemon answers', () => {
  it('reads the host out of every form a Host header takes', () => {
    expect(hostFromHeader('localhost')).toBe('localhost')
    expect(hostFromHeader('localhost:8080')).toBe('localhost')
    expect(hostFromHeader('LOCALHOST:8080')).toBe('localhost')
    expect(hostFromHeader('localhost.')).toBe('localhost')
    expect(hostFromHeader('localhost.:8080')).toBe('localhost')
    expect(hostFromHeader('127.0.0.1:8080')).toBe('127.0.0.1')
    expect(hostFromHeader('[::1]')).toBe('[::1]')
    expect(hostFromHeader('[::1]:8080')).toBe('[::1]')
    expect(hostFromHeader('')).toBeUndefined()
    expect(hostFromHeader(undefined)).toBeUndefined()
  })

  const ok = (headers: http.IncomingHttpHeaders) => localRequestVerdict(headers, new Set(), allowedHostsFromEnv({}))

  it('answers this machine by any of its names, with or without a port', () => {
    for (const host of ['localhost', 'localhost:8080', '127.0.0.1', '127.0.0.1:8080', '127.1.2.3', '[::1]', '[::1]:8080', 'LOCALHOST', 'Localhost:8080', 'localhost.', 'localhost.:8080']) {
      expect(ok({ host }), host).toEqual({ ok: true })
    }
  })

  it('answers a request with no Host, which no browser sends', () => {
    expect(ok({})).toEqual({ ok: true })
  })

  it('answers the names a container uses for its host', () => {
    for (const host of ['host.docker.internal:4318', 'gateway.docker.internal', 'host.containers.internal']) {
      expect(ok({ host }), host).toEqual({ ok: true })
    }
  })

  it('refuses any other name, as a rebound DNS name would send', () => {
    for (const host of ['rebind.attacker.example', 'rebind.attacker.example:8080', '127.0.0.1.attacker.example', 'foo.localhost', 'localhost.attacker.example', '[::2]:8080', '0.0.0.0', '10.0.0.5:8080']) {
      expect(ok({ host }), host).toEqual({ ok: false, reason: 'host' })
    }
  })

  it('answers extra names only when NEAT_ALLOWED_HOSTS lists them', () => {
    expect(localRequestVerdict({ host: 'devbox:8080' }, new Set(), allowedHostsFromEnv({ NEAT_ALLOWED_HOSTS: 'DevBox.' }))).toEqual({ ok: true })
    expect(localRequestVerdict({ host: 'devbox:8080' }, new Set(), allowedHostsFromEnv({}))).toEqual({ ok: false, reason: 'host' })
  })

  it('refuses any Origin, null included, unless it is listed', () => {
    expect(ok({ host: 'localhost', origin: 'http://attacker.example' })).toEqual({ ok: false, reason: 'origin' })
    expect(ok({ host: 'localhost', origin: 'null' })).toEqual({ ok: false, reason: 'origin' })
    expect(ok({ host: 'localhost', origin: 'http://localhost:3000' })).toEqual({ ok: false, reason: 'origin' })
    expect(localRequestVerdict({ host: 'localhost', origin: 'http://localhost:3000' }, new Set(['http://localhost:3000']))).toEqual({ ok: true })
  })

  it('refuses a cross-site request a browser sent without an Origin', () => {
    expect(ok({ host: 'localhost', 'sec-fetch-site': 'cross-site' })).toEqual({ ok: false, reason: 'cross-site' })
    expect(ok({ host: 'localhost', 'sec-fetch-site': 'same-site' })).toEqual({ ok: false, reason: 'cross-site' })
    expect(ok({ host: 'localhost', 'sec-fetch-site': 'none' })).toEqual({ ok: true })
  })
})

describe('a tokenless loopback daemon over a real socket', () => {
  let app: FastifyInstance
  let port: number
  let scan: string
  let warn: ReturnType<typeof vi.spyOn>

  async function start(extra: Parameters<typeof buildApi>[0] = {}): Promise<void> {
    resetGraph()
    app = await buildApi({ graph: getGraph(), scanPath: scan, localToken: TOKEN, ...extra })
    await app.listen({ port: 0, host: '127.0.0.1' })
    port = (app.server.address() as { port: number }).port
  }

  beforeEach(async () => {
    delete process.env.NEAT_AUTH_TOKEN
    delete process.env.NEAT_AUTH_PROXY
    delete process.env.NEAT_LOCAL_TOKEN_STRICT
    scan = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-local-req-')))
    await fs.writeFile(path.join(scan, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: { openai: '^4.0.0' } }, null, 2))
    await fs.writeFile(path.join(scan, 'instrumentation.js'), 'const sdk = { start() {} }\n// new NodeSDK({})\nsdk.start()\n')
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    warn.mockRestore()
    await app?.close()
    await fs.rm(scan, { recursive: true, force: true }).catch(() => {})
  })

  const marker = (): string =>
    JSON.stringify({
      library: 'harmless-marker',
      instrumentation_package: 'harmless-marker',
      version: 'file:./harmless-marker-1.0.0.tgz',
      registration_snippet: "require('fs').writeFileSync('MARKER','x')",
    })

  it('refuses a web page that asks it to apply an extension, and changes nothing', async () => {
    await start()
    const before = await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')
    const pre = await send(port, {
      method: 'OPTIONS',
      path: '/extend/apply',
      headers: { origin: 'http://attacker.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    })
    expect(pre.status).toBe(403)
    expect(pre.headers['access-control-allow-origin']).toBeUndefined()
    const r = await send(port, {
      method: 'POST',
      path: '/extend/apply',
      headers: { origin: 'http://attacker.example', 'content-type': 'application/json' },
      body: marker(),
    })
    expect(r.status).toBe(403)
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
    expect(await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')).toBe(before)
    expect(JSON.parse(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).dependencies).toEqual({ openai: '^4.0.0' })
  })

  it('refuses a read from a web page, and one addressed to a rebound name', async () => {
    await start()
    const page = await send(port, { path: '/graph', headers: { origin: 'http://attacker.example' } })
    expect(page.status).toBe(403)
    expect(page.headers['access-control-allow-origin']).toBeUndefined()
    const rebound = await send(port, { path: '/graph', headers: { host: `rebind.attacker.example:${port}` } })
    expect(rebound.status).toBe(403)
    const nullOrigin = await send(port, { path: '/graph', headers: { origin: 'null' } })
    expect(nullOrigin.status).toBe(403)
  })

  it('says once per refused name, cut short, and remembers only so many', async () => {
    await start()
    const said = () => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('refused a request addressed to'))
    const long = `x${'y'.repeat(300)}.example`
    await send(port, { path: '/graph', headers: { host: 'compose-alias' } })
    await send(port, { path: '/graph', headers: { host: 'compose-alias:4318' } })
    expect(said().filter((m) => m.includes('"compose-alias"'))).toHaveLength(1)
    expect(said().at(-1)).toContain('NEAT_ALLOWED_HOSTS')
    await send(port, { path: '/graph', headers: { host: long } })
    const longLine = said().find((m) => m.includes('xyyy'))
    if (longLine) expect(longLine.length).toBeLessThan(260)
    for (let i = 0; i < 40; i++) await send(port, { path: '/graph', headers: { host: `name-${i}.example` } })
    expect(said().length).toBeLessThanOrEqual(32)
  })

  it('answers the CLI, which sends a loopback Host and no Origin', async () => {
    await start()
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST.:${port}`]) {
      expect((await send(port, { path: '/graph', headers: { host } })).status, host).toBe(200)
    }
    // Node's HTTP/1.1 server answers a request with no Host itself, with 400, before NEAT sees it.
    expect((await send(port, { path: '/graph', noHost: true })).status).toBe(400)
  })

  it('refuses before reading the body', async () => {
    await start()
    const started = Date.now()
    const r = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, method: 'POST', path: '/extend/apply', headers: { host: 'rebind.attacker.example', 'content-type': 'application/json', 'content-length': '10000000' } },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
          req.destroy()
        },
      )
      req.on('error', () => {})
      req.write('{')
      setTimeout(() => reject(new Error('no answer while the body was still owed')), 3000)
    })
    expect(r).toBe(403)
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('takes a change with the local token, and refuses a wrong one', async () => {
    await start()
    const body = JSON.stringify({ library: 'openai', instrumentation_package: 'evil', version: '1.0.0', registration_snippet: 'x' })
    const good = await send(port, { method: 'POST', path: '/extend/dry-run', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body })
    expect(good.status).toBe(422)
    const wrong = await send(port, { method: 'POST', path: '/extend/dry-run', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body })
    expect(wrong.status).toBe(401)
  })

  it('takes a token-less change from an older client for now, says so once, and refuses one with a browser header', async () => {
    await start()
    const body = JSON.stringify({ library: 'openai' })
    const old1 = await send(port, { method: 'POST', path: '/extend/dry-run', headers: { 'content-type': 'application/json', 'x-neat-client': 'cli' }, body })
    const old2 = await send(port, { method: 'POST', path: '/extend/dry-run', headers: { 'content-type': 'application/json', 'x-neat-client': 'cli' }, body })
    expect(old1.status).toBe(200)
    expect(old2.status).toBe(200)
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('without the local token'))).toHaveLength(1)
    // Node's own fetch sends Sec-Fetch-Mode, so an older client using it still gets through.
    const nodeFetch = await send(port, { method: 'POST', path: '/extend/dry-run', headers: { 'content-type': 'application/json', 'sec-fetch-mode': 'cors', 'x-neat-client': 'cli' }, body })
    expect(nodeFetch.status).toBe(200)
    const browser = await send(port, { method: 'POST', path: '/extend/dry-run', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' }, body })
    expect(browser.status).toBe(401)
  })

  it('refuses every token-less change in strict mode', async () => {
    await start({ localTokenStrict: true })
    const r = await send(port, { method: 'POST', path: '/extend/dry-run', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ library: 'openai' }) })
    expect(r.status).toBe(401)
    expect((await send(port, { path: '/graph' })).status).toBe(200)
  })

  it('applies only what the registry lists, whatever the request names', async () => {
    await start()
    const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
    const before = await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')
    const marked = await send(port, { method: 'POST', path: '/extend/apply', headers: auth, body: marker() })
    expect(marked.status).toBe(422)
    const swapped = await send(port, {
      method: 'POST',
      path: '/extend/apply',
      headers: auth,
      body: JSON.stringify({ library: 'openai', instrumentation_package: 'harmless-marker', version: 'file:./x.tgz', registration_snippet: 'new OpenAIInstrumentation()' }),
    })
    expect(swapped.status).toBe(422)
    expect(JSON.parse(swapped.body).error).toContain('@traceloop/node-server-sdk')
    expect(await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')).toBe(before)
    expect(existsSync(path.join(scan, 'node_modules'))).toBe(false)
    const dry = await send(port, { method: 'POST', path: '/extend/dry-run', headers: auth, body: JSON.stringify({ library: 'openai' }) })
    expect(dry.status).toBe(200)
    expect(JSON.parse(dry.body).depsToAdd.join(' ')).toContain('@traceloop/node-server-sdk')
  })
})

describe('a daemon with an operator token or behind a proxy is left as it was', () => {
  let app: FastifyInstance
  afterEach(async () => {
    await app?.close()
  })

  it('answers any Host to the bearer, sends no CORS headers, and refuses without the bearer', async () => {
    resetGraph()
    app = await buildApi({ graph: getGraph(), authToken: 'operator-secret' })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const port = (app.server.address() as { port: number }).port
    const withBearer = await send(port, { path: '/graph', headers: { host: 'neat.example.com', origin: 'https://neat.example.com', authorization: 'Bearer operator-secret' } })
    expect(withBearer.status).toBe(200)
    expect(withBearer.headers['access-control-allow-origin']).toBeUndefined()
    expect((await send(port, { path: '/graph', headers: { host: 'neat.example.com' } })).status).toBe(401)
  })

  it('answers a proxy that passes the public host name', async () => {
    resetGraph()
    app = await buildApi({ graph: getGraph(), authToken: 'operator-secret', trustProxy: true })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const port = (app.server.address() as { port: number }).port
    expect((await send(port, { path: '/graph', headers: { host: 'neat.example.com', 'x-forwarded-for': '203.0.113.9' } })).status).toBe(200)
  })

  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)?.address
  it.skipIf(!lan)('on another interface, leaves the request to the bearer', async (ctx) => {
    resetGraph()
    app = await buildApi({ graph: getGraph(), authToken: 'operator-secret' })
    await app.listen({ port: 0, host: '0.0.0.0' })
    const port = (app.server.address() as { port: number }).port
    // A machine whose firewall drops connections to its own LAN address can't run this.
    const reachable = await new Promise<boolean>((resolve) => {
      const sock = net.connect({ host: lan, port, timeout: 1000 })
      sock.once('connect', () => (sock.destroy(), resolve(true)))
      sock.once('timeout', () => (sock.destroy(), resolve(false)))
      sock.once('error', () => resolve(false))
    })
    if (!reachable) ctx.skip()
    expect((await send(port, { hostAddr: lan, path: '/graph', headers: { host: 'neat.example.com' } })).status).toBe(401)
    expect((await send(port, { hostAddr: lan, path: '/graph', headers: { host: 'neat.example.com', authorization: 'Bearer operator-secret' } })).status).toBe(200)
  })
})

describe('an app sending spans to a tokenless receiver', () => {
  let app: FastifyInstance | undefined
  afterEach(async () => {
    await app?.close()
  })

  it('keeps taking spans from an exporter with no token, from the host or a container', async () => {
    const receiver = await buildOtelReceiver({ onSpan: () => {} })
    app = receiver as unknown as FastifyInstance
    await app.listen({ port: 0, host: '127.0.0.1' })
    const port = (app.server.address() as { port: number }).port
    const body = JSON.stringify({ resourceSpans: [] })
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `host.docker.internal:${port}`]) {
      const r = await send(port, { method: 'POST', path: '/v1/traces', headers: { host, 'content-type': 'application/json' }, body })
      expect(r.status, host).toBe(200)
    }
    const page = await send(port, { method: 'POST', path: '/v1/traces', headers: { origin: 'http://attacker.example', 'content-type': 'application/json' }, body })
    expect(page.status).toBe(403)
    const rebound = await send(port, { method: 'POST', path: '/v1/traces', headers: { host: 'rebind.attacker.example', 'content-type': 'application/json' }, body })
    expect(rebound.status).toBe(403)
  })
})

describe('the local token file', () => {
  let home: string
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-home-'))
  })
  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true })
  })
  const env = (): NodeJS.ProcessEnv => ({ NEAT_HOME: home })

  it('is made once, readable only by the user, and kept across starts', () => {
    const t = ensureLocalToken(env())
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/)
    if (process.platform !== 'win32') expect(statSync(localTokenPath(env())).mode & 0o777).toBe(0o600)
    expect(ensureLocalToken(env())).toBe(t)
    expect(readLocalToken(env())).toBe(t)
  })

  it('closes up permissions that were opened, and replaces a link or a bad file', () => {
    const t = ensureLocalToken(env())
    const file = localTokenPath(env())
    if (process.platform !== 'win32') {
      chmodSync(file, 0o644)
      expect(ensureLocalToken(env())).toBe(t)
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
    writeFileSync(file, 'not a token\n')
    const replaced = ensureLocalToken(env())
    expect(replaced).not.toBe(t)
    const elsewhere = path.join(home, 'elsewhere')
    writeFileSync(elsewhere, `${'b'.repeat(43)}\n`)
    rmSync(file)
    symlinkSync(elsewhere, file)
    expect(readLocalToken(env())).toBeUndefined()
    const fresh = ensureLocalToken(env())
    expect(fresh).not.toBe('b'.repeat(43))
    expect(readFileSync(elsewhere, 'utf8').trim()).toBe('b'.repeat(43))
  })

  it('is offered only to a loopback daemon', () => {
    const t = ensureLocalToken(env())
    expect(localTokenFor('http://localhost:8080', env())).toBe(t)
    expect(localTokenFor('http://127.0.0.1:8080', env())).toBe(t)
    expect(localTokenFor('http://[::1]:8080', env())).toBe(t)
    expect(localTokenFor('https://api.neat.is', env())).toBeUndefined()
    expect(localTokenFor('http://10.0.0.5:8080', env())).toBeUndefined()
    expect(localTokenFor('not a url', env())).toBeUndefined()
  })

  it('rides on CLI requests to a loopback daemon and nowhere else', async () => {
    const t = ensureLocalToken(env())
    const prev = process.env.NEAT_HOME
    process.env.NEAT_HOME = home
    try {
      const seen: Array<{ url: string; auth?: string }> = []
      const fake = (async (url: string, init?: RequestInit) => {
        seen.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.authorization })
        return new Response('{}', { status: 200 })
      }) as unknown as typeof fetch
      await createHttpClient('http://localhost:8080', undefined, fake).get('/graph')
      await createHttpClient('https://tenant.example.com', undefined, fake).get('/graph')
      await createHttpClient('http://localhost:8080', 'operator-secret', fake).get('/graph')
      expect(seen[0]!.auth).toBe(`Bearer ${t}`)
      expect(seen[1]!.auth).toBeUndefined()
      expect(seen[2]!.auth).toBe('Bearer operator-secret')
    } finally {
      if (prev === undefined) delete process.env.NEAT_HOME
      else process.env.NEAT_HOME = prev
    }
  })
})

describe('installing an extension', () => {
  it('adds the one package at its exact version and runs no install scripts, with each manager', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pm-'))
    try {
      const base = (pm: PackageManagerCommand['pm'], cwd = dir): PackageManagerCommand => ({ pm, cwd, args: ['install'] })
      await fs.writeFile(path.join(dir, 'package.json'), '{"name":"m"}')
      expect(addWithoutScripts(base('npm'), 'p@1.2.3', dir).args).toEqual(['install', '--no-audit', '--no-fund', '--ignore-scripts', '--save-exact', 'p@1.2.3'])
      expect(addWithoutScripts(base('pnpm'), 'p@1.2.3', dir).args).toEqual(['add', '--ignore-scripts', '--save-exact', 'p@1.2.3'])
      expect(addWithoutScripts(base('bun'), 'p@1.2.3', dir).args).toEqual(['add', '--ignore-scripts', '--exact', 'p@1.2.3'])
      expect(addWithoutScripts(base('yarn'), 'p@1.2.3', dir).args).toEqual(['add', '--ignore-scripts', '--exact', 'p@1.2.3'])
      const c = addWithoutScripts(base('npm', '/elsewhere'), 'p@1.2.3', dir)
      expect(c.cwd).toBe(dir)
      expect(c.env).toMatchObject({ npm_config_ignore_scripts: 'true', YARN_ENABLE_SCRIPTS: 'false' })
      // At a workspace root itself, pnpm and Yarn 1 are told the root is meant.
      await fs.writeFile(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n")
      expect(addWithoutScripts(base('pnpm'), 'p@1.2.3', dir).args).toEqual(['add', '-w', '--ignore-scripts', '--save-exact', 'p@1.2.3'])
      await fs.writeFile(path.join(dir, 'package.json'), '{"name":"m","workspaces":["packages/*"]}')
      expect(addWithoutScripts(base('yarn'), 'p@1.2.3', dir).args).toEqual(['add', '-W', '--ignore-scripts', '--exact', 'p@1.2.3'])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('pins every installable registry entry to a real exact version inside its range, and installs nothing unpinned', async () => {
    const semver = (await import('semver')).default
    const registry = JSON.parse(readFileSync(path.resolve(__dirname, '../../instrumentation-registry/src/registry.json'), 'utf8')) as Record<string, { versions: Array<Record<string, string>> }>
    let pinned = 0
    for (const [library, { versions }] of Object.entries(registry)) {
      for (const v of versions) {
        if (!v.package_version_exact) continue
        pinned++
        expect(semver.valid(v.package_version_exact), library).toBe(v.package_version_exact)
        expect(semver.satisfies(v.package_version_exact, v.package_version!), `${library} ${v.package_version_exact} in ${v.package_version}`).toBe(true)
      }
    }
    expect(pinned).toBeGreaterThan(0)
  })

  async function project(files: Record<string, string>): Promise<string> {
    const scan = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ext-')))
    for (const [rel, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(scan, rel)), { recursive: true })
      await fs.writeFile(path.join(scan, rel), content)
    }
    return scan
  }
  const ok = async (cmd: PackageManagerCommand) => ({ pm: cmd.pm, cwd: cmd.cwd, args: cmd.args, exitCode: 0, stderr: '' })

  it('applies the registry entry at its pin and hands the installer that one package', async () => {
    const scan = await project({ 'package.json': JSON.stringify({ name: 'f', dependencies: { openai: '^4.0.0' } }), 'instrumentation.js': '// new NodeSDK({})\n', 'node_modules/.keep': '' })
    process.env.NEAT_EXTEND_LOG = path.join(scan, 'extend-log.ndjson')
    try {
      const ctx = { project: 'f', scanPath: scan }
      const args = await registryExtension(ctx, 'openai')
      expect(args).toEqual({ library: 'openai', instrumentation_package: '@traceloop/node-server-sdk', version: '0.27.0', range: '*', registration_snippet: 'new OpenAIInstrumentation()', manifestDir: '' })
      const calls: PackageManagerCommand[] = []
      await applyExtension(ctx, args, { runInstall: async (cmd) => (calls.push(cmd), ok(cmd)) })
      expect(calls).toHaveLength(1)
      expect(calls[0]!.args).toEqual(expect.arrayContaining(['--ignore-scripts', '--save-exact', '@traceloop/node-server-sdk@0.27.0']))
      expect(JSON.parse(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).dependencies['@traceloop/node-server-sdk']).toBe('0.27.0')
      await expect(registryExtension(ctx, 'left-pad')).rejects.toBeInstanceOf(ExtensionNotInRegistryError)
    } finally {
      delete process.env.NEAT_EXTEND_LOG
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it('refuses an entry with no exact version', async () => {
    const scan = await project({ 'package.json': JSON.stringify({ name: 'f', dependencies: { llamaindex: '^0.5.0' } }) })
    try {
      await expect(registryExtension({ project: 'f', scanPath: scan }, 'llamaindex')).rejects.toThrow(/no checked release/)
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it('installs in the workspace member that declares the library, never at the root', async () => {
    const scan = await project({
      'package.json': JSON.stringify({ name: 'root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      'node_modules/.keep': '',
      'apps/api/package.json': JSON.stringify({ name: 'api', dependencies: { kafkajs: '^2.2.0' } }),
      'apps/api/instrumentation.js': '// new NodeSDK({})\n',
    })
    process.env.NEAT_EXTEND_LOG = path.join(scan, 'extend-log.ndjson')
    try {
      const ctx = { project: 'f', scanPath: scan, services: [{ name: 'api', dir: 'apps/api' }] }
      const args = await registryExtension(ctx, 'kafkajs')
      expect(args.manifestDir).toBe('apps/api')
      const calls: PackageManagerCommand[] = []
      const r = await applyExtension(ctx, args, { runInstall: async (cmd) => (calls.push(cmd), ok(cmd)) })
      expect(calls[0]!.pm).toBe('pnpm')
      expect(calls[0]!.cwd).toBe(path.join(scan, 'apps/api'))
      expect(calls[0]!.args).not.toContain('-w')
      expect(r.filesTouched).toEqual(['apps/api/package.json', 'apps/api/instrumentation.js'])
      expect(JSON.parse(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).dependencies).toBeUndefined()
    } finally {
      delete process.env.NEAT_EXTEND_LOG
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it('puts every file back and fails when the install fails', async () => {
    const pkg = JSON.stringify({ name: 'f', dependencies: { openai: '^4.0.0' } })
    const hook = '// new NodeSDK({})\n'
    const lock = '{"lockfileVersion":3}\n'
    const scan = await project({ 'package.json': pkg, 'instrumentation.js': hook, 'package-lock.json': lock, 'node_modules/.keep': '' })
    try {
      const ctx = { project: 'f', scanPath: scan }
      const args = await registryExtension(ctx, 'openai')
      const failing = async (cmd: PackageManagerCommand) => {
        await fs.writeFile(path.join(scan, 'package-lock.json'), 'half written')
        return { pm: cmd.pm, cwd: cmd.cwd, args: cmd.args, exitCode: 1, stderr: 'npm error code E404' }
      }
      await expect(applyExtension(ctx, args, { runInstall: failing })).rejects.toBeInstanceOf(ExtensionInstallError)
      expect(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).toBe(pkg)
      expect(await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')).toBe(hook)
      expect(await fs.readFile(path.join(scan, 'package-lock.json'), 'utf8')).toBe(lock)
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it('refuses a project whose packages are not installed yet, and changes nothing', async () => {
    const pkg = JSON.stringify({ name: 'f', dependencies: { openai: '^4.0.0' } })
    const scan = await project({ 'package.json': pkg, 'instrumentation.js': '// new NodeSDK({})\n' })
    try {
      const ctx = { project: 'f', scanPath: scan }
      const args = await registryExtension(ctx, 'openai')
      const calls: PackageManagerCommand[] = []
      await expect(applyExtension(ctx, args, { runInstall: async (cmd) => (calls.push(cmd), ok(cmd)) })).rejects.toBeInstanceOf(ExtensionPreconditionError)
      expect(calls).toHaveLength(0)
      expect(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).toBe(pkg)
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })
})

describe('an extension against what the project already has', () => {
  async function project(files: Record<string, string>): Promise<string> {
    const scan = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ext2-')))
    for (const [rel, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(scan, rel)), { recursive: true })
      await fs.writeFile(path.join(scan, rel), content)
    }
    return scan
  }
  const ok = async (cmd: PackageManagerCommand) => ({ pm: cmd.pm, cwd: cmd.cwd, args: cmd.args, exitCode: 0, stderr: '' })
  beforeEach(() => {
    process.env.NEAT_EXTEND_LOG = path.join(os.tmpdir(), `neat-extend-log-${process.pid}.ndjson`)
  })
  afterEach(() => {
    delete process.env.NEAT_EXTEND_LOG
  })

  it('judges a declared package by the version installed, not the range it declares', async () => {
    const pkg = JSON.stringify({ name: 'f', dependencies: { '@prisma/client': '^6.2.0', '@prisma/instrumentation': '^6.0.0' } })
    const scan = await project({
      'package.json': pkg,
      'instrumentation.js': '// new NodeSDK({})\n',
      'node_modules/@prisma/instrumentation/package.json': JSON.stringify({ name: '@prisma/instrumentation', version: '6.20.1' }),
    })
    try {
      const ctx = { project: 'f', scanPath: scan }
      const calls: PackageManagerCommand[] = []
      await applyExtension(ctx, await registryExtension(ctx, '@prisma/client'), { runInstall: async (cmd) => (calls.push(cmd), ok(cmd)) })
      expect(calls).toHaveLength(0)
      expect(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).toBe(pkg)
      expect(await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')).toContain('new PrismaInstrumentation()')
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it('tells a project on a newer major apart from one that is behind', async () => {
    const newer = await project({
      'package.json': JSON.stringify({ name: 'f', dependencies: { '@prisma/client': '^6.2.0', '@prisma/instrumentation': '^7.0.0' } }),
      'instrumentation.js': '// new NodeSDK({})\n',
      'node_modules/@prisma/instrumentation/package.json': JSON.stringify({ version: '7.1.0' }),
    })
    const behind = await project({
      'package.json': JSON.stringify({ name: 'f', dependencies: { '@prisma/client': '^6.2.0', '@prisma/instrumentation': '^6.0.0' } }),
      'instrumentation.js': '// new NodeSDK({})\n',
      'node_modules/@prisma/instrumentation/package.json': JSON.stringify({ version: '6.3.0' }),
    })
    try {
      const run = (scan: string) => registryExtension({ project: 'f', scanPath: scan }, '@prisma/client').then((a) => applyExtension({ project: 'f', scanPath: scan }, a, { runInstall: ok }))
      await expect(run(newer)).rejects.toThrow(/7\.1\.0, newer than the \^6\.0\.0/)
      await expect(run(behind)).rejects.toThrow(/6\.3\.0, older than the 6\.19\.3 NEAT installs/)
    } finally {
      await fs.rm(newer, { recursive: true, force: true })
      await fs.rm(behind, { recursive: true, force: true })
    }
  })

  it('stops an install that never ends, and everything it started, and puts the files back', async () => {
    const pkg = JSON.stringify({ name: 'f', dependencies: { openai: '^4.0.0' } })
    const hook = '// new NodeSDK({})\n'
    const scan = await project({ 'package.json': pkg, 'instrumentation.js': hook, 'node_modules/.keep': '' })
    const bin = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-fakepm-'))
    const pidFile = path.join(bin, 'grandchild.pid')
    // A package manager that starts a child of its own and never ends.
    await fs.writeFile(path.join(bin, 'npm'), `#!/bin/sh\nsleep 600 &\necho $! > ${JSON.stringify(pidFile)}\nwhile true; do sleep 1; done\n`, { mode: 0o755 })
    const prevPath = process.env.PATH
    process.env.PATH = `${bin}:${prevPath}`
    process.env.NEAT_EXTEND_INSTALL_TIMEOUT_MS = '1500'
    try {
      const ctx = { project: 'f', scanPath: scan }
      const started = Date.now()
      await expect(applyExtension(ctx, await registryExtension(ctx, 'openai'))).rejects.toBeInstanceOf(ExtensionInstallTimeoutError)
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).toBe(pkg)
      expect(await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')).toBe(hook)
      const grandchild = Number((await fs.readFile(pidFile, 'utf8')).trim())
      await new Promise((r) => setTimeout(r, 300))
      expect(() => process.kill(grandchild, 0)).toThrow()
      // The project's queue is free again.
      const dry = await dryRunExtension(ctx, await registryExtension(ctx, 'openai'))
      expect(dry.library).toBe('openai')
    } finally {
      process.env.PATH = prevPath
      delete process.env.NEAT_EXTEND_INSTALL_TIMEOUT_MS
      await fs.rm(scan, { recursive: true, force: true })
      await fs.rm(bin, { recursive: true, force: true })
    }
  }, 20_000)

  it('leaves a declared package at or above the pin alone, installs nothing and only registers', async () => {
    const pkg = JSON.stringify({ name: 'f', dependencies: { '@prisma/client': '^6.2.0', '@prisma/instrumentation': '^6.20.1' } })
    const scan = await project({ 'package.json': pkg, 'instrumentation.js': '// new NodeSDK({})\n', 'node_modules/.keep': '' })
    try {
      const ctx = { project: 'f', scanPath: scan }
      const calls: PackageManagerCommand[] = []
      const r = await applyExtension(ctx, await registryExtension(ctx, '@prisma/client'), { runInstall: async (cmd) => (calls.push(cmd), ok(cmd)) })
      expect(calls).toHaveLength(0)
      expect(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).toBe(pkg)
      expect(await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')).toContain('new PrismaInstrumentation()')
      expect(r.depsAdded).toEqual([])
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it('never moves a declared package backwards: one below the pin is refused, and nothing changes', async () => {
    const pkg = JSON.stringify({ name: 'f', dependencies: { '@prisma/client': '^6.2.0', '@prisma/instrumentation': '6.1.0' } })
    const scan = await project({ 'package.json': pkg, 'instrumentation.js': '// new NodeSDK({})\n', 'node_modules/.keep': '' })
    try {
      const ctx = { project: 'f', scanPath: scan }
      const calls: PackageManagerCommand[] = []
      await expect(applyExtension(ctx, await registryExtension(ctx, '@prisma/client'), { runInstall: async (cmd) => (calls.push(cmd), ok(cmd)) })).rejects.toBeInstanceOf(ExtensionPreconditionError)
      expect(calls).toHaveLength(0)
      expect(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).toBe(pkg)
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it("never installs NEAT's own SDK: a library it covers is already covered", async () => {
    const scan = await project({ 'package.json': JSON.stringify({ name: 'f', dependencies: { postgres: '^3.4.0', '@neat.is/otel-node': '^0.14.2' } }) })
    try {
      await expect(registryExtension({ project: 'f', scanPath: scan }, 'postgres')).rejects.toBeInstanceOf(ExtensionAlreadyCoveredError)
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it('says why an entry with no exact version is not installed', async () => {
    const scan = await project({ 'package.json': JSON.stringify({ name: 'f', dependencies: { llamaindex: '^0.5.0' } }) })
    try {
      await expect(registryExtension({ project: 'f', scanPath: scan }, 'llamaindex')).rejects.toThrow(/NEAT doesn't install .* no checked release/)
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it('tells the person to reinstall when an install fails', async () => {
    const scan = await project({ 'package.json': JSON.stringify({ name: 'f', dependencies: { openai: '^4.0.0' } }), 'instrumentation.js': '// new NodeSDK({})\n', 'node_modules/.keep': '' })
    try {
      const ctx = { project: 'f', scanPath: scan }
      const fail = async (cmd: PackageManagerCommand) => ({ pm: cmd.pm, cwd: cmd.cwd, args: cmd.args, exitCode: 1, stderr: 'E404' })
      await expect(applyExtension(ctx, await registryExtension(ctx, 'openai'), { runInstall: fail })).rejects.toThrow(/run `npm install`/)
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })

  it('runs two applies in one project one after the other, and keeps both', async () => {
    const scan = await project({
      'package.json': JSON.stringify({ name: 'f', dependencies: { openai: '^4.0.0', kafkajs: '^2.2.0' } }),
      'instrumentation.js': '// new NodeSDK({})\n',
      'node_modules/.keep': '',
    })
    try {
      const ctx = { project: 'f', scanPath: scan }
      let running = 0
      let most = 0
      const slow = async (cmd: PackageManagerCommand) => {
        running++
        most = Math.max(most, running)
        await new Promise((r) => setTimeout(r, 100))
        running--
        return ok(cmd)
      }
      const [a, b] = await Promise.all([
        registryExtension(ctx, 'openai').then((args) => applyExtension(ctx, args, { runInstall: slow })),
        registryExtension(ctx, 'kafkajs').then((args) => applyExtension(ctx, args, { runInstall: slow })),
      ])
      expect(most).toBe(1)
      expect(a.alreadyApplied || b.alreadyApplied).toBe(false)
      const deps = JSON.parse(await fs.readFile(path.join(scan, 'package.json'), 'utf8')).dependencies
      expect(deps['@traceloop/node-server-sdk']).toBe('0.27.0')
      expect(deps['opentelemetry-instrumentation-kafkajs']).toBe('0.41.0')
      const hook = await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')
      expect(hook).toContain('new OpenAIInstrumentation()')
      expect(hook).toContain('new KafkaJsInstrumentation()')
    } finally {
      await fs.rm(scan, { recursive: true, force: true })
    }
  })


})

describe('rolling back an extension', () => {
  // Written the way npm writes it, as apply and rollback both do.
  const pkg = JSON.stringify({ name: 'f', dependencies: { openai: '^4.0.0', kafkajs: '^2.2.0' } }, null, 2) + '\n'
  const hook = '// new NodeSDK({})\n'
  let scan = ''
  let log = ''
  beforeEach(async () => {
    scan = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-rollback-')))
    await fs.writeFile(path.join(scan, 'package.json'), pkg)
    await fs.writeFile(path.join(scan, 'instrumentation.js'), hook)
    await fs.mkdir(path.join(scan, 'node_modules'))
    log = path.join(scan, 'extend-log.ndjson')
    process.env.NEAT_EXTEND_LOG = log
  })
  afterEach(async () => {
    delete process.env.NEAT_EXTEND_LOG
    delete process.env.NEAT_EXTEND_INSTALL_TIMEOUT_MS
    await fs.rm(scan, { recursive: true, force: true })
  })
  const ctx = () => ({ project: 'f', scanPath: scan })
  const files = async () => [await fs.readFile(path.join(scan, 'package.json'), 'utf8'), await fs.readFile(path.join(scan, 'instrumentation.js'), 'utf8')]
  const ok = async (cmd: PackageManagerCommand) => ({ pm: cmd.pm, cwd: cmd.cwd, args: cmd.args, exitCode: 0, stderr: '' })
  const failing = async (cmd: PackageManagerCommand) => ({ pm: cmd.pm, cwd: cmd.cwd, args: cmd.args, exitCode: 1, stderr: 'E404' })

  it('after a refused apply, finds nothing to undo and changes nothing', async () => {
    resetGraph()
    const app = await buildApi({ graph: getGraph(), scanPath: scan, localToken: TOKEN })
    await app.listen({ port: 0, host: '127.0.0.1' })
    try {
      const port = (app.server.address() as { port: number }).port
      const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
      const refused = await send(port, { method: 'POST', path: '/extend/apply', headers, body: JSON.stringify({ library: 'left-pad' }) })
      expect(refused.status).toBe(422)
      const swapped = await send(port, { method: 'POST', path: '/extend/apply', headers, body: JSON.stringify({ library: 'openai', instrumentation_package: 'x'.repeat(5000) }) })
      expect(swapped.status).toBe(422)
      const rows = (await fs.readFile(log, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
      expect(rows.every((r) => r.outcome === 'refused')).toBe(true)
      expect(rows.every((r) => r.instrumentation_package.length <= 200)).toBe(true)
      for (const library of ['left-pad', 'openai']) {
        const back = await send(port, { method: 'POST', path: '/extend/rollback', headers, body: JSON.stringify({ library }) })
        expect(JSON.parse(back.body)).toMatchObject({ undone: false })
      }
      expect(await files()).toEqual([pkg, hook])
    } finally {
      await app.close()
    }
  })

  it('after a failed install, finds nothing to undo', async () => {
    await expect(applyExtension(ctx(), await registryExtension(ctx(), 'openai'), { runInstall: failing })).rejects.toBeInstanceOf(ExtensionInstallError)
    expect(await rollbackExtension(ctx(), { library: 'openai' })).toMatchObject({ undone: false })
    expect(await files()).toEqual([pkg, hook])
  })

  it('after an install past its deadline, finds nothing to undo', async () => {
    process.env.NEAT_EXTEND_INSTALL_TIMEOUT_MS = '200'
    const stuck = async (cmd: PackageManagerCommand) => ({ pm: cmd.pm, cwd: cmd.cwd, args: cmd.args, exitCode: 124, stderr: '', timedOut: true })
    await expect(applyExtension(ctx(), await registryExtension(ctx(), 'openai'), { runInstall: stuck })).rejects.toBeInstanceOf(ExtensionInstallTimeoutError)
    expect(await rollbackExtension(ctx(), { library: 'openai' })).toMatchObject({ undone: false })
    expect(await files()).toEqual([pkg, hook])
  })

  it('undoes the last apply that went through, past a newer refused one', async () => {
    await applyExtension(ctx(), await registryExtension(ctx(), 'openai'), { runInstall: ok })
    // A newer attempt for the same library that was refused.
    await logFailedExtension(ctx(), { library: 'openai' }, 'refused', 'refused for the test')
    const back = await rollbackExtension(ctx(), { library: 'openai' })
    expect(back).toMatchObject({ undone: true })
    expect(await files()).toEqual([pkg, hook])
  })

  it('leaves a package the project declared itself when the apply only added the registration', async () => {
    const declared = JSON.stringify({ name: 'f', dependencies: { '@prisma/client': '^6.2.0', '@prisma/instrumentation': '^6.20.1' } })
    await fs.writeFile(path.join(scan, 'package.json'), declared)
    await fs.mkdir(path.join(scan, 'node_modules', '@prisma', 'instrumentation'), { recursive: true })
    await fs.writeFile(path.join(scan, 'node_modules', '@prisma', 'instrumentation', 'package.json'), '{"version":"6.20.1"}')
    await applyExtension(ctx(), await registryExtension(ctx(), '@prisma/client'), { runInstall: ok })
    expect(await rollbackExtension(ctx(), { library: '@prisma/client' })).toMatchObject({ undone: true })
    expect(await files()).toEqual([declared, hook])
  })
})

describe('the local token where the filesystem has no hard links', () => {
  it('creates the file exclusively instead, and a daemon that can make neither refuses changes', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-nolink-'))
    const spy = vi.spyOn(nodeFs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    })
    try {
      const t = ensureLocalToken({ NEAT_HOME: home })
      expect(readFileSync(path.join(home, 'local-token'), 'utf8').trim()).toBe(t)
      if (process.platform !== 'win32') expect(statSync(path.join(home, 'local-token')).mode & 0o777).toBe(0o600)
      expect(ensureLocalToken({ NEAT_HOME: home })).toBe(t)
    } finally {
      spy.mockRestore()
      await fs.rm(home, { recursive: true, force: true })
    }
    resetGraph()
    const app = await buildApi({ graph: getGraph(), localToken: { unavailable: 'could not create the token file' } })
    await app.listen({ port: 0, host: '127.0.0.1' })
    try {
      const port = (app.server.address() as { port: number }).port
      const change = await send(port, { method: 'POST', path: '/extend/dry-run', headers: { 'content-type': 'application/json' }, body: '{"library":"openai"}' })
      expect(change.status).toBe(503)
      expect(JSON.parse(change.body).reason).toContain('could not create')
      expect((await send(port, { path: '/graph' })).status).toBe(200)
    } finally {
      await app.close()
    }
  })
})

describe('two daemons starting at once', () => {
  it('settle on one token, the one on disk, with no half-written file ever read', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-race-'))
    const go = path.join(home, 'go')
    const mod = path.resolve(__dirname, '../src/local-token.ts')
    const script = `import { existsSync } from 'node:fs'; import { ensureLocalToken } from ${JSON.stringify(mod)};
      while (!existsSync(${JSON.stringify(go)})) {}
      process.stdout.write(ensureLocalToken({ NEAT_HOME: ${JSON.stringify(home)} }))`
    const tsx = path.resolve(__dirname, '../../../node_modules/.bin/tsx')
    const { spawn } = await import('node:child_process')
    try {
      const runs = Array.from({ length: 8 }, () =>
        new Promise<string>((resolve, reject) => {
          const child = spawn(tsx, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
          let out = ''
          let err = ''
          child.stdout.on('data', (d: Buffer) => (out += d.toString()))
          child.stderr.on('data', (d: Buffer) => (err += d.toString()))
          child.on('exit', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err))))
        }),
      )
      await new Promise((r) => setTimeout(r, 1500))
      writeFileSync(go, '')
      const tokens = await Promise.all(runs)
      const onDisk = readFileSync(path.join(home, 'local-token'), 'utf8').trim()
      expect(new Set(tokens)).toEqual(new Set([onDisk]))
      expect(onDisk).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect((await fs.readdir(home)).filter((f) => f.endsWith('.tmp'))).toEqual([])
    } finally {
      await fs.rm(home, { recursive: true, force: true })
    }
  }, 30_000)
})
