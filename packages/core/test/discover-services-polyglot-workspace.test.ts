import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverServices } from '../src/extract/services.js'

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
