const { Client } = require('pg')

async function rates() {
  const res = await fetch(process.env.RATES_URL)
  return res.status
}

async function listOrders() {
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  const { rows } = await client.query('SELECT id FROM orders')
  await client.end()
  return rows
}

module.exports = { rates, listOrders }
