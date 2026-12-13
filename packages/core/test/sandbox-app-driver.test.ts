import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { DRIVER_SCRIPT, parseDriverAnswers } from '../src/sandbox/app.js'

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
})
