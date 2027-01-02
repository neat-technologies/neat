import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { setPythonLockRunner } from '../src/installers/python.js'
import { fakeLockTools, type FakeLock } from './python-lock-fake.js'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pythonInstaller, renderPatch } from '../src/installers/index.js'
import type { InstallPlan } from '../src/installers/shared.js'
import {
  placeWrapper,
  planDockerfileStartPath,
  planMakefileStartPath,
  planProcfileStartPath,
  shellTokens,
} from '../src/installers/python-start-path.js'
import { addPyprojectDeps, pyprojectTarget } from '../src/installers/python-pyproject.js'
import { instrumentationPackages } from '../src/installers/python.js'

// ADR-322 step 1 for Python: `opentelemetry-instrument` on the app's own start
// command, and the OTel packages in a pyproject.toml dependency list. The
// fixtures are trimmed from real repositories (named in each one's test) so
// every rule runs against a start command someone actually ships.

const FIXTURES = path.resolve(__dirname, 'fixtures', 'python-start-path')
const tmpDirs: string[] = []

let fake: FakeLock
beforeEach(() => {
  fake = fakeLockTools()
  setPythonLockRunner(fake.run)
})

async function copyFixture(name: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `neat-pystart-${name}-`))
  tmpDirs.push(dir)
  await fs.cp(path.join(FIXTURES, name), dir, { recursive: true })
  return dir
}

