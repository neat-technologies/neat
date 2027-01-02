import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { javascriptInstaller } from '../src/installers/index.js'
import { FIRST_OTEL_NODE_WITH_NEXT, rangeMissesNextEntry } from '../src/installers/javascript.js'
import { addServerExternal, hookBlock, hookInsertPoint, nextHookSupport, renderNextHook, spliceHookBlock } from '../src/installers/next-hook.js'
import { startPathNextSteps } from '../src/installers/node-start-path.js'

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

  // The shape a production app's existing hook has: two imports, a register() that already branches on
  // NEXT_RUNTIME, and an onRequestError export. Generic names only.
  const EXISTING_HOOK = `import type { Instrumentation } from "next";
import { logger } from "./lib/logger";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    logger.info("server instrumentation registered");
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    logger.info("edge instrumentation registered");
  }
}

export const onRequestError: Instrumentation.onRequestError = async (
  err,
  request,
  context,
) => {
  logger.info(
    \`request error on \${request.method} \${request.path} (\${context.routeType})\`,
  );
  void err;
};
`

  it('puts its block first in an existing register(), with next.config and package.json in the same run', async () => {
    const root = await tree(app({ 'instrumentation.ts': EXISTING_HOOK }))
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.startUnplaced).toBeUndefined()
    expect(plan.startPath?.edits.map((e) => [e.kind, path.relative(root, e.file), e.before])).toEqual([
      ['next-config', 'next.config.ts', '(none)'],
      ['hook-insert', 'instrumentation.ts', '(none)'],
    ])
    expect(plan.dependencyEdits.map((d) => d.name)).toEqual(['@neat.is/otel-node'])
    expect((await javascriptInstaller.apply(plan)).outcome).toBe('instrumented')

    const block = [
      "  // Added by `neat init`: starts NEAT's OpenTelemetry tracing (sdk-install.md, Framework hooks).",
      '  if (process.env.NEXT_RUNTIME === "nodejs") {',
      '    try {',
      '      // eslint-disable-next-line',
      '      const { registerNeat } = require("@neat.is/otel-node/next");',
      '      registerNeat({ serviceName: "web" });',
      '    } catch (err) {',
      '      console.warn("[neat] tracing not started: " + String(err));',
      '    }',
      '  }',
    ].join('\n')
    // Every other byte is left alone: the block goes right after register()'s `{`.
    expect(await read(root, 'instrumentation.ts')).toBe(EXISTING_HOOK.replace('export async function register() {\n', `export async function register() {\n${block}\n`))
    expect(await read(root, 'next.config.ts')).toContain("serverExternalPackages: ['@neat.is/otel-node'],")
    expect(JSON.parse(await read(root, 'package.json')).dependencies['@neat.is/otel-node']).toBeDefined()
    expect(await missing(root, 'instrumentation.js')).toBe(true)

    const before = await snapshot(root)
    const again = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(again.startPath?.edits).toEqual([])
    expect(again.startPath?.carried.map((c) => path.relative(root, c.file))).toEqual(['instrumentation.ts'])
    expect((await javascriptInstaller.apply(again)).outcome).toBe('already-instrumented')
    expect(await snapshot(root)).toEqual(before)
  })

  it('follows the file: single quotes and no semicolons, and an empty register() body', () => {
    const raw = "import { a } from './a'\n\nexport function register() {}\n"
    const point = hookInsertPoint(raw, 'instrumentation.ts')
    expect(typeof point).toBe('object')
    if (typeof point === 'string') return
    const out = spliceHookBlock(raw, point, hookBlock('web', [], point.indent, point.style))
    expect(out).toContain("\nexport function register() {\n  // Added by `neat init`")
    expect(out).toContain("const { registerNeat } = require('@neat.is/otel-node/next')\n")
    expect(out).toMatch(/\n {2}\}\n\}\n$/)
  })

  it.each([
    ['an arrow function', 'export const register = async () => {\n  console.log(1)\n}\n'],
    ['a re-export', "export { register } from './otel'\n"],
    ['a local function re-exported', 'async function register() {}\nexport { register }\n'],
    ['two register exports', 'export async function register() {}\nexport { register as other, register }\n'],
    ['a file that does not parse', 'export async function register( {\n'],
    ['@vercel/otel set up', "import { registerOTel } from '@vercel/otel'\nexport function register() {\n  registerOTel({ serviceName: 'web' })\n}\n"],
    ['another tracer imported', "export async function register() {\n  if (process.env.NEXT_RUNTIME === 'nodejs') await import('@sentry/nextjs')\n}\n"],
  ])('leaves %s alone, writes nothing for the app, and gives the lines to add', async (_name, hook) => {
    const root = await tree(app({ 'instrumentation.ts': hook }))
    const before = await snapshot(root)
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.startUnplaced).toBeDefined()
    const u = plan.startPath?.unplaced[0]
    expect(u?.reason).toMatch(/so NEAT changed nothing; add these lines as the first statement of its register\(\), add '@neat\.is\/otel-node' to serverExternalPackages/)
    expect(u?.command).toContain("const { registerNeat } = require('@neat.is/otel-node/next')")
    expect(u?.command).toContain("registerNeat({ serviceName: 'web' })")
    expect((await javascriptInstaller.apply(plan)).outcome).toBe('start-unplaced')
    expect(await snapshot(root)).toEqual(before)
    // The next steps print the lines themselves, not only the reason.
    const steps = startPathNextSteps([{ ...plan.startPath!, serviceDir: root, notAttached: [] }]).join('\n')
    expect(steps).toContain("const { registerNeat } = require('@neat.is/otel-node/next')")
  })

  // Another tracer that starts outside the hook's own text (#2640 review): NEAT's provider registering first would
  // stop it tracing, so nothing is written and the lines are printed.
  it.each([
    [
      'the Sentry wizard shape, declared in package.json',
      {
        'package.json': { name: 'web', dependencies: { next: '^16.5.3', '@sentry/nextjs': '^9.0.0' } },
        'instrumentation.ts': "export async function register() {\n  if (process.env.NEXT_RUNTIME === 'nodejs') {\n    await import('./sentry.server.config')\n  }\n}\n",
        'sentry.server.config.ts': "import * as Sentry from '@sentry/nextjs'\nSentry.init({ dsn: process.env.SENTRY_DSN })\n",
      },
      /declares @sentry\/nextjs/,
    ],
    [
      'the Sentry wizard shape, declared at the workspace root only',
      {
        'instrumentation.ts': "export async function register() {\n  if (process.env.NEXT_RUNTIME === 'nodejs') {\n    await import('./sentry.server.config')\n  }\n}\n",
        'sentry.server.config.ts': "import * as Sentry from '@sentry/nextjs'\nSentry.init({ dsn: process.env.SENTRY_DSN })\n",
      },
      /loads sentry\.server\.config\.ts, which starts @sentry\/nextjs/,
    ],
    [
      'an ./otel module that starts its own SDK',
      {
        'instrumentation.ts': "import { startOtel } from './otel'\nexport function register() {\n  startOtel()\n}\n",
        'otel/index.ts': "import { NodeSDK } from '@opentelemetry/sdk-node'\nexport function startOtel() { new NodeSDK({}).start() }\n",
      },
      /loads otel\/index\.ts, which starts @opentelemetry\/sdk-node/,
    ],
  ])('%s: nothing written, lines printed', async (_name, files, reason) => {
    const root = await tree(app(files as Record<string, string | object>))
    const before = await snapshot(root)
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.startUnplaced).toBeDefined()
    expect(plan.startPath?.unplaced[0]?.reason).toMatch(reason)
    expect(plan.startPath?.unplaced[0]?.command).toContain("require('@neat.is/otel-node/next')")
    expect((await javascriptInstaller.apply(plan)).outcome).toBe('start-unplaced')
    expect(await snapshot(root)).toEqual(before)
  })

  it('a hand-written reporter that only names SENTRY_DSN is no tracer: NEAT still adds its block', async () => {
    const root = await tree(
      app({
        'instrumentation.ts': "import { report } from './lib/report'\nexport async function register() {\n  report('up')\n}\n",
        'lib/report.ts': "const dsn = process.env.SENTRY_DSN\nexport function report(m: string) { if (dsn) void fetch(dsn, { method: 'POST', body: m }) }\n",
      }),
    )
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.startUnplaced).toBeUndefined()
    expect(plan.startPath?.edits.map((e) => e.kind)).toContain('hook-insert')
  })

  // A driver Next bundles never passes through NEAT's hooks, so its calls go unseen (postgres.js through a
  // transpiled workspace package gave no spans until it was external).
  it('keeps the traced packages the app and its workspace packages use out of the bundle, and only those', async () => {
    const root = await tree(
      app({
        'package.json': {
          name: 'web',
          dependencies: { next: '^16.5.3', '@mono/db': 'workspace:*', pg: '^8.13.1', 'drizzle-orm': '^0.38.3', stripe: '^17.0.0' },
        },
        'node_modules/@mono/db/package.json': { name: '@mono/db', dependencies: { postgres: '^3.4.7', ioredis: '>=4' } },
        // What the install put under the workspace package (pnpm: only it can resolve them): the app gets these
        // versions, never what \`>=4\` resolves to.
        'node_modules/@mono/db/node_modules/postgres/package.json': { name: 'postgres', version: '3.4.7' },
        'node_modules/@mono/db/node_modules/ioredis/package.json': { name: 'ioredis', version: '5.4.1' },
        'node_modules/next/package.json': { name: 'next', version: '16.5.3' },
        'node_modules/next/dist/lib/server-external-packages.jsonc': '[\n  // Next keeps these external itself\n  "pg",\n  "@prisma/client"\n]\n',
      }),
    )
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    const config = plan.startPath?.edits.find((e) => e.kind === 'next-config')
    expect(config?.packages).toEqual(['@neat.is/otel-node', 'ioredis', 'postgres'])
    expect(config?.after).toBe("serverExternalPackages: ['@neat.is/otel-node', 'ioredis', 'postgres'],")
    // Only a workspace package declares them, so the app gets them too, at that package's range (webpack keeps a
    // package external only when it resolves from the app).
    expect(plan.dependencyEdits.filter((d) => d.name !== '@neat.is/otel-node').map((d) => [d.kind, d.name, d.version])).toEqual([
      ['add', 'ioredis', '^5.4.1'],
      ['add', 'postgres', '^3.4.7'],
    ])
    await javascriptInstaller.apply(plan)
    expect(await read(root, 'next.config.ts')).toContain("serverExternalPackages: ['@neat.is/otel-node', 'ioredis', 'postgres'],")
    const again = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(again.startPath?.edits).toEqual([])
  })

  it('reads a workspace package npm and Yarn link in with a plain range, and keeps its driver out of the bundle (#2727)', async () => {
    const root = await tree({
      'package.json': { name: 'web', scripts: { build: 'next build' }, dependencies: { next: '15.5.4', '@mono/db': '*' } },
      'next.config.mjs': 'export default {}\n',
      'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
      // npm hoisted the driver where the app resolves it.
      'node_modules/postgres/package.json': { name: 'postgres', version: '3.4.7' },
      // The workspace package's own folder, outside any node_modules.
      'workspace/db/package.json': { name: '@mono/db', version: '1.0.0', dependencies: { postgres: '^3.4.7' } },
    })
    await fs.mkdir(path.join(root, 'node_modules/@mono'), { recursive: true })
    await fs.symlink(path.join(root, 'workspace/db'), path.join(root, 'node_modules/@mono/db'))
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.startPath?.edits.find((e) => e.kind === 'next-config')?.packages).toEqual(['@neat.is/otel-node', 'postgres'])
  })

  it('never takes a registry package written as a plain range for a workspace package (#2727)', async () => {
    const root = await tree({
      'package.json': { name: 'web', scripts: { build: 'next build' }, dependencies: { next: '15.5.4', 'some-lib': '*' } },
      'next.config.mjs': 'export default {}\n',
      'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
      'node_modules/some-lib/package.json': { name: 'some-lib', version: '1.0.0', dependencies: { postgres: '^3.4.7' } },
    })
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.startPath?.edits.find((e) => e.kind === 'next-config')?.packages).toEqual(['@neat.is/otel-node'])
  })

  it("says plainly what NEAT can't see yet for a library the app uses (#2728: Neon's Pool)", async () => {
    const root = await tree({
      'package.json': { name: 'web', scripts: { build: 'next build' }, dependencies: { next: '15.5.4', '@neondatabase/serverless': '^0.10.0' } },
      'next.config.mjs': 'export default {}\n',
      'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
      'app/api/db/route.ts': "import { Pool } from '@neondatabase/serverless'\nexport const pool = new Pool()\n",
    })
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect((plan.warnings ?? []).join('\n')).toContain("NEAT can't see queries made with @neondatabase/serverless's Pool or Client in this setup yet, only those made with neon() (#2728).")
  })

  it('says nothing about Neon for an app that only uses neon(), which NEAT sees (#2728)', async () => {
    const root = await tree({
      'package.json': { name: 'web', scripts: { build: 'next build' }, dependencies: { next: '15.5.4', '@neondatabase/serverless': '^0.10.0' } },
      'next.config.mjs': 'export default {}\n',
      'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
      'app/api/db/route.ts': "import { neon } from '@neondatabase/serverless'\nexport const sql = neon(process.env.DATABASE_URL!)\n",
    })
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect((plan.warnings ?? []).join('\n')).not.toContain('@neondatabase/serverless')
  })

  it('never reads a package linked in from outside the repository as a workspace package (#2727)', async () => {
    const outside = await tree({ 'package.json': { name: '@me/tools', version: '1.0.0', dependencies: { postgres: '^3.4.7' } } })
    const root = await tree({
      'package-lock.json': '{}',
      'package.json': { name: 'web', scripts: { build: 'next build' }, dependencies: { next: '15.5.4', '@me/tools': '*' } },
      'next.config.mjs': 'export default {}\n',
      'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
    })
    await fs.mkdir(path.join(root, 'node_modules/@me'), { recursive: true })
    await fs.symlink(outside, path.join(root, 'node_modules/@me/tools'))
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.startPath?.edits.find((e) => e.kind === 'next-config')?.packages).toEqual(['@neat.is/otel-node'])
  })

  for (const range of ['file:', 'link:', 'portal:']) {
    it(`never reads a ${range} package whose real path is outside the repository (#2727 review)`, async () => {
      const outside = await tree({ 'package.json': { name: '@me/tools', version: '1.0.0', dependencies: { postgres: '^3.4.7' } } })
      const root = await tree({
        'package-lock.json': '{}',
        'package.json': { name: 'web', scripts: { build: 'next build' }, dependencies: { next: '15.5.4', '@me/tools': `${range}${outside}` } },
        'next.config.mjs': 'export default {}\n',
        'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
      })
      await fs.mkdir(path.join(root, 'node_modules/@me'), { recursive: true })
      await fs.symlink(outside, path.join(root, 'node_modules/@me/tools'))
      const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
      expect(plan.startPath?.edits.find((e) => e.kind === 'next-config')?.packages).toEqual(['@neat.is/otel-node'])
      expect(plan.dependencyEdits.map((d) => d.name)).not.toContain('postgres')
    })

    it(`still reads a ${range} package inside the repository (#2727 review)`, async () => {
      const root = await tree({
        'package-lock.json': '{}',
        'package.json': { name: 'web', scripts: { build: 'next build' }, dependencies: { next: '15.5.4', '@mono/db': `${range}./workspace/db` } },
        'next.config.mjs': 'export default {}\n',
        'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
        'node_modules/postgres/package.json': { name: 'postgres', version: '3.4.7' },
        'workspace/db/package.json': { name: '@mono/db', version: '1.0.0', dependencies: { postgres: '^3.4.7' } },
      })
      await fs.mkdir(path.join(root, 'node_modules/@mono'), { recursive: true })
      await fs.symlink(path.join(root, 'workspace/db'), path.join(root, 'node_modules/@mono/db'))
      const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
      expect(plan.startPath?.edits.find((e) => e.kind === 'next-config')?.packages).toEqual(['@neat.is/otel-node', 'postgres'])
    })
  }

  it('says so when an npm workspace package is not installed yet, rather than skipping it (#2727)', async () => {
    const root = await tree({
      'package.json': { name: 'mono', private: true, workspaces: ['apps/*', 'packages/*'] },
      'apps/web/package.json': { name: 'web', scripts: { build: 'next build' }, dependencies: { next: '15.5.4', '@mono/db': '*' } },
      'apps/web/next.config.mjs': 'export default {}\n',
      'packages/db/package.json': { name: '@mono/db', version: '1.0.0', dependencies: { postgres: '^3.4.7' } },
      'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
    })
    const plan = await javascriptInstaller.plan(path.join(root, 'apps/web'), { project: 'shop', serviceName: 'web' })
    expect((plan.warnings ?? []).join('\n')).toContain("the workspace package @mono/db isn't installed")
  })

  it('treats a Next app with no next.config as a Next app, and creates one holding only serverExternalPackages (#2711)', async () => {
    const root = await tree({
      'package.json': { name: 'web', scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '15.5.4', react: '19.1.1' } },
      'app/page.js': 'export default function P() { return null }\n',
      'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
    })
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.libOnly).toBeFalsy()
    const created = plan.startPath?.edits.find((e) => e.kind === 'framework-hook' && e.file.endsWith('next.config.mjs'))
    expect(created?.after).toContain("serverExternalPackages: ['@neat.is/otel-node'],")
    expect(plan.startPath?.edits.some((e) => e.kind === 'framework-hook' && e.file.endsWith('instrumentation.js'))).toBe(true)
    await javascriptInstaller.apply(plan)
    expect(await read(root, 'next.config.mjs')).toContain("serverExternalPackages: ['@neat.is/otel-node'],")
    const again = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(again.startPath?.edits).toEqual([])
  })

  it('takes a package for a Next app only when it has a config or runs the next CLI (#2711)', async () => {
    const lib = await tree({ 'package.json': { name: 'ui', dependencies: { next: '15.5.4' } }, 'index.js': 'module.exports = {}\n' })
    const plan = await javascriptInstaller.plan(lib, { project: 'shop', serviceName: 'ui' })
    expect(plan.startPath?.edits.some((e) => e.file.endsWith('next.config.mjs'))).toBeFalsy()
  })

  it('never skips an app in silence: one plain sentence says why and what it needs (#2711)', async () => {
    const { skippedAppNote } = await import('../src/installers/javascript.js')
    const withStart = await tree({ 'package.json': { name: 'svc', scripts: { start: 'node dist/server.js' } } })
    expect(await skippedAppNote(withStart)).toMatch(/looks like an app \(its start script runs `node dist\/server\.js`\), but NEAT found nothing there it can attach to, so it won't be traced\./)
    const nuxt = await tree({ 'package.json': { name: 'site', scripts: { dev: 'nuxt dev' }, dependencies: { nuxt: '^3.15.0' } } })
    expect(await skippedAppNote(nuxt)).toContain('Add a nuxt.config file, then re-run `neat init --apply`.')
    const library = await tree({ 'package.json': { name: 'utils', dependencies: { lodash: '^4.17.21' } } })
    expect(await skippedAppNote(library)).toBeNull()
    // A library's dev script that only builds or shows stories isn't a server (#2718 review).
    for (const dev of ['tsup --watch', 'storybook dev -p 6006', 'tsc -w']) {
      const lib = await tree({ 'package.json': { name: 'lib', scripts: { dev } } })
      expect(await skippedAppNote(lib)).toBeNull()
    }
    // One that runs a server is.
    for (const dev of ['tsx watch src/server.ts', 'nodemon index.js', 'next dev']) {
      const svc = await tree({ 'package.json': { name: 'svc', scripts: { dev } } })
      expect(await skippedAppNote(svc)).toContain(`its start script runs \`${dev}\``)
    }
  })

  it('adds a driver Next keeps external itself to the app when only a workspace package declares it (#2704)', async () => {
    const root = await tree(
      app({
        'package.json': { name: 'web', dependencies: { next: '15.5.4', '@mono/db': 'workspace:*' } },
        'node_modules/@mono/db/package.json': { name: '@mono/db', dependencies: { pg: '8.13.1', mongodb: '^6.12.0', '@prisma/client': '^6.2.1' } },
        'node_modules/@mono/db/node_modules/pg/package.json': { name: 'pg', version: '8.13.1' },
        'node_modules/@mono/db/node_modules/mongodb/package.json': { name: 'mongodb', version: '6.12.0' },
        'node_modules/@mono/db/node_modules/@prisma/client/package.json': { name: '@prisma/client', version: '6.2.1' },
        'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
        'node_modules/next/dist/lib/server-external-packages.json': JSON.stringify(['pg', 'mongodb', '@prisma/client']),
      }),
    )
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    // Next keeps them external itself, so no serverExternalPackages entry...
    expect(plan.startPath?.edits.find((e) => e.kind === 'next-config')?.packages).toEqual(['@neat.is/otel-node'])
    // ...but webpack does so only when they resolve from the app, so the app gets them, at the installed versions.
    expect(plan.dependencyEdits.filter((d) => d.name !== '@neat.is/otel-node').map((d) => [d.kind, d.name, d.version])).toEqual([
      ['add', '@prisma/client', '^6.2.1'],
      ['add', 'mongodb', '^6.12.0'],
      ['add', 'pg', '8.13.1'],
    ])
  })

  describe('never a guess about the driver the app gets (#2704 review)', () => {
    const base = (extra: Record<string, unknown>, deps: Record<string, string> = { '@mono/db': 'workspace:*' }) =>
      tree(app({
        'package.json': { name: 'web', dependencies: { next: '15.5.4', ...deps } },
        'node_modules/next/package.json': { name: 'next', version: '15.5.4' },
        'node_modules/next/dist/lib/server-external-packages.json': JSON.stringify(['pg']),
        ...extra,
      }))
    const added = async (root: string) => {
      const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
      return { deps: plan.dependencyEdits.filter((d) => d.name !== '@neat.is/otel-node').map((d) => `${d.name}@${d.version}`), warnings: plan.warnings ?? [] }
    }

    it('adds nothing when the driver already resolves from the app, as npm and Yarn hoist it', async () => {
      const r = await added(await base({
        'node_modules/@mono/db/package.json': { name: '@mono/db', dependencies: { pg: '^8.13.1', postgres: '^3.4.7' } },
        'node_modules/pg/package.json': { name: 'pg', version: '8.13.1' },
        'node_modules/postgres/package.json': { name: 'postgres', version: '3.4.7' },
      }))
      expect(r.deps).toEqual([])
    })

    it('says so when the app and a workspace package each have their own copy, as npm nests one (#2727)', async () => {
      const r = await added(await base({
        'node_modules/@mono/db/package.json': { name: '@mono/db', dependencies: { mongodb: '6.12.0' } },
        'node_modules/@mono/db/node_modules/mongodb/package.json': { name: 'mongodb', version: '6.12.0' },
        'node_modules/mongodb/package.json': { name: 'mongodb', version: '6.12.0' },
      }))
      expect(r.deps).toEqual([])
      expect(r.warnings.join('\n')).toMatch(/mongodb is installed twice, once for the app and once under @mono\/db, so a webpack build bundles the copy under @mono\/db/)
    })

    it('says nothing when the app and the workspace package share one copy', async () => {
      const r = await added(await base({
        'node_modules/@mono/db/package.json': { name: '@mono/db', dependencies: { mongodb: '6.12.0' } },
        'node_modules/mongodb/package.json': { name: 'mongodb', version: '6.12.0' },
      }))
      expect(r.warnings.join('\n')).not.toContain('installed twice')
    })

    it('adds nothing for two workspace packages on different majors, and says what to do', async () => {
      const r = await added(await base({
        'node_modules/@mono/db/package.json': { name: '@mono/db', dependencies: { pg: '^8.13.1' } },
        'node_modules/@mono/db/node_modules/pg/package.json': { name: 'pg', version: '8.13.1' },
        'node_modules/@mono/legacy/package.json': { name: '@mono/legacy', dependencies: { pg: '^7.18.2' } },
        'node_modules/@mono/legacy/node_modules/pg/package.json': { name: 'pg', version: '7.18.2' },
      }, { '@mono/db': 'workspace:*', '@mono/legacy': 'workspace:*' }))
      expect(r.deps).toEqual([])
      expect(r.warnings.join('\n')).toMatch(/@mono\/db uses pg 8\.13\.1 and @mono\/legacy uses pg 7\.18\.2, so NEAT couldn't pick one/)
    })

    it('writes no loose range for a driver that is not installed: it asks for an install', async () => {
      const r = await added(await base({ 'node_modules/@mono/db/package.json': { name: '@mono/db', dependencies: { pg: '>=8' } } }))
      expect(r.deps).toEqual([])
      expect(r.warnings.join('\n')).toMatch(/pg, which @mono\/db uses, isn't installed.*Install, then re-run `neat init --apply`/)
    })
  })

  it('says so when a workspace package is not installed yet, since its drivers could not be checked', async () => {
    const root = await tree(app({ 'package.json': { name: 'web', dependencies: { next: '^16.5.3', '@mono/db': 'workspace:*' } } }))
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.warnings?.join('\n')).toMatch(/the workspace package @mono\/db isn't installed, so NEAT couldn't check whether it uses a database driver/)
  })

  it('names a custom server in one line, with the start command that traces its own routes from the first request', async () => {
    const root = await tree(app({ 'package.json': { name: 'web', scripts: { start: 'node server.js', build: 'next build' }, dependencies: { next: '^16.5.3' } } }))
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.warnings).toEqual([
      `${root}: \`start\` runs a custom server (server.js); its own routes are traced only once http is loaded after startup. To trace them from the first request, start it with: NODE_OPTIONS="--require @neat.is/otel-node/register" node server.js`,
    ])
  })

  it('adds the missing traced packages to a list that already has NEAT', async () => {
    const res = addServerExternal("module.exports = {\n  serverExternalPackages: ['@neat.is/otel-node'],\n}\n", 'next.config.js', ['@neat.is/otel-node', 'postgres'])
    expect(res.kind).toBe('edit')
    if (res.kind === 'edit') expect(res.after).toBe("serverExternalPackages: ['@neat.is/otel-node', 'postgres']")
  })

  it('raises only a range that could resolve to an otel-node without /next, keeping its style', async () => {
    const floor = FIRST_OTEL_NODE_WITH_NEXT
    for (const [declared, raised] of [
      ['^0.13.2', '^'],
      ['^0.14.0', '^'],
      ['0.14.5', 'exact'],
      [`^${floor}`, undefined],
      [floor, undefined],
      ['^0.15.0', undefined],
      ['workspace:*', undefined],
    ] as const) {
      const root = await tree(app({ 'package.json': { name: 'web', dependencies: { next: '^16.5.3', '@neat.is/otel-node': declared } } }))
      const plan = await javascriptInstaller.plan(root, { project: 'shop' })
      const dep = plan.dependencyEdits.find((d) => d.name === '@neat.is/otel-node')
      if (raised === undefined) expect(dep, declared).toBeUndefined()
      else {
        expect(dep, declared).toMatchObject({ kind: 'upgrade', fromVersion: declared })
        // An exact version stays exact; a range stays a range, at or above the first version with /next.
        if (raised === 'exact') expect(dep!.version).toMatch(/^\d+\.\d+\.\d+$/)
        else expect(dep!.version).toMatch(/^\^\d+\.\d+\.\d+$/)
        expect(rangeMissesNextEntry(dep!.version)).toBe(false)
      }
    }
  })

  it('a start script that preloads another tracer is another tracer', async () => {
    const root = await tree(
      app({
        'package.json': {
          name: 'web',
          scripts: { start: 'node --require @opentelemetry/auto-instrumentations-node/register ./node_modules/.bin/next start' },
          dependencies: { next: '^16.5.3' },
        },
      }),
    )
    const before = await snapshot(root)
    const plan = await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' })
    expect(plan.startPath?.unplaced[0]?.reason).toMatch(/@opentelemetry\/auto-instrumentations-node\/register \(preloaded by its `start` script\)/)
    expect((await javascriptInstaller.apply(plan)).outcome).toBe('start-unplaced')
    expect(await snapshot(root)).toEqual(before)
  })

  it('keeps a CRLF hook CRLF, and edits a .mjs hook the same way', async () => {
    const crlf = EXISTING_HOOK.replace(/\n/g, '\r\n')
    const root = await tree(app({ 'instrumentation.ts': crlf }))
    await javascriptInstaller.apply(await javascriptInstaller.plan(root, { project: 'shop', serviceName: 'web' }))
    const out = await read(root, 'instrumentation.ts')
    expect(out).toContain('registerNeat')
    expect(out.replace(/\r\n/g, '')).not.toContain('\n')

    const mjs = await tree(app({ 'instrumentation.mjs': "export async function register() {\n  console.log('mine')\n}\n" }))
    const plan = await javascriptInstaller.plan(mjs, { project: 'shop', serviceName: 'web' })
    expect(plan.startPath?.edits.map((e) => [e.kind, path.relative(mjs, e.file)])).toContainEqual(['hook-insert', 'instrumentation.mjs'])
    await javascriptInstaller.apply(plan)
    expect(await read(mjs, 'instrumentation.mjs')).toMatch(/^export async function register\(\) \{\n {2}\/\/ Added by `neat init`[\s\S]*require\('@neat\.is\/otel-node\/next'\)[\s\S]*\n {2}console\.log\('mine'\)\n\}\n$/)
  })

  it('two hook files: nothing is written, and both are named', async () => {
    const root = await tree(app({ 'instrumentation.ts': 'export function register() {}\n', 'src/instrumentation.js': 'export function register() {}\n' }))
    const plan = await javascriptInstaller.plan(root, { project: 'shop' })
    expect(plan.startPath?.unplaced.map((u) => path.relative(root, u.file)).sort()).toEqual(['instrumentation.ts', 'src/instrumentation.js'])
    expect(plan.startUnplaced).toBeDefined()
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

// The range the installer writes for @neat.is/otel-node is `^<core's version>` (attachPackageRange). The release
// bumps core and otel-node together, so that range can only resolve to an otel-node with the /next entry the hook
// loads, never an older one without it. This keeps the two in step on main.
describe('the otel-node range the hook depends on', () => {
  it('core and otel-node share a version, and otel-node exports ./next with types', async () => {
    const core = JSON.parse(await fs.readFile(path.join(__dirname, '../package.json'), 'utf8'))
    const otel = JSON.parse(await fs.readFile(path.join(__dirname, '../../otel-node/package.json'), 'utf8'))
    expect(otel.version).toBe(core.version)
    expect(otel.exports['./next']).toEqual({
      import: { types: './next.d.ts', default: './next.mjs' },
      require: { types: './next.d.cts', default: './next.cjs' },
    })
    // Every public entry has types for import and for require (a strict TypeScript app failed TS7016 on /register).
    for (const [entry, conditions] of Object.entries(otel.exports as Record<string, Record<string, { types?: string }>>)) {
      expect(conditions.import?.types, `${entry} import`).toBeDefined()
      expect(conditions.require?.types, `${entry} require`).toBeDefined()
    }
    expect(otel.files).toEqual(expect.arrayContaining(['next.cjs', 'next.mjs', 'next.d.ts', 'next.d.cts', 'register.d.ts', 'register.d.cts']))
  })
})
