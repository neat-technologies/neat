const express = require('express')

const app = express()
app.use(express.json())

app.post('/charge', (req, res) => res.json({ charged: req.body.amount }))
app.post('/refund', (req, res) => res.json({ refunded: req.body.amount }))

app.listen(3001)
