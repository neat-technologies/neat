const http = require('node:http')
const { createClerkClient } = require('@clerk/backend')
const { listOrders } = require('./lib/db')
const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY })
http.createServer(async (req, res) => {
  try { await clerk.users.getUser('user_none') } catch (e) { console.log('auth', e.status) }
  try { res.end(String((await listOrders()).rows.length)) } catch (e) { console.log('db', e.message); res.end('x') }
}).listen(process.env.PORT)