afterEach(async () => {
  setPythonLockRunner(undefined)
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

const read = (dir: string, file: string) => fs.readFile(path.join(dir, file), 'utf8')

// The plan with absolute paths made relative, for comparing two copies.
function relPlan(plan: InstallPlan): unknown {
  return JSON.parse(JSON.stringify(plan).split(plan.serviceDir).join('<dir>'))
}

async function planApplyReplan(name: string) {
  const dir = await copyFixture(name)
  const plan = await pythonInstaller.plan(dir)
  const result = await pythonInstaller.apply(plan)
  const second = await pythonInstaller.plan(dir)
  return { dir, plan, result, second }
}

describe('start-command placement', () => {
  it('wraps the launcher, after env assignments, exec and uv/poetry/pipenv run', () => {
    const at = (cmd: string) => {
      const words = shellTokens(cmd)!.map((t) => t.text)
      const p = placeWrapper(words)
      return p.kind === 'wrap' ? words[p.index] : p.kind
    }
    expect(at('uvicorn app.main:app --host 0.0.0.0')).toBe('uvicorn')
    expect(at('gunicorn -w 4 app:app')).toBe('gunicorn')
    expect(at('python -m mypkg')).toBe('python')
    expect(at('python3.12 app.py')).toBe('python3.12')
    expect(at('fastapi run --workers 4')).toBe('fastapi')
    expect(at('flask --app wapp run')).toBe('flask')
    expect(at('hypercorn app:app')).toBe('hypercorn')
    expect(at('daphne app.asgi:application')).toBe('daphne')
    expect(at('PORT=80 exec uvicorn app:app')).toBe('uvicorn')
    expect(at('uv run --no-sync python -m gunicorn x')).toBe('python')
    expect(at('poetry run uvicorn app:app')).toBe('uvicorn')
    expect(at('opentelemetry-instrument uvicorn app:app')).toBe('already')
    expect(at('/venv/bin/opentelemetry-instrument python app.py')).toBe('already')
  })

  it('leaves what it cannot place, with a reason', () => {
    expect(shellTokens('python manage.py migrate && gunicorn app:app')).toBeNull()
    expect(shellTokens('gunicorn app:app; echo done')).toBeNull()
    expect(shellTokens('gunicorn $(cat args)')).toBeNull()
    const reason = (cmd: string) => {
      const p = placeWrapper(shellTokens(cmd)!.map((t) => t.text))
      return p.kind === 'unplaced' ? p.reason : p.kind
    }
    expect(reason('./start.sh')).toMatch(/script/)
    expect(reason('bash -c "uvicorn app:app"')).toMatch(/shell/)
    expect(reason('flask db upgrade')).toMatch(/does not start the app/)
    expect(reason('uv run --with x uvicorn app:app')).toMatch(/may take a value/)
    expect(reason('node server.js')).toMatch(/not a Python launcher/)
  })
})

describe('a launcher given by path', () => {
  it('takes the wrapper from the launcher\'s own directory', () => {
    const exec = planDockerfileStartPath('D', 'FROM python:3.12\nCMD ["/opt/venv/bin/gunicorn", "app:app"]\n')
    expect(exec.edits.map((e) => e.after)).toEqual([
      'CMD ["/opt/venv/bin/opentelemetry-instrument", "/opt/venv/bin/gunicorn", "app:app"]',
    ])
    const shell = planDockerfileStartPath('D', 'FROM python:3.12\nCMD exec /app/.venv/bin/python -m app\n')
    expect(shell.edits.map((e) => e.after)).toEqual(['CMD exec /app/.venv/bin/opentelemetry-instrument /app/.venv/bin/python -m app'])
    const proc = planProcfileStartPath('Procfile', 'web: .venv/bin/uvicorn main:app\n')
    expect(proc.edits.map((e) => e.after)).toEqual(['web: .venv/bin/opentelemetry-instrument .venv/bin/uvicorn main:app'])
    const make = planMakefileStartPath('M', 'run:\n\t./venv/bin/python app.py\n')
    expect(make.edits.map((e) => e.after)).toEqual(['\t./venv/bin/opentelemetry-instrument ./venv/bin/python app.py'])
    // A bare launcher keeps the bare wrapper, found on the same PATH.
    expect(planProcfileStartPath('P', 'web: gunicorn app:app\n').edits[0]!.after).toBe('web: opentelemetry-instrument gunicorn app:app')
  })

  it('a launcher in a system bin directory gets the bare wrapper, a venv launcher its sibling', () => {
    const after = (cmd: string) => planDockerfileStartPath('D', `FROM python:3.12\nCMD ${cmd}\n`).edits[0]!.after
    expect(after('["/usr/bin/python3", "app.py"]')).toBe('CMD ["opentelemetry-instrument", "/usr/bin/python3", "app.py"]')
    expect(after('["/usr/local/bin/gunicorn", "app:app"]')).toBe('CMD ["opentelemetry-instrument", "/usr/local/bin/gunicorn", "app:app"]')
    expect(after('/bin/python3 -m app')).toBe('CMD opentelemetry-instrument /bin/python3 -m app')
    expect(after('["/opt/venv/bin/gunicorn", "app:app"]')).toBe(
      'CMD ["/opt/venv/bin/opentelemetry-instrument", "/opt/venv/bin/gunicorn", "app:app"]',
    )
  })

  it('lists a launcher path that is not plain as unplaced', () => {
    for (const cmd of ['web: $VENV/bin/gunicorn app:app', 'web: ~/venv/bin/uvicorn main:app', 'web: "/my venv/bin/python" app.py']) {
      const r = planProcfileStartPath('Procfile', `${cmd}\n`)
      expect(r.edits).toEqual([])
      expect(r.unplaced[0]!.reason).toMatch(/not a plain path/)
    }
  })

  it('a path launcher already wrapped from its directory is left alone', () => {
    const raw = 'FROM python:3.12\nCMD ["/opt/venv/bin/opentelemetry-instrument", "/opt/venv/bin/gunicorn", "app:app"]\n'
    expect(planDockerfileStartPath('D', raw)).toEqual({ edits: [], unplaced: [], carried: 1 })
  })
})

describe('Dockerfile start path (fixtures from real repos)', () => {
  it('awesome-compose flask: ENTRYPOINT ["python3"] in the stage the final stage builds on', async () => {
    const { dir, plan, result, second } = await planApplyReplan('awesome-flask')
    const docker = path.join(dir, 'Dockerfile')
    expect(plan.entrypointEdits).toEqual([
      {
        file: docker,
        line: 12,
        before: 'ENTRYPOINT ["python3"]',
        after: 'ENTRYPOINT ["opentelemetry-instrument", "python3"]',
        startPath: true,
      },
    ])
    expect(result.writtenFiles).toContain(docker)
    expect(await read(dir, 'Dockerfile')).toContain('CMD ["app.py"]')
    expect(second.entrypointEdits).toEqual([])
    expect(second.dependencyEdits).toEqual([])
  })

  it('awesome-compose django: the final stage re-declares CMD, the ENTRYPOINT it inherits is wrapped', async () => {
    const { dir, plan } = await planApplyReplan('awesome-django')
    expect(plan.entrypointEdits.map((e) => [e.line, e.after])).toEqual([
      [9, 'ENTRYPOINT ["opentelemetry-instrument", "python3"] '],
    ])
    const text = await read(dir, 'Dockerfile')
    expect(text.match(/CMD \["manage.py", "runserver", "0.0.0.0:8000"\]/g)).toHaveLength(2)
  })

  it('awesome-compose fastapi: exec-form CMD with uvicorn', async () => {
    const { plan } = await planApplyReplan('awesome-fastapi')
    expect(plan.entrypointEdits.map((e) => e.after)).toEqual([
      'CMD ["opentelemetry-instrument", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]',
    ])
  })

  it('awesome-compose nginx-flask-mysql: only the final stage\'s CMD of two identical lines', async () => {
    const { dir, plan } = await planApplyReplan('nginx-flask-mysql')
    expect(plan.entrypointEdits.map((e) => [e.line, e.after])).toEqual([[35, 'CMD ["opentelemetry-instrument", "flask", "run"]']])
    const lines = (await read(dir, 'Dockerfile')).split('\n')
    expect(lines[17]).toBe('CMD ["flask", "run"]')
    expect(lines[34]).toBe('CMD ["opentelemetry-instrument", "flask", "run"]')
  })

  it('full-stack-fastapi-template: fastapi run in the final stage of a two-stage build', async () => {
    const { plan } = await planApplyReplan('fastapi-template')
    expect(plan.entrypointEdits.map((e) => e.after)).toEqual(['CMD ["opentelemetry-instrument", "fastapi", "run", "--workers", "4"]'])
  })

  it('clarity-reader: shell-form CMD under poetry run', async () => {
    const { dir, plan } = await planApplyReplan('poetry-shell')
    expect(plan.entrypointEdits.map((e) => e.after)).toEqual([
      'CMD  poetry run opentelemetry-instrument uvicorn pkg.main:app  --port 8000 --host',
    ])
    // The file had no trailing newline and still has none.
    expect((await read(dir, 'Dockerfile')).endsWith('--host')).toBe(true)
  })

  it('flask-on-docker: an entrypoint script is unplaced, never edited', async () => {
    const { dir, plan } = await planApplyReplan('flask-on-docker')
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.unplaced?.map((u) => [path.basename(u.file), u.reason])).toEqual([
      ['Dockerfile', 'the app starts from the script /usr/src/app/entrypoint.sh, which NEAT does not rewrite'],
      ['Dockerfile.prod', 'the app starts from the script /home/app/web/entrypoint.prod.sh, which NEAT does not rewrite'],
    ])
    expect(await read(dir, 'Dockerfile')).toBe(await fs.readFile(path.join(FIXTURES, 'flask-on-docker', 'Dockerfile'), 'utf8'))
  })

  it('fastapi-template (AbandonTech): bash -c with a chained command is unplaced', async () => {
    const { plan } = await planApplyReplan('poetry-chained')
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.unplaced?.[0]?.reason).toMatch(/shell script string/)
  })

  it('bikeaction.org: a final stage with no CMD takes its start from the base image', async () => {
    const dir = await copyFixture('bikeaction')
    const plan = await pythonInstaller.plan(dir)
    expect(plan.unplaced).toEqual([
      {
        file: path.join(dir, 'Dockerfile'),
        start: 'FROM ghcr.io/astral-sh/uv:python3.13-trixie',
        reason: 'the final stage declares no CMD or ENTRYPOINT; the start comes from the base image',
      },
    ])
  })

  it('skips heredoc bodies and passes through tini', () => {
    const raw = [
      'FROM python:3.12',
      'RUN <<EOF',
      'CMD ["not", "an", "instruction"]',
      'EOF',
      'ENTRYPOINT ["tini", "--"]',
      'CMD ["gunicorn", "app:app"]',
      '',
    ].join('\n')
    expect(planDockerfileStartPath('D', raw).edits.map((e) => e.after)).toEqual([
      'CMD ["opentelemetry-instrument", "gunicorn", "app:app"]',
    ])
  })

  it('places across a line continuation and keeps CRLF', () => {
    const raw = 'FROM python:3.12\r\nCMD uvicorn app:app \\\r\n    --host 0.0.0.0\r\n'
    const { edits } = planDockerfileStartPath('D', raw)
    expect(edits).toEqual([
      { file: 'D', line: 2, before: 'CMD uvicorn app:app \\', after: 'CMD opentelemetry-instrument uvicorn app:app \\', startPath: true },
    ])
  })

  it('an ENTRYPOINT resets a CMD inherited from an earlier stage', () => {
    const raw = ['FROM python:3.12 AS base', 'CMD ["gunicorn", "x:app"]', 'FROM base', 'ENTRYPOINT ["./run.sh"]', ''].join('\n')
    const r = planDockerfileStartPath('D', raw)
    expect(r.edits).toEqual([])
    expect(r.unplaced[0]!.reason).toMatch(/script \.\/run\.sh/)
  })
})

