import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileId, serviceId, symbolId } from '@neat.is/types'
import { discoverServices } from '../src/extract/services.js'
import { extractFromDirectory } from '../src/extract.js'
import { getGraph, resetGraph } from '../src/graph.js'
import { drainExtractionErrors } from '../src/extract/errors.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(__dirname, 'fixtures')

async function write(root: string, rel: string, body: string): Promise<void> {
  const file = path.join(root, rel)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, body)
}

// #2270: a root package.json with `workspaces` used to stop discovery at the JS
// members, so a polyglot repo lost every non-JS service. The fixture is a trimmed
// copy of fastapi/full-stack-fastapi-template: JS workspaces `frontend` and
// `packages/*` at the root, a uv-workspace root pyproject.toml with no [project],
// and the FastAPI backend in backend/ with its own pyproject.toml and Dockerfile.
describe('discoverServices on a JS workspace root with non-JS services', () => {
  const originalScanDepth = process.env.NEAT_SCAN_DEPTH
  let tmp: string | undefined

  beforeEach(() => {
    delete process.env.NEAT_SCAN_DEPTH
  })

  afterEach(async () => {
    if (originalScanDepth === undefined) delete process.env.NEAT_SCAN_DEPTH
    else process.env.NEAT_SCAN_DEPTH = originalScanDepth
    if (tmp) await fs.rm(tmp, { recursive: true, force: true })
    tmp = undefined
    vi.restoreAllMocks()
  })

  it('discovers the JS members and the Python backend, and not the uv workspace root', async () => {
    const root = path.join(FIXTURES, 'polyglot-js-workspace')
    const services = await discoverServices(root)
    expect(services.map((s) => s.node.name).sort()).toEqual(['app', 'emails', 'frontend'])

    const app = services.find((s) => s.node.name === 'app')!
    expect(app.node.language).toBe('python')
    expect(app.node.repoPath).toBe('backend')
    expect(app.node.dependencies).toHaveProperty('fastapi')
    expect(services.find((s) => s.node.name === 'frontend')!.node.repoPath).toBe('frontend')
    expect(services.find((s) => s.node.name === 'emails')!.node.repoPath).toBe(
      path.join('packages', 'react-email'),
    )
    // No service sits at the root, so nothing nests another one.
    for (const s of services) expect(s.excludeDirs ?? []).toEqual([])
  })

  it('discovers a Dockerfile-declared service and a Go module beside the members', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-polyglot-ws-'))
    await write(tmp, 'package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['web'] }))
    await write(tmp, 'web/package.json', JSON.stringify({ name: 'web', scripts: { dev: 'vite' } }))
    await write(tmp, 'worker/Dockerfile', 'FROM python:3.12\nCMD ["python", "main.py"]\n')
    await write(tmp, 'worker/main.py', 'print("hi")\n')
    await write(tmp, 'api/go.mod', 'module example.com/api\n\ngo 1.22\n')
    await write(tmp, 'api/main.go', 'package main\n\nfunc main() {}\n')
    const services = await discoverServices(tmp)
    expect(services.map((s) => s.node.name).sort()).toEqual(['api', 'web', 'worker'])
  })

  it('does not walk inside members, read non-member package.jsons, or enter ignored and test dirs', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-polyglot-ws-skip-'))
    await write(tmp, 'package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }))
    await write(tmp, '.gitignore', 'generated/\n')
    await write(tmp, 'apps/web/package.json', JSON.stringify({ name: 'web', scripts: { dev: 'next dev' } }))
    // A member's own tree is the member's: a Python manifest inside it is not a second service.
    await write(tmp, 'apps/web/scripts/requirements.txt', 'requests==2.31.0\n')
    // A package.json the globs don't name stays out, as before.
    await write(tmp, 'tools/decoy/package.json', JSON.stringify({ name: 'decoy', main: 'index.js' }))
    await write(tmp, 'generated/svc/requirements.txt', 'flask==3.0.0\n')
    await write(tmp, 'tests/fixtures/py-app/requirements.txt', 'flask==3.0.0\n')
    await write(tmp, 'node_modules/pkg/requirements.txt', 'flask==3.0.0\n')
    await write(tmp, 'services/py/requirements.txt', 'flask==3.0.0\n')
    const services = await discoverServices(tmp)
    expect(services.map((s) => s.node.name).sort()).toEqual(['py', 'web'])
  })

  it('skips Python dirs with no app signal, such as a docs requirements.txt', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-polyglot-ws-docs-'))
    await write(tmp, 'package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['web'] }))
    await write(tmp, 'web/package.json', JSON.stringify({ name: 'web', scripts: { dev: 'vite' } }))
    await write(tmp, 'docs/requirements.txt', 'mkdocs==1.6.1\nmkdocs-material==9.5.0\n')
    await write(tmp, 'tools/lint/requirements.txt', 'pre-commit==3.7.0\nsphinx==7.3.7\n')
    await write(tmp, 'tools/lib/pyproject.toml', '[project]\nname = "helpers"\nversion = "0.1.0"\n')
    const services = await discoverServices(tmp)
    expect(services.map((s) => s.node.name)).toEqual(['web'])
  })

  it('takes a Python dir with an entrypoint and no framework dependency', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-polyglot-ws-entry-'))
    await write(tmp, 'package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['web'] }))
    await write(tmp, 'web/package.json', JSON.stringify({ name: 'web', scripts: { dev: 'vite' } }))
    await write(tmp, 'cli/pyproject.toml', '[project]\nname = "cli"\nversion = "0.1.0"\n\n[project.scripts]\ncli = "cli.main:run"\n')
    await write(tmp, 'poller/requirements.txt', 'requests==2.31.0\n')
    await write(tmp, 'poller/Procfile', 'worker: python poll.py\n')
    await write(tmp, 'mod/pyproject.toml', '[project]\nname = "mod"\nversion = "0.1.0"\n')
    await write(tmp, 'mod/src/mod/__main__.py', 'print("run")\n')
    await write(tmp, 'uv-app/requirements.txt', 'uvicorn==0.30.0\n')
    const services = await discoverServices(tmp)
    expect(services.map((s) => s.node.name).sort()).toEqual(['cli', 'mod', 'poller', 'uv-app', 'web'])
  })

  it('keeps both on a name clash: the member keeps service:web, the walked one is service:web@web', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-polyglot-ws-tie-'))
    await write(tmp, 'package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] }))
    await write(tmp, 'apps/web/package.json', JSON.stringify({ name: 'web', scripts: { dev: 'next dev' } }))
    await write(tmp, 'web/requirements.txt', 'fastapi==0.110.0\n')
    await write(tmp, 'web/main.py', 'def handler():\n    return 1\n')
    await write(tmp, 'apps/web/index.js', 'export function render() {\n  return 1\n}\n')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const services = await discoverServices(tmp)
    const byId = new Map(services.map((s) => [s.node.id, s]))
    expect([...byId.keys()].sort()).toEqual(['service:web', 'service:web@web'])
    expect(byId.get('service:web')!.node.name).toBe('web')
    expect(byId.get('service:web')!.node.repoPath).toBe(path.join('apps', 'web'))
    const py = byId.get('service:web@web')!
    expect(py.node.name).toBe('web (web/)')
    expect(py.node.language).toBe('python')
    expect(py.pkg.name).toBe('web@web')
    expect(warn).toHaveBeenCalledOnce()
    const message = warn.mock.calls[0]![0] as string
    expect(message).toContain('kept both')
    expect(message).toContain('service:web@web')
    expect(message).toContain('apps/web')

    // Stable: a second pass gives the same ids.
    const again = await discoverServices(tmp)
    expect(again.map((s) => s.node.id).sort()).toEqual(['service:web', 'service:web@web'])

    // Each keeps its own files and symbols in the graph.
    resetGraph()
    const graph = getGraph()
    await extractFromDirectory(graph, tmp)
    expect(graph.hasNode('service:web@web')).toBe(true)
    expect(graph.hasNode(symbolId('web@web', 'main.py', 'handler'))).toBe(true)
    expect(graph.hasNode(symbolId('web', 'index.js', 'render'))).toBe(true)
    expect(graph.hasNode(symbolId('web', 'main.py', 'handler'))).toBe(false)
  })

  it('qualifies nested paths, and settles clashes with a nameless member and between walked services', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-polyglot-ws-tie-nested-'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await write(tmp, 'package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }))
    await write(tmp, 'packages/api/package.json', JSON.stringify({ name: 'api', main: 'index.js' }))
    await write(tmp, 'services/api/pyproject.toml', '[project]\nname = "api"\nversion = "0.1.0"\ndependencies = ["flask>=3"]\n')
    await write(tmp, 'legacy/api/requirements.txt', 'django==5.0\n')
    // A nameless member named after its directory keeps that name too.
    await write(tmp, 'packages/admin/package.json', JSON.stringify({ scripts: { dev: 'vite' } }))
    await write(tmp, 'services/admin/go.mod', 'module example.com/admin\n\ngo 1.22\n')
    await write(tmp, 'services/admin/main.go', 'package main\n\nfunc main() {}\n')
    const services = await discoverServices(tmp)
    const byId = new Map(services.map((s) => [s.node.id, s]))
    expect([...byId.keys()].sort()).toEqual([
      'service:admin',
      'service:admin@services/admin',
      'service:api',
      'service:api@legacy/api',
      'service:api@services/api',
    ])
    expect(byId.get('service:api')!.node.repoPath).toBe(path.join('packages', 'api'))
    expect(byId.get('service:api@services/api')!.node.name).toBe('api (services/api/)')
    expect(byId.get('service:admin')!.node.repoPath).toBe(path.join('packages', 'admin'))
    expect(byId.get('service:admin@services/admin')!.node.language).toBe('go')
  })

  it('extracts a skipped Python library under the service that encloses it, with no ServiceNode of its own', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-polyglot-ws-lib-'))
    await write(tmp, 'package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['web'] }))
    await write(tmp, 'web/package.json', JSON.stringify({ name: 'web', scripts: { dev: 'vite' } }))
    await write(tmp, 'backend/pyproject.toml', '[project]\nname = "app"\nversion = "0.1.0"\ndependencies = ["fastapi>=0.110"]\n')
    await write(tmp, 'backend/app/main.py', 'from fastapi import FastAPI\n\napp = FastAPI()\n')
    await write(tmp, 'backend/libs/util/pyproject.toml', '[project]\nname = "util"\nversion = "0.1.0"\ndependencies = ["pydantic>=2"]\n')
    await write(tmp, 'backend/libs/util/util/money.py', 'def to_cents(amount):\n    return int(amount * 100)\n')
    drainExtractionErrors()
    const services = await discoverServices(tmp)
    expect(services.map((s) => s.node.name).sort()).toEqual(['app', 'web'])
    expect(services.find((s) => s.node.name === 'app')!.excludeDirs).toEqual([])
    // Owned by `app`, so nothing to report.
    expect(drainExtractionErrors()).toEqual([])

    resetGraph()
    const graph = getGraph()
    await extractFromDirectory(graph, tmp)
    expect(graph.hasNode(serviceId('util'))).toBe(false)
    expect(graph.hasNode(fileId('app', 'libs/util/util/money.py'))).toBe(true)
    expect(graph.hasNode(symbolId('app', 'libs/util/util/money.py', 'to_cents'))).toBe(true)
  })

  it('records a skipped Python library no service contains in extraction health', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-polyglot-ws-lib-top-'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await write(tmp, 'package.json', JSON.stringify({ name: 'root', private: true, workspaces: ['web'] }))
    await write(tmp, 'web/package.json', JSON.stringify({ name: 'web', scripts: { dev: 'vite' } }))
    await write(tmp, 'libs/util/pyproject.toml', '[project]\nname = "util"\nversion = "0.1.0"\n')
    await write(tmp, 'libs/util/util/money.py', 'def to_cents(amount):\n    return int(amount * 100)\n')
    drainExtractionErrors()
    const services = await discoverServices(tmp)
    expect(services.map((s) => s.node.name)).toEqual(['web'])
    const errors = drainExtractionErrors()
    expect(errors.map((e) => [e.producer, e.file, e.error])).toEqual([
      ['services', 'libs/util', 'not extracted: no owning service'],
    ])
  })

  it('leaves a JS-only workspace repo exactly as before', async () => {
    const services = await discoverServices(path.join(FIXTURES, 'monorepo-workspaces'))
    expect(services.map((s) => s.node.name).sort()).toEqual(['fixture-ws-lib'])
  })
})

