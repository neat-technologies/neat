import { describe, it, expect, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { javascriptInstaller, renderPatch } from '../src/installers/index.js'
import type { InstallPlan } from '../src/installers/index.js'
import { classifyCommand, startPathNextSteps } from '../src/installers/node-start-path.js'
import { discoverServices } from '../src/extract/services.js'
import { spawnSync } from 'node:child_process'

// ADR-322: the Node installer puts the preload on the command that starts the
// app. The fixtures are trimmed from real repositories, config files kept as
// they are and entry files cut to a stub:
//   heroku-node              heroku/node-js-getting-started @ 8225dc9 (with its Procfile)
//   compose-redis-web        docker/awesome-compose @ 2fee7d3, nginx-nodejs-redis/web
//   compose-mongodb-backend  docker/awesome-compose @ 2fee7d3, react-express-mongodb/backend
//   compose-mysql-backend    docker/awesome-compose @ 2fee7d3, react-express-mysql/backend
//   ha-mcp-esm               tevonsb/homeassistant-mcp @ da5c30b
//   ha-mcp-tsx-dev           the same, with scripts.start removed so scripts.dev runs
//   nest-starter             nestjs/typescript-starter @ 3096ee7
//   nx-realworld             gothinkster/node-express-realworld-example-app @ 30b68e1
//   esm-node-api             FaztWeb/company-products-api @ 53d521d
//   express-typescript       edwinhern/express-typescript @ 983fa04 (start:dev and start:prod, no start)
//   nestjs-realworld         lujakob/nestjs-realworld-example-app @ c1c2cc4 (start, start:watch, start:prod)
//   koa-rest                 javieraviles/node-typescript-koa-rest @ 3233861 (start runs serve)

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'node-start-path')
const REQ = '--require @neat.is/otel-node/register'
const IMP = '--import @neat.is/otel-node/register'

const dirs: string[] = []

async function copyFixture(name: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `neat-start-${name}-`))
  dirs.push(dir)
  await fs.cp(path.join(FIXTURES, name), dir, { recursive: true })
  return dir
}

async function service(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-start-inline-'))
  dirs.push(dir)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), body)
  }
  return dir
}

afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

function envNeat(plan: InstallPlan): string {
  return plan.generatedFiles?.find((f) => f.file.endsWith('.env.neat'))?.contents ?? ''
}

// The start-path edits to commands and targets; the service-map entry each
// placed service also gets is checked on its own (mapEdits).
function edits(plan: InstallPlan): Array<{ file: string; where: string; before: string; after: string }> {
  return (plan.startPath?.edits ?? []).filter((e) => e.kind !== 'service-map').map((e) => ({
    file: path.relative(plan.serviceDir, e.file),
    where: e.where,
    before: e.before,
    after: e.after,
  }))
}

function mapEdits(plan: InstallPlan): Array<{ file: string; where: string; before: string; after: unknown }> {
  return (plan.startPath?.edits ?? [])
    .filter((e) => e.kind === 'service-map')
    .map((e) => ({ file: path.relative(plan.serviceDir, e.file), where: e.where, before: e.before, after: JSON.parse(e.after) as unknown }))
}

async function read(dir: string, rel: string): Promise<string> {
  return fs.readFile(path.join(dir, rel), 'utf8')
}