describe('Procfile start path', () => {
  it('bikeaction.org: uv run lines are wrapped after `uv run`, the release phase is left alone', async () => {
    const { dir, plan, second } = await planApplyReplan('bikeaction')
    const procfile = path.join(dir, 'Procfile')
    expect(plan.entrypointEdits.filter((e) => e.file === procfile).map((e) => e.after)).toEqual([
      'web: uv run opentelemetry-instrument python -m gunicorn -c gunicorn.conf.py pbaabp.asgi --bind :$PORT',
      'worker: uv run opentelemetry-instrument python -m celery -A pbaabp worker -c 1 --beat -l INFO',
      'discordworker: uv run opentelemetry-instrument python manage.py run_discord',
    ])
    expect(await read(dir, 'Procfile')).toMatch(/^release: sh deploy\/release.sh$/m)
    expect(second.entrypointEdits).toEqual([])
  })

  it('a chained Procfile command is unplaced, not half-wrapped', () => {
    const r = planProcfileStartPath('Procfile', 'web: python manage.py migrate && gunicorn app.wsgi\n')
    expect(r.edits).toEqual([])
    expect(r.unplaced[0]!.reason).toMatch(/chained/)
  })
})

describe('Makefile start path', () => {
  it('wraps a trivial run target', async () => {
    const { dir, plan } = await planApplyReplan('makefile')
    expect(plan.entrypointEdits.map((e) => [e.line, e.after])).toEqual([[4, '\topentelemetry-instrument uvicorn app.main:app --reload']])
    expect(await read(dir, 'Makefile')).toContain('test:\n\tpytest -q')
  })

  it('lists a run target that is not trivial', () => {
    expect(planMakefileStartPath('M', 'run:\n\t$(PY) -m uvicorn app:app\n').unplaced[0]!.reason).toMatch(/make variables/)
    expect(planMakefileStartPath('M', 'run:\n\tpip install -e .\n\tuvicorn app:app\n').unplaced[0]!.reason).toMatch(/single command/)
    expect(planMakefileStartPath('M', 'test:\n\tpytest\n')).toEqual({ edits: [], unplaced: [], carried: 0 })
  })
})

