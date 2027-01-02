import { describe, expect, it } from 'vitest'
import path from 'node:path'
import { build } from 'esbuild'

// neat#2658: Next.js copies into a standalone (and Vercel) build only the files its tracer can reach from the
// instrumentation hook by static analysis. next.mjs once loaded next.cjs through createRequire(import.meta.url), which
// no static tracer follows, so the build carried next.mjs alone and the server started with tracing off. esbuild
// follows the same static imports and literal requires, so what it reaches from next.mjs is what a trace gets.

const PKG = path.resolve(__dirname, '..')

async function reached(entry: string): Promise<{ files: string[]; packages: string[] }> {
  const res = await build({
    entryPoints: [path.join(PKG, entry)],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
    // Installed packages and the compiled dist stay out: the question is whether the entry reaches them at all.
    packages: 'external',
    external: ['./dist/*'],
  })
  const inputs = res.metafile.inputs
  const files = Object.keys(inputs).map((f) => path.relative(PKG, path.resolve(f))).sort()
  const packages = [...new Set(Object.values(inputs).flatMap((i) => i.imports.filter((x) => x.external).map((x) => x.path)))].sort()
  return { files, packages }
}

describe('the /next entry is reachable by a static tracer (neat#2658)', () => {
  // The Next entry starts from the lean bundle (neat#2687): register-lean.cjs, then dist/lean.cjs and the wiring in
  // dist/index.cjs, each by a literal require a tracer follows.
  it('next.mjs reaches next.cjs, register-lean.cjs, the lean bundle and the wiring', async () => {
    const { files, packages } = await reached('next.mjs')
    expect(files).toEqual(expect.arrayContaining(['next.mjs', 'next.cjs', 'register-lean.cjs', 'copies.cjs']))
    expect(packages).toEqual(expect.arrayContaining(['./dist/lean.cjs', './dist/index.cjs', '@opentelemetry/api']))
  })

  it('next.cjs, the form a CommonJS hook loads, reaches the same, and no longer needs sdk-node', async () => {
    const { files, packages } = await reached('next.cjs')
    expect(files).toEqual(expect.arrayContaining(['next.cjs', 'register-lean.cjs', 'copies.cjs']))
    expect(packages).toEqual(expect.arrayContaining(['./dist/lean.cjs', './dist/index.cjs']))
    expect(packages).not.toContain('@opentelemetry/sdk-node')
  })

  it('both forms load and give registerNeat', async () => {
    const esm = (await import(path.join(PKG, 'next.mjs'))) as { registerNeat: unknown }
    const { createRequire } = await import('node:module')
    const cjs = createRequire(__filename)(path.join(PKG, 'next.cjs')) as { registerNeat: unknown }
    // One function in Node; the test runner loads the CommonJS file as a module of its own, so only the shape is compared.
    expect(typeof esm.registerNeat).toBe('function')
    expect(typeof cjs.registerNeat).toBe('function')
  })
})