describe('Node start path: package.json scripts', () => {
  it('puts --require after node in a plain start script and its Procfile line, and drops NODE_OPTIONS from .env.neat', async () => {
    const dir = await copyFixture('heroku-node')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start', before: 'node index.js', after: `node ${REQ} index.js` },
      { file: 'Procfile', where: 'web (line 1)', before: 'web: node index.js', after: `web: node ${REQ} index.js` },
    ])
    expect(plan.startPath?.unplaced).toEqual([])
    expect(envNeat(plan)).not.toMatch(/^NODE_OPTIONS=/m)
    expect(envNeat(plan)).toContain('the start command carries the preload')
    expect(envNeat(plan)).toContain('package.json scripts.start')

    await javascriptInstaller.apply(plan)
    const pkg = JSON.parse(await read(dir, 'package.json')) as { scripts: Record<string, string> }
    expect(pkg.scripts.start).toBe(`node ${REQ} index.js`)
    expect(await read(dir, 'Procfile')).toBe(`web: node ${REQ} index.js\n`)
  })

  it('uses --import for an ESM service', async () => {
    const dir = await copyFixture('esm-node-api')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start', before: 'node src/index.js', after: `node ${IMP} src/index.js` },
    ])
  })

  it('puts the flag after `tsx watch` when scripts.dev is the start', async () => {
    const dir = await copyFixture('ha-mcp-tsx-dev')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.dev', before: 'tsx watch src/index.ts', after: `tsx watch ${IMP} src/index.ts` },
    ])
  })

  it('puts the flag after nodemon, and after ts-node / ts-node-dev', () => {
    const cases: Array<[string, string]> = [
      ['nodemon server.js', 'nodemon'],
      ['ts-node src/main.ts', 'ts-node'],
      ['ts-node-dev --respawn src/main.ts', 'ts-node-dev'],
      ['tsx src/main.ts', 'tsx'],
      ['cross-env NODE_ENV=production node dist/main.js', 'node'],
      ['npx tsx src/main.ts', 'tsx'],
    ]
    for (const [cmd, launcher] of cases) {
      const shape = classifyCommand(cmd, {})
      expect(shape.kind, cmd).toBe('launcher')
      if (shape.kind === 'launcher') expect(shape.launcher).toBe(launcher)
    }
  })

  it('follows npm run into the named script, one level', async () => {
    const dir = await service({
      'package.json': JSON.stringify(
        { name: 'api', scripts: { start: 'npm run serve', serve: 'nodemon src/server.js' } },
        null,
        2,
      ),
      'src/server.js': "require('http').createServer().listen(3000)\n",
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.serve', before: 'nodemon src/server.js', after: `nodemon ${REQ} src/server.js` },
    ])
  })

  it('lists a chained start as unplaced and keeps NODE_OPTIONS in .env.neat when otel-node is declared', async () => {
    const dir = await service({
      'package.json': JSON.stringify(
        { name: 'api', scripts: { start: 'npm run build && node dist/index.js' }, dependencies: { '@neat.is/otel-node': '^0.13.0' } },
        null,
        2,
      ),
      'src/index.js': "require('http').createServer().listen(3000)\n",
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(plan.startPath?.edits).toEqual([])
    expect(plan.startPath?.unplaced).toEqual([
      expect.objectContaining({ where: 'scripts.start', reason: expect.stringContaining('chains, pipes or backgrounds') }),
    ])
    expect(envNeat(plan)).toContain(`NODE_OPTIONS="${REQ}"`)
  })

  it('lists ts-node on an ESM service as unplaced', async () => {
    const dir = await service({
      'package.json': JSON.stringify({ name: 'api', type: 'module', scripts: { start: 'ts-node src/main.ts' } }, null, 2),
      'src/main.ts': 'export {}\n',
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(plan.startPath?.unplaced[0]?.reason).toMatch(/ts-node takes no --import/)
  })

  it('treats a bare & as a chain, but not a 2>&1 redirect', () => {
    expect(classifyCommand('node api.js & node worker.js', {})).toEqual({
      kind: 'unplaced',
      reason: expect.stringContaining('backgrounds'),
    })
    expect(classifyCommand('node server.js &', {}).kind).toBe('unplaced')
    expect(classifyCommand('node server.js 2>&1', {}).kind).toBe('launcher')
  })

  it('lists a backgrounded start as unplaced and, with otel-node undeclared, adds no dependency and no .env.neat (#2373)', async () => {
    const dir = await service({
      'package.json': JSON.stringify({ name: 'api', scripts: { start: 'node api.js & node worker.js' } }, null, 2),
      'api.js': "require('http').createServer().listen(3000)\n",
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(plan.startPath?.edits).toEqual([])
    expect(plan.startPath?.unplaced[0]?.where).toBe('scripts.start')
    expect(plan.dependencyEdits).toEqual([])
    expect(plan.generatedFiles).toEqual([])
    expect(plan.startUnplaced).toEqual({ packages: ['@neat.is/otel-node'] })
  })

  it('lists framework-owned server starts as unplaced, with the reason', () => {
    for (const cmd of ['next start', 'nuxt start', 'remix-serve ./build/index.js', 'astro preview']) {
      const shape = classifyCommand(cmd, {})
      expect(shape.kind, cmd).toBe('unplaced')
    }
  })

  it('makes no edit when the start already carries the preload', async () => {
    const dir = await service({
      'package.json': JSON.stringify({ name: 'api', scripts: { start: `node ${REQ} index.js` } }, null, 2),
      'index.js': "require('http').createServer().listen(3000)\n",
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([])
    // The start carries the preload, so the service still gets its map entry.
    expect(mapEdits(plan).map((e) => e.after)).toEqual([{ name: 'api' }])
    expect(plan.startPath?.carried).toEqual([{ file: path.join(dir, 'package.json'), where: 'scripts.start' }])
    expect(envNeat(plan)).not.toMatch(/^NODE_OPTIONS=/m)
  })
})

describe('Node start path: nest start', () => {
  it('passes the preload through --exec', async () => {
    const dir = await copyFixture('nest-starter')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start', before: 'nest start', after: `nest start --exec "node ${IMP}"` },
      { file: 'package.json', where: 'scripts.start:prod', before: 'node dist/main', after: `node ${IMP} dist/main` },
      {
        file: 'package.json',
        where: 'scripts.start:dev',
        before: 'nest start --watch',
        after: `nest start --exec "node ${IMP}" --watch`,
      },
    ])
    // start:debug runs an inspector, and is never read as a start.
    expect(plan.startPath?.unplaced).toEqual([])
    expect(envNeat(plan)).not.toMatch(/^NODE_OPTIONS=/m)
  })
})

describe('Node start path: named start scripts (#2412)', () => {
  it('places start:prod and start:dev in a package with no start, and the Dockerfile CMD beside them', async () => {
    const dir = await copyFixture('express-typescript')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start:prod', before: 'node dist/index.js', after: `node ${REQ} dist/index.js` },
      {
        file: 'package.json',
        where: 'scripts.start:dev',
        before: 'node --import=tsx --watch src/index.ts',
        after: `node ${REQ} --import=tsx --watch src/index.ts`,
      },
      {
        file: 'Dockerfile',
        where: 'CMD (line 35)',
        before: 'CMD ["node", "dist/index.js"]',
        after: `ENV OTEL_SERVICE_NAME="express-typescript-boilerplate"\nCMD ["node", "${'--require'}", "@neat.is/otel-node/register", "dist/index.js"]`,
      },
    ])
    expect(plan.startPath?.unplaced).toEqual([])
    // Every start carries the preload, so .env.neat drops NODE_OPTIONS, and the
    // package gets the dependency and its services.json entry.
    expect(envNeat(plan)).not.toMatch(/^NODE_OPTIONS=/m)
    expect(plan.dependencyEdits.map((d) => d.name)).toContain('@neat.is/otel-node')
    expect(mapEdits(plan)).toEqual([
      { file: '.neat/services.json', where: '.', before: '(unset)', after: { name: 'express-typescript-boilerplate' } },
    ])
    await javascriptInstaller.apply(plan)
    const pkg = JSON.parse(await read(dir, 'package.json')) as { scripts: Record<string, string> }
    expect(pkg.scripts['start:prod']).toBe(`node ${REQ} dist/index.js`)
    expect(pkg.scripts['start:dev']).toBe(`node ${REQ} --import=tsx --watch src/index.ts`)
    // Scripts that build, test or lint are never touched.
    expect(pkg.scripts.build).toBe('tsc && tsup')
    expect(pkg.scripts.test).toBe('vitest run')
    const again = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(again)).toEqual([])
  })

  it('places each start that qualifies and lists the one that does not, keeping NODE_OPTIONS for it', async () => {
    const dir = await copyFixture('nestjs-realworld')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start', before: 'node index.js', after: `node ${REQ} index.js` },
      { file: 'package.json', where: 'scripts.start:prod', before: 'node dist/main.js', after: `node ${REQ} dist/main.js` },
    ])
    // nodemon.json sets its own exec, so start:watch is unplaced, with the reason.
    expect(plan.startPath?.unplaced).toEqual([
      {
        file: path.join(dir, 'package.json'),
        where: 'scripts.start:watch',
        command: 'nodemon',
        reason: 'nodemon runs its own `exec` command, which may not be node',
      },
    ])
    expect(envNeat(plan)).toContain(`NODE_OPTIONS="${REQ}"`)
    // prestart:prod runs tsc; it is never a start.
    expect(edits(plan).some((e) => e.where === 'scripts.prestart:prod')).toBe(false)
  })

  it('takes a start that runs serve once, and carries the Dockerfile CMD through it', async () => {
    const dir = await copyFixture('koa-rest')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.serve', before: 'node dist/server.js', after: `node ${REQ} dist/server.js` },
      {
        file: 'Dockerfile',
        where: 'CMD (line 19)',
        before: 'CMD [ "npm", "run", "start" ]',
        after: 'ENV OTEL_SERVICE_NAME="node-typescript-koa-rest"\nCMD [ "npm", "run", "start" ]',
      },
    ])
    expect(plan.startPath?.unplaced).toEqual([])
    expect(envNeat(plan)).not.toMatch(/^NODE_OPTIONS=/m)
  })

  it('follows a Dockerfile CMD that runs npm run start:prod into that script edit', async () => {
    const dir = await service({
      'package.json': JSON.stringify({ name: 'api', scripts: { build: 'tsc', 'start:prod': 'node dist/main.js' } }),
      Dockerfile: 'FROM node:22\nWORKDIR /app\nCOPY . .\nCMD ["npm", "run", "start:prod"]\n',
      'src/main.ts': "require('http').createServer().listen(3000)\n",
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start:prod', before: 'node dist/main.js', after: `node ${REQ} dist/main.js` },
      {
        file: 'Dockerfile',
        where: 'CMD (line 4)',
        before: 'CMD ["npm", "run", "start:prod"]',
        after: 'ENV OTEL_SERVICE_NAME="api"\nCMD ["npm", "run", "start:prod"]',
      },
    ])
    expect(envNeat(plan)).not.toMatch(/^NODE_OPTIONS=/m)
  })

  it('never reads start:debug, start:test or a tooling start:db on its own', async () => {
    const dir = await service({
      'package.json': JSON.stringify({
        name: 'api',
        scripts: {
          'start:debug': 'nest start --debug --watch',
          'start:test': 'cross-env NODE_ENV=test nest start',
          'start:db': 'npm run migrate:up && npm run seed',
          build: 'nest build',
        },
      }),
      'src/main.ts': 'export {}\n',
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(plan.startPath?.edits).toEqual([])
    expect(plan.startPath?.unplaced).toEqual([expect.objectContaining({ where: 'scripts', reason: expect.stringMatching(/^package.json has no start script/) })])
    // #2373: nothing carries the preload, so no dependency and no .env.neat.
    expect(plan.dependencyEdits).toEqual([])
    expect(envNeat(plan)).toBe('')
  })

  it('attaches a package by its one placed named start, and lists an unplaced serve beside it', async () => {
    const dir = await service({
      'package.json': JSON.stringify({
        name: 'api',
        scripts: { 'start:prod': 'pm2 start ecosystem.config.js', serve: 'node dist/server.js' },
      }),
      'src/server.js': "require('http').createServer().listen(3000)\n",
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.serve', before: 'node dist/server.js', after: `node ${REQ} dist/server.js` },
    ])
    expect(plan.startPath?.unplaced).toEqual([
      expect.objectContaining({ where: 'scripts.start:prod', reason: expect.stringMatching(/pm2/) }),
    ])
    expect(plan.dependencyEdits.map((d) => d.name)).toContain('@neat.is/otel-node')
    expect(envNeat(plan)).toMatch(/^NODE_OPTIONS=/m)
  })
})

