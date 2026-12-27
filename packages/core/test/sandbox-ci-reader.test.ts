import { describe, it, expect } from 'vitest'
import { chooseCiJob } from '../src/sandbox/ci/read.js'
import { readGithubActions } from '../src/sandbox/ci/github-actions.js'
import { evaluate, resolveText } from '../src/sandbox/ci/expressions.js'
import { CI_FILE_MAX_BYTES, parseCiYaml } from '../src/sandbox/ci/yaml.js'
import type { CiRead } from '../src/sandbox/ci/plan.js'

// Reading a repo's own CI (sandbox-qa.md section 3, ADR-326): text in, a typed plan out, and a
// reason for everything that was left.

const read = (workflows: Record<string, string>, others: Record<string, string> = {}): CiRead =>
  readGithubActions({
    workflows: Object.entries(workflows).map(([name, text]) => ({ path: `.github/workflows/${name}`, text })),
    truncated: false,
    read: (p) => others[p] ?? null,
  })
const steps = (r: CiRead, i = 0) => r.jobs[i]!.steps.map((s) => [s.kind, s.cwd, s.script])
const job = (body: string, on = '[push, pull_request]'): string => `on: ${on}\njobs:\n  test:\n    runs-on: ubuntu-latest\n${body}`

describe('GitHub Actions, what is read', () => {
  it('a plain Node CI', () => {
    const r = read(
      {
        'ci.yml': job(`    env:
      TZ: UTC
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version-file: .nvmrc, cache: npm }
      - run: npm ci
      - run: npm run lint
      - run: |
          npm run build
          npm test
        env: { API_URL: http://localhost }
`),
      },
      { '.nvmrc': 'v22.3.0\n' },
    )
    expect(r.unread).toEqual([])
    expect(r.jobs).toHaveLength(1)
    expect(r.jobs[0]!.runtimes).toEqual([{ name: 'node', version: 'v22.3.0', file: '.nvmrc' }])
    expect(steps(r)).toEqual([
      ['install', '.', 'npm ci'],
      ['build', '.', 'npm run build'],
      ['test', '.', 'npm test'],
    ])
    expect(r.jobs[0]!.steps[2]!.env).toEqual({ TZ: 'UTC', API_URL: 'http://localhost' })
    expect(chooseCiJob(r)).toMatchObject({ first: true, touched: true })
  })

  it('a pnpm monorepo with a filtered test job', () => {
    const r = read({
      'ci.yml': `on: pull_request
jobs:
  web:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with: { version: 9 }
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: pnpm install --frozen-lockfile
      - run: pnpm --filter @acme/web test
`,
    })
    expect(r.jobs[0]!.packageManager).toEqual({ name: 'pnpm', version: '9' })
    const packages = new Map([['@acme/web', 'apps/web']])
    // All of a change inside the package: its job is that change's tests. Otherwise it covers a part.
    expect(chooseCiJob(r, ['apps/web/a.ts'], packages)).toMatchObject({ first: true, touched: true })
    expect(chooseCiJob(r, ['apps/api/a.ts'], packages)).toMatchObject({ first: false, touched: false })
  })

  it('a job with a working directory, and a cd inside a step', () => {
    const r = read({
      'ci.yml': job(`    defaults: { run: { working-directory: server } }
    steps:
      - run: npm ci
      - run: cd api && npm test
`),
    })
    expect(steps(r)).toEqual([
      ['install', 'server', 'npm ci'],
      ['test', 'server/api', 'npm test'],
    ])
  })

  it('a folder outside the checkout is unreadable', () => {
    const r = read({ 'ci.yml': job('    steps:\n      - run: npm test\n        working-directory: ../../etc\n') })
    expect(r.jobs).toEqual([])
    expect(r.unread).toMatchObject([{ step: 1, why: 'outside-checkout', tests: true }])
  })

  it('one entry of a matrix, and which', () => {
    const r = read({
      'ci.yml': job(`    strategy:
      matrix:
        node: [20, 22]
        os: [windows-latest, ubuntu-latest]
        exclude: [{ node: 20, os: ubuntu-latest }]
    steps:
      - uses: actions/setup-node@v4
        with: { node-version: "\${{ matrix.node }}" }
      - run: npm test
`).replace('runs-on: ubuntu-latest', 'runs-on: ${{ matrix.os }}'),
    })
    expect(r.jobs[0]!.matrix).toEqual({ entry: { node: '22', os: 'ubuntu-latest' }, of: 3, same: true })
    expect(r.jobs[0]!.runtimes[0]!.version).toBe('22')
  })

  it('a split suite is a part of the tests, never the first choice', () => {
    const r = read({
      'ci.yml': job(`    strategy: { matrix: { shard: [1, 2] } }
    steps:
      - run: npx vitest run --shard=\${{ matrix.shard }}/\${{ strategy.job-total }}
`),
    })
    expect(steps(r)).toEqual([['test', '.', 'npx vitest run --shard=1/2']])
    expect(r.jobs[0]!.matrix).toMatchObject({ of: 2, same: false })
    expect(chooseCiJob(r)!.first).toBe(false)
  })

  it('a matrix worked out while CI runs is unreadable', () => {
    const r = read({ 'ci.yml': job('    strategy: { matrix: "${{ fromJson(needs.a.outputs.m) }}" }\n    steps:\n      - run: npm test\n') })
    expect(r.unread).toEqual([{ file: '.github/workflows/ci.yml', job: 'test', why: 'dynamic-matrix', tests: true }])
    expect(chooseCiJob(r)).toBeNull()
  })

  it('a Python job', () => {
    const r = read({
      'tests.yaml': job(`    steps:
      - uses: actions/setup-python@v5
        with: { python-version: "3.12" }
      - run: |
          python -m pip install --upgrade pip
          pip install -r requirements.txt
      - run: pytest -q
`),
    })
    expect(r.jobs[0]!.runtimes).toEqual([{ name: 'python', version: '3.12', file: null }])
    expect(steps(r).map((s) => s[2])).toEqual(['python -m pip install --upgrade pip', 'pip install -r requirements.txt', 'pytest -q'])
  })

  it('services, with their image, ports and health check', () => {
    const r = read({
      'ci.yml': job(`    services:
      db:
        image: postgres:16-alpine
        env: { POSTGRES_PASSWORD: postgres }
        ports: ["5432:5432"]
        options: >-
          --health-cmd pg_isready --health-interval 10s --health-retries 5
    steps:
      - run: npm test
`),
    })
    expect(r.jobs[0]!.services).toMatchObject([{ name: 'db', image: 'postgres:16-alpine', env: { POSTGRES_PASSWORD: 'postgres' }, ports: ['5432:5432'] }])
    expect(JSON.stringify(r.jobs[0]!.services[0]!.health)).toContain('pg_isready')
    // Its tests likely need the database, which nothing starts here.
    expect(chooseCiJob(r)!.first).toBe(false)
  })

  it('path filters', () => {
    const r = read({ 'ci.yml': job('    steps:\n      - run: npm test\n', '\n  pull_request:\n    paths: ["src/**"]') })
    expect(r.jobs[0]!.paths).toEqual({ include: ['src/**'], ignore: null })
  })

  it("a step that only runs when no cache was found runs, since the sandbox has none", () => {
    const r = read({ 'ci.yml': job("    steps:\n      - run: npm ci\n        if: steps.c.outputs.cache-hit != 'true'\n      - run: npm test\n") })
    expect(steps(r)[0]).toEqual(['install', '.', 'npm ci'])
  })

  it('a pull request workflow kept to a default branch with a name of its own', () => {
    const on = (b: string) => read({ 'ci.yml': job('    steps:\n      - run: npm test\n', `\n  pull_request:\n    branches: [${b}]`) }).jobs.length
    expect(on('acme-next')).toBe(1)
    expect(on('"release/**"')).toBe(0)
  })
})

