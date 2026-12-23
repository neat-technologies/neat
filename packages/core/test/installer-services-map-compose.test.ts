import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { discoverServices } from '../src/extract/services.js'
import { pickInstaller, planService, runtimeServiceName } from '../src/installers/index.js'
import { setPythonLockRunner } from '../src/installers/python.js'
import { fakeLockTools } from './python-lock-fake.js'

// ADR-322: the repo's `.neat/services.json` is one object both the Node and the
// Python installer write. A repo with one service of each, planned the way
// `neat init` plans them and applied in either order, ends with both entries
// and every field each installer computed.

const FIX = path.resolve(__dirname, 'fixtures')
const dirs: string[] = []

beforeEach(() => setPythonLockRunner(fakeLockTools().run))
afterEach(async () => {
  setPythonLockRunner(undefined)
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

async function repo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-svcmap-'))
  dirs.push(root)
  await fs.cp(path.join(FIX, 'node-start-path', 'nx-realworld'), path.join(root, 'api'), { recursive: true })
  await fs.cp(path.join(FIX, 'python-start-path', 'fastapi-template'), path.join(root, 'backend'), { recursive: true })
  return root
}

async function planAll(root: string) {
  const services = await discoverServices(root)
  const serviceNames = Object.fromEntries(services.map((s) => [s.dir, runtimeServiceName(s)]))
  const out = []
  for (const svc of services) {
    const installer = await pickInstaller(svc.dir)
    if (!installer) continue
    const plan = await installer.plan(svc.dir, {
      project: 'p',
      serviceName: runtimeServiceName(svc),
      serviceNames,
      repoRoot: root,
      service: planService(svc),
    })
    out.push({ svc, installer, plan })
  }
  return out
}

describe('.neat/services.json, shared by the Node and Python installers', () => {
  for (const order of ['node-first', 'python-first'] as const) {
    it(`keeps both entries with every field (${order})`, async () => {
      const root = await repo()
      const planned = await planAll(root)
      expect(planned.map((p) => p.plan.language).sort()).toEqual(['javascript', 'python'])
      const first = order === 'python-first' ? 'python' : 'javascript'
      const sorted = [...planned.filter((p) => p.plan.language === first), ...planned.filter((p) => p.plan.language !== first)]
      for (const p of sorted) await p.installer.apply(p.plan)

      const map = JSON.parse(await fs.readFile(path.join(root, '.neat', 'services.json'), 'utf8'))
      expect(map).toEqual({
        api: {
          name: '@api/source',
          instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'],
          nxProject: 'api',
        },
        backend: { name: 'app' },
      })
      // A second plan of both changes nothing in the file.
      const before = await fs.readFile(path.join(root, '.neat', 'services.json'), 'utf8')
      for (const p of await planAll(root)) {
        expect(p.plan.serviceNameEntry).toBeUndefined()
        expect((p.plan.startPath?.edits ?? []).filter((e) => e.kind === 'service-map')).toEqual([])
      }
      expect(await fs.readFile(path.join(root, '.neat', 'services.json'), 'utf8')).toBe(before)
    })
  }
})
