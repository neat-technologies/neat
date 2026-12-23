const express = require('express')

const app = express()
app.get('/orders/:id', (req, res) => {
  res.json({ id: req.params.id, total: null })
})
app.listen(3000)
