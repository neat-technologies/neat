const express = require('express')
const axios = require('axios')
const app = express()
const B = process.env.SERVICE_B_URL || 'http://localhost:3102'
app.get('/data', async (_req, res) => {
  try {
    const r = await axios.get(`${B}/query`)
    res.json({ ok: true, rows: r.data.rows })
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message })
  }
})
app.listen(Number(process.env.PORT || 3101), () => console.log('service-a up'))
