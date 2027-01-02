const http = require('node:http')
const { rates, listOrders } = require('./lib/work')
http.createServer(async (req, res) => {
  const status = await rates()
  res.end(`${status} ${(await listOrders()).length}`)
}).listen(process.env.PORT)
