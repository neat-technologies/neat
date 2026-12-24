import http from 'node:http'

http.createServer((_q, s) => s.end('ok')).listen(8080, async () => {
  console.log('started')
  if (process.env.PING_URL) await fetch(process.env.PING_URL).catch((e) => console.log('ping failed', e.message))
})
