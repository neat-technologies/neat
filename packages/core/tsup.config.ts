import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/server.ts', 'src/cli.ts', 'src/neatd.ts', 'src/registry.ts', 'src/incidents-render.ts', 'src/project-identity.ts', 'src/project-resolve.ts', 'src/security.ts', 'src/installers/attach.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node20',
  shims: true,
})