describe('instrumentation packages (opentelemetry-bootstrap\'s table)', () => {
  it('maps each library to its package, adds bootstrap\'s defaults, sorted, and skips what is declared or locked', () => {
    const names = (libs: string[], present: string[] = libs) =>
      instrumentationPackages(new Set(libs), new Set(present)).map((p) => p.name + p.version)
    const defaults = ['asyncio', 'dbapi', 'exceptions', 'logging', 'sqlite3', 'threading', 'urllib', 'wsgi'].map(
      (n) => `opentelemetry-instrumentation-${n}==0.67b2`,
    )
    expect(names([])).toEqual(defaults)
    expect(names(['flask', 'psycopg2-binary', 'redis'])).toEqual(
      [...defaults, 'opentelemetry-instrumentation-flask==0.67b2', 'opentelemetry-instrumentation-psycopg2==0.67b2', 'opentelemetry-instrumentation-redis==0.67b2'].sort(),
    )
    // After a lock, asgiref arrives with -asgi; -asgi is then locked, so a
    // second run adds nothing.
    expect(names(['asgiref'], ['asgiref', 'opentelemetry-instrumentation-asgi'])).toEqual(defaults)
    // aiohttp maps to two packages; botocore and aiobotocore share one.
    expect(names(['aiohttp', 'botocore', 'aiobotocore']).filter((n) => !defaults.includes(n))).toEqual([
      'opentelemetry-instrumentation-aiohttp-client==0.67b2',
      'opentelemetry-instrumentation-aiohttp-server==0.67b2',
      'opentelemetry-instrumentation-botocore==0.67b2',
    ])
  })
})

