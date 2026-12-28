import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBrowsers } from '../src/sandbox/runtime.js'
import { fileReaches, readCommands, testScriptReaches } from '../src/sandbox/playwright-use.js'

// Browsers go into the tests image only when the test script can reach Playwright (sandbox-qa.md
// section 3, neat#2498). A doubt installs them.

let dir: string
const write = async (name: string, body: unknown): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
  await fs.writeFile(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
}
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-pw-use-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const LOCK = { packages: { 'node_modules/playwright-core': { version: '1.58.2' } } }
const repo = async (scripts: Record<string, string>, files: Record<string, unknown> = {}, more: object = {}): Promise<boolean> => {
  await write('package.json', { scripts, devDependencies: { '@playwright/test': '1.58.2' }, ...more })
  await write('package-lock.json', LOCK)
  for (const [name, body] of Object.entries(files)) await write(name, body)
  return (await findBrowsers(dir)) !== null
}

const SPEC = "import { chromium, expect, test as base } from '@playwright/test'\nbase('x', async () => {})\n"

describe('a repo whose test script never opens a browser', () => {
  it('gets none when Playwright belongs to another script', async () => {
    expect(await repo({ test: 'jest', 'test:e2e': 'playwright test -x' }, {
      'playwright.config.ts': "import { devices } from '@playwright/test'",
      'tests/e2e/a.spec.ts': SPEC,
      'tests/e2e/page.ts': "import type { Page } from '@playwright/test'\nimport { expect, type Locator } from '@playwright/test'",
      'tests/e2e/old.js': "const { test, expect } = require('@playwright/test')\n/** @param {import('@playwright/test').Page} page */",
      'src/a.test.ts': "it('adds', () => {})",
    })).toBe(false)
  })

  it.each([
    ['its own scripts', { test: 'npm run lint && npm run unit', lint: 'eslint .', unit: 'cross-env NODE_ENV=test jest --ci' }],
    ['Node’s runner', { test: 'node -e "fs.mkdirSync(\'tmp\', { recursive: true })" && node --test "test/*.test.js"' }],
    ['node --run', { test: 'node --run unit', unit: 'c8 mocha' }],
    ['several at once', { test: 'run-s types unit', types: 'tsc --noEmit', unit: 'vitest run' }],
  ])('follows %s', async (_what, scripts) => {
    expect(await repo(scripts)).toBe(false)
  })
})

describe('a repo whose test script opens one, or may', () => {
  it.each([
    ['Playwright itself', { test: 'playwright test' }],
    ['one of its scripts', { test: 'npm run unit && npm run e2e', unit: 'jest', e2e: 'npx playwright test' }],
    ['a hook', { test: 'jest', posttest: 'npm run e2e', e2e: 'playwright test' }],
    ['a script with a hook', { test: 'yarn unit', unit: 'jest', preunit: 'playwright install' }],
    ['a shell script', { test: './scripts/test.sh' }],
    ['a Node file', { test: 'node scripts/test.js' }],
    ['a task runner', { test: 'turbo run test:unit test:e2e' }],
    ['other packages', { test: 'pnpm --filter web e2e' }],
    ['a script that isn’t there', { test: 'npm run gone' }],
    ['syntax NEAT does not read', { test: 'jest $(cat files)' }],
    ['a background job', { test: 'node server.js & jest' }],
    ['node -e that starts something', { test: "node -e \"require('child_process')\"" }],
  ])('through %s', async (_what, scripts) => {
    expect(await repo(scripts)).toBe(true)
  })

  it.each([
    ['a test that launches one', 'src/a.test.ts', "import { chromium } from 'playwright'"],
    ['a browser from Playwright Test outside its own tests', 'src/a.test.ts', "import { chromium } from '@playwright/test'"],
    ['the whole package', 'src/a.test.js', "const pw = require('@playwright/test')"],
    ['Vitest’s browser mode', 'vitest.config.ts', "export default { test: { browser: { enabled: true, provider: 'playwright' } } }"],
    ['a Jest preset', 'jest.config.js', "module.exports = { preset: 'jest-playwright-preset' }"],
    ['a spawned run', 'src/e2e.test.js', "execSync('npx playwright test')"],
    ['a dynamic import', 'src/a.test.mjs', "const { webkit } = await import('playwright-core')"],
  ])('through %s', async (_what, file, text) => {
    expect(await repo({ test: 'vitest run' }, { [file]: text }, { devDependencies: { '@playwright/test': '1', 'jest-playwright-preset': '1' } })).toBe(true)
  })

  // These run whatever test files they find.
  it.each(['node --test', 'mocha', 'tsx --test', 'node --import tsx --test'])('through a test file that %s finds', async (command) => {
    expect(await repo({ test: command }, { 'test/page.test.js': "const { chromium } = require('playwright')" })).toBe(true)
  })

  it('through Jest’s settings in package.json', async () => {
    expect(await repo({ test: 'jest' }, {}, { devDependencies: { playwright: '1', 'jest-playwright-preset': '1' }, jest: { preset: 'jest-playwright-preset' } })).toBe(true)
  })

  it('through a command that isn’t the test script', async () => {
    expect(await repo({ test: 'jest', e2e: 'playwright test' })).toBe(false)
    expect(await findBrowsers(dir, true)).toMatchObject({ version: '1.58.2' })
  })

  it('when a file is too big to read', async () => {
    expect(await repo({ test: 'jest' }, { 'src/big.js': `//${'x'.repeat(1024 * 1024)}` })).toBe(true)
  })
})

describe('a monorepo', () => {
  const site = (scripts: Record<string, string>) => write('apps/site/package.json', { name: 'site', scripts, devDependencies: { '@playwright/test': '1.58.2' } })
  const root = async (test: string): Promise<void> => {
    await write('package.json', { scripts: { test } })
    await write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n')
    await write('pnpm-lock.yaml', "lockfileVersion: '9.0'\npackages:\n  playwright-core@1.58.2:\n    resolution: {}\n")
  }

  it('gets none when the root only runs each workspace’s own tests, and they are plain', async () => {
    await root('pnpm -r test')
    await site({ test: 'jest', e2e: 'playwright test' })
    expect(await findBrowsers(dir)).toBeNull()
    await site({ test: 'playwright test' })
    expect(await findBrowsers(dir)).toMatchObject({ version: '1.58.2' })
  })

  it('gets one when the root may run more than that', async () => {
    await root('turbo run test e2e')
    await site({ test: 'jest', e2e: 'playwright test' })
    expect(await findBrowsers(dir)).toMatchObject({ version: '1.58.2' })
  })
})

describe('reading a script', () => {
  it('splits commands and keeps quoted words whole', () => {
    expect(readCommands('A=1 jest --t "a && b"; tsc || echo no')).toEqual([['A=1', 'jest', '--t', 'a && b'], ['tsc'], ['echo', 'no']])
    for (const s of ['a | b', 'a > f', '(a)', 'a `b`', 'a "b', 'a\nb', 'a \\ b']) expect(readCommands(s), s).toBeNull()
  })

  it('ends on scripts that call each other, and says yes with no test script', () => {
    expect(testScriptReaches({ scripts: { test: 'npm run a', a: 'npm run test' } })).toBe(false)
    expect(testScriptReaches({})).toBe(true)
  })

  it('does not take the word alone for a use', () => {
    expect(fileReaches("// Playwright runs this\nconst log = 'tmp/playwright-webserver.log'\nrequire('../playwright.config.js')")).toBe(false)
  })
})
