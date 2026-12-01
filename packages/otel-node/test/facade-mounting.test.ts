import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import type { FacadeKit } from '../src/facades/kit.js'
import { wrapConnectStyle } from '../src/facades/connect-style.js'
import { socketIoFacade } from '../src/facades/socket-io.js'

// #1868. The handler-entry facades must not change how an app mounts a sub-app
// or removes a listener. connect-style wrapped a mounted Express sub-app (a
// length-3 callable) in __neatHandler and hid its `.handle`/`.set`, so Express
// stopped treating it as a mounted app. socket.io registered a wrapper in place
// of the user's listener, so `socket.off(ev, fn)` no longer matched it.

// A kit that lets wrapping happen: a truthy frame so the wrap fires, and a
// pass-through stampHandler so the handler runs unchanged.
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

describe('#1868 — facades leave mounts and removals intact', () => {
  it('express: a mounted sub-app keeps its mountpath and parent', async () => {
    const express = (await import('express')).default
    wrapConnectStyle(liveKit(), express)

    const app = express()
    const sub = express()
    sub.get('/ping', (_req: unknown, res: { json: (b: unknown) => void }) => {
      res.json({ ok: true })
    })
    app.use('/sub', sub)

    // Before the fix the sub-app was wrapped in __neatHandler, which hid its
    // `.handle` and `.set`. Express then treated it as plain middleware: it
    // never set mountpath (it stays the default "/") or parent.
    expect((sub as unknown as { mountpath: string }).mountpath).toBe('/sub')
    expect((sub as unknown as { parent: unknown }).parent).toBe(app)
  })

  it('connect-style: a plain handler is wrapped, an app or router is not', () => {
    const seen: Array<(...a: unknown[]) => unknown> = []
    const application: Record<string, unknown> = {
      use(...args: unknown[]) {
        for (const a of args) if (typeof a === 'function') seen.push(a as (...x: unknown[]) => unknown)
      },
    }
    wrapConnectStyle(liveKit(), { application }, ['use'])
    const plain = (_req: unknown, _res: unknown, _next: unknown) => {} // length 3, a real handler
    // An Express app / router is a length-3 callable that also carries .handle
    // and .set. It must pass through untouched.
    const appLike = Object.assign((_req: unknown, _res: unknown, _next: unknown) => {}, {
      handle() {},
      set() {},
    })
    ;(application.use as (...a: unknown[]) => unknown)(plain, appLike)

    expect((seen[0] as { __neatHandlerWrapped?: boolean }).__neatHandlerWrapped).toBe(true)
    expect(seen[1]).toBe(appLike)
    expect((seen[1] as { __neatHandlerWrapped?: boolean }).__neatHandlerWrapped).toBeUndefined()
  })

  it('socket.io: off(ev, fn) detaches the listener NEAT wrapped', () => {
    class FakeSocket extends EventEmitter {}
    socketIoFacade.install(
      liveKit({
        hook: (modules: string[], onload: (exports: unknown, name: string) => unknown) => {
          if (modules.includes('socket.io')) onload({ Socket: FakeSocket }, 'socket.io')
          return true
        },
      }),
    )
    const sock = new FakeSocket()
    const fn = (_data: unknown) => {}
    sock.on('msg', fn)
    expect(sock.listenerCount('msg')).toBe(1)
    // Before the fix the emitter held our wrapper, off(fn) matched nothing, and
    // the listener stayed attached.
    sock.off('msg', fn)
    expect(sock.listenerCount('msg')).toBe(0)
  })

  it('socket.io: removeListener detaches, and off with an unknown fn is a no-op', () => {
    class FakeSocket extends EventEmitter {}
    socketIoFacade.install(
      liveKit({
        hook: (modules: string[], onload: (exports: unknown, name: string) => unknown) => {
          if (modules.includes('socket.io')) onload({ Socket: FakeSocket }, 'socket.io')
          return true
        },
      }),
    )
    const sock = new FakeSocket()
    const a = (_d: unknown) => {}
    const b = (_d: unknown) => {}
    sock.on('x', a)
    sock.on('x', b)
    expect(sock.listenerCount('x')).toBe(2)
    // A fn that was never registered has no wrapper: removing it is a harmless
    // no-op and leaves the real listeners in place.
    sock.off('x', (_d: unknown) => {})
    expect(sock.listenerCount('x')).toBe(2)
    sock.removeListener('x', a)
    expect(sock.listenerCount('x')).toBe(1)
    sock.removeListener('x', b)
    expect(sock.listenerCount('x')).toBe(0)
  })
})
