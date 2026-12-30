import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { javascriptInstaller } from '../src/installers/index.js'
import { addServerExternal, nextHookSupport, renderNextHook } from '../src/installers/next-hook.js'

// ADR-335 (sdk-install.md, Framework hooks): by attachment, a Next.js app gets
// its own instrumentation hook as a new file and '@neat.is/otel-node' in
// next.config's serverExternalPackages; anything NEAT can't place changes nothing.

const dirs: string[] = []

async function tree(files: Record<string, string | object>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-next-hook-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
  }
  return root
}

afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

const read = (root: string, rel: string) => fs.readFile(path.join(root, rel), 'utf8')
const missing = async (root: string, rel: string) => fs.access(path.join(root, rel)).then(() => false, () => true)

const TS_CONFIG = "import type { NextConfig } from 'next'\n\nconst nextConfig: NextConfig = {\n  reactStrictMode: true,\n}\n\nexport default nextConfig\n"

function app(extra: Record<string, string | object> = {}): Record<string, string | object> {
  return {
    'package.json': { name: 'web', scripts: { dev: 'next dev', build: 'next build', start: 'next start' }, dependencies: { next: '^16.5.3', react: '19.2.0' } },
    'tsconfig.json': '{}\n',
    'next.config.ts': TS_CONFIG,
    'app/page.tsx': 'export default function Page() { return null }\n',
    ...extra,
  }
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  async function walk(dir: string): Promise<void> {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await walk(p)
      else out[path.relative(root, p)] = await fs.readFile(p, 'utf8')
    }
  }
  await walk(root)
  return out
}