describe('GitHub Actions, what is never used', () => {
  const why = (body: string, on?: string) => read({ 'ci.yml': job(body, on) })

  it('a reusable workflow', () => {
    const r = read({ 'ci.yml': 'on: pull_request\njobs:\n  unit-tests:\n    uses: ./.github/workflows/unit.yml\n' })
    expect(r.jobs).toEqual([])
    expect(r.unread).toEqual([{ file: '.github/workflows/ci.yml', job: 'unit-tests', why: 'reusable-workflow', tests: true }])
  })

  it('a workflow with pull_request_target, whole, even beside pull_request', () => {
    const r = why('    steps:\n      - run: npm test\n', '[pull_request, pull_request_target]')
    expect(r.jobs).toEqual([])
    expect(r.unread).toMatchObject([{ why: 'privileged-trigger', tests: true }])
  })

  it.each([
    ['a secret in the command', '      - run: npm test -- --token=${{ secrets.TOKEN }}\n', 'secret'],
    ["a secret in the step's env", '      - run: npm test\n        env: { T: "${{ secrets.T }}" }\n', 'secret'],
    ['the token', '      - run: GH=${{ github.token }} npm test\n', 'secret'],
    ['a secret reached by index', "      - run: npm test ${{ secrets['A'] }}\n", 'secret'],
    ['an expression with no literal value', '      - run: npm test ${{ github.sha }}\n', 'expression'],
    ['a condition with no literal value', '      - run: npm test\n        if: needs.a.outputs.b\n', 'condition'],
    ['a failure CI ignores', '      - run: npm test || true\n', 'ignored-failure'],
    ['a failure CI is told to ignore', '      - run: npm test\n        continue-on-error: true\n', 'ignored-failure'],
    ['tests picked from git history', '      - run: npx nx affected -t test\n', 'git-history'],
  ])('%s', (_name, step, reason) => {
    const r = why(`    steps:\n${step}`)
    expect(r.jobs).toEqual([])
    expect(r.unread).toMatchObject([{ step: 1, why: reason }])
  })

  it('a deploy step, a root step, a third-party action and a local one: the tests beside them stay', () => {
    const r = why(`    steps:
      - uses: someone/else@v1
      - uses: ./.github/actions/setup
      - run: sudo apt-get install -y jq
      - run: npm publish
      - run: npm test
`)
    expect(steps(r)).toEqual([['test', '.', 'npm test']])
    expect(r.jobs[0]!.unread.map((u) => [u.step, u.why])).toEqual([
      [1, 'third-party-action'],
      [2, 'local-action'],
      [3, 'needs-root'],
      [4, 'deploy-step'],
    ])
  })

  it('a deploy job, and a workflow that only tags or a schedule start', () => {
    expect(read({ 'a.yml': 'on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n' }).jobs).toEqual([])
    expect(why('    steps:\n      - run: npm test\n', '\n  push:\n    tags: ["v*"]').jobs).toEqual([])
    expect(why('    steps:\n      - run: npm test\n', '\n  schedule: [{ cron: "0 0 * * *" }]').jobs).toEqual([])
  })

  it("nothing, when the repo's own unit tests are in a job that wasn't read", () => {
    const r = read({
      'ci.yml': `on: pull_request
jobs:
  unit-tests:
    uses: ./.github/workflows/unit.yml
  shared:
    runs-on: ubuntu-latest
    steps:
      - run: npm run test:shared
`,
    })
    expect(r.jobs).toHaveLength(1)
    expect(chooseCiJob(r)).toBeNull()
  })

  it('nothing, when they run in Docker under a command only the job name explains', () => {
    const r = read({
      'ci.yml': `on: pull_request
jobs:
  backend-unit-tests:
    runs-on: ubuntu-latest
    steps:
      - run: docker compose run app tests
  frontend-unit-tests:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`,
    })
    expect(r.unread).toMatchObject([{ job: 'backend-unit-tests', why: 'needs-docker', tests: true }])
    expect(chooseCiJob(r)).toBeNull()
  })

  it("integration tests that need what CI starts, when unit tests run beside them", () => {
    const r = why(`    services: { db: { image: "postgres:16" } }
    steps:
      - run: npm run test:unit
      - run: npm run test:integration
`)
    expect(steps(r)).toEqual([['test', '.', 'npm run test:unit']])
    expect(r.jobs[0]!.unread).toMatchObject([{ step: 2, why: 'needs-service' }])
  })

  it("a browser suite that wasn't read says nothing about the unit tests", () => {
    const r = why("    steps:\n      - run: npm test\n      - run: npm run test:e2e\n        if: vars.E2E == 'true'\n")
    expect(chooseCiJob(r)).toMatchObject({ first: true })
  })

  it('a suite named only to leave it out', () => {
    expect(why(`    steps:\n      - run: pytest -m "not e2e"\n`).jobs[0]!.suite).not.toBe('e2e')
  })
})

