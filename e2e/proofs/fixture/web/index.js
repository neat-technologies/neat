const express = require('express')
const axios = require('axios')

const app = express()
const billing = process.env.BILLING_URL ?? 'http://billing:3001'

app.post('/checkout', async (_req, res) => {
  const r = await axios.post(`${billing}/charge`, { amount: 100 })
  res.json(r.data)
})

app.listen(3000)
