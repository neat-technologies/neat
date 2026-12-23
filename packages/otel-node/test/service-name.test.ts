import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyNeatEnv, nearestPackage, serviceNameFromPackage } from '../src/env.js'

// ADR-322: a start NEAT placed runs with nothing sourced, so the preload names
// the service from package.json, as the installer and the extracted service do.

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'neat-otel-name-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), body)
  }
  return root
}

// The realworld app's own root manifest and project.json
// (gothinkster/node-express-realworld-example-app @ 30b68e1).
const REALWORLD = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../core/test/fixtures/node-start-path/nx-realworld',
)

describe('service name from the repo .neat/services.json', () => {
  it("takes the installer's extracted name over package.json for the root service", () => {
    const root = tree({
      'package.json': JSON.stringify({ name: '@api/source' }),
      '.neat/services.json': JSON.stringify({ '.': { name: 'apps-api' } }),
      'node_modules/some-runner/shim.js': '',
    })
    const env: Record<string, string | undefined> = {}
    applyNeatEnv(env, root, path.join(root, 'node_modules/some-runner/shim.js'))
    expect(env.OTEL_SERVICE_NAME).toBe('apps-api')
  })

  it("takes the deepest key containing the main module, before the working directory's", () => {
    const root = tree({
      '.neat/services.json': JSON.stringify({ '.': { name: 'root-svc' }, 'packages/api': { name: '@acme/api' } }),
      'packages/api/dist/main.js': '',
    })
    expect(serviceNameFromPackage({}, root, path.join(root, 'packages/api/dist/main.js'))).toBe('@acme/api')
    // A runner inside node_modules: the working directory decides.
    expect(serviceNameFromPackage({}, path.join(root, 'packages/api'), path.join(root, 'node_modules/.bin/ts-node'))).toBe('@acme/api')
    expect(serviceNameFromPackage({}, root, path.join(root, 'node_modules/.bin/ts-node'))).toBe('root-svc')
  })

  it('reads a bare string entry as its name', () => {
    const root = tree({ '.neat/services.json': JSON.stringify({ '.': 'py-api' }) })
    expect(serviceNameFromPackage({}, root, undefined)).toBe('py-api')
  })

  it('explicit env still wins', () => {
    const root = tree({ '.neat/services.json': JSON.stringify({ '.': { name: 'written' } }) })
    expect(serviceNameFromPackage({ OTEL_SERVICE_NAME: 'orders' }, root, undefined)).toBeUndefined()
  })
})

