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
})