describe('Next.js framework hook (ADR-335)', () => {
  it('writes the hook, the serverExternalPackages entry and the dependency; a second run changes nothing', async () => {
    const root = await tree(app())
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.framework).toBe('next')
    expect(plan.startUnplaced).toBeUndefined()
    expect(plan.envEdits).toEqual([])
    expect(plan.startPath?.edits.map((e) => [e.kind, path.relative(root, e.file), e.before])).toEqual([
      ['next-config', 'next.config.ts', '(none)'],
      ['framework-hook', 'instrumentation.js', '(none)'],
    ])
    expect(plan.dependencyEdits.map((d) => d.name)).toEqual(['@neat.is/otel-node'])

    expect((await javascriptInstaller.apply(plan)).outcome).toBe('instrumented')
    const hook = await read(root, 'instrumentation.js')
    expect(hook).toBe(renderNextHook('web', []))
    expect(hook).toContain("if (process.env.NEXT_RUNTIME !== 'nodejs') return")
    expect(hook).toContain("await import('@neat.is/otel-node/next')")
    expect(hook).toContain('registerNeat({ serviceName: "web" })')
    expect(await read(root, 'next.config.ts')).toBe(
      "import type { NextConfig } from 'next'\n\nconst nextConfig: NextConfig = {\n  serverExternalPackages: ['@neat.is/otel-node'],\n  reactStrictMode: true,\n}\n\nexport default nextConfig\n",
    )
    expect(JSON.parse(await read(root, 'package.json')).dependencies['@neat.is/otel-node']).toBeDefined()
    expect(await missing(root, '.env.neat')).toBe(true)

    const before = await snapshot(root)
    const again = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(again.startPath?.edits).toEqual([])
    expect(again.startPath?.carried.map((c) => path.relative(root, c.file))).toEqual(['instrumentation.js'])
    expect(again.dependencyEdits).toEqual([])
    expect((await javascriptInstaller.apply(again)).outcome).toBe('already-instrumented')
    expect(await snapshot(root)).toEqual(before)
  })

  it('puts the hook under src/ for the src layout, and writes .js in a JavaScript app as in a TypeScript one', async () => {
    const src = await tree(app({ 'app/page.tsx': '', 'src/app/page.tsx': 'export default function Page() { return null }\n' }))
    await fs.rm(path.join(src, 'app'), { recursive: true })
    const plan = await javascriptInstaller.plan(src, { project: 'shop' })
    expect(plan.startPath?.edits.find((e) => e.kind === 'framework-hook')?.file).toBe(path.join(src, 'src', 'instrumentation.js'))

    const js = await tree({
      'package.json': { name: 'site', dependencies: { next: '15.1.0' } },
      'next.config.mjs': 'const nextConfig = {}\nexport default nextConfig\n',
      'pages/index.js': 'export default function Page() { return null }\n',
    })
    const jsPlan = await javascriptInstaller.plan(js, { project: 'shop' })
    expect((await javascriptInstaller.apply(jsPlan)).outcome).toBe('instrumented')
    expect(await read(js, 'instrumentation.js')).toContain('serviceName: "site"')
    expect(await read(js, 'next.config.mjs')).toBe("const nextConfig = {\n  serverExternalPackages: ['@neat.is/otel-node'],\n}\nexport default nextConfig\n")
  })

  it('keeps the entries already in serverExternalPackages', async () => {
    const root = await tree(app({ 'next.config.js': "module.exports = {\n  serverExternalPackages: [\"sharp\", \"pino\"],\n}\n", 'next.config.ts': '' }))
    await fs.rm(path.join(root, 'next.config.ts'))
    const plan = await javascriptInstaller.plan(root, { project: 'shop' })
    await javascriptInstaller.apply(plan)
    expect(await read(root, 'next.config.js')).toBe('module.exports = {\n  serverExternalPackages: ["sharp", "pino", "@neat.is/otel-node"],\n}\n')
  })

  it('edits a multi-line list, keeping its trailing comma', () => {
    const res = addServerExternal("module.exports = {\n  serverExternalPackages: [\n    'sharp',\n  ],\n}\n")
    expect(res.kind).toBe('edit')
    if (res.kind === 'edit') expect(res.raw).toBe("module.exports = {\n  serverExternalPackages: [\n    'sharp', '@neat.is/otel-node',\n  ],\n}\n")
  })

  it('edits the object a wrapper is given only when it is typed as the Next config', () => {
    const typed = [
      "import type { NextConfig } from 'next'\nconst nextConfig: NextConfig = {\n  output: 'standalone',\n}\nexport default withSentryConfig(nextConfig, { silent: true })\n",
      "const nextConfig = {\n  output: 'standalone',\n} satisfies NextConfig\nexport default withSentryConfig(nextConfig, { silent: true })\n",
      "/** @type {import('next').NextConfig} */\nconst nextConfig = {\n  output: 'standalone',\n}\nmodule.exports = withBundleAnalyzer(nextConfig)\n",
    ]
    for (const raw of typed) {
      const res = addServerExternal(raw, raw.includes('NextConfig =') || raw.includes('satisfies') ? 'next.config.ts' : 'next.config.js')
      expect(res.kind, raw).toBe('edit')
      if (res.kind === 'edit') expect(res.raw).toContain("const nextConfig")
      if (res.kind === 'edit') expect(res.raw).toMatch(/= \{\n  serverExternalPackages: \['@neat\.is\/otel-node'\],\n  output: 'standalone',/)
    }
  })

  // The review's shapes (#2634): a plugin's own options must never get the entry.
  it.each([
    ['a curried wrapper', "const pwaConfig = { dest: 'public', register: true }\nconst nextConfig = { reactStrictMode: true }\nmodule.exports = withPWA(pwaConfig)(nextConfig)\n"],
    ['the config as a later argument', "const headers = { a: 1 }\nconst nextConfig = { reactStrictMode: true }\nexport default withX(headers, nextConfig)\n"],
    ['an untyped object passed to a wrapper', "const nextConfig = { reactStrictMode: true }\nexport default withSentryConfig(nextConfig, { silent: true })\n"],
    ['an inline object passed to a wrapper', 'export default withSentryConfig({ reactStrictMode: true }, {})\n'],
    ['a spread config', "const base = require('./base')\nmodule.exports = { ...base, images: {} }\n"],
    ['a function config', 'module.exports = (phase) => ({ reactStrictMode: true })\n'],
    ['a list from a variable', 'module.exports = { serverExternalPackages: externals }\n'],
    ['a shorthand list', 'const serverExternalPackages = []\nmodule.exports = { serverExternalPackages }\n'],
    ['a plugin list', 'export default withPlugins([a, b], {})\n'],
    ['two exports', 'module.exports = {}\nmodule.exports = { a: 1 }\n'],
    ['a config that does not parse', 'module.exports = { a: \n'],
  ])('leaves %s alone and writes nothing for the package', async (_name, config) => {
    expect(addServerExternal(config).kind).toBe('unrecognised')
    const root = await tree(app({ 'next.config.js': config, 'next.config.ts': '' }))
    await fs.rm(path.join(root, 'next.config.ts'))
    const before = await snapshot(root)
    const plan = await javascriptInstaller.plan(root, { project: 'shop' })
    expect(plan.startUnplaced).toBeDefined()
    expect(plan.startPath?.unplaced[0]?.command).toBe("serverExternalPackages: ['@neat.is/otel-node'],")
    expect((await javascriptInstaller.apply(plan)).outcome).toBe('start-unplaced')
    expect(await snapshot(root)).toEqual(before)
  })

  it('ignores a commented-out key and edits the real config', () => {
    const raw = "module.exports = {\n  // serverExternalPackages: ['x'],\n  reactStrictMode: true,\n}\n"
    const res = addServerExternal(raw)
    expect(res.kind).toBe('edit')
    if (res.kind === 'edit') {
      expect(res.raw).toBe("module.exports = {\n  serverExternalPackages: ['@neat.is/otel-node'],\n  // serverExternalPackages: ['x'],\n  reactStrictMode: true,\n}\n")
    }
  })

  it('the generated hook can never stop the app: the import is inside a try', () => {
    const hook = renderNextHook('web', [])
    expect(hook).toMatch(/try \{\n {4}const \{ registerNeat \} = await import\('@neat\.is\/otel-node\/next'\)\n {4}registerNeat\(\{ serviceName: "web" \}\)\n {2}\} catch \(err\) \{/)
  })

  // The shape a production Next.js app in a pnpm workspace has: a typed TS config with an import above it and an
  // existing list holding a scoped package. Generic names only.
  it('a pnpm workspace app with a typed TS config and an existing two-entry list (Next 16.5.1)', async () => {
    const config = [
      'import type { NextConfig } from "next";',
      'import { withContentlayer } from "./lib/content";',
      '',
      'const nextConfig: NextConfig = {',
      '  reactStrictMode: true,',
      '  serverExternalPackages: ["@acme/pdf-render", "sharp"],',
      '  images: { remotePatterns: [{ protocol: "https", hostname: "cdn.example.com" }] },',
      '};',
      '',
      'export default nextConfig;',
      '',
    ].join('\n')
    const root = await tree({
      'package.json': { name: 'mono', private: true, packageManager: 'pnpm@10.0.0' },
      'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'apps/web/package.json': { name: 'web', private: true, scripts: { dev: 'next dev', build: 'next build', start: 'next start' }, dependencies: { next: '16.5.1', react: '19.2.0', 'react-dom': '19.2.0' } },
      'apps/web/tsconfig.json': '{ "compilerOptions": { "strict": true } }\n',
      'apps/web/next.config.ts': config,
      'apps/web/app/page.tsx': 'export default function Page() { return null }\n',
      'node_modules/next/package.json': { name: 'next', version: '16.5.1' },
    })
    const web = path.join(root, 'apps/web')
    const plan = await javascriptInstaller.plan(web, { project: 'shop', serviceName: 'web', repoRoot: root })
    expect(plan.startUnplaced).toBeUndefined()
    expect(plan.startPath?.edits.map((e) => [e.kind, path.relative(root, e.file), e.before, e.after.split('\n')[0]])).toEqual([
      ['next-config', 'apps/web/next.config.ts', 'serverExternalPackages: ["@acme/pdf-render", "sharp"]', 'serverExternalPackages: ["@acme/pdf-render", "sharp", "@neat.is/otel-node"]'],
      ['framework-hook', 'apps/web/instrumentation.js', '(none)', "// Added by `neat init`: starts NEAT's OpenTelemetry tracing in the Next.js"],
    ])
    expect((await javascriptInstaller.apply(plan)).outcome).toBe('instrumented')
    expect(await read(root, 'apps/web/next.config.ts')).toBe(config.replace('"sharp"],', '"sharp", "@neat.is/otel-node"],'))
    expect(await read(root, 'apps/web/instrumentation.js')).toBe(renderNextHook('web', []))
    expect(JSON.parse(await read(root, 'apps/web/package.json')).dependencies['@neat.is/otel-node']).toBeDefined()
    expect(await missing(root, 'apps/web/src/instrumentation.js')).toBe(true)

    const again = await javascriptInstaller.plan(web, { project: 'shop', serviceName: 'web', repoRoot: root })
    expect(again.startPath?.edits).toEqual([])
    expect(again.dependencyEdits).toEqual([])
  })

  it('never merges into an existing instrumentation file', async () => {
    const root = await tree(app({ 'instrumentation.ts': "export function register() { console.log('mine') }\n" }))
    const before = await snapshot(root)
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.startPath?.unplaced.map((u) => [path.relative(root, u.file), u.reason])).toEqual([
      ['instrumentation.ts', 'the app already has an instrumentation file and NEAT does not merge into it; add this to its register()'],
    ])
    expect(plan.startPath?.unplaced[0]?.command).toContain("await import('@neat.is/otel-node/next')")
    expect((await javascriptInstaller.apply(plan)).outcome).toBe('start-unplaced')
    expect(await snapshot(root)).toEqual(before)
  })

  it('adds no second SDK to an app that declares @vercel/otel', async () => {
    const root = await tree(app({ 'package.json': { name: 'web', dependencies: { next: '^16.0.0', '@vercel/otel': '^1.10.0' } } }))
    const before = await snapshot(root)
    const plan = await javascriptInstaller.plan(root, { project: 'shop' })
    expect(plan.startPath?.unplaced[0]?.reason).toMatch(/declares @vercel\/otel/)
    expect((await javascriptInstaller.apply(plan)).outcome).toBe('start-unplaced')
    expect(await snapshot(root)).toEqual(before)
  })

  it('lists Next 13.4 to 14 as unplaced with both experimental settings, and earlier versions as having no hook', async () => {
    const root = await tree(app({ 'node_modules/next/package.json': { name: 'next', version: '14.2.35' } }))
    const plan = await javascriptInstaller.plan(root, { project: 'shop' })
    expect(plan.startUnplaced).toBeDefined()
    expect(plan.startPath?.unplaced[0]?.command).toBe(
      "experimental: { instrumentationHook: true, serverComponentsExternalPackages: ['@neat.is/otel-node'] }",
    )
    expect(nextHookSupport('16.5.3')).toBe('hook')
    expect(nextHookSupport('15.0.0')).toBe('hook')
    expect(nextHookSupport('13.4.0')).toBe('flagged')
    expect(nextHookSupport('13.3.4')).toBe('none')
    expect(nextHookSupport(null)).toBe('hook')
  })

  it('passes non-bundled instrumentations to the hook and the manifest', async () => {
    const root = await tree(app({ 'package.json': { name: 'web', dependencies: { next: '^16.5.3', '@prisma/client': '^6.1.0' } } }))
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.dependencyEdits.map((d) => d.name)).toEqual(['@neat.is/otel-node', '@prisma/instrumentation'])
    expect(plan.startPath?.edits.find((e) => e.kind === 'framework-hook')?.after).toContain(
      'instrumentations: ["@prisma/instrumentation#PrismaInstrumentation"]',
    )
  })

  it('fails the apply and restores every file when a hook appears after the plan', async () => {
    const root = await tree(app())
    const plan = await javascriptInstaller.plan(root, { project: 'shop' })
    await fs.writeFile(path.join(root, 'instrumentation.js'), '// added meanwhile\n')
    const before = await snapshot(root)
    await expect(javascriptInstaller.apply(plan)).rejects.toThrow(/never overwrites an instrumentation file/)
    const after = await snapshot(root)
    expect(after['neat-rollback.patch']).toContain('restored:')
    delete after['neat-rollback.patch']
    expect(after).toEqual(before)
  })
})
