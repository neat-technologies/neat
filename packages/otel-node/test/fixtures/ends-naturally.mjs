// A plain ESM app that makes one outbound call and then lets the event loop
// drain, so the preload's exit flush exports what it recorded.
import http from 'node:http'

const server = http.createServer((req, res) => res.end('ok'))
server.listen(0, () => {
  const port = server.address().port
  http.get(`http://127.0.0.1:${port}/hello`, (res) => {
    res.resume()
    res.on('end', () => server.close())
  })
})
