import express from 'express'
import cors from 'cors'
import { requireAuth } from './middleware/auth'
import { notFound } from './middleware/not-found'
import usersRouter from './users-router'
import ordersRouter from './orders-router'
import adminRouter from './admin-router'

const app = express()

// A local middleware: not a router, so it never takes a prefix.
const rateLimit = (req, res, next) => next()

app.get('/health', (req, res) => res.send('ok'))

// Middleware between the path and the router. Express hands every handler the
// same mount path, so usersRouter is served under /api.
app.use('/api', requireAuth, usersRouter)

// A factory call and a local middleware in front of the router → /v2.
app.use('/v2', cors(), rateLimit, ordersRouter)

// Router first, trailing middleware after it → /admin. This one already
// composes; it must keep the same route ids.
app.use('/admin', adminRouter, notFound)

export default app
