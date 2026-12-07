import { describe, it, expect } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FacadeKit } from '../src/facades/kit.js'
import { wrapConnectStyle } from '../src/facades/connect-style.js'
import { socketIoFacade } from '../src/facades/socket-io.js'
import { fastifyFacade } from '../src/facades/fastify.js'

// #1853. The handler-entry facades wrap a user's handler to stamp its span.
// The wrapper must report the same arity as the handler it wraps: Express 4 and
// connect decide a function is an error handler by `fn.length === 4`, so a
// wrapper that reports length 0 makes a user's `(err, req, res, next)` handler
// read as ordinary middleware. It is then skipped and the framework's default
// 500 renders instead, which means attaching NEAT changed the app's HTTP
// behaviour. It shipped in 0.12.0.

// A kit that lets wrapping actually happen: a truthy frame so the wrap fires,
// and a pass-through stampHandler so the handler runs unchanged. Only the
// wrapper's shape is under test.
function liveKit(overrides: Partial<FacadeKit> = {}): FacadeKit {
  return {
    hook: () => true,
    pickUserFrame: () => ({ file: 'app.ts', line: 1, column: 1 }) as unknown as ReturnType<FacadeKit['pickUserFrame']>,
    runWithUserFrame: (fn) => fn(),
    stampHandler: (_frame, run) => run(),
    withUserFrame: (ctx) => ctx,
    withDbSystem: (ctx) => ctx,
    carryFrame: () => {},
    ...overrides,
  }
}

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      .on('error', reject)
  })
}

describe('#1853 — facade wrappers preserve handler arity', () => {
  it('express: a wrapped error handler still catches the error and returns its own status', async () => {
    const express = (await import('express')).default
    // Patch express's app verbs the way the facade does when the module loads.
    wrapConnectStyle(liveKit(), express)

    const app = express()
    app.get('/boom', () => {
      throw new Error('kaboom')
    })
    // A four-argument error handler. Before the fix the wrapper reported length
    // 0, so express treated this as ordinary middleware, skipped it on the error
    // path, and rendered its default HTML 500. With arity preserved it is still
    // seen as an error handler and returns its own 418.
    app.use((_err: unknown, _req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }, _next: unknown) => {
      res.status(418).json({ handled: true })
    })

    const srv = app.listen(0)
    try {
      await new Promise<void>((r) => srv.once('listening', () => r()))
      const port = (srv.address() as AddressInfo).port
      const res = await get(`http://127.0.0.1:${port}/boom`)
      expect(res.status).toBe(418)
      expect(JSON.parse(res.body)).toEqual({ handled: true })
    } finally {
      srv.close()
    }
  })

  it('connect-style: the wrapper reports each handler’s own arity', () => {
    const seen: Array<(...a: unknown[]) => unknown> = []
    const application: Record<string, unknown> = {
      use(...args: unknown[]) {
        for (const a of args) if (typeof a === 'function') seen.push(a as (...x: unknown[]) => unknown)
      },
    }
    wrapConnectStyle(liveKit(), { application }, ['use'])
    ;(application.use as (...a: unknown[]) => unknown)(
      (_req: unknown, _res: unknown, _next: unknown) => {}, // length 3
      (_err: unknown, _req: unknown, _res: unknown, _next: unknown) => {}, // length 4
    )
    expect(seen.map((f) => f.length)).toEqual([3, 4])
    expect(seen.every((f) => (f as { __neatHandlerWrapped?: boolean }).__neatHandlerWrapped === true)).toBe(true)
  })

  it('socket.io: the wrapped listener keeps its arity', () => {
    let captured: ((...a: unknown[]) => unknown) | undefined
    const proto = {
      on(_ev: unknown, listener: (...a: unknown[]) => unknown) {
        captured = listener
      },
    }
    socketIoFacade.install(
      liveKit({
        hook: (modules, onload) => {
          if (modules.includes('socket.io')) onload({ Socket: { prototype: proto } }, 'socket.io')
          return true
        },
      }),
    )
    ;(proto.on as (ev: unknown, l: (...a: unknown[]) => unknown) => void)('msg', (_data: unknown, _ack: unknown) => {}) // length 2
    expect(captured?.length).toBe(2)
    expect((captured as { __neatHandlerWrapped?: boolean }).__neatHandlerWrapped).toBe(true)
  })

  it('fastify: the wrapped route handler keeps its arity', async () => {
    const fastify = (await import('fastify')).default
    fastifyFacade.install(liveKit())
    const app = fastify()
    let seen = -1
    app.addHook('onRoute', (ro: { handler: { length: number } }) => {
      seen = ro.handler.length
    })
    app.get('/x', function handler(_req: unknown, _reply: unknown, _done: unknown) {
      /* three-argument (callback) shape */
    })
    await app.ready()
    await app.close()
    expect(seen).toBe(3)
  })
})
