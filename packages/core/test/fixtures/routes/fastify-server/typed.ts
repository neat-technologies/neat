// The same Fastify routes written with TypeScript casts: each reads as the literal inside (neat#2368).
import Fastify, { type RouteOptions } from 'fastify'

const app = Fastify()
const handler = async () => ({ ok: true })

app.get<{ Params: { id: string } }>('/typed/:id', handler)
app.route({ method: 'GET' as const, url: '/as-const', handler })
app.route({ method: ['POST', 'PUT'], url: '/as-options', handler } as RouteOptions)
app.route({ method: 'DELETE', url: '/satisfies', handler } satisfies RouteOptions)
app.post('/literal-as-const' as const, handler)

export default app
