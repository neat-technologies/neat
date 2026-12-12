const express = require('express')
const { Pool } = require('pg')
const app = express()
const pool = new Pool({ host: 'localhost', port: 5433, user: 'shop', password: 'shop', database: 'shop', connectionTimeoutMillis: 2000 })
app.get('/query', async (_req, res) => {
  try {
    const r = await pool.query('SELECT now() AS t')
    res.json({ rows: r.rows })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})
app.listen(Number(process.env.PORT || 3102), () => console.log('service-b up'))
