import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { context, trace, SpanKind } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { createFacadeKit } from '../src/facades/kit.js'
import { wrapConnectStyle } from '../src/facades/connect-style.js'
import { socketIoFacade } from '../src/facades/socket-io.js'

// #1868 / #1869. The handler-entry facades must not change how an app mounts a
// sub-app or removes a listener, and must still stamp the code frame onto a
// route in a mounted router. These load the real frameworks and a real OTel
// exporter, because the earlier stub-kit tests let two misses through: that
// Express 4 keeps its router verbs on the `Router` function (not on
// `Router.prototype`), and that a fn-keyed removal map keeps only the last
// wrapper when one handler rides two events.

const req = createRequire(import.meta.url)
/* eslint-disable @typescript-eslint/no-explicit-any */

// A real async-hooks context manager so the facade's stampHandler reaches the
// active SERVER span across express's synchronous dispatch. Set once; the API
// keeps the first manager and ignores re-registration.
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())

// The 1-indexed source line of the statement that calls here().
function here(): number {
  const frame = (new Error().stack || '').split('\n')[2] || ''
  return Number(/:(\d+):\d+\)?\s*$/.exec(frame)?.[1] ?? 0)
}

// Drive a real GET /api/ping through a real express app whose outer middleware
// opens the SERVER span the http instrumentation would, and return the finished
// span. `addRoutes` mounts the router and returns the route's registration line.
async function serverSpanFor(
  express: any,
  addRoutes: (express: any, app: any) => number,
): Promise<{ serverSpan: any; expectedLine: number }> {
  const exporter = new InMemorySpanExporter()
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  const tracer = provider.getTracer('facade-mounting-test')
  wrapConnectStyle(createFacadeKit({ require: req }), express)

  const app = express()
  app.use((reqq: any, ress: any, next: any) => {
    const span = tracer.startSpan(`GET ${reqq.url}`, { kind: SpanKind.SERVER })
    ress.on('finish', () => span.end())
    context.with(trace.setSpan(context.active(), span), next)
  })
  const expectedLine = addRoutes(express, app)

  const server = http.createServer(app)
  await new Promise<void>((res) => server.listen(0, () => res()))
  const port = (server.address() as any).port
  try {
    await fetch(`http://127.0.0.1:${port}/api/ping`)
    await new Promise((r) => setTimeout(r, 50))
    const serverSpan = exporter.getFinishedSpans().find((s) => s.kind === SpanKind.SERVER)
    return { serverSpan, expectedLine }
  } finally {
    server.close()
  }
}

function mountPingRouter(express: any, app: any): number {
  const router = express.Router()
  const line = here() + 1
  router.get('/ping', (_q: any, r: any) => r.json({ ok: true }))
  app.use('/api', router)
  return line
}

describe('#1868/#1869: facades leave mounts and removals intact', () => {
  it('express 5: a mounted sub-app keeps its mountpath and parent', async () => {
    const express = req('express')
    wrapConnectStyle(createFacadeKit({ require: req }), express)
    const app = express()
    const sub = express()
    sub.get('/ping', (_req: any, res: any) => res.json({ ok: true }))
    app.use('/sub', sub)
    // The sub-app carries `.set`, so the facade must leave it unwrapped: a
    // wrapper would hide `.handle`/`.set` and Express would stop treating it as
    // a mounted app (mountpath falls back to "/", parent stays unset) (#1868).
    expect(sub.mountpath).toBe('/sub')
    expect(sub.parent).toBe(app)
  })

  it('express 4: a route in a mounted Router stamps the SERVER span', async () => {
    const { serverSpan, expectedLine } = await serverSpanFor(req('express-4'), mountPingRouter)
    expect(serverSpan).toBeDefined()
    // Express 4 keeps the verbs on the `Router` function; without wrapping it the
    // handler is never wrapped and the span has no code frame at all (#1869).
    expect(serverSpan.attributes['code.line.number']).toBe(expectedLine)
    expect(String(serverSpan.attributes['code.file.path'])).toContain('facade-mounting')
  })

  it('express 5: a route in a mounted Router stamps the SERVER span', async () => {
    const { serverSpan, expectedLine } = await serverSpanFor(req('express'), mountPingRouter)
    expect(serverSpan).toBeDefined()
    expect(serverSpan.attributes['code.line.number']).toBe(expectedLine)
    expect(String(serverSpan.attributes['code.file.path'])).toContain('facade-mounting')
  })

  // socket.io's server Socket extends Node's EventEmitter, so off/removeListener
  // match a wrapper through its `.listener`. These use the real Socket.prototype.
  function freshSocket(): any {
    const socketio = req('socket.io')
    socketIoFacade.install({
      ...createFacadeKit({ require: req }),
      hook: (modules: string[], onload: (e: unknown, n: string) => unknown) => {
        if (modules.includes('socket.io')) onload(socketio, 'socket.io')
        return true
      },
    } as any)
    return Object.create(socketio.Socket.prototype)
  }

  it('socket.io: one handler on two events detaches from each independently', () => {
    const socket = freshSocket()
    const fn = () => {}
    socket.on('e1', fn)
    socket.on('e2', fn)
    expect(socket.listenerCount('e1')).toBe(1)
    expect(socket.listenerCount('e2')).toBe(1)
    socket.off('e1', fn)
    // A fn-keyed map kept only the e2 wrapper, so off(e1, fn) left e1 attached.
    expect(socket.listenerCount('e1')).toBe(0)
    expect(socket.listenerCount('e2')).toBe(1)
    socket.off('e2', fn)
    expect(socket.listenerCount('e2')).toBe(0)
  })

  it('socket.io: off removes one of two duplicate registrations at a time', () => {
    const socket = freshSocket()
    const fn = () => {}
    socket.on('dup', fn)
    socket.on('dup', fn)
    expect(socket.listenerCount('dup')).toBe(2)
    socket.off('dup', fn)
    expect(socket.listenerCount('dup')).toBe(1)
    socket.off('dup', fn)
    expect(socket.listenerCount('dup')).toBe(0)
  })

  it('socket.io: once detaches on an early off and auto-detaches after firing', () => {
    const socket = freshSocket()
    const fn = () => {}
    socket.once('beforeFire', fn)
    expect(socket.listenerCount('beforeFire')).toBe(1)
    socket.off('beforeFire', fn)
    expect(socket.listenerCount('beforeFire')).toBe(0)

    let ran = 0
    socket.once('afterFire', () => {
      ran++
    })
    expect(socket.listenerCount('afterFire')).toBe(1)
    EventEmitter.prototype.emit.call(socket, 'afterFire')
    expect(ran).toBe(1)
    expect(socket.listenerCount('afterFire')).toBe(0)
  })
})
