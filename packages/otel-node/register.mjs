// Attachment entry: `node --import @neat.is/otel-node/register`.
// ESM apps need the import-in-the-middle loader hook — `--import` of the SDK
// setup alone does NOT patch ESM imports (even node: builtins). Register the
// hook first, then set up the SDK (top-level await blocks the app until ready).
import { createRequire, register } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pick = (m, k) => (m && k in m ? m[k] : m && m.default && m.default[k])

// The handler-entry and off-stack facades hook modules as the app loads them.
// This build has no `require` of its own, so hand it one. An ESM `import
// express` never passes through require(), so also hand over import-in-the-
// middle's Hook, resolved through @opentelemetry/instrumentation: the hook only
// fires when it is the same copy as the loader registered above.
function moduleLoaders() {
  const req = createRequire(import.meta.url)
  let ImportHook
  try {
    const iitm = createRequire(req.resolve('@opentelemetry/instrumentation'))('import-in-the-middle')
    ImportHook = iitm.Hook || (iitm.default && iitm.default.Hook) || iitm
  } catch (_e) {
    // No import hook: CJS loads are still wrapped; ESM imports fall back to the
    // stack-walk + context floor.
  }
  return { require: req, ImportHook }
}

// Start nothing, not even the loader hook, in a package manager or task runner
// that inherited NODE_OPTIONS (the app it launches still starts), when tracing
// is switched off, or when no traces endpoint resolves (sdk-install.md, Tooling
// skip list and No endpoint, no SDK).
async function skipPreload() {
  try {
    return (await import('./dist/gate.js')).skipPreload() !== undefined
  } catch (_e) {
    // The check is best-effort: without it, the process starts as before.
    return false
  }
}

// One copy per process (copies.cjs). The first copy starts the SDK, and the
// first copy loaded with --import registers the loader hook: two hooks stop an
// ESM app at boot. A copy with neither left to do starts nothing. Asked after
// the tooling and endpoint checks: a process that starts nothing claims nothing.
if (!(await skipPreload())) {
  const ownRequire = createRequire(import.meta.url)
  let copies
  const self = { path: fileURLToPath(import.meta.url), version: 'unknown', entry: 'register.mjs' }
  let plan = { sdk: true, hook: true }
  try {
    try {
      self.version = ownRequire('./package.json').version
    } catch (_e) {}
    copies = ownRequire('./copies.cjs')
    plan = copies.claim(self, { wantsHook: true })
  } catch (_e) {
    // The check is best-effort: without it, the copy starts as before.
  }

  if (plan.hook) {
    try {
      // When a --require copy already started the SDK, its instrumentations
      // listen on its own import-in-the-middle, so register that copy's hook.
      const parent = plan.sdk ? import.meta.url : pathToFileURL(plan.owner.path).href
      register('@opentelemetry/instrumentation/hook.mjs', parent)
      if (copies) copies.hookRegistered(self)
    } catch (_e) {
      // Older Node without module.register(): the SDK still starts; ESM patching of
      // third-party imports degrades to the stack-walk + context floor.
    }
  }
  if (plan.sdk) await startSdk(plan.marker)
  else if (plan.hook && copies) copies.noteHookOnly(self, plan.owner)
}

async function startSdk(claimed) {
  try {
    const NodeSDK = pick(await import('@opentelemetry/sdk-node'), 'NodeSDK')
    const getNodeAutoInstrumentations = pick(
      await import('@opentelemetry/auto-instrumentations-node'),
      'getNodeAutoInstrumentations',
    )
    const trace = pick(await import('@opentelemetry/api'), 'trace')
    const mod = await import('./dist/index.js')
    const loaders = moduleLoaders()
    mod.wire({ NodeSDK, getNodeAutoInstrumentations, trace, require: loaders.require, loaders, claimed })
  } catch (err) {
    try {
      const mod = await import('./dist/index.js')
      mod.warnInactive(err)
    } catch (_e) {
      console.warn('[neat] OpenTelemetry failed to start; running without OBSERVED tracing: ' + err)
    }
  }
}
