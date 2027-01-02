import { describe, it, expect, afterEach, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  locatePrismaSchema,
  prismaConfigSchema,
  resolvePrismaSchema,
  schemaEnablesTracingPreview,
  schemaFromPrismaConfig,
} from '../src/extract/databases/prisma-schema.js'
import { prismaParser } from '../src/extract/databases/prisma.js'
import { prismaColumnEndpoints, prismaForeignKeys } from '../src/extract/calls/prisma.js'
import { prismaTracingNeed } from '../src/installers/prisma-tracing.js'
import { javascriptInstaller } from '../src/installers/index.js'

// #2271: a Prisma schema at a non-default location, named by package.json's
// `prisma.schema` (or prisma.config.ts), and the tracing preview flag Prisma
// 4.2.0 up to 6.1.0 needs before it emits spans.

const dirs: string[] = []

async function service(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-prisma-path-'))
  dirs.push(dir)
  // A .git marker keeps the installed-version walk inside the fixture.
  await fs.mkdir(path.join(dir, '.git'))
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), body)
  }
  return dir
}

afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true })
})

const SCHEMA = `generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model User {
  id       Int       @id @default(autoincrement())
  email    String    @unique
  articles Article[]
}

model Article {
  id       Int    @id @default(autoincrement())
  title    String
  authorId Int
  author   User   @relation(fields: [authorId], references: [id])
}
`

function pkgJson(extra: Record<string, unknown>): string {
  return JSON.stringify({ name: 'api', version: '1.0.0', main: 'index.js', ...extra }, null, 2)
}