describe('Node start path: Nx', () => {
  it('adds the preload to the serve target runtimeArgs, keeping the file layout', async () => {
    const dir = await copyFixture('nx-realworld')
    const before = await read(dir, 'project.json')
    const plan = await javascriptInstaller.plan(dir, { project: 'realworld' })
    expect(edits(plan)).toEqual([
      {
        file: 'project.json',
        where: 'targets.serve.options.runtimeArgs',
        before: '(unset)',
        after: '["--require", "@neat.is/otel-node/register"]',
      },
    ])
    // The image copies only the build output and installs from Nx's generated
    // package.json, so the preload package may be missing there.
    expect(plan.startPath?.unplaced).toEqual([
      expect.objectContaining({ file: path.join(dir, 'Dockerfile'), reason: expect.stringContaining('copies in no package.json') }),
    ])
    // An unplaced start (the image) keeps the .env.neat fallback.
    expect(envNeat(plan)).toContain(`NODE_OPTIONS="${REQ}"`)

    await javascriptInstaller.apply(plan)
    const after = await read(dir, 'project.json')
    expect(after).toBe(
      before.replace(
        '"buildTarget": "api:build"\n      },',
        '"buildTarget": "api:build",\n        "runtimeArgs": ["--require", "@neat.is/otel-node/register"]\n      },',
      ),
    )
    // The start script itself is unchanged: nx stays free of the preload.
    expect(JSON.parse(await read(dir, 'package.json')).scripts.start).toBe('nx serve')
  })

  it('appends to existing runtimeArgs and lists an executor without runtimeArgs as unplaced', async () => {
    const project = {
      name: 'api',
      targets: {
        serve: { executor: '@nrwl/node:execute', options: { buildTarget: 'api:build', runtimeArgs: ['--inspect'] } },
        dev: { executor: 'nx:run-commands', options: { command: 'node dist/main.js' } },
      },
    }
    const dir = await service({
      'package.json': JSON.stringify({ name: 'api', scripts: { start: 'nx run api:serve', dev: 'nx dev api' } }, null, 2),
      'project.json': JSON.stringify(project, null, 2),
      'src/main.ts': 'export {}\n',
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)[0]?.after).toBe('["--inspect", "--require", "@neat.is/otel-node/register"]')
    await javascriptInstaller.apply(plan)
    const written = JSON.parse(await read(dir, 'project.json'))
    expect(written.targets.serve.options.runtimeArgs).toEqual(['--inspect', '--require', '@neat.is/otel-node/register'])

    const other = await service({
      'package.json': JSON.stringify({ name: 'api', scripts: { start: 'nx dev api' } }, null, 2),
      'project.json': JSON.stringify(project, null, 2),
      'src/main.ts': 'export {}\n',
    })
    const plan2 = await javascriptInstaller.plan(other, { project: 'shop' })
    expect(plan2.startPath?.unplaced[0]?.reason).toMatch(/nx:run-commands takes no runtimeArgs/)
  })
})

describe('Node start path: Procfile', () => {
  it('carries an npm start line through the script edit and skips the release process', async () => {
    const dir = await service({
      'package.json': JSON.stringify({ name: 'api', scripts: { start: 'node server.js' } }, null, 2),
      'server.js': "require('http').createServer().listen(3000)\n",
      Procfile: 'release: npx prisma migrate deploy\nweb: npm start\n',
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start', before: 'node server.js', after: `node ${REQ} server.js` },
    ])
    expect(plan.startPath?.carried).toEqual([{ file: path.join(dir, 'Procfile'), where: 'web (line 2)' }])
    expect(plan.startPath?.unplaced).toEqual([])
    expect(envNeat(plan)).not.toMatch(/^NODE_OPTIONS=/m)
  })

  it('lists an unplaced Procfile line and keeps NODE_OPTIONS even when the script is placed', async () => {
    const dir = await service({
      'package.json': JSON.stringify({ name: 'api', scripts: { start: 'node server.js' } }, null, 2),
      'server.js': "require('http').createServer().listen(3000)\n",
      Procfile: 'web: node server.js\nworker: bin/run-worker.sh\n',
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan).map((e) => e.where)).toEqual(['scripts.start', 'web (line 1)'])
    expect(plan.startPath?.unplaced).toEqual([
      expect.objectContaining({ file: path.join(dir, 'Procfile'), where: 'worker (line 2)', command: 'bin/run-worker.sh' }),
    ])
    expect(envNeat(plan)).toContain(`NODE_OPTIONS="${REQ}"`)
  })
})

