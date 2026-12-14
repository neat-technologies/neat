import { defineConfig } from 'tsup'

export default defineConfig([{
  entry: ['src/index.ts', 'src/server.ts', 'src/cli.ts', 'src/neatd.ts', 'src/registry.ts', 'src/incidents-render.ts', 'src/project-identity.ts', 'src/project-resolve.ts', 'src/security.ts', 'src/recon-run.ts', 'src/installers/attach.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'node20',
  shims: true,
},
  // The stub container's entry (sandbox-qa.md section 8): one self-contained CJS file, every
  // dependency bundled in, copied into the stub image as text. It never loads anything else.
  {
    entry: { 'stub-entry': 'src/sandbox/stub-entry.ts' },
    // Its own directory: the main build cleans dist/ and runs beside this one.
    outDir: 'stub-dist',
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    platform: 'node',
    target: 'node20',
    noExternal: [/.*/],
    dts: false,
    clean: true,
    sourcemap: false,
  },
])