describe('uv workspace roots', () => {
  let tmp: string | undefined

  afterEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true })
    tmp = undefined
  })

  it('treats a uv workspace root with no [project] as a container and finds its members', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-uv-ws-'))
    await write(tmp, 'pyproject.toml', '[tool.uv.workspace]\nmembers = ["packages/*"]\n')
    await write(
      tmp,
      'packages/api/pyproject.toml',
      '[project]\nname = "api"\nversion = "0.1.0"\ndependencies = ["fastapi>=0.110"]\n',
    )
    await write(tmp, 'packages/core/pyproject.toml', '[project]\nname = "core"\nversion = "0.1.0"\n')
    const services = await discoverServices(tmp)
    expect(services.map((s) => s.node.name).sort()).toEqual(['api', 'core'])
  })

  it('keeps a uv workspace root that is also a package as a service', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-uv-ws-pkg-'))
    await write(
      tmp,
      'pyproject.toml',
      '[project]\nname = "monolith"\nversion = "1.0.0"\n\n[tool.uv.workspace]\nmembers = ["libs/*"]\n',
    )
    await write(tmp, 'libs/util/pyproject.toml', '[project]\nname = "util"\nversion = "0.1.0"\n')
    const services = await discoverServices(tmp)
    expect(services.map((s) => s.node.name).sort()).toEqual(['monolith', 'util'])
    const root = services.find((s) => s.node.name === 'monolith')!
    expect(root.excludeDirs).toEqual([path.resolve(tmp, 'libs', 'util')])
  })

  it('keeps a Poetry root as a service', async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-poetry-root-'))
    await write(
      tmp,
      'pyproject.toml',
      '[tool.poetry]\nname = "billing"\nversion = "0.2.0"\n\n[tool.poetry.dependencies]\npython = "^3.11"\n',
    )
    const services = await discoverServices(tmp)
    expect(services.map((s) => s.node.name)).toEqual(['billing'])
  })
})
