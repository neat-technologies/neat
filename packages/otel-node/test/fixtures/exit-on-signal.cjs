'use strict'
// An app that owns its SIGTERM, as `next start` does: its handler is in place before NEAT loads (Next's instrumentation
// hook runs after start-server.js registers it), closes the server, then calls process.exit itself (neat#2676).
const path = require('node:path')

let server
process.on('SIGTERM', () => {
  server.close(() => process.exit(Number(process.env.FIXTURE_EXIT_CODE || 0)))
})

require(path.join(__dirname, '..', '..', 'register.cjs'))
// Loaded after NEAT, as the app's own modules are, so its calls are traced.
const http = require('node:http')

server = http.createServer((_req, res) => res.end('ok'))
server.listen(0, '127.0.0.1', () => {
  http.get(process.env.FIXTURE_TARGET, (res) => {
    res.resume()
    res.on('end', () => process.stdout.write('ready\n'))
  })
})
