import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pythonInstaller } from '../src/installers/index.js'
import { repairNeatOtelPin } from '../src/installers/python.js'
import { discoveryServedOnPyPI, printPythonEndpointNotes, pythonEndpointNote } from '../src/installers/python-otel-note.js'

// neat-otel's version (sdk-install.md): PyPI serves only 0.1.0, so NEAT writes `>=0.1.0`, a re-run
// rewrites the unserved `>=0.1.1` that 0.13.7 to 0.13.10 wrote, and init says what a local run needs
// while 0.1.0 is what resolves.

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-otel-pin-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})
const write = (name: string, body: string) => fs.writeFile(path.join(dir, name), body)
const read = (name: string) => fs.readFile(path.join(dir, name), 'utf8')

describe('the neat-otel requirement NEAT writes', () => {
  it('writes >=0.1.0, which PyPI serves', async () => {
    await write('requirements.txt', 'flask==3.0.3\n')
    await write('app.py', 'from flask import Flask\napp = Flask(__name__)\n')
    const plan = await pythonInstaller.plan(dir, { project: 'p', service: { name: 'app', repoPath: '.' } } as never)
    await pythonInstaller.apply(plan)
    expect(await read('requirements.txt')).toMatch(/^neat-otel>=0\.1\.0$/m)
    expect(await read('requirements.txt')).not.toContain('>=0.1.1')
  })
})

describe('repairing the unserved requirement a past run wrote', () => {
  it('rewrites a requirements.txt line, a PEP 621 string and a Poetry key, and nothing else', () => {
    expect(repairNeatOtelPin('flask==3.0.3\nneat-otel>=0.1.1\nopentelemetry-distro>=0.49b0\n')).toBe('flask==3.0.3\nneat-otel>=0.1.0\nopentelemetry-distro>=0.49b0\n')
    expect(repairNeatOtelPin('[project]\ndependencies = ["fastapi", "neat-otel>=0.1.1"]\n')).toBe('[project]\ndependencies = ["fastapi", "neat-otel>=0.1.0"]\n')
    expect(repairNeatOtelPin('[tool.poetry.dependencies]\nneat-otel = ">=0.1.1"\n')).toBe('[tool.poetry.dependencies]\nneat-otel = ">=0.1.0"\n')
    // What a person wrote is theirs.
    for (const own of ['neat-otel==0.1.0\n', 'neat-otel>=0.1.2\n', 'neat-otel @ git+https://example.test/x\n', 'neat-otel>=0.1.1,<0.2\n']) {
      expect(repairNeatOtelPin(own)).toBeNull()
    }
  })

  it('repairs a requirements.txt that 0.13.10 left unable to install, on a re-run', async () => {
    // Exactly what 0.13.10 wrote into a minimal Flask app (captured from `npx neat.is@0.13.10 init . --apply`).
    await write('requirements.txt', 'flask==3.0.3\nneat-otel>=0.1.1\nopentelemetry-distro>=0.49b0\nopentelemetry-exporter-otlp>=1.28.0\nopentelemetry-instrumentation-flask==0.67b2\n')
    await write('app.py', 'from flask import Flask\napp = Flask(__name__)\n')
    const plan = await pythonInstaller.plan(dir, { project: 'p', service: { name: 'app', repoPath: '.' } } as never)
    expect(plan.dependencyEdits).toContainEqual(expect.objectContaining({ kind: 'upgrade', name: 'neat-otel', version: '>=0.1.0', fromVersion: '>=0.1.1' }))
    await pythonInstaller.apply(plan)
    const after = await read('requirements.txt')
    expect(after).toContain('neat-otel>=0.1.0\n')
    expect(after).not.toContain('0.1.1')
    expect(after.match(/neat-otel/g)).toHaveLength(1)
    // A second run changes nothing.
    const again = await pythonInstaller.plan(dir, { project: 'p', service: { name: 'app', repoPath: '.' } } as never)
    expect(again.dependencyEdits.filter((e) => e.kind === 'upgrade')).toEqual([])
  })

  it('repairs a PEP 621 pyproject.toml the same way', async () => {
    await write('pyproject.toml', '[project]\nname = "x"\nversion = "0.1.0"\ndependencies = [\n    "fastapi",\n    "neat-otel>=0.1.1",\n    "opentelemetry-distro>=0.49b0",\n    "opentelemetry-exporter-otlp>=1.28.0",\n]\n')
    await write('main.py', 'from fastapi import FastAPI\napp = FastAPI()\n')
    const plan = await pythonInstaller.plan(dir, { project: 'p', service: { name: 'x', repoPath: '.' } } as never)
    await pythonInstaller.apply(plan)
    const after = await read('pyproject.toml')
    expect(after).toContain('"neat-otel>=0.1.0"')
    expect(after).not.toContain('0.1.1')
  })
})

