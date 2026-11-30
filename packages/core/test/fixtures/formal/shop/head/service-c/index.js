const express = require('express')
const axios = require('axios')

const app = express()
const port = Number(process.env.PORT ?? 3002)
const serviceB = process.env.SERVICE_B_URL ?? 'http://service-b:3001'

app.get('/report', async (_req, res) => {
  const r = await axios.get(`${serviceB}/query`, { timeout: 5000 })
  res.json({ rows: r.data })
})

app.listen(port)