describe('Node start path: Dockerfile', () => {
  it('inserts the flag after node in an exec-form CMD, in a stage the final one inherits', async () => {
    const dir = await copyFixture('compose-mysql-backend')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start', before: 'node src/index.js', after: `node ${REQ} src/index.js` },
      {
        file: 'Dockerfile',
        where: 'CMD (line 35)',
        before: 'CMD [ "node", "src/index.js" ]',
        // The image's process gets the extracted service name as an ENV.
        after:
          'ENV OTEL_SERVICE_NAME="node-docker-good-defaults"\nCMD [ "node", "--require", "@neat.is/otel-node/register", "src/index.js" ]',
      },
    ])
    await javascriptInstaller.apply(plan)
    expect((await read(dir, 'Dockerfile')).split('\n').slice(34, 36)).toEqual([
      'ENV OTEL_SERVICE_NAME="node-docker-good-defaults"',
      'CMD [ "node", "--require", "@neat.is/otel-node/register", "src/index.js" ]',
    ])
    // The HEALTHCHECK's own `CMD node healthcheck.js` is not the start.
    expect(await read(dir, 'Dockerfile')).toContain('  CMD node healthcheck.js')
  })

  it('uses --import in the image of an ESM service', async () => {
    const dir = await copyFixture('ha-mcp-esm')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      {
        file: 'package.json',
        where: 'scripts.start',
        before: 'node dist/src/index.js',
        after: `node ${IMP} dist/src/index.js`,
      },
      {
        file: 'Dockerfile',
        where: 'CMD (line 23)',
        // The line's trailing space is the file's own, kept as it is.
        before: 'CMD ["node", "dist/src/index.js"] ',
        after: 'ENV OTEL_SERVICE_NAME="homeassistant-mcp"\nCMD ["node", "--import", "@neat.is/otel-node/register", "dist/src/index.js"] ',
      },
    ])
  })

  it('edits a shell-form CMD', async () => {
    const dir = await service({
      'package.json': JSON.stringify({ name: 'api', main: 'server.js' }, null, 2),
      'server.js': "require('http').createServer().listen(3000)\n",
      Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\nCMD node server.js\n',
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      {
        file: 'Dockerfile',
        where: 'CMD (line 6)',
        before: 'CMD node server.js',
        after: `ENV OTEL_SERVICE_NAME="api"\nCMD node ${REQ} server.js`,
      },
    ])
    // No package script start, so .env.neat keeps the fallback for local runs.
    expect(envNeat(plan)).toContain(`NODE_OPTIONS="${REQ}"`)
  })

  it('adds the non-bundled instrumentations as an ENV beside the service name, sorted', async () => {
    const dir = await service({
      'package.json': JSON.stringify(
        {
          name: 'api',
          scripts: { start: 'node dist/main.js' },
          dependencies: { '@prisma/client': '^6.1.0', '@nestjs/core': '^11.0.0' },
        },
        null,
        2,
      ),
      'dist/main.js': "require('@nestjs/core')\n",
      Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nCOPY package*.json ./\nRUN npm ci\nCOPY . .\nCMD ["npm", "start"]\n',
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop', serviceName: 'api' })
    expect(edits(plan).find((e) => e.file === 'Dockerfile')?.after).toBe(
      [
        'ENV OTEL_SERVICE_NAME="api"',
        'ENV NEAT_OTEL_INSTRUMENTATIONS="@opentelemetry/instrumentation-nestjs-core#NestInstrumentation,@prisma/instrumentation#PrismaInstrumentation"',
        'CMD ["npm", "start"]',
      ].join('\n'),
    )
    expect(mapEdits(plan)).toEqual([
      {
        file: path.join('.neat', 'services.json'),
        where: '.',
        before: '(unset)',
        after: {
          name: 'api',
          instrumentations: [
            '@opentelemetry/instrumentation-nestjs-core#NestInstrumentation',
            '@prisma/instrumentation#PrismaInstrumentation',
          ],
        },
      },
    ])
    await javascriptInstaller.apply(plan)
    const again = await javascriptInstaller.plan(dir, { project: 'shop', serviceName: 'api' })
    // The start script now names the preload module; it is not taken for the entry.
    expect(again.libOnly).toBeUndefined()
    expect(again.startPath?.edits).toEqual([])
  })

  it('leaves the preload in CMD ["npm","start"] to the script edit, and names the service with an ENV', async () => {
    const dir = await copyFixture('compose-redis-web')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start', before: 'node server.js', after: `node ${REQ} server.js` },
      { file: 'Dockerfile', where: 'CMD (line 11)', before: 'CMD ["npm","start"]', after: 'ENV OTEL_SERVICE_NAME="web"\nCMD ["npm","start"]' },
    ])
    // A stage that already names the service gets no ENV, and the start is carried.
    const docker = await read(dir, 'Dockerfile')
    await fs.writeFile(path.join(dir, 'Dockerfile'), docker.replace('CMD ["npm","start"]', 'ENV OTEL_SERVICE_NAME=web\nCMD ["npm","start"]'))
    const again = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(again.startPath?.carried).toEqual([{ file: path.join(dir, 'Dockerfile'), where: 'CMD (line 12)' }])
  })

  it('plans the script a final-stage CMD ["npm","run","dev"] runs', async () => {
    const dir = await copyFixture('compose-mongodb-backend')
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect(edits(plan)).toEqual([
      { file: 'package.json', where: 'scripts.start', before: 'node server.js', after: `node ${REQ} server.js` },
      { file: 'package.json', where: 'scripts.dev', before: 'nodemon server.js', after: `nodemon ${REQ} server.js` },
      {
        file: 'Dockerfile',
        where: 'CMD (line 33)',
        before: 'CMD [ "npm", "run", "dev" ]',
        after: 'ENV OTEL_SERVICE_NAME="docker_node_mongo_starter"\nCMD [ "npm", "run", "dev" ]',
      },
    ])
    await javascriptInstaller.apply(plan)
    const pkg = JSON.parse(await read(dir, 'package.json')) as { scripts: Record<string, string> }
    expect(pkg.scripts.dev).toBe(`nodemon ${REQ} server.js`)
  })
})