describe('Prisma schema location', () => {
  it('reads the schema package.json names under prisma.schema', async () => {
    const dir = await service({
      'package.json': pkgJson({ prisma: { schema: 'src/prisma/schema.prisma' } }),
      'src/prisma/schema.prisma': SCHEMA,
      '.env': 'DATABASE_URL=postgresql://u:p@db.internal:5432/app\n',
    })
    const schema = await resolvePrismaSchema(dir)
    expect(schema?.source).toBe('package.json')
    expect(schema?.files.map((f) => path.relative(dir, f.path))).toEqual([path.join('src', 'prisma', 'schema.prisma')])

    const dbs = await prismaParser.parse(dir)
    expect(dbs).toHaveLength(1)
    expect(dbs[0]!.host).toBe('db.internal')
    expect(dbs[0]!.sourceFile).toBe(path.join(dir, 'src', 'prisma', 'schema.prisma'))

    const tables = await prismaColumnEndpoints(dir)
    expect(tables.map((t) => t.name).sort()).toEqual(['Article', 'User'])
    expect(tables.find((t) => t.name === 'Article')!.evidence.file).toBe(path.join('src', 'prisma', 'schema.prisma'))

    const fks = await prismaForeignKeys(dir)
    expect(fks.map((f) => `${f.childTable}->${f.parentTable}`)).toEqual(['Article->User'])
  })

  it('prefers a string-literal schema in prisma.config.ts over package.json', async () => {
    const dir = await service({
      'package.json': pkgJson({ prisma: { schema: 'other/schema.prisma' } }),
      'prisma.config.ts': `import { defineConfig } from 'prisma/config'\n// schema: 'commented/out.prisma'\nexport default defineConfig({\n  schema: 'db/schema.prisma',\n})\n`,
      'db/schema.prisma': SCHEMA,
      'other/schema.prisma': SCHEMA,
    })
    const schema = await resolvePrismaSchema(dir)
    expect(schema?.source).toBe('prisma.config')
    expect(path.relative(dir, schema!.files[0]!.path)).toBe(path.join('db', 'schema.prisma'))
  })

  it('reads only a top-level string-literal schema from prisma.config', () => {
    expect(prismaConfigSchema(`export default defineConfig({ schema: path.join('prisma', 'schema.prisma') })`)).toEqual({ computed: true })
    expect(prismaConfigSchema('export default defineConfig({ schema: `${root}/schema.prisma` })')).toEqual({ computed: true })
    expect(prismaConfigSchema('export default defineConfig({ schema })')).toEqual({ computed: true })
    expect(prismaConfigSchema(`export default { schema: "prisma/" }`)).toEqual({ path: 'prisma/' })
    expect(prismaConfigSchema('export default defineConfig({ schema: `db/schema.prisma` })')).toEqual({ path: 'db/schema.prisma' })
    // A nested `schema` key is not the schema path.
    expect(prismaConfigSchema(`export default defineConfig({ views: { schema: 'v' }, migrations: { path: 'm' } })`)).toEqual({ absent: true })
    expect(prismaConfigSchema(`export default defineConfig({ views: { schema: 'v' }, schema: 'real/schema.prisma' })`)).toEqual({ path: 'real/schema.prisma' })
    // `export default config` resolves through the const it names.
    expect(prismaConfigSchema(`const config = { earlyAccess: true, schema: 'x.prisma' } satisfies PrismaConfig\nexport default config\n`)).toEqual({ path: 'x.prisma' })
    expect(schemaFromPrismaConfig(`export default { schema: "prisma/" }`)).toBe('prisma/')
  })

  it('leaves the schema unresolved when prisma.config computes it, and records why', async () => {
    const dir = await service({
      'package.json': pkgJson({ prisma: { schema: 'other/schema.prisma' } }),
      'prisma.config.ts': `import path from 'node:path'\nexport default defineConfig({ schema: path.join('db', 'schema.prisma') })\n`,
      'db/schema.prisma': SCHEMA,
      'other/schema.prisma': SCHEMA,
      'prisma/schema.prisma': SCHEMA,
    })
    expect(await resolvePrismaSchema(dir)).toBeNull()
    const located = await locatePrismaSchema(dir)
    expect(located && 'unresolved' in located ? located.file : null).toBe(path.join(dir, 'prisma.config.ts'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await prismaParser.parse(dir)).toEqual([])
      expect(await prismaColumnEndpoints(dir)).toEqual([])
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('prisma.config.ts')
    } finally {
      warn.mockRestore()
    }
  })

  it('falls through to package.json when prisma.config sets no schema', async () => {
    const dir = await service({
      'package.json': pkgJson({ prisma: { schema: 'src/prisma/schema.prisma' } }),
      'prisma.config.ts': `export default defineConfig({ views: { schema: 'v' }, migrations: { path: 'm' } })\n`,
      'src/prisma/schema.prisma': SCHEMA,
    })
    const schema = await resolvePrismaSchema(dir)
    expect(schema?.source).toBe('package.json')
  })

  it('resolves nothing when the configured path is missing, even with a default present', async () => {
    const dir = await service({
      'package.json': pkgJson({ prisma: { schema: 'nowhere/schema.prisma' } }),
      'prisma/schema.prisma': SCHEMA,
    })
    expect(await resolvePrismaSchema(dir)).toBeNull()
  })

  it('still reads the default location with no configuration', async () => {
    const dir = await service({ 'package.json': pkgJson({}), 'prisma/schema.prisma': SCHEMA })
    const schema = await resolvePrismaSchema(dir)
    expect(schema?.source).toBe('default')
  })

  it('reads a multi-file schema folder, resolving relations across files', async () => {
    const dir = await service({
      'package.json': pkgJson({ prisma: { schema: './prisma/schema' } }),
      'prisma/schema/main.prisma': `datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n`,
      'prisma/schema/user.prisma': `model User {\n  id    Int    @id\n  posts Post[]\n}\n`,
      'prisma/schema/content/post.prisma': `model Post {\n  id       Int  @id\n  authorId Int\n  author   User @relation(fields: [authorId], references: [id])\n  @@map("posts")\n}\n`,
      'prisma/schema/migrations/0001.prisma': `model Ghost {\n  id Int @id\n}\n`,
    })
    const schema = await resolvePrismaSchema(dir)
    expect(schema?.files).toHaveLength(3)

    const tables = await prismaColumnEndpoints(dir)
    const posts = tables.find((t) => t.name === 'posts')!
    expect(posts.columns).toEqual(['id', 'authorId'])
    expect(posts.evidence.file).toBe(path.join('prisma', 'schema', 'content', 'post.prisma'))
    expect(tables.map((t) => t.name)).not.toContain('Ghost')

    const fks = await prismaForeignKeys(dir)
    expect(fks.map((f) => `${f.childTable}->${f.parentTable}`)).toEqual(['posts->User'])

    const dbs = await prismaParser.parse(dir)
    expect(dbs[0]!.sourceFile).toBe(path.join(dir, 'prisma', 'schema', 'main.prisma'))
  })
})

