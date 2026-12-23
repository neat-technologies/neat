import { defineConfig } from 'tsup'

export default defineConfig({
  // tooling.ts is its own entry: the register files ask it first, before any
  // OpenTelemetry module loads (sdk-install.md, Node tooling skip list).
  entry: ['src/index.ts', 'src/tooling.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node20',
})
