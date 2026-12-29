// Drives each bundled instrumentation this package can run without a live
// service, putting a canary in every query string and every bound parameter:
// http server and client, built-in fetch (undici), express, fastify, pg,
// postgres.js and ioredis. The databases are closed ports, so each query is
// sent, rejected, and its span still ends. The test asserts the canary never
// reaches an exported OTLP body (#2372).
const http = require('node:http')
const net = require('node:net')

const CANARY = process.env.NEAT_CANARY

// A port nothing listens on: bind one, read it, close it.
function closedPort() {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

function get(url) {
  return new Promise((resolve) => {
    http
      .get(url, (res) => {
        res.resume()
        res.on('end', resolve)
      })
      .on('error', resolve)
  })
}

async function databases(value) {
  const dbPort = await closedPort()
  const pg = require('pg')
  const client = new pg.Client({ host: '127.0.0.1', port: dbPort, user: 'u', database: 'd' })
  client.on('error', () => {})
  client.connect().catch(() => {})
  await client.query('select * from orders where token = $1', [value]).catch(() => {})

  const postgres = require('postgres')
  const sql = postgres({ host: '127.0.0.1', port: dbPort, connect_timeout: 1, max: 1 })
  await sql`select * from orders where token = ${value}`.catch(() => {})
  await sql.end({ timeout: 0 }).catch(() => {})

  const Redis = require('ioredis')
  const redis = new Redis({ host: '127.0.0.1', port: dbPort, maxRetriesPerRequest: 0, retryStrategy: () => null })
  redis.on('error', () => {})
  await redis.set('session', value).catch(() => {})
  redis.disconnect()
}

async function main() {
  const express = require('express')
  const app = express()
  // The database calls run inside the request, as an app's do: some
  // instrumentations (ioredis) record only under a parent span.
  app.get('/express/:id', async (req, res) => {
    await databases(req.query.token)
    res.json({ ok: true })
  })
  const ex = http.createServer(app)
  await new Promise((r) => ex.listen(0, '127.0.0.1', r))

  const fastify = require('fastify')()
  fastify.get('/fastify/:id', async () => ({ ok: true }))
  await fastify.listen({ port: 0, host: '127.0.0.1' })
  const fport = fastify.server.address().port

  const eport = ex.address().port
  await get(`http://127.0.0.1:${eport}/express/1?token=${CANARY}#${CANARY}`)
  await (await fetch(`http://127.0.0.1:${fport}/fastify/2?token=${CANARY}`)).text()

  await fastify.close()
  ex.close()
}

main()