describe('hostile YAML', () => {
  const refused = (text: string): void => {
    expect(parseCiYaml(text)).toBeNull()
    expect(read({ 'ci.yml': text })).toMatchObject({ jobs: [], unread: [{ why: 'bad-yaml' }] })
  }
  it('an alias bomb', () => {
    let y = 'a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n'
    for (let i = 1; i < 12; i++) y += `a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(', ')}]\n`
    const t = Date.now()
    refused(y)
    expect(Date.now() - t).toBeLessThan(2000)
  })
  it('custom tags', () => {
    refused('on: push\njobs: !!js/function "function () { return 1 }"\n')
    refused('on: !Env HOME\njobs: {}\n')
  })
  it.each(['__proto__', 'constructor', 'prototype'])('a %s key', (key) => {
    refused(`on: push\njobs:\n  ${key}:\n    polluted: yes\n`)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
  it('a file nested thousands deep', () => refused(`on: push\njobs: ${'['.repeat(5000)}${']'.repeat(5000)}\n`))
  it('a file over the size limit', () => refused(`on: push\n# ${'x'.repeat(CI_FILE_MAX_BYTES)}\n`))
  it('a key given twice', () => refused('on: push\non: pull_request\njobs: {}\n'))
  it('a file that is not a map', () => {
    expect(read({ 'ci.yml': '- a\n' }).unread).toMatchObject([{ why: 'bad-yaml' }])
  })
})

describe('expressions', () => {
  const scope = { matrix: { v: '3', nested: '${{ secrets.A }}' }, env: { A: 'a' }, dropped: new Map([['S', true]]), eventName: 'pull_request' as const }
  it('settles what the file itself settles', () => {
    expect(evaluate("matrix.v == '3' && env.A == 'a'", scope)).toEqual({ known: true, value: true })
    expect(evaluate("false && github.sha == 'x'", scope)).toEqual({ known: true, value: false })
  })
  it('never turns an unknown into a value', () => {
    expect(evaluate("github.sha == 'x'", scope).known).toBe(false)
    expect(evaluate('env.UNSET', scope).known).toBe(false)
    expect(resolveText('a ${{ matrix.nested }}', scope).ok).toBe(false)
    expect(resolveText('a ${{ env.S }}', scope)).toEqual({ ok: false, why: 'secret' })
  })
})
