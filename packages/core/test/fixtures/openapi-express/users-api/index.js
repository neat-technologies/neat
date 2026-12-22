const express = require('express')

const app = express()
app.use(express.json())

app.get('/api/users/:id', (req, res) => {
  res.json({ id: req.params.id })
})

app.post('/api/users', (req, res) => {
  res.status(201).json({ created: true })
})

app.get('/internal/metrics', (req, res) => {
  res.send('requests_total 1')
})

app.listen(3000)
