import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/server.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node20',
  // Core's light entries are bundled in, so installing this package installs no
  // engine (docs/contracts/mcp-tools.md). The base attach (ADR-305) can't be: it
  // reads source with tree-sitter's native parsers. The attach tools import it when
  // one is called, from the @neat.is/core installed beside this package, if any.
  external: ['@neat.is/core/installers/attach'],
  noExternal: [/^@neat\.is\/core($|\/(?!installers\/attach$))/],
})
