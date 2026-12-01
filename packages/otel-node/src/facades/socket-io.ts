import type { Facade, FacadeKit } from './kit.js'

// Handler-entry for socket.io (uptime-kuma's API is socket.io events, not HTTP
// routes). The socket.io instrumentation patches Socket.prototype.on so each
// incoming event runs its listener inside a CONSUMER span opened at dispatch,
// where the stack holds only socket.io internals. This wrap sits outside that
// patch (the instrumentation hooks the socket module as it loads; this hooks
// the package entry, which finishes loading after it), captures the frame of
// the app's own socket.on(...) call, and stamps the CONSUMER span when the
// listener runs.
type SocketProto = Record<string, unknown> & { __neatOnWrapped?: boolean }

// Socket.prototype carries the per-event listeners, the app's API surface. The
// one-per-client `io.on('connection', ...)` span is left unstamped.
function wrapSocketIo(kit: FacadeKit, mod: unknown): void {
  type SocketIoExports = { Socket?: { prototype?: SocketProto } }
  const raw = mod as SocketIoExports & { default?: SocketIoExports }
  const cls = (raw && raw.Socket) || (raw && raw.default && raw.default.Socket)
  wrapSocketIoOn(kit, cls && cls.prototype)
}

type Listener = (...a: unknown[]) => unknown
type NeatListener = Listener & Record<string, unknown>

// Point a wrapper at the user's own function the way an emitter's own removal
// does, so `off`/`removeListener` detach it with no side map to go stale. Node's
// EventEmitter matches a removal against `listener === fn || listener.listener
// === fn`; socket.io's client emitter against `listener.fn === fn`. Carrying
// both keeps the wrapper transparent even when the same handler rides two
// sockets or two events, where a fn-keyed map would keep only the last wrapper
// and leave the rest attached (#1868). Name and arity are preserved so a caller
// that reads them sees the original and not 0 (#1853).
function markListener(wrapper: NeatListener, fn: Listener): void {
  wrapper.__neatHandlerWrapped = true
  wrapper.listener = fn
  wrapper.fn = fn
  Object.defineProperty(wrapper, 'name', { value: fn.name, configurable: true })
  Object.defineProperty(wrapper, 'length', { value: fn.length, configurable: true })
}

function wrapSocketIoOn(kit: FacadeKit, proto: SocketProto | undefined): void {
  try {
    if (!proto || proto.__neatOnWrapped || typeof proto.on !== 'function') return
    // Capture the originals once, before replacing anything. `on` is what the
    // upstream @opentelemetry/instrumentation-socket.io already wrapped (it hooks
    // the socket module; this hooks the package entry, which loads after it), so
    // calling it keeps the CONSUMER span it opens. `removeListener` is the native
    // one; upstream patches `on`, not removal.
    const originalOn = proto.on as Listener
    const originalOnce = typeof proto.once === 'function' ? (proto.once as Listener) : undefined
    const originalRemove = typeof proto.removeListener === 'function' ? (proto.removeListener as Listener) : undefined

    proto.on = function __neatSocketOn(this: unknown, ev: unknown, listener: unknown, ...rest: unknown[]) {
      const fn = listener as (Listener & { __neatHandlerWrapped?: boolean }) | undefined
      if (typeof fn === 'function' && !fn.__neatHandlerWrapped) {
        const frame = kit.pickUserFrame(new Error().stack)
        if (frame) {
          const neatListener = function __neatHandler(this: unknown, ...largs: unknown[]) {
            const self = this
            return kit.stampHandler(frame, () => fn.apply(self, largs))
          } as NeatListener
          markListener(neatListener, fn)
          return originalOn.call(this, ev, neatListener, ...rest)
        }
      }
      return originalOn.call(this, ev, listener, ...rest)
    }

    // `once` needs its own wrap. Node's `once` registers an internal one-shot
    // through `this.on` that removes *itself* by identity when the event fires;
    // if our `on` wrapped that, the self-removal would no longer match and the
    // listener would stay attached after firing. So register the one-shot through
    // the original `on` and do the detach here, by a reference the emitter can
    // see: `off(ev, fn)` before it fires matches via the markers, and the
    // auto-detach after firing removes the wrapper by identity.
    if (originalOnce) {
      proto.once = function __neatSocketOnce(this: unknown, ev: unknown, listener: unknown, ...rest: unknown[]) {
        const fn = listener as (Listener & { __neatHandlerWrapped?: boolean }) | undefined
        if (typeof fn === 'function' && !fn.__neatHandlerWrapped) {
          const frame = kit.pickUserFrame(new Error().stack)
          if (frame) {
            const emitter = this
            let fired = false
            const neatOnce = function __neatHandler(this: unknown, ...largs: unknown[]) {
              // Fire once even if the detach below does not take. Under the full
              // OTel preload we register through the instrumentation's patched
              // `on`, so the emitter stores its wrapper, not neatOnce, and removing
              // neatOnce by identity matches nothing; without this guard the
              // handler would run on every later emit. The wrapper then leaks the
              // same way the upstream `on`-wrap leaks (#1874).
              if (fired) return undefined
              fired = true
              if (originalRemove) {
                try {
                  originalRemove.call(emitter, ev, neatOnce)
                } catch {
                  /* best-effort */
                }
              }
              const self = this
              return kit.stampHandler(frame, () => fn.apply(self, largs))
            } as NeatListener
            markListener(neatOnce, fn)
            return originalOn.call(emitter, ev, neatOnce, ...rest)
          }
        }
        return originalOnce.call(this, ev, listener, ...rest)
      }
    }

    // `off`/`removeListener` are left native: the markers above let the emitter's
    // own removal find our wrapper. One gap is not ours to close from here. Under
    // the full OTel preload the upstream socket.io instrumentation (0.46.1) wraps
    // `on` without carrying `.listener`, so `off(ev, fn)` cannot match the
    // span wrapper it registered above ours, and the listener leaks. It is an
    // upstream issue (filed); patching removal above that wrapper is not safe
    // here, because we never hold the wrapper the emitter actually stored.
    proto.__neatOnWrapped = true
  } catch {
    /* best-effort */
  }
}

export const socketIoFacade: Facade = {
  name: 'socket.io',
  install(kit) {
    kit.hook(['socket.io'], (exports: unknown) => {
      wrapSocketIo(kit, exports)
      return exports
    })
  },
}
