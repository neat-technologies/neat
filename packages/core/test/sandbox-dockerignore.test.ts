import { afterEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GateContext } from '../src/gate-providers.js'
import type { Exec } from '../src/sandbox/docker.js'
import { sandboxTestsProvider } from '../src/sandbox/tests-provider.js'
import { keepTests, withoutTestLines } from '../src/sandbox/dockerignore.js'

// The `.dockerignore` lines that name test files, taken out for the tests image (sandbox-qa.md section 3, neat#2542).

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

describe('the lines that name test files', () => {
  it.each([
    'tests', 'test/', '/tests', './tests', '**/tests', 'tests/**', 'tests/*', '**/__tests__/**', 'e2e', 'packages/*/test', 'apps/web/tests',
    '*.test.ts', '**/*.test.*', '**/*.spec.tsx', 'src/**/*.test.js', '**/*_test.py', '**/test_*.py', '*.test.[jt]s', '**/*.cy.ts', '*.e2e-spec.ts', 'src/a.test.js',
    'jest.config.js', '**/vitest.config.*', '.mocharc.json', '.mocharc*', 'conftest.py', 'pytest.ini', '  tests  ', '__mocks__',
  ])('takes out %j', (line) => expect(withoutTestLines(`dist\n${line}\nnode_modules\n`)).toBe('dist\nnode_modules\n'))

  it.each([
    'apps/mobile', 'tests/keys', 'tests/**/*.key', '**/*.pem', '**/id_rsa', 'tests/fixtures/ca.pem', 'test/credentials.json', 'e2e/.npmrc', '**/secrets*', 'config/secrets.test.json', 'config/secrets.test.*', 'prod_test.*', '*.test.pem', '*.test.env', '**/prod_test.key',
    'latest', 'contest', 'test-results', 'testing.md', 'src', '.env.test', 'coverage', 'tsconfig.json', 'vite.config.ts', '*.ts',
    // Comments and `!` lines, and ones only Docker can read.
    '# tests', '#tests', '!tests', '!**/*.test.ts', '! tests', '[tT]ests', 'te?t', 'te\\sts', '../tests', '',
  ])('keeps %j', (line) => {
    const text = `dist\n${line}\nnode_modules\n`
    expect(withoutTestLines(text)).toBe(text)
  })

  it('keeps every other byte: Windows line endings, a byte order mark, blank lines, no last newline', () => {
    expect(withoutTestLines('\uFEFFdist\r\n\r\n# tests\r\ntests\r\n**/*.test.ts\r\n**/*.pem')).toBe('\uFEFFdist\r\n\r\n# tests\r\n**/*.pem')
    expect(withoutTestLines('\uFEFFtests\r\ndist\r\n')).toBe('\uFEFFdist\r\n')
    expect(withoutTestLines('dist\ntests')).toBe('dist\n')
  })

  it('leaves a file that drops everything and lists what to keep', () => {
    for (const all of ['*', '**', '/*', '**/*', './*', '*/', ' * ']) {
      const text = `# keep only these\n${all}\r\n!src\ntests\n`
      expect(withoutTestLines(text)).toBe(text)
    }
    // A comment and a `!` line drop nothing.
    expect(withoutTestLines('# *\n!*\ntests\n')).toBe('# *\n!*\n')
  })
})

describe('the build’s copy', () => {
  const copy = async (): Promise<string> => {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ignore-'))
    dirs.push(d)
    return d
  }
  it('is changed only when there is a line to take out, and never through a link', async () => {
    const d = await copy()
    await keepTests(d)
    expect(await fs.readdir(d)).toEqual([])
    const file = path.join(d, '.dockerignore')
    await fs.writeFile(file, 'tests\ndist\n')
    await keepTests(d)
    expect(await fs.readFile(file, 'utf8')).toBe('dist\n')
    const linked = await copy()
    await fs.writeFile(path.join(linked, 'other'), 'tests\n')
    await fs.symlink('other', path.join(linked, '.dockerignore'))
    await keepTests(linked)
    expect(await fs.readFile(path.join(linked, 'other'), 'utf8')).toBe('tests\n')
    expect((await fs.lstat(path.join(linked, '.dockerignore'))).isSymbolicLink()).toBe(true)
  })
  it('leaves a file that is not text as it is', async () => {
    const d = await copy()
    const bytes = Buffer.from([0x74, 0xff, 0x0a, ...Buffer.from('tests\n')])
    await fs.writeFile(path.join(d, '.dockerignore'), bytes)
    await keepTests(d)
    expect(await fs.readFile(path.join(d, '.dockerignore'))).toEqual(bytes)
  })
  it('is what the tests image is built from, on both sides, and the checkout keeps its own', async () => {
    const side = async (): Promise<string> => {
      const d = await copy()
      await fs.writeFile(path.join(d, 'package.json'), JSON.stringify({ name: 'made-up', scripts: { test: 'node --test' } }))
      await fs.writeFile(path.join(d, '.dockerignore'), '**/*.pem\n**/*.test.js\n')
      return d
    }
    const built: string[] = []
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'build') built.push(await fs.readFile(path.join(args.at(-1)!, '.dockerignore'), 'utf8'))
      return { code: args[0] === 'run' ? 1 : 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 }
    }
    const ctx = { baseDir: await side(), headDir: await side(), changedPaths: [] } as unknown as GateContext
    await sandboxTestsProvider({ exec }).run(ctx)
    expect(built).toEqual(['**/*.pem\n', '**/*.pem\n'])
    for (const d of [ctx.baseDir!, ctx.headDir!]) expect(await fs.readFile(path.join(d, '.dockerignore'), 'utf8')).toBe('**/*.pem\n**/*.test.js\n')
  })
})