describe('rows left out, ranges and the self-trigger guard', () => {
  const instrNames = (plan: InstallPlan) =>
    plan.dependencyEdits.map((e) => e.name).filter((n) => n.startsWith('opentelemetry-instrumentation-'))

  it('SQLAlchemy covers its drivers; a Django app keeps its driver', () => {
    const skipped: string[] = []
    const names = (libs: string[], present: string[] = []) =>
      instrumentationPackages(new Set(libs), new Set(present), skipped).map((p) => p.name.replace('opentelemetry-instrumentation-', ''))
    const withOrm = names(['sqlalchemy', 'psycopg', 'psycopg2', 'asyncpg'])
    expect(withOrm).toContain('sqlalchemy')
    for (const d of ['psycopg', 'psycopg2', 'asyncpg', 'sqlite3']) expect(withOrm).not.toContain(d)
    expect(skipped.filter((l) => l.includes(' left out: '))).toHaveLength(4)
    // -sqlalchemy already declared covers them too.
    expect(names(['psycopg'], ['opentelemetry-instrumentation-sqlalchemy'])).not.toContain('psycopg')
    const django = names(['django', 'psycopg2-binary'])
    expect(django).toContain('django')
    expect(django).toContain('psycopg2')
    expect(django).toContain('sqlite3')
  })

  it('a pydantic-only project gets no Tortoise instrumentation, and psutil adds no system metrics', () => {
    const names = instrumentationPackages(new Set(['pydantic', 'psutil']), new Set()).map((p) => p.name)
    expect(names).not.toContain('opentelemetry-instrumentation-tortoiseorm')
    expect(names).not.toContain('opentelemetry-instrumentation-system-metrics')
    expect(instrumentationPackages(new Set(['tortoise-orm']), new Set()).map((p) => p.name)).toContain(
      'opentelemetry-instrumentation-tortoiseorm',
    )
  })

  it('skips a library whose known version is outside the range, and lists it; no version keeps it', () => {
    const skipped: string[] = []
    const pick = (libs: Array<[string, string[]]>) =>
      instrumentationPackages(new Map(libs), new Set(), skipped)
        .map((p) => p.name.replace('opentelemetry-instrumentation-', ''))
        .filter((n) => ['flask', 'sqlalchemy', 'requests', 'openai-v2'].includes(n))
    expect(pick([['flask', ['0.12.5']], ['sqlalchemy', ['2.2.1']], ['requests', ['2.31.0']], ['openai', []]])).toEqual([
      'openai-v2',
      'requests',
    ])
    expect(skipped).toEqual([
      "flask 0.12.5 is outside opentelemetry-instrumentation-flask's supported range >= 1.0",
      "sqlalchemy 2.2.1 is outside opentelemetry-instrumentation-sqlalchemy's supported range >= 1.4.3, < 2.2.0",
      'openai version unknown: opentelemetry-instrumentation-openai-v2 added without a check against its range >= 1.26.0, < 3',
    ])
    expect(pick([['flask', ['3.0.3']], ['sqlalchemy', ['2.0.36']]])).toEqual(['flask', 'sqlalchemy'])
  })

  it('an exact pin in requirements.txt outside the range is skipped and listed in the plan', async () => {
    const dir = await copyFixture('awesome-flask')
    await fs.writeFile(path.join(dir, 'requirements.txt'), 'flask==0.12.5\nredis\n')
    const plan = await pythonInstaller.plan(dir)
    expect(instrNames(plan)).not.toContain('opentelemetry-instrumentation-flask')
    expect(instrNames(plan)).toContain('opentelemetry-instrumentation-redis')
    expect(plan.warnings).toEqual([
      "flask 0.12.5 is outside opentelemetry-instrumentation-flask's supported range >= 1.0",
      'redis version unknown: opentelemetry-instrumentation-redis added without a check against its range >= 2.6',
    ])
  })

  it('a second run over a lock where grpcio and asgiref arrive only through NEAT\'s packages adds nothing', async () => {
    const neatSide = [
      '',
      '[[package]]\nname = "neat-otel"\nversion = "0.1.0"\ndependencies = [{ name = "opentelemetry-distro" }]',
      '[[package]]\nname = "opentelemetry-exporter-otlp-proto-grpc"\nversion = "1.46.2"\ndependencies = [{ name = "grpcio" }]',
      '[[package]]\nname = "grpcio"\nversion = "1.86.1"',
      '[[package]]\nname = "opentelemetry-instrumentation-asgi"\nversion = "0.67b2"\ndependencies = [{ name = "asgiref" }]',
      '[[package]]\nname = "asgiref"\nversion = "3.14.0"',
      '',
    ].join('\n\n')
    setPythonLockRunner(fakeLockTools({ append: neatSide }).run)
    const dir = await copyFixture('fastapi-template')
    const first = await pythonInstaller.plan(dir)
    expect(instrNames(first)).not.toContain('opentelemetry-instrumentation-grpc')
    await pythonInstaller.apply(first)
    expect(await read(dir, 'uv.lock')).toContain('name = "grpcio"')
    const second = await pythonInstaller.plan(dir)
    expect(second.dependencyEdits).toEqual([])
    expect(second.lockCommand).toBeUndefined()
  })
})

