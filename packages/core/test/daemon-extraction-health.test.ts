import { describe, it, expect, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { extractionHealthPathFor, readExtractionHealth } from '../src/extract/errors.js'

// Issue #1973. The per-project /health reads the extraction coverage sidecar
// beside the slot's own ledger (`extraction-health.<project>.json` for a named
// project, #883), and the MCP readiness clause says "index still building" for
// as long as /health carries no coverage. The daemon's boot pass named no
// ledger, so it never wrote that sidecar: a named project's finished graph read
// as still building for the whole session, while `neat init` had written its
// coverage under the default project's name.
//
// This boots a real daemon slot for a named project and reads the coverage the
// way the /health route does.

async function setupNamedProject(name: string): Promise<{
  projectDir: string
  cleanup: () => Promise<void>
}> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'neatd-health-home-'))
  const saved = new Map<string, string | undefined>()
  for (const key of ['NEAT_HOME', 'PORT', 'OTEL_PORT', 'HOST', 'NEAT_AUTH_TOKEN']) {
    saved.set(key, process.env[key])
  }
  process.env.NEAT_HOME = home
  process.env.PORT = '0'
  process.env.OTEL_PORT = '0'
  process.env.HOST = '127.0.0.1'
  delete process.env.NEAT_AUTH_TOKEN

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `neatd-health-${name}-`))
  const projectDir = await fs.realpath(dir)
  await fs.writeFile(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name, version: '0.0.0' }),
  )
  const { addProject } = await import('../src/registry.js')
  await addProject({ name, path: projectDir, languages: ['javascript'] })

  return {
    projectDir,
    cleanup: async () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await fs.rm(projectDir, { recursive: true, force: true }).catch(() => {})
      await fs.rm(home, { recursive: true, force: true }).catch(() => {})
    },
  }
}

describe('daemon boot pass records extraction coverage for /health (#1973)', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => {})
  })

  it('a named project has coverage on record once its boot pass finishes', async () => {
    const sandbox = await setupNamedProject('health-alpha')
    cleanups.push(sandbox.cleanup)
    const { startDaemon } = await import('../src/daemon.js')
    const handle = await startDaemon({ bindListeners: false })
    cleanups.push(handle.stop)
    await handle.initialBootstrap

    const slot = handle.slots.get('health-alpha')
    expect(slot, 'slot bootstrapped').toBeDefined()
    expect(slot!.status).toBe('active')

    // The exact read the per-project /health route makes.
    const healthPath = extractionHealthPathFor(slot!.paths.errorsPath)
    expect(path.basename(healthPath)).toBe('extraction-health.health-alpha.json')
    const coverage = await readExtractionHealth(healthPath)
    expect(coverage, 'coverage recorded by the boot pass').toBeDefined()
    expect(coverage!.skippedFiles).toBe(0)
  })
})
