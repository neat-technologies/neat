const express = require('express')

// FAIL names the routes that fail, so one checkout gives every side of a comparison.
const fails = (process.env.FAIL ?? '').split(',')
const app = express()

app.get('/old', (_req, res) => {
  if (fails.includes('old')) return res.status(500).json({ error: 'old' })
  res.json({ ok: true })
})

app.get('/orders/:id', (req, res) => {
  if (fails.includes('orders')) return res.status(500).json({ error: `no order ${req.params.id}` })
  res.json({ id: req.params.id })
})

app.listen(process.env.PORT)