describe('pyproject.toml dependencies', () => {
  it('full-stack-fastapi-template (uv, PEP 621): sorted position in an unsorted list, uv.lock untouched', async () => {
    const { dir, plan, result, second } = await planApplyReplan('fastapi-template')
    // The instrumentation packages come from opentelemetry-bootstrap's table,
    // matched against what the service declares and what uv.lock resolves them
    // to (sqlmodel brings sqlalchemy, fastapi brings starlette). pydantic's
    // Tortoise row is left out, so no tortoiseorm; -sqlalchemy covers the
    // psycopg and sqlite3 drivers, so neither is added.
    const instr = ['asyncio', 'click', 'dbapi', 'exceptions', 'fastapi', 'httpx', 'jinja2', 'logging', 'sqlalchemy', 'starlette', 'threading', 'urllib', 'urllib3', 'wsgi']
    expect(plan.warnings).toEqual([
      "opentelemetry-instrumentation-psycopg left out: opentelemetry-instrumentation-sqlalchemy already traces these queries, and the service's code doesn't import psycopg",
      "opentelemetry-instrumentation-sqlite3 left out: opentelemetry-instrumentation-sqlalchemy already traces these queries, and the service's code doesn't import sqlite3",
    ])
    expect(plan.dependencyEdits.every((e) => path.basename(e.file) === 'pyproject.toml')).toBe(true)
    expect(plan.dependencyEdits.map((e) => e.name + e.version)).toEqual([
      'neat-otel>=0.1.0',
      'opentelemetry-distro>=0.49b0',
      'opentelemetry-exporter-otlp>=1.28.0',
      ...instr.map((n) => `opentelemetry-instrumentation-${n}==0.67b2`),
    ])
    const text = await read(dir, 'pyproject.toml')
    expect(text).toContain(
      [
        '    "fastapi[standard]>=0.141.1,<1.0.0",',
        '    "neat-otel>=0.1.0",',
        '    "opentelemetry-distro>=0.49b0",',
        '    "opentelemetry-exporter-otlp>=1.28.0",',
        ...instr.map((n) => `    "opentelemetry-instrumentation-${n}==0.67b2",`),
        '    "python-multipart<1.0.0,>=0.0.27",',
      ].join('\n'),
    )
    // The dependency group is not the runtime list.
    expect(text).toContain('dev = [\n    "pytest<10.0.0,>=7.4.3",')
    expect(fake.calls.filter((c) => c.argv[1] === 'lock')).toEqual([{ argv: ['uv', 'lock'], cwd: dir }])
    expect(result.followUpInstall).toBe('uv sync')
    expect(second.dependencyEdits).toEqual([])
  })

  it('bikeaction.org (uv, PEP 621, sorted list): appended at the end with the list\'s trailing comma', async () => {
    const { dir } = await planApplyReplan('bikeaction')
    expect(await read(dir, 'pyproject.toml')).toContain(
      '    "discord-py-interactions>=5.14.0",\n    "neat-otel>=0.1.0",\n    "opentelemetry-distro>=0.49b0",\n    "opentelemetry-exporter-otlp>=1.28.0",\n    "opentelemetry-instrumentation-asgi==0.67b2",',
    )
    // celery and asgiref are among its declared dependencies.
    expect(await read(dir, 'pyproject.toml')).toContain(
      '    "opentelemetry-instrumentation-celery==0.67b2",',
    )
    expect(await read(dir, 'pyproject.toml')).toContain(
      '    "opentelemetry-instrumentation-wsgi==0.67b2",\n]',
    )
  })

  it('clarity-reader (Poetry): a key line in sorted position, python kept first', async () => {
    const { dir, result } = await planApplyReplan('poetry-shell')
    const text = await read(dir, 'pyproject.toml')
    expect(text).toContain('python = "^3.10"\nfastapi = "^0.95.0"\nneat-otel = ">=0.1.0"\nnltk = "^3.8.1"\nopentelemetry-distro = ">=0.49b0"\nopentelemetry-exporter-otlp = ">=1.28.0"\n')
    expect(text).toContain('opentelemetry-instrumentation-fastapi = "==0.67b2"\n')
    // openai maps to a package bootstrap lists without a version: Poetry's `*`.
    expect(text).toContain('opentelemetry-instrumentation-openai-v2 = "*"\n')
    expect(result.followUpInstall).toBe('poetry install')
    expect(fake.calls.filter((c) => c.argv[1] === 'lock').map((c) => c.argv)).toEqual([['poetry', 'lock']])
  })

  it('AbandonTech fastapi-template (Poetry): inline-table values are left as they are', async () => {
    const { dir } = await planApplyReplan('poetry-chained')
    const text = await read(dir, 'pyproject.toml')
    expect(text).toContain('fastapi = "^0.92.0"\nneat-otel = ">=0.1.0"\nopentelemetry-distro = ">=0.49b0"\nopentelemetry-exporter-otlp = ">=1.28.0"\nopentelemetry-instrumentation-asyncio = "==0.67b2"\n')
    expect(text).toContain('opentelemetry-instrumentation-wsgi = "==0.67b2"\nuvicorn = "^0.20.0"')
    expect(text).toContain('pydantic = {extras = ["dotenv"], version = "^1.10.5"}')
  })

  it('handles one-line, empty, missing and dynamic lists', () => {
    const deps = [{ name: 'neat-otel', version: '>=0.1.1' }]
    const one = addPyprojectDeps('[project]\nname = "x"\ndependencies = ["flask>=3", "requests"]\n', deps)
    expect(one).toEqual({ text: '[project]\nname = "x"\ndependencies = ["flask>=3", "neat-otel>=0.1.1", "requests"]\n' })
    expect(addPyprojectDeps("[project]\ndependencies = []\n", deps)).toEqual({ text: '[project]\ndependencies = ["neat-otel>=0.1.1"]\n' })
    expect(addPyprojectDeps('[project]\nname = "x"\n\n[tool.x]\n', deps)).toEqual({
      text: '[project]\nname = "x"\ndependencies = ["neat-otel>=0.1.1"]\n\n[tool.x]\n',
    })
    expect(pyprojectTarget('[project]\ndynamic = ["dependencies"]\n')).toEqual({
      reason: '[project].dependencies is dynamic (filled by the build backend)',
    })
    expect(pyprojectTarget('[tool.black]\n')).toHaveProperty('reason')
    // Single quotes and no trailing comma are kept.
    expect(addPyprojectDeps("[project]\ndependencies = [\n  'a',\n  'b'\n]\n", deps)).toEqual({
      text: "[project]\ndependencies = [\n  'a',\n  'b',\n  'neat-otel>=0.1.1'\n]\n",
    })
  })

  it('a setup.py project is unplaced, and so is its start, since nothing would install the wrapper', async () => {
    const dir = await copyFixture('setup-py')
    const plan = await pythonInstaller.plan(dir)
    expect(plan.dependencyEdits).toEqual([])
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.unplaced?.map((u) => [path.basename(u.file), u.start])).toEqual([
      ['setup.py', 'install_requires'],
      ['Procfile', 'web: gunicorn webapp:app'],
    ])
    expect(plan.unplaced?.[1]?.reason).toMatch(/would not be installed/)
    const result = await pythonInstaller.apply(plan)
    expect(result.writtenFiles).toEqual([])
  })
})

