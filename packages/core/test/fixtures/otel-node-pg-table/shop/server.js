const http = require('node:http')
const { listOrders } = require('./lib/db')
http.createServer(async (req, res) => {
  try { res.end(String((await listOrders()).rows.length)) } catch (e) { console.log('db', e.message); res.end('x') }
}).listen(process.env.PORT)
