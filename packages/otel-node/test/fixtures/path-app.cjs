// A koa app (koa 2, which the koa instrumentation templates) with a capability
// link in its route, called once with a real token in the path. A second
// request hits a path no router templates, so the two cases sit side by side
// (#1978).
const Koa = require('koa')
const Router = require('@koa/router')
const http = require('node:http')
const app = new Koa()
const router = new Router()
router.get('/v1/claims/:token', async (ctx) => { ctx.body = 'ok' })
app.use(router.routes())
const get = (url) => new Promise((resolve, reject) => {
  http.get(url, (r) => { r.resume(); r.on('end', resolve) }).on('error', reject)
})
const srv = app.listen(0, '127.0.0.1', async () => {
  const base = 'http://127.0.0.1:' + srv.address().port
  await get(base + '/v1/claims/secret-capability-token')
  await get(base + '/storage/v1/object/sign/documents/passport-jane.pdf')
  srv.close()
})
