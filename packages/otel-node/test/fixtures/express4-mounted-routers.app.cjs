// The app express4-mounted-routers.spans.json was captured from (#2271): express
// 4.18.3 laid out the way a common Express starter mounts its routes, a router of
// sibling routers under one `/api` mount. Run with the preload attached
// (NEAT_OTEL_STRIP_PATH=0, so the concrete paths survive) and exported to a local
// OTLP/JSON sink, then sent GET /api/tags, /api/articles, /api/articles/feed,
// /api/articles/how-to-train-your-dragon, /api/user, /api/nope, /api and /, and
// POST /api/articles and /api/users/login. Not run by the tests: the express 4 in
// this package's devDependencies is aliased (express-4), so the instrumentation
// would not hook it.
const express = require('express')
const { Router } = express
const tags = Router()
tags.get('/tags', (req, res) => res.json({ ok: 1 }))
const articles = Router()
const required = (req, res, next) => (req.headers.authorization ? next() : next(Object.assign(new Error('no'), { name: 'UnauthorizedError' })))
articles.get('/articles', (req, res) => res.json({ ok: 1 }))
articles.get('/articles/feed', (req, res) => res.json({ ok: 1 }))
articles.get('/articles/:slug', (req, res) => res.json({ ok: 1 }))
articles.post('/articles', required, (req, res, next) => next(Object.assign(new Error('bad'), { errorCode: 422 })))
const auth = Router()
auth.post('/users/login', (req, res) => res.json({ ok: 1 }))
auth.get('/user', required, (req, res) => res.json({ ok: 1 }))
const api = Router().use(tags).use(articles).use(auth)
const routes = Router().use('/api', api)
const app = express()
app.use(express.json())
app.use(routes)
app.get('/', (req, res) => res.json({ status: 'API is running on /api' }))
app.use((err, req, res, next) => { if (err.name === 'UnauthorizedError') return res.status(401).json({}); res.status(err.errorCode || 500).json(err.message) })
app.listen(4398, () => console.log('up'))