describe('service name from package.json (no services.json entry)', () => {
  it('names an Nx app from the workspace root it runs in, not from the Nx runner in node_modules', () => {
    const root = tree({
      'package.json': readFileSync(path.join(REALWORLD, 'package.json'), 'utf8'),
      'project.json': readFileSync(path.join(REALWORLD, 'project.json'), 'utf8'),
      'node_modules/@nx/js/package.json': JSON.stringify({ name: '@nx/js' }),
      'node_modules/@nx/js/src/executors/node/node-with-require-overrides.js': '',
      // Nx's generated build manifest; not what the extracted service is called.
      'dist/api/package.json': JSON.stringify({ name: 'api' }),
    })
    const env: Record<string, string | undefined> = {}
    applyNeatEnv(env, root, path.join(root, 'node_modules/@nx/js/src/executors/node/node-with-require-overrides.js'))
    expect(env.OTEL_SERVICE_NAME).toBe('@api/source')
  })

  it('names a monorepo package from its own directory (npm start -w runs it there)', () => {
    const root = tree({
      'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
      'packages/api/package.json': JSON.stringify({ name: '@acme/api' }),
      'packages/api/src/index.js': '',
    })
    expect(serviceNameFromPackage({}, path.join(root, 'packages/api'), path.join(root, 'packages/api/src/index.js'))).toBe(
      '@acme/api',
    )
  })

  it('under a workspace root, takes the package nearest the main module', () => {
    const root = tree({
      'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
      'packages/api/package.json': JSON.stringify({ name: '@acme/api' }),
      'packages/api/dist/main.js': '',
    })
    expect(serviceNameFromPackage({}, root, path.join(root, 'packages/api/dist/main.js'))).toBe('@acme/api')
    // A pnpm workspace root counts the same way.
    const pnpm = tree({
      'package.json': JSON.stringify({ name: 'root', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
      'apps/web/package.json': JSON.stringify({ name: 'web' }),
      'apps/web/server.js': '',
    })
    expect(serviceNameFromPackage({}, pnpm, path.join(pnpm, 'apps/web/server.js'))).toBe('web')
  })

  it("never takes a workspace root's name; leaves it unset when nothing else names the service", () => {
    const root = tree({
      'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
      'scripts/serve.js': '',
    })
    expect(serviceNameFromPackage({}, root, path.join(root, 'scripts/serve.js'))).toBeUndefined()
  })

  it('never takes a name from node_modules', () => {
    const root = tree({
      'package.json': JSON.stringify({ name: 'app' }),
      'node_modules/some-dep/package.json': JSON.stringify({ name: 'some-dep' }),
      'node_modules/some-dep/bin/run.js': '',
    })
    expect(serviceNameFromPackage({}, path.join(root, 'node_modules/some-dep'), path.join(root, 'node_modules/some-dep/bin/run.js'))).toBe('app')
    expect(nearestPackage(path.join(root, 'node_modules/some-dep/bin'))?.name).toBe('app')
  })

  it('a Dockerfile WORKDIR with its package.json names the service; one without names it by directory', () => {
    const app = tree({ 'package.json': JSON.stringify({ version: '1.0.0' }) })
    expect(serviceNameFromPackage({}, app, path.join(app, 'server.js'))).toBe(path.basename(app))
  })

  it('leaves an explicit OTEL_SERVICE_NAME or resource service.name alone', () => {
    const root = tree({ 'package.json': JSON.stringify({ name: 'app' }) })
    const named: Record<string, string | undefined> = { OTEL_SERVICE_NAME: 'orders' }
    applyNeatEnv(named, root, undefined)
    expect(named.OTEL_SERVICE_NAME).toBe('orders')
    const attrs: Record<string, string | undefined> = { OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=prod,service.name=orders' }
    applyNeatEnv(attrs, root, undefined)
    expect(attrs.OTEL_SERVICE_NAME).toBeUndefined()
  })
})

describe('non-bundled instrumentations from .neat/services.json', () => {
  it('fills NEAT_OTEL_INSTRUMENTATIONS from the file when env has none, and loads it', async () => {
    const { loadExtraInstrumentations } = await import('../src/env.js')
    const root = tree({
      'package.json': JSON.stringify({ name: '@api/source' }),
      '.neat/services.json': JSON.stringify({
        '.': { name: '@api/source', instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'], nxProject: 'api' },
      }),
      'node_modules/@prisma/instrumentation/package.json': JSON.stringify({ name: '@prisma/instrumentation', main: 'index.js' }),
      'node_modules/@prisma/instrumentation/index.js': 'class PrismaInstrumentation { constructor() { this.kind = "prisma" } }\nmodule.exports = { PrismaInstrumentation }\n',
    })
    const env: Record<string, string | undefined> = {}
    applyNeatEnv(env, root, path.join(root, 'dist/api/main.js'))
    expect(env.NEAT_OTEL_INSTRUMENTATIONS).toBe('@prisma/instrumentation#PrismaInstrumentation')
    const warnings: string[] = []
    const loaded = loadExtraInstrumentations(env.NEAT_OTEL_INSTRUMENTATIONS, root, (m) => warnings.push(m))
    expect(warnings).toEqual([])
    expect(loaded).toEqual([{ kind: 'prisma' }])
  })

  it('leaves an explicit NEAT_OTEL_INSTRUMENTATIONS alone', () => {
    const root = tree({
      '.neat/services.json': JSON.stringify({ '.': { name: 'api', instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'] } }),
    })
    const env: Record<string, string | undefined> = { NEAT_OTEL_INSTRUMENTATIONS: 'x#Y' }
    applyNeatEnv(env, root, undefined)
    expect(env.NEAT_OTEL_INSTRUMENTATIONS).toBe('x#Y')
  })
})

describe('Nx: the entry whose nxProject matches', () => {
  // A package-based Nx monorepo: the root declares workspaces, apps/api has its
  // own package.json and project.json. Nx runs the app from the root through
  // @nx/js's shim, with NX_TASK_TARGET_PROJECT and NX_WORKSPACE_ROOT set.
  function monorepo(withMap: boolean): string {
    return tree({
      'package.json': JSON.stringify({ name: 'acme-monorepo', private: true, workspaces: ['apps/*'] }),
      'nx.json': '{}',
      'apps/api/package.json': JSON.stringify({ name: 'api' }),
      'apps/api/project.json': JSON.stringify({ name: 'api', targets: { serve: { executor: '@nx/js:node' } } }),
      'node_modules/@nx/js/src/executors/node/node-with-require-overrides.js': '',
      ...(withMap
        ? {
            '.neat/services.json': JSON.stringify({
              'apps/api': { name: 'api', instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'], nxProject: 'api' },
            }),
          }
        : {}),
    })
  }
  const shim = (root: string) => path.join(root, 'node_modules/@nx/js/src/executors/node/node-with-require-overrides.js')

  it('names the project from NX_TASK_TARGET_PROJECT, not the root package', () => {
    const root = monorepo(true)
    const env: Record<string, string | undefined> = { NX_TASK_TARGET_PROJECT: 'api', NX_WORKSPACE_ROOT: root }
    applyNeatEnv(env, root, shim(root))
    expect(env.OTEL_SERVICE_NAME).toBe('api')
    expect(env.NEAT_OTEL_INSTRUMENTATIONS).toBe('@prisma/instrumentation#PrismaInstrumentation')
  })

  it('without the map, leaves the name unset rather than naming the root', () => {
    const root = monorepo(false)
    const env: Record<string, string | undefined> = { NX_TASK_TARGET_PROJECT: 'api', NX_WORKSPACE_ROOT: root }
    applyNeatEnv(env, root, shim(root))
    expect(env.OTEL_SERVICE_NAME).toBeUndefined()
  })

  it('explicit env still wins under Nx', () => {
    const root = monorepo(true)
    const env: Record<string, string | undefined> = { NX_TASK_TARGET_PROJECT: 'api', OTEL_SERVICE_NAME: 'orders', NEAT_OTEL_INSTRUMENTATIONS: 'x#Y' }
    applyNeatEnv(env, root, shim(root))
    expect(env.OTEL_SERVICE_NAME).toBe('orders')
    expect(env.NEAT_OTEL_INSTRUMENTATIONS).toBe('x#Y')
  })
})