describe('Node start path: determinism, idempotency, restore', () => {
  const all = [
    'heroku-node',
    'compose-redis-web',
    'compose-mongodb-backend',
    'compose-mysql-backend',
    'ha-mcp-esm',
    'ha-mcp-tsx-dev',
    'nest-starter',
    'nx-realworld',
    'esm-node-api',
  ]

  it('plans the same patch twice', async () => {
    for (const name of all) {
      const dir = await copyFixture(name)
      const a = renderPatch([{ installer: 'javascript', plan: await javascriptInstaller.plan(dir, { project: 'p' }) }])
      const b = renderPatch([{ installer: 'javascript', plan: await javascriptInstaller.plan(dir, { project: 'p' }) }])
      expect(a, name).toBe(b)
    }
  })

  it('writes each start-path edit into the patch with before and after', async () => {
    const dir = await copyFixture('compose-mysql-backend')
    const patch = renderPatch([{ installer: 'javascript', plan: await javascriptInstaller.plan(dir, { project: 'p' }) }])
    expect(patch).toContain('### start path (ADR-322)')
    expect(patch).toContain(`--- ${path.join(dir, 'Dockerfile')} CMD (line 35)`)
    expect(patch).toContain('- CMD [ "node", "src/index.js" ]')
    expect(patch).toContain('+ ENV OTEL_SERVICE_NAME="node-docker-good-defaults"\n+ CMD [ "node", "--require", "@neat.is/otel-node/register", "src/index.js" ]')
  })

  it('changes nothing on a second apply', async () => {
    for (const name of all) {
      const dir = await copyFixture(name)
      const first = await javascriptInstaller.plan(dir, { project: 'p' })
      await javascriptInstaller.apply(first)
      const files = ['package.json', 'project.json', 'Dockerfile', 'Procfile', '.neat/services.json', '.env.neat']
      const snapshot = await Promise.all(files.map((f) => read(dir, f).catch(() => null)))
      const again = await javascriptInstaller.plan(dir, { project: 'p' })
      expect(again.startPath?.edits, name).toEqual([])
      // A warning about something NEAT never edits (a Prisma schema without the
      // tracing flag, #2284) is the same on every run; the apply adds none.
      expect(again.warnings ?? [], name).toEqual(first.warnings ?? [])
      const outcome = await javascriptInstaller.apply(again)
      expect(outcome.outcome, name).toBe('already-instrumented')
      const after = await Promise.all(files.map((f) => read(dir, f).catch(() => null)))
      expect(after, name).toEqual(snapshot)
    }
  })

  it('restores every file when a start-path edit no longer matches its file', async () => {
    const dir = await copyFixture('compose-mysql-backend')
    const plan = await javascriptInstaller.plan(dir, { project: 'p' })
    const pkgBefore = await read(dir, 'package.json')
    // The Dockerfile changes between plan and apply.
    const docker = (await read(dir, 'Dockerfile')).replace('CMD [ "node", "src/index.js" ]', 'CMD [ "node", "src/main.js" ]')
    await fs.writeFile(path.join(dir, 'Dockerfile'), docker)
    await expect(javascriptInstaller.apply(plan)).rejects.toThrow(/changed since the plan/)
    expect(await read(dir, 'package.json')).toBe(pkgBefore)
    expect(await read(dir, 'Dockerfile')).toBe(docker)
    await expect(fs.stat(path.join(dir, '.env.neat'))).rejects.toThrow()
    expect(await read(dir, 'neat-rollback.patch')).toContain(`restored: ${path.join(dir, 'package.json')}`)
  })

  it('says in the next step what was placed and what is unplaced', () => {
    const lines = startPathNextSteps([
      {
        serviceDir: '/r',
        edits: [{ kind: 'nx-runtime-args', file: '/r/project.json', where: 'targets.serve.options.runtimeArgs', before: '(unset)', after: '[]' }],
        carried: [],
        unplaced: [{ file: '/r/Dockerfile', where: 'CMD (line 23)', command: '[ "node", "api" ]', reason: 'why' }],
      },
    ])
    expect(lines.join('\n')).toContain('/r/project.json targets.serve.options.runtimeArgs')
    expect(lines.join('\n')).toContain('/r/Dockerfile CMD (line 23): why')
    expect(lines.join('\n')).toContain('. ./.env.neat')
  })
})

