import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createStub, type StubCase } from './stub-server.js'
import type { StubPlan } from './stub-plan.js'

// The stub container's entry (sandbox-qa.md section 8). tsup builds it into one self-contained
// CJS file, dist/stub-entry.cjs, which the stub image runs as `node /stub/stub-entry.cjs serve`.
// It serves every external host of the run on 80 and 443 under network aliases, with the run's
// CA. The control port listens on 127.0.0.1 only: core reaches it with `docker exec ... ctl`, so
// nothing on the run's network can start a case or read the log.

export const CONTROL_PORT = 8099
/** A control request's body: a case is at most 10 faults and 20 effects (QaCaseSchema), far under this. */
export const CONTROL_BODY_LIMIT = 256 * 1024

/** The control server: start a case, read the log, reset for a fresh attempt. */
export function controlServer(stub: ReturnType<typeof createStub>): http.Server {
  return http.createServer((req, res) => {
    let body = ''
    let over = false
    req.on('data', (c) => {
      // Read to the end either way, so the client isn't left writing; keep nothing past the cap.
      if (over) return
      body += c
      if (body.length > CONTROL_BODY_LIMIT) {
        over = true
        body = ''
      }
    })
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (over) {
        res.statusCode = 413
        return res.end('{"ok":false}')
      }
      try {
        if (req.method === 'POST' && req.url === '/case') {
          stub.activateCase(JSON.parse(body || '{}') as StubCase)
          return res.end('{"ok":true}')
        }
        if (req.method === 'POST' && req.url === '/reset') {
          stub.reset()
          return res.end('{"ok":true}')
        }
        if (req.method === 'GET' && req.url === '/log') return res.end(JSON.stringify({ rows: stub.log(), truncated: stub.truncated() }))
      } catch {
        res.statusCode = 400
        return res.end('{"ok":false}')
      }
      res.statusCode = 404
      res.end('{"ok":false}')
    })
  })
}

/** `ctl <case|reset|log> [json]`: one call to the local control port; prints its answer. */
async function ctl(action: string, payload: string | undefined): Promise<number> {
  const path = action === 'log' ? '/log' : action === 'case' ? '/case' : action === 'reset' ? '/reset' : null
  if (!path) return 2
  const r = await fetch(`http://127.0.0.1:${CONTROL_PORT}${path}`, { method: action === 'log' ? 'GET' : 'POST', ...(action === 'case' ? { body: payload ?? '{}' } : {}) })
  process.stdout.write((await r.text()) + '\n')
  return r.ok ? 0 : 1
}

function serve(): void {
  const plan = JSON.parse(readFileSync('/stub/plan.json', 'utf8')) as StubPlan
  const stub = createStub({ plan })
  http.createServer(stub.handler).listen(80)
  https.createServer({ cert: readFileSync('/stub/certs/stub.pem'), key: readFileSync('/stub/certs/stub.key') }, stub.handler).listen(443)
  controlServer(stub).listen(CONTROL_PORT, '127.0.0.1', () => process.stdout.write('stub ready\n'))
}

// Run only as the built CJS file, never when imported (tests import the control server).
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  const [mode, action, payload] = process.argv.slice(2)
  if (mode === 'serve') serve()
  else if (mode === 'ctl') ctl(action ?? '', payload).then((code) => process.exit(code), () => process.exit(1))
  else process.exit(2)
}
