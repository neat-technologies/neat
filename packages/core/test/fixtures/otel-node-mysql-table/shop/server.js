const http = require('node:http')
const { listOrders, addOrder, countRefunds } = require('./lib/db')
http.createServer(async (req, res) => {
  try {
    const [rows] = await listOrders()
    await addOrder(5)
    await countRefunds()
    res.end(String(rows.length))
  } catch (e) { console.log('db', e.message); res.end('x') }
}).listen(process.env.PORT)
