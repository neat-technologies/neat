import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { setPythonLockRunner } from '../src/installers/python.js'
import { fakeLockTools, type FakeLock } from './python-lock-fake.js'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { planService, pythonInstaller, renderPatch } from '../src/installers/index.js'
import { discoverServices } from '../src/extract/services.js'
import {
  planDockerfileStartPath,
  planMakefileStartPath,
  planProcfileStartPath,
} from '../src/installers/python-start-path.js'

// ADR-322: the start path carries the name static extraction gave the service,
// so OBSERVED spans land on that ServiceNode instead of `unknown_service`.

const FIXTURES = path.resolve(__dirname, 'fixtures', 'python-start-path')
const tmpDirs: string[] = []

let fake: FakeLock
beforeEach(() => {
  fake = fakeLockTools()
  setPythonLockRunner(fake.run)
})

async function tmpCopy(names: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pyname-'))
  tmpDirs.push(root)
  for (const [to, from] of Object.entries(names)) {
    await fs.cp(path.join(FIXTURES, from), path.join(root, to), { recursive: true })
  }
  return root
}

afterEach(async () => {
  setPythonLockRunner(undefined)
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

// Plan every Python service the way `neat init` does: with the ServiceNode
// static extraction minted for its directory.
async function planAll(root: string) {
  const services = await discoverServices(root)
  const out = []
  for (const svc of services) {
    if (svc.node.language !== 'python') continue
    const plan = await pythonInstaller.plan(svc.dir, {
      project: 'p',
      service: planService(svc),
    })
    out.push({ svc, plan })
  }
  return out
}

describe('the service name on the start path', () => {
  it('Procfile: the extracted name, kept behind a value already in the environment', () => {
    const r = planProcfileStartPath('Procfile', 'web: uv run python -m gunicorn app:app\nworker: FOO=1 celery -A app worker\n', 'bikeaction.org')
    expect(r.edits.map((e) => e.after)).toEqual([
      'web: OTEL_SERVICE_NAME=${OTEL_SERVICE_NAME:-bikeaction.org} uv run opentelemetry-instrument python -m gunicorn app:app',
      'worker: OTEL_SERVICE_NAME=${OTEL_SERVICE_NAME:-bikeaction.org} FOO=1 opentelemetry-instrument celery -A app worker',
    ])
  })

  it('Procfile: a command that assigns the name keeps it; a line wrapped earlier gets only the name', () => {
    const r = planProcfileStartPath(
      'Procfile',
      'web: OTEL_SERVICE_NAME=web gunicorn app:app\nworker: opentelemetry-instrument celery -A app worker\n',
      'shop',
    )
    expect(r.edits.map((e) => e.after)).toEqual([
      'web: OTEL_SERVICE_NAME=web opentelemetry-instrument gunicorn app:app',
      'worker: OTEL_SERVICE_NAME=${OTEL_SERVICE_NAME:-shop} opentelemetry-instrument celery -A app worker',
    ])
    // A second pass over the result changes nothing.
    const again = planProcfileStartPath('Procfile', `${r.edits.map((e) => e.after).join('\n')}\n`, 'shop')
    expect(again).toEqual({ edits: [], unplaced: [], carried: 2 })
  })

  it('Makefile: `$$` so make passes the shell expansion through, and a second pass is a no-op', () => {
    const r = planMakefileStartPath('M', 'run:\n\t@uvicorn app.main:app --reload\n', 'api')
    expect(r.edits.map((e) => e.after)).toEqual([
      '\t@OTEL_SERVICE_NAME=$${OTEL_SERVICE_NAME:-api} opentelemetry-instrument uvicorn app.main:app --reload',
    ])
    expect(planMakefileStartPath('M', `run:\n${r.edits[0]!.after}\n`, 'api')).toEqual({ edits: [], unplaced: [], carried: 1 })
  })

  it('Dockerfile: ENV after the final stage\'s FROM, not after an earlier stage\'s', () => {
    const raw = [
      'FROM python:3.12 AS builder',
      'ENTRYPOINT ["python3"]',
      'CMD ["app.py"]',
      'FROM builder AS dev-envs',
      'RUN echo hi',
      '',
    ].join('\n')
    const r = planDockerfileStartPath('D', raw, 'flask-app')
    expect(r.edits.map((e) => [e.line, e.after])).toEqual([
      [4, 'FROM builder AS dev-envs\nENV OTEL_SERVICE_NAME=flask-app'],
      [2, 'ENTRYPOINT ["opentelemetry-instrument", "python3"]'],
    ])
  })

  it('Dockerfile: an ENV already in the chain wins; an already wrapped start still gets the name', () => {
    const named = 'FROM python:3.12 AS base\nENV PORT=80 OTEL_SERVICE_NAME=mine\nFROM base\nCMD ["gunicorn", "app:app"]\n'
    expect(planDockerfileStartPath('D', named, 'app').edits.map((e) => e.after)).toEqual([
      'CMD ["opentelemetry-instrument", "gunicorn", "app:app"]',
    ])
    const wrapped = 'FROM python:3.12\r\nCMD ["opentelemetry-instrument", "gunicorn", "app:app"]\r\n'
    expect(planDockerfileStartPath('D', wrapped, 'app').edits).toEqual([
      { file: 'D', line: 1, before: 'FROM python:3.12', after: 'FROM python:3.12\nENV OTEL_SERVICE_NAME=app', startPath: true },
    ])
  })

  it('an unplaced start gets no name, and a name that is not plain is never written', () => {
    expect(planDockerfileStartPath('D', 'FROM python:3.12\nENTRYPOINT ["/entrypoint.sh"]\n', 'app').edits).toEqual([])
    expect(planProcfileStartPath('P', 'web: gunicorn app:app\n', 'my app').edits[0]!.after).toBe(
      'web: opentelemetry-instrument gunicorn app:app',
    )
  })
})

describe('a service discovery qualified by its directory', () => {
  it('every carrier gets the id name (`web@web`), never the display name', async () => {
    const root = await tmpCopy({ web: 'bikeaction' })
    const dir = path.join(root, 'web')
    // The shape discovery gives a Python service whose name another service
    // already holds: id and pkg.name qualified, node.name the display form.
    const svc = {
      dir,
      pkg: { name: 'web@web' },
      node: { id: 'service:web@web', name: 'web (web/)', repoPath: 'web' },
    }
    expect(planService(svc)).toEqual({ name: 'web@web', repoPath: 'web' })
    await fs.writeFile(path.join(dir, 'Makefile'), 'run:\n\tuvicorn app:app\n')
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM python:3.12\nCMD ["gunicorn", "app:app"]\n')
    const plan = await pythonInstaller.plan(dir, { project: 'p', service: planService(svc) })
    const afters = plan.entrypointEdits.map((e) => e.after)
    expect(afters).toContain('FROM python:3.12\nENV OTEL_SERVICE_NAME=web@web')
    expect(afters).toContain(
      'web: OTEL_SERVICE_NAME=${OTEL_SERVICE_NAME:-web@web} uv run opentelemetry-instrument python -m gunicorn -c gunicorn.conf.py pbaabp.asgi --bind :$PORT',
    )
    expect(afters).toContain('\tOTEL_SERVICE_NAME=$${OTEL_SERVICE_NAME:-web@web} opentelemetry-instrument uvicorn app:app')
    expect(plan.serviceNameEntry).toEqual({ file: path.join(root, '.neat', 'services.json'), key: 'web', name: 'web@web' })
    expect(JSON.stringify(plan)).not.toContain('web (web/)')
  })

  it('a qualifier with a nested directory is still a plain word', () => {
    expect(planProcfileStartPath('P', 'web: gunicorn app:app\n', 'api@services/api').edits[0]!.after).toBe(
      'web: OTEL_SERVICE_NAME=${OTEL_SERVICE_NAME:-api@services/api} opentelemetry-instrument gunicorn app:app',
    )
  })
})

describe('end to end with the extractor\'s own names', () => {
  it('a two-service repo: each start carries its ServiceNode name, and .neat/services.json maps both', async () => {
    const root = await tmpCopy({ 'services/api': 'fastapi-template', 'services/flask': 'awesome-flask' })
    const planned = await planAll(root)
    const byDir = new Map(planned.map((p) => [path.relative(root, p.svc.dir), p]))
    const api = byDir.get(path.join('services', 'api'))!
    const flask = byDir.get(path.join('services', 'flask'))!
    // fastapi-template's pyproject names it `app`; awesome-flask has no
    // pyproject, so extraction names it after its directory.
    expect(api.svc.node.name).toBe('app')
    expect(flask.svc.node.name).toBe('flask')
    expect(api.plan.entrypointEdits.map((e) => e.after)).toContain('FROM python:3.14\nENV OTEL_SERVICE_NAME=app')
    // awesome-flask's final stage is `dev-envs`, built on `builder`.
    expect(flask.plan.entrypointEdits.map((e) => e.after)).toEqual([
      'FROM builder as dev-envs\nENV OTEL_SERVICE_NAME=flask',
      'ENTRYPOINT ["opentelemetry-instrument", "python3"]',
    ])
    expect(api.plan.serviceNameEntry).toEqual({ file: path.join(root, '.neat', 'services.json'), key: 'services/api', name: 'app' })
    expect(renderPatch([{ installer: 'python', plan: api.plan }])).toContain('### service name')

    for (const p of planned) await pythonInstaller.apply(p.plan)
    expect(JSON.parse(await fs.readFile(path.join(root, '.neat', 'services.json'), 'utf8'))).toEqual({
      'services/api': { name: 'app' },
      'services/flask': { name: 'flask' },
    })
    // A second run plans nothing for either service.
    for (const p of await planAll(root)) {
      expect(p.plan.entrypointEdits).toEqual([])
      expect(p.plan.serviceNameEntry).toBeUndefined()
    }
  })

  it('a root service maps `.`; other services and other installers\' fields are kept', async () => {
    const root = await tmpCopy({ '.': 'makefile' })
    await fs.mkdir(path.join(root, '.neat'))
    await fs.writeFile(
      path.join(root, '.neat', 'services.json'),
      '{".": {"nxProject": "api"}, "tools": {"name": "t", "instrumentations": ["@prisma/instrumentation#PrismaInstrumentation"]}}\n',
    )
    const [only] = await planAll(root)
    expect(only!.plan.serviceNameEntry?.key).toBe('.')
    await pythonInstaller.apply(only!.plan)
    expect(JSON.parse(await fs.readFile(path.join(root, '.neat', 'services.json'), 'utf8'))).toEqual({
      '.': { nxProject: 'api', name: only!.svc.node.name },
      tools: { name: 't', instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'] },
    })
  })

  it('a name already there is never changed, in the object or the older string form', async () => {
    for (const existing of ['{".": {"name": "renamed"}}\n', '{".": "renamed"}\n']) {
      const root = await tmpCopy({ '.': 'makefile' })
      await fs.mkdir(path.join(root, '.neat'))
      await fs.writeFile(path.join(root, '.neat', 'services.json'), existing)
      const [again] = await planAll(root)
      expect(again!.plan.serviceNameEntry).toBeUndefined()
    }
  })

  it('a services.json that is not a JSON object is listed, not rewritten', async () => {
    const root = await tmpCopy({ '.': 'makefile' })
    await fs.mkdir(path.join(root, '.neat'))
    await fs.writeFile(path.join(root, '.neat', 'services.json'), '[1]\n')
    const [only] = await planAll(root)
    expect(only!.plan.serviceNameEntry).toBeUndefined()
    expect(only!.plan.unplaced?.map((u) => u.reason)).toContain('services.json is not a JSON object, and NEAT will not rewrite it')
  })
})
