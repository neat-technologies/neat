import { createRequire } from 'node:module'
import path from 'node:path'
import { defineConfig, type Options } from 'tsup'

// The lean Next.js start (src/lean.ts, neat#2687) is one bundled file with the OpenTelemetry code it needs, so a cold
// serverless start reads one file rather than hundreds. Shared with the app and the other entries, and so left out:
const LEAN_EXTERNAL = [
  '@opentelemetry/api',
  'import-in-the-middle',
  'require-in-the-middle',
  '@opentelemetry/exporter-trace-otlp-grpc',
  '@opentelemetry/exporter-zipkin',
]
// Each instrumentation is bundled at the version the auto-instrumentations package this one depends on pins, resolved
// from where that package lives, not whichever copy happens to sit nearer the source.
const autoInstrumentationsMain = createRequire(__filename).resolve('@opentelemetry/auto-instrumentations-node')
const autoInstrumentationsDir = autoInstrumentationsMain.slice(0, autoInstrumentationsMain.lastIndexOf('/node_modules/@opentelemetry/auto-instrumentations-node/') + '/node_modules/@opentelemetry/auto-instrumentations-node'.length)
const lean: Options = {
  entry: { lean: 'src/lean.ts' },
  format: ['cjs'],
  dts: false,
  clean: false,
  sourcemap: false,
  target: 'node20',
  noExternal: [/.*/],
  external: LEAN_EXTERNAL,
  metafile: true,
  // Their licences travel with the bundle (scripts/notices.mjs).
  onSuccess: 'node scripts/notices.mjs',
  esbuildPlugins: [
    {
      name: 'pinned-instrumentations',
      setup(build) {
        // tsup's noExternal takes precedence over `external`, so the shared packages are left out here.
        const shared = new RegExp(`^(?:${LEAN_EXTERNAL.map((p) => p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})(?:/.*)?$`)
        build.onResolve({ filter: /.*/ }, (args) => (shared.test(args.path) ? { path: args.path, external: true } : undefined))
        build.onResolve({ filter: /^@opentelemetry\/instrumentation-[^/]+$/ }, (args) => ({
          path: createRequire(path.join(autoInstrumentationsDir, 'package.json')).resolve(args.path),
        }))
      },
    },
  ],
}

export default defineConfig([{
  // gate.ts is its own entry: the register files ask it first, before any
  // OpenTelemetry module loads (sdk-install.md, Tooling skip list and No
  // endpoint, no SDK).
  entry: ['src/index.ts', 'src/gate.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node20',
  // The redaction rules are shared with the daemon (@neat.is/types/redact,
  // otel-ingest.md) and bundled in, so the preload imports nothing from
  // @neat.is/types at runtime and lists it only as a devDependency. That
  // subpath imports nothing itself, so bundling it pulls in nothing else.
  noExternal: ['@neat.is/types/redact'],
}, lean])