describe('Prisma tracing preview flag', () => {
  it('detects previewFeatures = ["tracing"] in a generator block', () => {
    const on = SCHEMA.replace('provider = "prisma-client-js"', 'provider = "prisma-client-js"\n  previewFeatures = ["fullTextSearch", "tracing"]')
    expect(schemaEnablesTracingPreview([{ path: 's', content: on }])).toBe(true)
    expect(schemaEnablesTracingPreview([{ path: 's', content: SCHEMA }])).toBe(false)
    const commented = SCHEMA.replace('provider = "prisma-client-js"', 'provider = "prisma-client-js"\n  // previewFeatures = ["tracing"]')
    expect(schemaEnablesTracingPreview([{ path: 's', content: commented }])).toBe(false)
  })

  it('classifies versions by the 4.2.0 preview, the 5.0.0 to 6.1.0 window with nothing that works (#2752), and 6.1.0 GA', () => {
    expect(prismaTracingNeed('4.1.1', undefined)).toBe('unsupported')
    // Below 6.1.0 the flag is suggested only for a release measured to work (#2752).
    expect(prismaTracingNeed('4.2.0', undefined)).toBe('no-working-instrumentation')
    expect(prismaTracingNeed('4.9.0', undefined)).toBe('no-working-instrumentation')
    expect(prismaTracingNeed('4.16.2', undefined)).toBe('needs-flag')
    expect(prismaTracingNeed('5.0.0', undefined)).toBe('no-working-instrumentation')
    expect(prismaTracingNeed('5.22.0', undefined)).toBe('no-working-instrumentation')
    expect(prismaTracingNeed('6.0.1', undefined)).toBe('no-working-instrumentation')
    expect(prismaTracingNeed('6.1.0', undefined)).toBe('ok')
    expect(prismaTracingNeed('7.0.0', undefined)).toBe('ok')
    // Range only: decided when every allowed version agrees.
    expect(prismaTracingNeed(null, '^5.10.0')).toBe('no-working-instrumentation')
    expect(prismaTracingNeed(null, '^4.16.0')).toBe('no-working-instrumentation')
    expect(prismaTracingNeed(null, '4.16.2')).toBe('needs-flag')
    expect(prismaTracingNeed(null, '^6.0.0')).toBe('unknown')
    expect(prismaTracingNeed(null, '~4.1.0')).toBe('unsupported')
    expect(prismaTracingNeed(null, 'workspace:*')).toBe('unknown')
  })

  async function prismaService(installed: string | null, schema: string): Promise<string> {
    const files: Record<string, string> = {
      'package.json': pkgJson({
        dependencies: { '@prisma/client': '^5.0.0', express: '^4.19.0' },
        prisma: { schema: 'src/prisma/schema.prisma' },
      }),
      'index.js': "require('express')().listen(3000)\n",
      'src/prisma/schema.prisma': schema,
    }
    if (installed) {
      files['node_modules/@prisma/client/package.json'] = JSON.stringify({ name: '@prisma/client', version: installed })
    }
    return service(files)
  }

  it('warns on Prisma 4 when the schema lacks the flag, naming the schema and the fix', async () => {
    const dir = await prismaService('4.16.2', SCHEMA)
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    const warning = (plan.warnings ?? []).find((w) => w.includes('Prisma'))
    expect(warning).toBeDefined()
    expect(warning).toContain('4.16.2')
    expect(warning).toContain(path.join(dir, 'src', 'prisma', 'schema.prisma'))
    expect(warning).toContain('previewFeatures = ["tracing"]')
    // The schema is never edited.
    expect(await fs.readFile(path.join(dir, 'src', 'prisma', 'schema.prisma'), 'utf8')).toBe(SCHEMA)
    expect((plan.generatedFiles ?? []).some((f) => f.file.endsWith('.prisma'))).toBe(false)
  })

  it('stays quiet on Prisma 4 when the flag is set', async () => {
    const on = SCHEMA.replace('provider = "prisma-client-js"', 'provider = "prisma-client-js"\n  previewFeatures = ["tracing"]')
    const dir = await prismaService('4.16.2', on)
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect((plan.warnings ?? []).some((w) => w.includes('Prisma'))).toBe(false)
  })

  for (const [version, flag] of [['5.22.0', false], ['5.22.0', true], ['6.0.1', true]] as const) {
    it(`on Prisma ${version}${flag ? ' with the flag' : ''}, adds no instrumentation, never suggests the flag, and says queries won't be seen (#2752)`, async () => {
      const schema = flag ? SCHEMA.replace('provider = "prisma-client-js"', 'provider = "prisma-client-js"\n  previewFeatures = ["tracing"]') : SCHEMA
      const dir = await prismaService(version, schema)
      const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
      const warning = (plan.warnings ?? []).find((w) => w.includes('Prisma'))
      // The app first, then what NEAT can't see, then the upgrade as an option.
      expect(warning).toMatch(new RegExp(`^${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} keeps running as before\\. NEAT can't see its Prisma queries on Prisma ${version.replace(/\./g, '\\.')}`))
      expect(warning).toContain('If you want its queries seen, upgrade @prisma/client to 6.1.0 or later')
      expect(warning).not.toContain('Add previewFeatures')
      expect(plan.dependencyEdits.map((d) => d.name)).not.toContain('@prisma/instrumentation')
      expect(JSON.stringify(plan)).not.toContain('@prisma/instrumentation#PrismaInstrumentation')
    })
  }

  it('stays quiet on Prisma 6.1 and later, where tracing is GA', async () => {
    const dir = await prismaService('6.19.0', SCHEMA)
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect((plan.warnings ?? []).some((w) => w.includes('Prisma'))).toBe(false)
  })

  describe('an app an earlier neat init changed, on a release with nothing that works (#2752)', () => {
    async function changed(opts: { registered: boolean; appLoadsIt: boolean }): Promise<string> {
      const on = SCHEMA.replace('provider = "prisma-client-js"', 'provider = "prisma-client-js"\n  previewFeatures = ["tracing"]')
      const dir = await prismaService('5.22.0', on)
      const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'))
      pkg.dependencies['@prisma/instrumentation'] = '5.22.0'
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
      if (opts.registered) {
        await fs.mkdir(path.join(dir, '.neat'), { recursive: true })
        await fs.writeFile(path.join(dir, '.neat', 'services.json'), JSON.stringify({ '.': { name: 'svc', instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'] } }))
      }
      if (opts.appLoadsIt) {
        await fs.writeFile(path.join(dir, 'tracing.js'), "const { PrismaInstrumentation } = require('@prisma/instrumentation')\nmodule.exports = new PrismaInstrumentation()\n")
      }
      return dir
    }

    it('takes out the package and its registration NEAT added, and says so', async () => {
      const dir = await changed({ registered: true, appLoadsIt: false })
      const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
      expect(plan.dependencyEdits.filter((d) => d.name === '@prisma/instrumentation')).toEqual([
        { file: path.join(dir, 'package.json'), kind: 'remove', name: '@prisma/instrumentation', version: '5.22.0' },
      ])
      expect((plan.warnings ?? []).join('\n')).toContain('NEAT takes out the @prisma/instrumentation an earlier `neat init` added')
      expect(JSON.stringify(plan)).not.toContain('@prisma/instrumentation#PrismaInstrumentation')
    })

    it('never removes a package the app loads itself: it stays, unregistered, and the plan says why', async () => {
      const dir = await changed({ registered: true, appLoadsIt: true })
      const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
      expect(plan.dependencyEdits.some((d) => d.name === '@prisma/instrumentation')).toBe(false)
      expect((plan.warnings ?? []).join('\n')).toContain("loads @prisma/instrumentation itself, so NEAT leaves it as it is and doesn't register it")
      expect(JSON.stringify(plan)).not.toContain('@prisma/instrumentation#PrismaInstrumentation')
    })

    it('drops an instrumentation NEAT no longer registers from the service map entry', async () => {
      const { mergeServiceMapEntry } = await import('../src/installers/javascript.js')
      const before = { name: 'svc', instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'], nxProject: 'api' }
      expect(mergeServiceMapEntry(before, { name: 'svc', instrumentations: [] })).toEqual({ name: 'svc', nxProject: 'api' })
      expect(mergeServiceMapEntry(before, { name: 'svc', instrumentations: ['x#Y'] })).toEqual({ name: 'svc', instrumentations: ['x#Y'], nxProject: 'api' })
    })

    it('applying the service map edit drops the old instrumentation list', async () => {
      const { applyStartPathEdit } = await import('../src/installers/node-start-path.js')
      const raw = JSON.stringify({ '.': { name: 'svc', instrumentations: ['@prisma/instrumentation#PrismaInstrumentation'] }, other: { name: 'x' } }, null, 2) + '\n'
      const next = applyStartPathEdit(raw, {
        kind: 'service-map',
        file: '/repo/.neat/services.json',
        where: '.',
        jsonPath: ['.'],
        before: '{"name":"svc","instrumentations":["@prisma/instrumentation#PrismaInstrumentation"]}',
        after: '{"name":"svc"}',
      } as never)
      expect(JSON.parse(next)).toEqual({ '.': { name: 'svc' }, other: { name: 'x' } })
    })

    it("keeps the package when it can't read every file, even with the app's own import past the limit (#2770 review)", async () => {
      const dir = await changed({ registered: true, appLoadsIt: false })
      await fs.mkdir(path.join(dir, 'a-many'), { recursive: true })
      await Promise.all(Array.from({ length: 5001 }, (_, i) => fs.writeFile(path.join(dir, 'a-many', `f${i}.js`), 'module.exports = 1\n')))
      await fs.mkdir(path.join(dir, 'z-late'), { recursive: true })
      await fs.writeFile(path.join(dir, 'z-late', 'tracing.js'), "module.exports = require('@prisma/instrumentation')\n")
      const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
      expect(plan.dependencyEdits.some((d) => d.name === '@prisma/instrumentation')).toBe(false)
      expect((plan.warnings ?? []).join('\n')).toMatch(/couldn't read every file .* so it left the package as it is|loads @prisma\/instrumentation itself/)
    }, 60000)

    it('counts a package script that requires it as the app loading it', async () => {
      const dir = await changed({ registered: true, appLoadsIt: false })
      const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'))
      pkg.scripts = { start: 'node --require @prisma/instrumentation/register index.js' }
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
      const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
      expect(plan.dependencyEdits.some((d) => d.name === '@prisma/instrumentation' && d.kind === 'remove')).toBe(false)
    })

    it('leaves a package NEAT never registered alone', async () => {
      const dir = await changed({ registered: false, appLoadsIt: false })
      const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
      expect(plan.dependencyEdits.some((d) => d.name === '@prisma/instrumentation')).toBe(false)
    })
  })

  it('says the flag could not be checked when prisma.config computes the schema', async () => {
    const dir = await prismaService('4.16.2', SCHEMA)
    await fs.writeFile(path.join(dir, 'prisma.config.ts'), `export default defineConfig({ schema: path.join('src', 'prisma') })\n`)
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    const warning = (plan.warnings ?? []).find((w) => w.includes('Prisma'))
    expect(warning).toContain('could not check')
    expect(warning).toContain('prisma.config.ts')
  })

  it('reads the version from package-lock.json when nothing is installed', async () => {
    const dir = await prismaService(null, SCHEMA)
    await fs.writeFile(
      path.join(dir, 'package-lock.json'),
      JSON.stringify({ packages: { 'node_modules/@prisma/client': { version: '6.0.1' } } }),
    )
    const plan = await javascriptInstaller.plan(dir, { project: 'shop' })
    expect((plan.warnings ?? []).find((w) => w.includes('Prisma'))).toContain('6.0.1')
  })
})
