import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  checkYamlDepth,
  MAX_PARSE_DEPTH,
  parseAllYamlDocuments,
  parseYaml,
  parseYamlDocument,
  TextLimitError,
} from '../src/safe-parse.js'
import { extractFromDirectory } from '../src/extract.js'
import { makeGraph } from '../src/graph.js'
import { gateFromCheckouts } from '../src/pr-verdict.js'
import { monorepoGlobs } from '../src/sandbox/test-scope.js'
import { parseReconSuite } from '../src/sandbox/recon-suite.js'
import { coverageNote, configureScanGuard, scanCoverage } from '../src/extract/scan-guard.js'

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const DEEP = `a: ${'{a: '.repeat(MAX_PARSE_DEPTH * 5)}`
const DEEP_JSON = `{"openapi":"3.0.0","x":${'['.repeat(MAX_PARSE_DEPTH * 2)}${']'.repeat(MAX_PARSE_DEPTH * 2)}}`

async function tsFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...(await tsFiles(p)))
    else if (e.name.endsWith('.ts')) out.push(p)
  }
  return out
}

describe('the shared YAML reader', () => {
  it('is the only source file that loads the parser package', async () => {
    const offenders: string[] = []
    for (const file of await tsFiles(srcDir)) {
      if (path.basename(file) === 'safe-parse.ts') continue
      const text = await fs.readFile(file, 'utf8')
      if (/(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"]yaml(?:\/[^'"]*)?['"]/.test(text)) offenders.push(path.relative(srcDir, file))
    }
    expect(offenders).toEqual([])
  })

  it('returns what the package returns within the limit', () => {
    expect(parseYaml('a: 1\nb: [2, 3]\n')).toEqual({ a: 1, b: [2, 3] })
    expect(parseAllYamlDocuments('a: 1\n---\nb: 2\n').map((d) => d.toJS() as unknown)).toEqual([{ a: 1 }, { b: 2 }])
    expect(parseYamlDocument('a: 1\n').toJS()).toEqual({ a: 1 })
  })

  const n = MAX_PARSE_DEPTH + 5
  const past: Record<string, string> = {
    'flow maps': `a: ${'{a: '.repeat(n)}`,
    'flow sequences': '['.repeat(n),
    'compact sequences': `a:\n  ${'- '.repeat(n)}x\n`,
    'explicit keys': `${'? '.repeat(n)}x\n`,
    'keys on one line': 'a: '.repeat(n),
    'indented keys': Array.from({ length: n }, (_, i) => `${' '.repeat(i)}k:`).join('\n'),
    'keys the parser nests while recovering': `x y\n${'  b: x y\n'.repeat(n)}`,
    'mixed kinds that are each under the limit': `${'- '.repeat(40)}${'{a: '.repeat(40)}${'['.repeat(40)}`,
    'nesting after stray closing brackets': `${'---\nx: ]\n'.repeat(300)}---\nb: ${'{a: '.repeat(n)}`,
  }
  for (const [what, text] of Object.entries(past)) {
    it(`refuses ${what} nested past the limit, from every reader`, () => {
      expect(() => parseYaml(text)).toThrow(TextLimitError)
      expect(() => parseAllYamlDocuments(text)).toThrow(TextLimitError)
      expect(() => parseYamlDocument(text)).toThrow(TextLimitError)
    })
  }

  const within: Record<string, string> = {
    'a block scalar line indented 220 columns': `run: |\n  x\n  ${' '.repeat(220)}aligned\nb: 1\n`,
    'brackets and markers in a block scalar': `run: |\n${`  ${'[{- ? '.repeat(200)}\n`.repeat(20)}b: 1\n`,
    'brackets in quotes and comments': `a: "${'[{'.repeat(500)}" # ${'- '.repeat(500)}\nb: '${'{'.repeat(500)}'\n`,
    'many closed flow collections with comments': '- {a: [1]} # x\n'.repeat(5000),
    'many syntax errors': 'a: {{ .Values.x }}\n'.repeat(3000),
    'many keys in one map': Array.from({ length: 30_000 }, (_, i) => `k${i}: 1`).join('\n'),
    'a long file': '# comment\n'.repeat(1_000_000),
    'many shallow collections': 'a:\n' + '  - [1, {b: 2}]\n'.repeat(5000),
  }
  for (const [what, text] of Object.entries(within)) {
    it(`reads ${what}`, () => {
      expect(() => checkYamlDepth(text)).not.toThrow()
    })
  }

  // The depth comes from the parser's `stack`, which the package types but does not document. An
  // upgrade has to change the pinned version here and keep every boundary below.
  it('runs on the exact yaml version the boundaries were set on', async () => {
    const read = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8')) as { version: string; dependencies: Record<string, string> }
    const declared = (await read(path.join(srcDir, '..', 'package.json'))).dependencies.yaml
    const installed = (await read(path.join(path.dirname(createRequire(import.meta.url).resolve('yaml')), '..', 'package.json'))).version
    expect({ declared, installed }).toEqual({ declared: '2.8.3', installed: '2.8.3' })
  })

  const deepest = (make: (n: number) => string): number => {
    let n = 1
    for (; n < 1000; n++) {
      try {
        checkYamlDepth(make(n))
      } catch {
        break
      }
    }
    return n - 1
  }
  const boundaries: Array<[string, (n: number) => string, number]> = [
    ['flow maps', (n) => '{a: '.repeat(n) + '1' + '}'.repeat(n), 98],
    ['flow sequences', (n) => '['.repeat(n) + '1' + ']'.repeat(n), 99],
    ['compact sequences', (n) => '- '.repeat(n) + 'x', 98],
    ['indented keys', (n) => Array.from({ length: n }, (_, i) => ' '.repeat(i) + 'k:').join('\n'), 99],
    ['indented sequences', (n) => Array.from({ length: n }, (_, i) => ' '.repeat(i) + '-').join('\n'), 99],
  ]
  for (const [what, make, levels] of boundaries) {
    it(`reads ${levels} levels of ${what} and no more`, () => {
      expect(deepest(make)).toBe(levels)
    })
  }

  it('stops at the limit whatever the length', () => {
    for (const unit of ['- ', '? ', 'a: ', '{a: ', '[']) {
      const text = unit.repeat(1_000_000 / unit.length)
      const started = performance.now()
      expect(() => checkYamlDepth(text)).toThrow(TextLimitError)
      expect(performance.now() - started).toBeLessThan(1000)
    }
  })
})

describe('a file nested past the limit', () => {
  let root: string
  const write = async (dir: string, files: Record<string, string>): Promise<string> => {
    for (const [p, t] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, dir, p)), { recursive: true })
      await fs.writeFile(path.join(root, dir, p), t)
    }
    return path.join(root, dir)
  }
  const app = { 'package.json': '{"name":"app","version":"1.0.0"}', 'index.js': 'module.exports = 1\n' }

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'safe-parse-'))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterAll(async () => {
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  const places: Record<string, Record<string, string>> = {
    'k8s/deploy.yaml': {},
    'docker-compose.yml': {},
    'pnpm-lock.yaml': { 'package.json': '{"name":"app","dependencies":{"x":"1"}}' },
    'db-config.yaml': {},
    'ormconfig.yml': {},
    'openapi.yaml': {},
    'openapi.json': {},
  }
  for (const [file, extra] of Object.entries(places)) {
    it(`${file} is named by the extraction, and the rest is still read`, async () => {
      const text = file.endsWith('.json') ? DEEP_JSON : DEEP
      const dir = await write(`one-${file.replace(/\W/g, '-')}`, { ...app, ...extra, [file]: text })
      const graph = makeGraph()
      const read = await extractFromDirectory(graph, dir, { announce: false })
      expect(read.refusedFiles).toEqual([file])
      expect(read.errorEntries.some((e) => e.refused)).toBe(true)
      expect(graph.hasNode('service:app')).toBe(true)
    })
  }

  it('a spring config, a flag ConfigMap and a file an OpenAPI spec refers to are named too', async () => {
    const dir = await write('langs', {
      'jv/pom.xml': '<project><artifactId>jv</artifactId></project>',
      'jv/src/main/java/A.java': 'class A {}\n',
      'jv/src/main/resources/application.yml': DEEP,
      'flags/f.yaml': `# ConfigMap flags variants\n${DEEP}`,
      'api/openapi.yaml': "openapi: 3.0.0\ninfo: {title: a, version: '1'}\npaths:\n  /a:\n    $ref: './parts.yaml#/a'\n",
      'api/parts.yaml': DEEP,
    })
    const { refusedFiles } = await extractFromDirectory(makeGraph(), dir, { announce: false })
    expect(refusedFiles).toEqual(['api/parts.yaml', 'flags/f.yaml', 'jv/src/main/resources/application.yml'])
  })

  it('on either side turns every passing graph condition into unknown, and names the file', async () => {
    const clean = await write('g/clean', app)
    const deep = await write('g/deep', { ...app, 'k8s/deploy.yaml': DEEP, 'openapi.json': DEEP_JSON })
    const scanDiff = async () => ({ introduced: [], resolved: [], asOf: '2026-01-01', advisories: 'enabled' }) as never
    const run = (baseDir: string, headDir: string) => gateFromCheckouts({ baseDir, headDir, gate: { tests: 'pass' }, providers: [], deps: { scanDiff } })
    expect((await run(clean, clean)).passed).toBe(true)
    for (const [base, head] of [[clean, deep], [deep, clean], [deep, deep]] as const) {
      const v = await run(base, head)
      expect(v.passed).toBe(false)
      for (const name of ['blast-radius', 'no-new-divergence', 'security']) {
        const c = v.conditions.find((x) => x.name === name)!
        expect(c).toMatchObject({ status: 'unknown', reason: 'graph-uncovered' })
        expect(c.detail).toContain('k8s/deploy.yaml, openapi.json')
      }
    }
  })

  it('makes a scan report incomplete coverage', async () => {
    configureScanGuard({})
    await extractFromDirectory(makeGraph(), await write('cov', { ...app, 'k8s/deploy.yaml': DEEP }), { announce: false })
    expect(scanCoverage()?.complete).toBe(false)
    expect(coverageNote(scanCoverage())).toContain('k8s/deploy.yaml')
  })

  it('never reads as "not a workspace" or as an empty suite', async () => {
    const dir = await write('ws', { ...app, 'pnpm-workspace.yaml': DEEP })
    await expect(monorepoGlobs(dir)).rejects.toThrow(TextLimitError)
    expect(parseReconSuite(DEEP)).toMatchObject({ ok: false })
  })
})
