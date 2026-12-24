const http = require('node:http')
const server = http.createServer((req, res) => {
  console.log('REQ ' + req.url)
  res.end('pong')
})
server.listen(0, '127.0.0.1', () => {
  console.log('APP LISTENING ' + server.address().port)
  // Which copy claimed the SDK start and which registered the loader hook
  // (copies.cjs), so a test can say which copy exported.
  const m = globalThis[Symbol.for('neat.otel.registered')]
  console.log('SDK BY ' + (m && m.version) + ' ' + (m && m.path))
  console.log('HOOK BY ' + (m && m.hook ? m.hook.version + ' ' + m.hook.path : 'none'))
})
process.on('SIGTERM', () => server.close())
