// Makes one http.get and one built-in fetch, each carrying a query string, to
// its own server, so the client and server spans both see the query (#1965).
const http = require('node:http')

const server = http.createServer((req, res) => res.end('ok'))
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port
  await new Promise((resolve, reject) => {
    http
      .get(
        `http://127.0.0.1:${port}/rest/v1/users?email=eq.someone@example.com`,
        { headers: { 'user-agent': 'private-agent/1.0', 'x-forwarded-for': '203.0.113.7' } },
        (res) => {
          res.resume()
          res.on('end', resolve)
        },
      )
      .on('error', reject)
  })
  const r = await fetch(`http://127.0.0.1:${port}/search?q=private-term#frag`)
  await r.text()
  // No process.exit: the loop drains and the preload's beforeExit flush
  // exports every span, however slow the machine.
  server.close()
})