describe('Node start path: the running app names itself as extraction does', () => {
  const OTEL_NODE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../otel-node')

  it('an Nx app started with nothing sourced reports the extracted service name and loads its Prisma instrumentation', async () => {
    const dir = await copyFixture('nx-realworld')
    const [svc] = await discoverServices(dir)
    expect(svc!.node.name).toBe('@api/source')
    const plan = await javascriptInstaller.plan(dir, {
      project: 'realworld',
      serviceName: svc!.node.name,
      serviceNames: { [svc!.dir]: svc!.node.name },
      repoRoot: dir,
    })
    expect(mapEdits(plan)).toEqual([
      {
        file: path.join('.neat', 'services.json'),
        where: '.',
        before: '(unset)',
        after: { name: '@api/source', instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'], nxProject: 'api' },
      },
    ])
    await javascriptInstaller.apply(plan)
    expect(await read(dir, '.neat/services.json')).toBe(
      '{\n  ".": {\n    "name": "@api/source",\n    "instrumentations": [\n      "@prisma/instrumentation#PrismaInstrumentation"\n    ],\n    "nxProject": "api"\n  }\n}\n',
    )

    // What nx serve runs: the build output, with Nx's generated manifest beside
    // it, from the workspace root, with only runtimeArgs carrying the preload.
    await fs.mkdir(path.join(dir, 'dist/api'), { recursive: true })
    await fs.writeFile(path.join(dir, 'dist/api/package.json'), JSON.stringify({ name: 'api' }))
    await fs.copyFile(path.join(OTEL_NODE, 'test/fixtures/app.cjs'), path.join(dir, 'dist/api/main.js'))
    // A stand-in @prisma/instrumentation in the app's node_modules that records
    // being constructed, so the test sees the preload load it from the file.
    const marker = path.join(dir, 'prisma-loaded')
    await fs.mkdir(path.join(dir, 'node_modules/@prisma/instrumentation'), { recursive: true })
    await fs.writeFile(
      path.join(dir, 'node_modules/@prisma/instrumentation/package.json'),
      JSON.stringify({ name: '@prisma/instrumentation', version: '5.0.0', main: 'index.js' }),
    )
    await fs.writeFile(
      path.join(dir, 'node_modules/@prisma/instrumentation/index.js'),
      [
        "const fs = require('node:fs')",
        'class PrismaInstrumentation {',
        `  constructor() { fs.writeFileSync(${JSON.stringify(marker)}, 'yes') }`,
        "  get instrumentationName() { return '@prisma/instrumentation' }",
        "  get instrumentationVersion() { return '5.0.0' }",
        '  setTracerProvider() {}',
        '  setMeterProvider() {}',
        '  setLoggerProvider() {}',
        '  setConfig() {}',
        '  getConfig() { return {} }',
        '  enable() {}',
        '  disable() {}',
        '}',
        'module.exports = { PrismaInstrumentation }',
        '',
      ].join('\n'),
    )
    const env: Record<string, string | undefined> = { ...process.env, OTEL_TRACES_EXPORTER: 'console', OTEL_LOG_LEVEL: 'error', OTEL_BSP_SCHEDULE_DELAY: '0' }
    delete env.OTEL_SERVICE_NAME
    delete env.OTEL_RESOURCE_ATTRIBUTES
    delete env.NODE_OPTIONS
    delete env.NEAT_OTEL_INSTRUMENTATIONS
    // What Nx's task runner sets for the task, and the forked app inherits.
    env.NX_TASK_TARGET_PROJECT = 'api'
    env.NX_WORKSPACE_ROOT = dir
    const res = spawnSync(process.execPath, ['--require', path.join(OTEL_NODE, 'register.cjs'), 'dist/api/main.js'], {
      cwd: dir,
      encoding: 'utf8',
      env,
    })
    const out = `${res.stdout}${res.stderr}`
    // The child's whole output names what went wrong if this fails.
    expect(out, out).toContain("'service.name': '@api/source'")
    expect(out).not.toContain('unknown_service')
    expect(out).not.toContain('skipping instrumentation')
    expect(await read(dir, 'prisma-loaded')).toBe('yes')
  }, 30000)
})

describe('Node start path: a package-based Nx monorepo', () => {
  const OTEL_NODE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../otel-node')

  // The root declares workspaces; apps/api has its own package.json and
  // project.json. Nx 17's node executor runs the app from the root through its
  // own shim, so the name must come from NX_TASK_TARGET_PROJECT, never the root.
  async function monorepo(): Promise<string> {
    return service({
      'package.json': JSON.stringify({ name: 'acme-monorepo', private: true, workspaces: ['apps/*'], devDependencies: { nx: '17.2.6' } }, null, 2),
      'nx.json': '{}\n',
      'apps/api/package.json': JSON.stringify(
        { name: 'api', scripts: { start: 'nx serve api' }, dependencies: { express: '^4.18.0', '@prisma/client': '^5.0.0' } },
        null,
        2,
      ),
      'apps/api/project.json': JSON.stringify(
        {
          name: 'api',
          targets: {
            build: { executor: '@nx/esbuild:esbuild', options: { main: 'apps/api/src/main.ts', outputPath: 'dist/apps/api' } },
            serve: { executor: '@nx/js:node', options: { buildTarget: 'api:build' } },
          },
        },
        null,
        2,
      ),
      'apps/api/src/main.ts': 'export {}\n',
    })
  }

  it('maps the Nx project to the extracted service in the root .neat/services.json, and the app reports it', async () => {
    const dir = await monorepo()
    const services = await discoverServices(dir)
    const api = services.find((s) => s.node.name === 'api')!
    expect(api).toBeDefined()
    const serviceNames = Object.fromEntries(services.map((s) => [s.dir, s.node.name]))
    // An entry another installer (Python) owns is kept as it is.
    await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
    await fs.writeFile(path.join(dir, '.neat/services.json'), JSON.stringify({ 'services/worker': { name: 'worker' } }))
    const plan = await javascriptInstaller.plan(api.dir, { project: 'acme', serviceName: 'api', serviceNames, repoRoot: dir })
    expect(plan.startPath?.edits.map((e) => [path.relative(dir, e.file), e.where])).toEqual([
      [path.join('apps', 'api', 'project.json'), 'targets.serve.options.runtimeArgs'],
      [path.join('.neat', 'services.json'), 'apps/api'],
    ])
    await javascriptInstaller.apply(plan)
    expect(JSON.parse(await read(dir, '.neat/services.json'))).toEqual({
      'apps/api': { name: 'api', instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'], nxProject: 'api' },
      'services/worker': { name: 'worker' },
    })
    // A second run changes nothing.
    const again = await javascriptInstaller.plan(api.dir, { project: 'acme', serviceName: 'api', serviceNames, repoRoot: dir })
    expect(again.startPath?.edits).toEqual([])

    await fs.mkdir(path.join(dir, 'dist/apps/api'), { recursive: true })
    await fs.writeFile(path.join(dir, 'dist/apps/api/package.json'), JSON.stringify({ name: 'api-dist' }))
    await fs.copyFile(path.join(OTEL_NODE, 'test/fixtures/app.cjs'), path.join(dir, 'dist/apps/api/main.js'))
    const env: Record<string, string | undefined> = {
      ...process.env,
      OTEL_TRACES_EXPORTER: 'console',
      OTEL_LOG_LEVEL: 'error',
      OTEL_BSP_SCHEDULE_DELAY: '0',
      NX_TASK_TARGET_PROJECT: 'api',
      NX_WORKSPACE_ROOT: dir,
    }
    for (const k of ['OTEL_SERVICE_NAME', 'OTEL_RESOURCE_ATTRIBUTES', 'NODE_OPTIONS', 'NEAT_OTEL_INSTRUMENTATIONS']) delete env[k]
    const res = spawnSync(process.execPath, ['--require', path.join(OTEL_NODE, 'register.cjs'), 'dist/apps/api/main.js'], {
      cwd: dir,
      encoding: 'utf8',
      env,
    })
    const out = `${res.stdout}${res.stderr}`
    expect(out, out).toContain("'service.name': 'api'")
    expect(out).not.toContain('acme-monorepo')
  }, 30000)

  it('lists the naming as unplaced and keeps NODE_OPTIONS when no discovered service owns the Nx project', async () => {
    const dir = await monorepo()
    const plan = await javascriptInstaller.plan(path.join(dir, 'apps/api'), {
      project: 'acme',
      serviceName: 'api',
      serviceNames: {},
      repoRoot: dir,
    })
    expect(plan.startPath?.unplaced).toEqual([
      expect.objectContaining({ where: 'Nx project api (service name)', reason: expect.stringContaining('no discovered service') }),
    ])
    expect(envNeat(plan)).toContain(`NODE_OPTIONS="${REQ}"`)
    expect(envNeat(plan)).toMatch(/^OTEL_SERVICE_NAME=api$/m)
  })

  it('reports a services.json that is not a JSON object and leaves it as it is', async () => {
    const dir = await monorepo()
    await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
    await fs.writeFile(path.join(dir, '.neat/services.json'), '[]\n')
    const services = await discoverServices(dir)
    const serviceNames = Object.fromEntries(services.map((s) => [s.dir, s.node.name]))
    const plan = await javascriptInstaller.plan(path.join(dir, 'apps/api'), { project: 'acme', serviceName: 'api', serviceNames, repoRoot: dir })
    expect(plan.startPath?.unplaced).toEqual([
      expect.objectContaining({ where: 'service map', reason: expect.stringContaining('not a JSON object') }),
    ])
    expect(mapEdits(plan)).toEqual([])
    await javascriptInstaller.apply(plan)
    expect(await read(dir, '.neat/services.json')).toBe('[]\n')
  })
})

describe('Node start path: a service qualified by its directory', () => {
  it("names the runtime service by its id's name, not its display name", async () => {
    // Two services named web: the JS workspace member keeps `web`, the walked
    // one beside it is qualified by its directory (#2318): id service:web@web,
    // display name "web (web/)", pkg.name `web@web`.
    const { runtimeServiceName } = await import('../src/installers/index.js')
    expect(runtimeServiceName({ pkg: { name: 'web@web' }, node: { name: 'web (web/)' } })).toBe('web@web')
    const dir = await service({
      'package.json': JSON.stringify({ name: 'web', scripts: { start: 'node server.js' } }, null, 2),
      'server.js': "require('http').createServer().listen(3000)\n",
      Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nCOPY . .\nRUN npm ci\nCMD ["node", "server.js"]\n',
    })
    const name = runtimeServiceName({ pkg: { name: 'web@web' }, node: { name: 'web (web/)' } })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop', serviceName: name })
    expect(envNeat(plan)).toMatch(/^OTEL_SERVICE_NAME=web@web$/m)
    expect(edits(plan).find((e) => e.file === 'Dockerfile')?.after).toContain('ENV OTEL_SERVICE_NAME="web@web"')
    expect(mapEdits(plan)[0]?.after).toEqual({ name: 'web@web' })
  })
})

describe('Node start path: the Dockerfile preload resolves from the working directory (#2369)', () => {
  // A per-service Dockerfile built from the workspace root, as a pnpm or npm
  // workspace image usually is: the command runs from WORKDIR /app.
  const ROOT_IMAGE = [
    'FROM node:22-slim',
    'WORKDIR /app',
    'COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./',
    'COPY packages packages',
    'COPY apps/api apps/api',
    'RUN corepack enable && pnpm install --frozen-lockfile --prod --filter "api..."',
    'CMD ["node", "apps/api/main.mjs"]',
    '',
  ].join('\n')
  const api = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ name: 'api', type: 'module', scripts: { start: 'node main.mjs' }, ...extra }, null, 2)

  async function monorepo(files: Record<string, string>): Promise<{ root: string; svc: string }> {
    const root = await service(files)
    return { root, svc: path.join(root, 'apps', 'api') }
  }
  async function dockerAfter(svc: string): Promise<string | undefined> {
    const plan = await javascriptInstaller.plan(svc, { project: 'shop', serviceName: 'api' })
    return (plan.startPath?.edits ?? []).find((e) => e.file === path.join(svc, 'Dockerfile'))?.after
  }
  async function dockerUnplaced(svc: string): Promise<string | undefined> {
    const plan = await javascriptInstaller.plan(svc, { project: 'shop', serviceName: 'api' })
    return plan.startPath?.unplaced.find((u) => u.file === path.join(svc, 'Dockerfile'))?.reason
  }

  it('names the file under the service in a pnpm workspace with the default isolated layout', async () => {
    const { svc } = await monorepo({
      'package.json': JSON.stringify({ name: 'mono', private: true, packageManager: 'pnpm@10.28.0' }),
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
      'apps/api/package.json': api(),
      'apps/api/main.mjs': 'console.log(1)\n',
      'apps/api/Dockerfile': ROOT_IMAGE,
    })
    expect(await dockerAfter(svc)).toBe(
      'ENV OTEL_SERVICE_NAME="api"\nCMD ["node", "--import", "./apps/api/node_modules/@neat.is/otel-node/register.mjs", "apps/api/main.mjs"]',
    )
  })

  it('names register.cjs for a --require preload', async () => {
    const { svc } = await monorepo({
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'apps/api/package.json': JSON.stringify({ name: 'api', scripts: { start: 'node server.js' } }),
      'apps/api/server.js': 'console.log(1)\n',
      'apps/api/Dockerfile': 'FROM node:22-slim\nWORKDIR /srv\nCOPY . .\nRUN pnpm install --frozen-lockfile\nCMD node apps/api/server.js\n',
    })
    expect(await dockerAfter(svc)).toContain('CMD node --require ./apps/api/node_modules/@neat.is/otel-node/register.cjs apps/api/server.js')
  })

  it('keeps the bare specifier where pnpm hoists (node-linker=hoisted, in .npmrc or pnpm-workspace.yaml)', async () => {
    for (const files of [{ '.npmrc': 'node-linker=hoisted\n' }, { 'pnpm-workspace.yaml': 'nodeLinker: hoisted\npackages:\n  - apps/*\n' }]) {
      const { svc } = await monorepo({
        'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
        'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
        ...files,
        'apps/api/package.json': api(),
        'apps/api/main.mjs': 'console.log(1)\n',
        'apps/api/Dockerfile': ROOT_IMAGE,
      })
      expect(await dockerAfter(svc)).toContain(`"--import", "@neat.is/otel-node/register", "apps/api/main.mjs"`)
    }
  })

  it('keeps the bare specifier in an npm workspace, which hoists to the root', async () => {
    const { svc } = await monorepo({
      'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }),
      'package-lock.json': '{"lockfileVersion":3}\n',
      'apps/api/package.json': api(),
      'apps/api/main.mjs': 'console.log(1)\n',
      'apps/api/Dockerfile': 'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nRUN npm ci --omit=dev\nCMD ["node", "apps/api/main.mjs"]\n',
    })
    expect(await dockerAfter(svc)).toContain(`"--import", "@neat.is/otel-node/register", "apps/api/main.mjs"`)
  })

  it('keeps the bare specifier when the image runs from inside the service directory', async () => {
    const { svc } = await monorepo({
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'apps/api/package.json': api(),
      'apps/api/main.mjs': 'console.log(1)\n',
      'apps/api/Dockerfile':
        'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nRUN pnpm install --frozen-lockfile\nWORKDIR apps/api\nCMD ["node", "main.mjs"]\n',
    })
    expect(await dockerAfter(svc)).toContain(`"--import", "@neat.is/otel-node/register", "main.mjs"`)
  })

  it('rewrites a bare preload an earlier plan wrote, where it does not resolve', async () => {
    const { svc } = await monorepo({
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'apps/api/package.json': api(),
      'apps/api/main.mjs': 'console.log(1)\n',
      'apps/api/Dockerfile': ROOT_IMAGE.replace(
        'CMD ["node", "apps/api/main.mjs"]',
        'ENV OTEL_SERVICE_NAME="api"\nCMD ["node", "--import", "@neat.is/otel-node/register", "apps/api/main.mjs"]',
      ),
    })
    expect(await dockerAfter(svc)).toBe('CMD ["node", "--import", "./apps/api/node_modules/@neat.is/otel-node/register.mjs", "apps/api/main.mjs"]')
    // Once rewritten, the start is carried and a second plan changes nothing.
    const fixed = (await read(svc, 'Dockerfile')).replace(
      '"--import", "@neat.is/otel-node/register"',
      '"--import", "./apps/api/node_modules/@neat.is/otel-node/register.mjs"',
    )
    await fs.writeFile(path.join(svc, 'Dockerfile'), fixed)
    expect(await dockerAfter(svc)).toBeUndefined()
  })

  it("leaves a Yarn Plug'n'Play image unplaced, and hoists for Yarn classic", async () => {
    const { svc } = await monorepo({
      'yarn.lock': '__metadata:\n  version: 8\n',
      '.yarnrc.yml': 'enableTelemetry: false\n',
      'package.json': JSON.stringify({ name: 'mono', private: true, packageManager: 'yarn@4.5.0', workspaces: ['apps/*'] }),
      'apps/api/package.json': api(),
      'apps/api/main.mjs': 'console.log(1)\n',
      'apps/api/Dockerfile': 'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nRUN yarn install --immutable\nCMD ["node", "apps/api/main.mjs"]\n',
    })
    expect(await dockerUnplaced(svc)).toMatch(/Plug'n'Play/)
    const classic = await monorepo({
      'yarn.lock': '# yarn lockfile v1\n',
      'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }),
      'apps/api/package.json': api(),
      'apps/api/main.mjs': 'console.log(1)\n',
      'apps/api/Dockerfile': 'FROM node:22-slim\nWORKDIR /app\nCOPY . .\nRUN yarn install --frozen-lockfile\nCMD ["node", "apps/api/main.mjs"]\n',
    })
    expect(await dockerAfter(classic.svc)).toContain(`"--import", "@neat.is/otel-node/register", "apps/api/main.mjs"`)
  })

  it('leaves an image with no WORKDIR on a base other than node unplaced, and runs a node base from /', async () => {
    const unknown = await service({
      'package.json': JSON.stringify({ name: 'api', main: 'server.js' }),
      'server.js': 'console.log(1)\n',
      Dockerfile: 'FROM registry.example.com/base/node-runtime:22\nCOPY . .\nRUN npm ci\nCMD ["node", "server.js"]\n',
    })
    const plan = await javascriptInstaller.plan(unknown, { project: 'shop', serviceName: 'api' })
    expect(plan.startPath?.unplaced.find((u) => u.file === path.join(unknown, 'Dockerfile'))?.reason).toMatch(/sets no WORKDIR/)
    const official = await service({
      'package.json': JSON.stringify({ name: 'api', main: 'server.js' }),
      'server.js': 'console.log(1)\n',
      Dockerfile: 'FROM node:22\nCOPY . .\nRUN npm ci\nCMD ["node", "server.js"]\n',
    })
    const plan2 = await javascriptInstaller.plan(official, { project: 'shop', serviceName: 'api' })
    expect(edits(plan2).find((e) => e.file === 'Dockerfile')?.after).toContain(`"node", "--require", "@neat.is/otel-node/register", "server.js"`)
  })

  it("skips node options' values when finding the script (--env-file .env, --loader x, -C x)", async () => {
    for (const opts of [['--env-file', '.env'], ['--loader', 'tsx'], ['-C', 'production'], ['--title', 'api']]) {
      const { svc } = await monorepo({
        'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
        'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
        'apps/api/package.json': api(),
        'apps/api/main.mjs': 'console.log(1)\n',
        'apps/api/Dockerfile': ROOT_IMAGE.replace('CMD ["node", "apps/api/main.mjs"]', `CMD ["node", ${opts.map((o) => JSON.stringify(o)).join(', ')}, "apps/api/main.mjs"]`),
      })
      expect(await dockerAfter(svc)).toContain('"./apps/api/node_modules/@neat.is/otel-node/register.mjs"')
    }
  })

  it('leaves a node command whose script it cannot tell unplaced', async () => {
    for (const cmd of ['CMD ["node", "-e", "require(\'./apps/api/main.mjs\')"]', 'CMD ["node", "--some-new-flag", "value", "apps/api/main.mjs"]']) {
      const { svc } = await monorepo({
        'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
        'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
        'apps/api/package.json': api(),
        'apps/api/main.mjs': 'console.log(1)\n',
        'apps/api/Dockerfile': ROOT_IMAGE.replace('CMD ["node", "apps/api/main.mjs"]', cmd),
      })
      expect(await dockerUnplaced(svc)).toMatch(/cannot tell which argument/)
    }
  })

  it('keeps the bare specifier where pnpm dedupes a direct dependency the root also declares', async () => {
    const { svc } = await monorepo({
      'package.json': JSON.stringify({ name: 'mono', private: true, dependencies: { '@neat.is/otel-node': '^0.13.9' } }),
      '.npmrc': 'dedupe-direct-deps=true\n',
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'apps/api/package.json': api(),
      'apps/api/main.mjs': 'console.log(1)\n',
      'apps/api/Dockerfile': ROOT_IMAGE,
    })
    expect(await dockerAfter(svc)).toContain(`"--import", "@neat.is/otel-node/register", "apps/api/main.mjs"`)
  })

  it('leaves a WORKDIR built from a variable unplaced', async () => {
    const dir = await service({
      'package.json': JSON.stringify({ name: 'api', main: 'server.js' }),
      'server.js': 'console.log(1)\n',
      Dockerfile: 'FROM node:22\nARG APP=/app\nWORKDIR $APP\nCOPY . .\nRUN npm ci\nCMD ["node", "server.js"]\n',
    })
    const plan = await javascriptInstaller.plan(dir, { project: 'shop', serviceName: 'api' })
    expect(plan.startPath?.unplaced.find((u) => u.file === path.join(dir, 'Dockerfile'))?.reason).toMatch(/WORKDIR from a variable/)
  })
})