describe('what init says while PyPI serves only 0.1.0', () => {
  const pypi = (versions: Record<string, Array<{ yanked?: boolean }>>) =>
    (async () => new Response(JSON.stringify({ releases: versions }), { status: 200 })) as unknown as typeof fetch

  it('reads the index: 0.1.0 alone is not enough, a served 0.1.1 or newer is, a yanked one is not, and an unreachable index is unknown', async () => {
    expect(await discoveryServedOnPyPI(pypi({ '0.1.0': [{}] }))).toBe(false)
    expect(await discoveryServedOnPyPI(pypi({ '0.1.0': [{}], '0.1.2': [{}] }))).toBe(true)
    expect(await discoveryServedOnPyPI(pypi({ '0.1.0': [{}], '0.1.1': [{ yanked: true }] }))).toBe(false)
    expect(await discoveryServedOnPyPI(pypi({ '0.1.0': [{}], '0.2.0': [] }))).toBe(false)
    expect(await discoveryServedOnPyPI((async () => { throw new Error('offline') }) as unknown as typeof fetch)).toBeUndefined()
    expect(await discoveryServedOnPyPI((async () => new Response('', { status: 404 })) as unknown as typeof fetch)).toBeUndefined()
  })

  it('names the exact endpoint, protocol and service name for a local run, and the install from the tag', () => {
    const lines = pythonEndpointNote({ dir: '/repo/api', name: 'api', project: 'shop', otlpPort: 4318 })
    expect(lines.join('\n')).toContain('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4318/projects/shop/v1/traces')
    expect(lines.join('\n')).toContain('OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf')
    expect(lines.join('\n')).toContain('OTEL_SERVICE_NAME=api')
    expect(lines.join('\n')).toContain('neat-otel-v0.1.2#subdirectory=python/neat-otel')
  })

  it("says where the port comes from when no daemon is recorded yet, and names it exactly when one is", () => {
    const unknown = pythonEndpointNote({ dir: '/repo', name: 'api', project: 'shop' }).join('\n')
    expect(unknown).toContain('http://localhost:4318/projects/shop/v1/traces')
    expect(unknown).toContain('neat-out/daemon.json records it under ports.otlp')
    const known = pythonEndpointNote({ dir: '/repo', name: 'api', project: 'shop', otlpPort: 4322 }).join('\n')
    expect(known).toContain('http://localhost:4322/projects/shop/v1/traces')
    expect(known).not.toContain('daemon.json')
  })

  it("prints it for a service that declares neat-otel, unless the index serves a newer one, and prints it when the index can't tell", async () => {
    await write('requirements.txt', 'neat-otel>=0.1.0\n')
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-otel-none-'))
    try {
      const run = async (served: boolean | undefined) => {
        const out: string[] = []
        await printPythonEndpointNotes([{ dir, name: 'app' }, { dir: other, name: 'lib' }], { project: 'p', otlpPort: 4318 }, (l) => out.push(l), async () => served)
        return out.join('\n')
      }
      const shown = await run(false)
      expect(shown).toContain(`neat: ${dir}:`)
      expect(shown).not.toContain(other)
      expect(await run(undefined)).toContain('OTEL_SERVICE_NAME=app')
      expect(await run(true)).toBe('')
    } finally {
      await fs.rm(other, { recursive: true, force: true })
    }
  })
})