describe('determinism, the patch and rollback', () => {
  it('the same repo gives the same plan', async () => {
    for (const name of ['awesome-flask', 'bikeaction', 'fastapi-template', 'poetry-shell']) {
      const a = await pythonInstaller.plan(await copyFixture(name))
      const b = await pythonInstaller.plan(await copyFixture(name))
      expect(relPlan(a)).toEqual(relPlan(b))
    }
  })

  it('the patch lists each start-path edit with its line, and each unplaced start with the reason', async () => {
    const dir = await copyFixture('bikeaction')
    const plan = await pythonInstaller.plan(dir)
    const patch = renderPatch([{ installer: 'python', plan }])
    expect(patch).toContain(`### start path\n--- ${path.join(dir, 'Procfile')}:2\n- web: uv run python -m gunicorn`)
    expect(patch).toContain('### start path: unplaced')
    expect(patch).toContain('reason: the final stage declares no CMD or ENTRYPOINT')
    expect(patch).not.toMatch(/localhost:\d+\/projects|Bearer/)
  })

  it('no start-path edit carries an endpoint or a token', async () => {
    for (const name of ['awesome-flask', 'awesome-django', 'awesome-fastapi', 'nginx-flask-mysql', 'fastapi-template', 'bikeaction', 'poetry-shell', 'makefile']) {
      const plan = await pythonInstaller.plan(await copyFixture(name))
      for (const e of plan.entrypointEdits) {
        expect(e.after.replace(e.before.trim(), '')).not.toMatch(/OTEL_|NEAT_|http|token/i)
      }
    }
  })

  it('a file that changed since the plan rolls every file back', async () => {
    const dir = await copyFixture('fastapi-template')
    const plan = await pythonInstaller.plan(dir)
    const pyBefore = await read(dir, 'pyproject.toml')
    await fs.writeFile(path.join(dir, 'Dockerfile'), (await read(dir, 'Dockerfile')).replace('"4"', '"8"'))
    const dockerBefore = await read(dir, 'Dockerfile')
    await expect(pythonInstaller.apply(plan)).rejects.toThrow(/changed since the plan/)
    expect(await read(dir, 'pyproject.toml')).toBe(pyBefore)
    expect(await read(dir, 'Dockerfile')).toBe(dockerBefore)
    expect(await read(dir, 'neat-rollback.patch')).toContain('restored:')
  })
})
