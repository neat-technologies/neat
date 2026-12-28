// The app spans.otlp.json was captured from (#2271): express 4.21.2, with a
// root middleware (express.json()), sibling routers under one /api mount and a
// declared GET /. Run with @neat.is/otel-node's register preload
// (NEAT_OTEL_STRIP_PATH=0) exporting OTLP/JSON to a local sink, then sent
// GET /api/tags, GET /api/articles/x, GET /api/no/such, GET / and POST /api/users,
// one each. Only the http and express instrumentation scopes are kept.
const express = require('express')
const { Router } = express
const tags = Router(); tags.get('/tags', (req, res) => res.json({ ok: 1 }))
const articles = Router()
articles.get('/articles', (req, res) => res.json({ ok: 1 }))
articles.get('/articles/:slug', (req, res) => res.json({ ok: 1 }))
const users = Router(); users.post('/users', (req, res) => res.json({ ok: 1 }))
const api = Router().use(tags).use(articles).use(users)
const app = express()
app.use(express.json())
app.use('/api', api)
app.get('/', (req, res) => res.json({ status: 'up' }))
app.listen(4399, () => console.log('up'))
