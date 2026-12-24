import { defineConfig } from 'tsup'

export default defineConfig({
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
})
