const express = require('express')

const app = express()

app.get('/orders', (req, res) => {
  res.json([])
})

app.get('/internal/health', (req, res) => {
  res.send('ok')
})

app.listen(3000)
