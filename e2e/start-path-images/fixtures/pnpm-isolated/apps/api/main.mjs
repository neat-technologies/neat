import http from 'node:http'
import { greet } from '@mono/util'
http.createServer((_q, s) => s.end('ok')).listen(8080, async () => {
  console.log(greet())
  if (process.env.PING_URL) await fetch(process.env.PING_URL).catch((e) => console.log('ping failed', e.message))
})
