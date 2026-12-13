// Twenty root requests: enough for a 0 / 1 sampling ratio to be unambiguous.
const http = require('node:http')

const server = http.createServer((req, res) => res.end('ok'))
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/n/${i}`, (res) => {
          res.resume()
          res.on('end', resolve)
        })
        .on('error', reject)
    })
  }
  // No process.exit: the loop drains and the preload's beforeExit flush
  // exports every span, however slow the machine.
  server.close()
})
