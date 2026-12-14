import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PRODUCTION_ENV_VAR, hostProductionEnv, readProductionEnv } from '../src/project-environments.js'

// Which environment is the project's production one (env-dimension.md §7): the host's
// NEAT_PRODUCTION_ENV, else `.neat/environments.json`, else `production`.

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function project(productionEnv?: unknown): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'neat-prod-env-'))
  dirs.push(dir)
  if (productionEnv !== undefined) {
    await mkdir(path.join(dir, '.neat'), { recursive: true })
    await writeFile(path.join(dir, '.neat', 'environments.json'), JSON.stringify({ productionEnv }))
  }
  return dir
}

const host = (value?: string): NodeJS.ProcessEnv => (value === undefined ? {} : { [PRODUCTION_ENV_VAR]: value })

describe('readProductionEnv', () => {
  it('is production with neither the host setting nor the file', async () => {
    expect(await readProductionEnv(await project(), host())).toBe('production')
    expect(await readProductionEnv(undefined, host())).toBe('production')
  })

  it('reads the file when the host sets nothing', async () => {
    expect(await readProductionEnv(await project('Live'), host())).toBe('live')
  })

  it("takes the host's setting, normalised as ingest does", async () => {
    expect(await readProductionEnv(await project(), host('  PROD '))).toBe('prod')
    expect(await readProductionEnv(undefined, host('prod'))).toBe('prod')
  })

  it("prefers the host's setting to the file", async () => {
    expect(await readProductionEnv(await project('live'), host('prod'))).toBe('prod')
  })

  it('ignores an empty, unknown or unusable host setting and falls back to the file', async () => {
    const dir = await project('live')
    for (const value of ['', '   ', 'unknown', 'UNKNOWN', 'not an env!']) {
      expect(hostProductionEnv(host(value))).toBeUndefined()
      expect(await readProductionEnv(dir, host(value))).toBe('live')
    }
    expect(await readProductionEnv(await project(), host('unknown'))).toBe('production')
  })

  it('ignores an unusable file value', async () => {
    expect(await readProductionEnv(await project('unknown'), host())).toBe('production')
    expect(await readProductionEnv(await project(42), host())).toBe('production')
  })

  it('reads the process environment by default', async () => {
    const before = process.env[PRODUCTION_ENV_VAR]
    try {
      process.env[PRODUCTION_ENV_VAR] = 'prod'
      expect(await readProductionEnv(await project('live'))).toBe('prod')
    } finally {
      if (before === undefined) delete process.env[PRODUCTION_ENV_VAR]
      else process.env[PRODUCTION_ENV_VAR] = before
    }
  })
})
