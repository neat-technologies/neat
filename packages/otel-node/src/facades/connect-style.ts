import type { Facade, FacadeKit } from './kit.js'

// Handler-entry facades. express / connect share the Layer model; the wrap
// captures the registration frame and stamps + propagates it when the handler
// runs. Koa's routers reuse it with their own verb list (koa-router.ts).
const CONNECT_VERBS = ['use', 'get', 'post', 'put', 'delete', 'patch', 'all', 'options', 'head']

// An Express/connect app and an Express router are themselves callables of
// length 3, so the handler loop below would otherwise wrap a mounted sub-app
// (`app.use('/sub', subApp)`) or a mounted router in __neatHandler and hide its
// `.handle` and `.set`. Express then stops treating it as a mounted app:
// `sub.mountpath` falls back to "/" and `sub.parent` is left unset, and the
// layer reads `__neatHandler` (#1868). An app or router carries its own handles,
// so its own routes are stamped through the wrapped verbs instead (Express 5
// keeps those verbs on `Router.prototype`, Express 4 on the `Router` function
// itself, and wrapConnectStyle wraps both below); leave the object itself alone.
function isAppOrRouter(fn: unknown): boolean {
  const f = fn as { handle?: unknown; set?: unknown; stack?: unknown }
  return typeof f.handle === 'function' || typeof f.set === 'function' || Array.isArray(f.stack)
}

export function wrapConnectStyle(kit: FacadeKit, mod: unknown, verbs: readonly string[] = CONNECT_VERBS): void {
  try {
    const wrapTarget = (target: (Record<string, unknown> & { __neatVerbsWrapped?: boolean }) | undefined) => {
      if (!target || target.__neatVerbsWrapped) return
      for (const verb of verbs) {
        const orig = target[verb]
        if (typeof orig !== 'function') continue
        // Named with the __neat prefix so the frame picker skips this wrapper
        // and lands on the user's registration line, not on this file.
        target[verb] = function __neatVerb(this: unknown, ...args: unknown[]) {
          const frame = kit.pickUserFrame(new Error().stack)
          if (frame) {
            for (let a = 0; a < args.length; a++) {
              const h = args[a] as (((...x: unknown[]) => unknown) & { __neatHandlerWrapped?: boolean; length: number }) | undefined
              if (typeof h === 'function' && !h.__neatHandlerWrapped && h.length <= 4 && !isAppOrRouter(h)) {
                const inner = h
                const neatHandler = function __neatHandler(this: unknown, ...hargs: unknown[]) {
                  const self = this
                  return kit.stampHandler(frame, () => inner.apply(self, hargs))
                } as ((...x: unknown[]) => unknown) & { __neatHandlerWrapped?: boolean }
                neatHandler.__neatHandlerWrapped = true
                // Preserve the handler's arity. Express 4 (and connect) decide a
                // function is an error handler by `fn.length === 4`, so a wrapper
                // that reports length 0 makes a user's `(err, req, res, next)`
                // handler read as ordinary middleware: it is skipped and the
                // framework's default 500 renders instead (#1853). Match the
                // original so attaching NEAT never changes HTTP behaviour.
                Object.defineProperty(neatHandler, 'length', { value: inner.length, configurable: true })
                args[a] = neatHandler
              }
            }
          }
          return (orig as (...a: unknown[]) => unknown).apply(this, args)
        }
      }
      target.__neatVerbsWrapped = true
    }
    type VerbTarget = Record<string, unknown> & { __neatVerbsWrapped?: boolean }
    type ConnectExports = { Router?: VerbTarget & { prototype?: Record<string, unknown> }; application?: Record<string, unknown>; prototype?: Record<string, unknown> }
    // ESM imports arrive as a namespace whose default export is module.exports.
    const raw = mod as ConnectExports & { default?: ConnectExports }
    const m = raw && raw.default && !raw.application && !raw.Router ? raw.default : raw
    if (m && m.Router) {
      // Express 5 hangs the router verbs on `Router.prototype`; Express 4 hangs
      // them on the `Router` function itself (a router instance's prototype is
      // set to it), where wrapping the prototype misses them and a mounted
      // router's routes lose their code frame. Wrap both; each is a no-op on the
      // version that does not use it.
      wrapTarget(m.Router.prototype)
      wrapTarget(m.Router)
    }
    if (m && m.application) wrapTarget(m.application)
    if (m && m.prototype) wrapTarget(m.prototype)
  } catch {
    /* best-effort */
  }
}

export const connectStyleFacade: Facade = {
  name: 'connect-style',
  install(kit) {
    kit.hook(['express'], (exports: unknown) => {
      wrapConnectStyle(kit, exports)
      return exports
    })
    kit.hook(['connect'], (exports: unknown) => {
      wrapConnectStyle(kit, exports)
      return exports
    })
  },
}
