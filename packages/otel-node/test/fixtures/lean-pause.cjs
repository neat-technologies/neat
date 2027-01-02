'use strict'
// The Next.js entry's lean start on a platform that pauses (neat#2687 with #2667): a stand-in for Vercel's request
// context, then one request. The batch timer is a minute, so a span that arrives in time came from the pause flush.
const path = require('node:path')
process.env.NEXT_RUNTIME = 'nodejs'
let asked = 0
let released = 0
globalThis[Symbol.for('@vercel/request-context')] = {
  get: () => ({
    waitUntil: (p) => {
      asked++
      p.then(() => released++)
    },
  }),
}
require(path.join(__dirname, '..', '..', 'next.cjs')).registerNeat({ serviceName: 'lean-pause' })
const http = require('node:http')
const server = http.createServer((_req, res) => res.end('ok'))
server.listen(0, '127.0.0.1', () => {
  http.get(`http://127.0.0.1:${server.address().port}/page`, (res) => {
    res.resume()
    res.on('end', () =>
      setTimeout(() => {
        const loaded = Object.keys(require.cache)
        process.stdout.write(JSON.stringify({ asked, released, lean: loaded.some((f) => f.endsWith('/dist/lean.cjs')) }) + '\n')
        server.close()
        process.exit(0)
      }, 2500),
    )
  })
})
