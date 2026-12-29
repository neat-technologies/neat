import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { BODY_CAP, DRIVER_SCRIPT, parseDriverAnswers } from '../src/sandbox/app.js'
import { spawnExec } from '../src/sandbox/docker.js'

// The request driver's output (app.ts). The script runs here under the test's own Node against a
// local server, the same way it runs in the driver container, so no Docker is needed.

const run = promisify(execFile)

describe('parseDriverAnswers', () => {
  it('reads the current form, the older bare status, and no answer', () => {
    expect(parseDriverAnswers('[{"status":200,"type":"text/html"},{"status":302,"type":null,"contains":true},404,null]\n', 4)).toEqual([
      { status: 200, contains: null, contentType: 'text/html' },
      { status: 302, contains: true, contentType: null },
      { status: 404, contains: null, contentType: null },
      { status: null, contains: null, contentType: null },
    ])
  })

  it('takes the last line, and refuses a wrong length or unreadable output', () => {
    expect(parseDriverAnswers('npm notice\n[{"status":200,"type":"text/html"}]', 1)).toEqual([{ status: 200, contains: null, contentType: 'text/html' }])
    expect(parseDriverAnswers('[200]', 2)).toBeNull()
    expect(parseDriverAnswers('not json', 1)).toBeNull()
  })

  it('drops a media type that is not one', () => {
    expect(parseDriverAnswers('[{"status":200,"type":"text/html <b>"}]', 1)).toEqual([{ status: 200, contains: null, contentType: null }])
  })

  it('keeps a body read back for a json request, or why it could not be, and nothing else', () => {
    expect(
      parseDriverAnswers(
        '[{"status":200,"type":"application/json","body":{"value":null}},{"status":200,"type":"application/json","body":{"error":"too-large"}},{"status":200,"type":"application/json","body":{"error":"other"}},{"status":200,"type":"application/json","body":"raw"}]',
        4,
      ),
    ).toEqual([
      { status: 200, contains: null, contentType: 'application/json', body: { value: null } },
      { status: 200, contains: null, contentType: 'application/json', body: { error: 'too-large' } },
      { status: 200, contains: null, contentType: 'application/json' },
      { status: 200, contains: null, contentType: 'application/json' },
    ])
  })
})

describe('the driver script against a local server', () => {
  let server: http.Server
  let base = ''
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/page') {
        res.writeHead(200, { 'Content-Type': 'Text/HTML; charset=utf-8' })
        res.end('<p>hello shop</p>')
      } else if (req.url === '/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{}')
      } else if (req.url === '/pet') {
        res.writeHead(200, { 'Content-Type': 'application/vnd.pet+json; charset=utf-8' })
        res.end('{"id":7,"name":"rex"}')
      } else if (req.url === '/broken') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"id":')
      } else if (req.url === '/blank') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end()
      } else if (req.url === '/huge') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ pad: 'x'.repeat(BODY_CAP) }))
      } else if (req.url === '/away') {
        res.writeHead(302, { Location: 'http://example.invalid/' })
        res.end()
      } else {
        res.writeHead(500)
        res.end()
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('prints the status, the media type lowercased without parameters, and a contains answer', async () => {
    const requests = [
      { method: 'GET', path: '/page', contains: 'shop' },
      { method: 'GET', path: '/json' },
      { method: 'GET', path: '/away' },
      { method: 'GET', path: '/boom' },
    ]
    const { stdout } = await run(process.execPath, ['-e', DRIVER_SCRIPT, base, JSON.stringify(requests)], { timeout: 20_000 })
    expect(parseDriverAnswers(stdout, requests.length)).toEqual([
      { status: 200, contains: true, contentType: 'text/html' },
      { status: 200, contains: null, contentType: 'application/json' },
      { status: 302, contains: null, contentType: null, location: 'http://example.invalid/' },
      { status: 500, contains: null, contentType: null },
    ])
  })

  it('reads a JSON body back for a json request, up to the cap, and never for a non-JSON answer or a request without it', async () => {
    const requests = [
      { method: 'GET', path: '/pet', json: true },
      { method: 'GET', path: '/broken', json: true },
      { method: 'GET', path: '/blank', json: true },
      { method: 'GET', path: '/huge', json: true },
      { method: 'GET', path: '/page', json: true },
      { method: 'GET', path: '/pet' },
    ]
    const { stdout } = await run(process.execPath, ['-e', DRIVER_SCRIPT, base, JSON.stringify(requests)], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 })
    expect(parseDriverAnswers(stdout, requests.length)).toEqual([
      { status: 200, contains: null, contentType: 'application/vnd.pet+json', body: { value: { id: 7, name: 'rex' } } },
      { status: 200, contains: null, contentType: 'application/json', body: { error: 'not-json' } },
      { status: 200, contains: null, contentType: 'application/json', body: { error: 'empty' } },
      { status: 200, contains: null, contentType: 'application/json', body: { error: 'too-large' } },
      { status: 200, contains: null, contentType: 'text/html' },
      { status: 200, contains: null, contentType: 'application/vnd.pet+json' },
    ])
  })
})

describe('how much output a process may leave', () => {
  const print = ['-e', "process.stdout.write('x'.repeat(100 * 1024))"]
  it('keeps 64 KB by default, and more when the caller raises the cap', async () => {
    expect((await spawnExec(process.execPath, print, { timeoutMs: 20_000 })).stdout.length).toBe(64 * 1024)
    expect((await spawnExec(process.execPath, print, { timeoutMs: 20_000, outputCap: 1024 * 1024 })).stdout.length).toBe(100 * 1024)
  })
})
