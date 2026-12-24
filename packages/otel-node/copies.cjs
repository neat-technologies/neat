'use strict'
// One copy per process (sdk-install.md, One copy per process).
//
// An app can load its own copy of @neat.is/otel-node from its start command
// while an attach layer or an inherited NODE_OPTIONS loads another from a
// different install path. Two copies must never start two SDKs (every span
// exported twice) and must never register import-in-the-middle's loader hook
// twice (an ESM app then dies at boot with ERR_INVALID_RETURN_PROPERTY_VALUE).
//
// Both register entries ask here before anything else. The first copy to load
// starts the SDK; the first copy loaded with --import registers the loader
// hook. Node runs every --require before any --import (NODE_OPTIONS' before the
// command line's within each), so with one of each, the --require copy starts
// the SDK and the --import copy registers that copy's hook for it.
//
// One process-wide key, the one wire() has always set: Symbol.for of a constant
// string, so copies of every version see each other. This check stores a
// record of the copy that claimed it ({ path, version, entry, hook }); copies
// before it store `true` when they start the SDK, and their wire() returns
// early on any value. Plain CommonJS with no dependency, so both entries load
// it before any OpenTelemetry module.

const KEY = Symbol.for('neat.otel.registered')

const ON = ['1', 'true', 'yes', 'on']
const debugOn = (env) => ON.includes(String(env.NEAT_OTEL_DEBUG || '').trim().toLowerCase())
const isRecord = (v) => typeof v === 'object' && v !== null
const named = (copy) => (isRecord(copy) ? `${copy.version} at ${copy.path}` : 'an older copy without this check')

// What this copy should do: { sdk, hook, owner, marker }. Claims the key when
// no copy has; `marker` is then this copy's record, for wire(). `self` is
// { path, version, entry }.
function claim(self, opts = {}) {
  const g = opts.global || globalThis
  const env = opts.env || process.env
  const log = opts.log || ((line) => console.warn(line))
  const owner = g[KEY]
  if (!owner) {
    const marker = { ...self, hook: undefined }
    g[KEY] = marker
    return { sdk: true, hook: Boolean(opts.wantsHook), owner: undefined, marker }
  }
  // An older copy leaves no mark of its loader hook. It may have registered one
  // (under --import), and a second hook stops the app, so assume it did.
  const hookTaken = isRecord(owner) ? Boolean(owner.hook) : true
  const plan = { sdk: false, hook: Boolean(opts.wantsHook) && !hookTaken, owner, marker: undefined }
  if (!plan.hook && debugOn(env)) {
    log(`[neat] @neat.is/otel-node ${self.version} at ${self.path} did nothing: ${named(owner)} already loaded in this process.`)
  }
  return plan
}

// Record that `self` registered the loader hook, so no later copy does.
function hookRegistered(self, g = globalThis) {
  if (isRecord(g[KEY])) g[KEY].hook = { path: self.path, version: self.version }
}

// The one debug line for a copy that only registered the loader hook, on
// behalf of the copy that started the SDK.
function noteHookOnly(self, owner, env = process.env, log = (line) => console.warn(line)) {
  if (debugOn(env)) {
    log(`[neat] @neat.is/otel-node ${self.version} at ${self.path} started nothing but the ESM loader hook, for ${named(owner)}, which already started the SDK.`)
  }
}

module.exports = { claim, hookRegistered, noteHookOnly, KEY }
