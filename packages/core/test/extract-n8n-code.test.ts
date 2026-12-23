import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  EdgeType,
  N8nStepSchema,
  dependencyId,
  extractedEdgeId,
  fileId,
  isDependencyNodeId,
  serviceId,
  symbolId,
  workflowId,
  type GraphEdge,
  type N8nStep,
  type SymbolNode,
} from '@neat.is/types'
import { getGraph, resetGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { addDependencyImports } from '../src/extract/dependencies/imports-to-deps.js'
import { discoverServices } from '../src/extract/services.js'
import { retireEdgesByFile } from '../src/extract/retire.js'
import { codeBody, codeImports, codeSymbols } from '../src/extract/n8n/code.js'
import { isImportedDependency } from '../src/security/reachability.js'
import { getBlastRadius } from '../src/traverse.js'
import { classifyChange, runExtractPhases } from '../src/watch.js'

// The code n8n steps hold (static-extraction.md, "Code nodes", ADR-293 decision 11).

const CODE = 'n8n-nodes-base.code'
const TOOL = '@n8n/n8n-nodes-langchain.toolCode'
const step = (type: string, parameters: Record<string, unknown>): N8nStep =>
  N8nStepSchema.parse({ name: 'S', type, typeVersion: 2, parameters })
const js = (code: string) => ({ language: 'javascript' as const, code })
const py = (code: string) => ({ language: 'python' as const, code })
const names = (body: Parameters<typeof codeSymbols>[0]) => codeSymbols(body).map((d) => [d.kind, d.qualname, d.startLine, d.endLine])

describe('codeBody', () => {
  it('reads the body the language selects, and never the one left behind in the other parameter', () => {
    const both = { jsCode: 'return 1', pythonCode: 'return 2' }
    expect(codeBody(step(CODE, both))).toEqual(js('return 1'))
    expect(codeBody(step(CODE, { ...both, language: 'javaScript' }))).toEqual(js('return 1'))
    expect(codeBody(step(CODE, { ...both, language: 'python' }))).toEqual(py('return 2'))
    expect(codeBody(step(CODE, { ...both, language: 'pythonNative' }))).toEqual(py('return 2'))
    expect(codeBody(step(TOOL, { ...both, language: 'python' }))).toEqual(py('return 2'))
    expect(codeBody(step(CODE, { pythonCode: 'return 2' }))).toBeNull()
  })

  it('reads the legacy function types from functionCode, as JavaScript', () => {
    for (const type of ['n8n-nodes-base.function', 'n8n-nodes-base.functionItem']) {
      expect(codeBody(step(type, { functionCode: 'return items' }))).toEqual(js('return items'))
      expect(codeBody(step(type, { functionCode: 'return items', language: 'python' }))).toBeNull()
      expect(codeBody(step(type, { jsCode: 'return items' }))).toBeNull()
    }
  })

  it('gives nothing for an expression, an unknown language, an empty body or another type', () => {
    expect(codeBody(step(CODE, { jsCode: '={{ $json.code }}' }))).toBeNull()
    for (const language of ['ruby', 'constructor', '={{ $json.l }}']) expect(codeBody(step(CODE, { jsCode: 'x', language }))).toBeNull()
    expect(codeBody(step(CODE, { jsCode: ' \n ' }))).toBeNull()
    expect(codeBody(step(CODE, { jsCode: { nested: true } }))).toBeNull()
    for (const type of ['n8n-nodes-base.respondToWebhook', '@n8n/n8n-nodes-langchain.code', 'constructor', 'toString']) {
      expect(codeBody(step(type, { jsCode: 'function f() {}', functionCode: 'function f() {}' }))).toBeNull()
    }
  })
})

describe('codeSymbols', () => {
  it('names what a JavaScript body defines, with lines counted in the body', () => {
    const body = js(
      ['const rate = (x) => x * 2', 'async function load() {', '  return await rate(1)', '}', 'class Cart {', '  constructor() {}', '  total() { return 1 }', '}', 'return [await load()]'].join('\n'),
    )
    expect(names(body)).toEqual([
      ['function', 'rate', 1, 1],
      ['function', 'load', 2, 4],
      ['class', 'Cart', 5, 8],
      ['constructor', 'Cart.constructor', 6, 6],
      ['method', 'Cart.total', 7, 7],
    ])
  })

  it('names what a Python body defines, whatever it indents with', () => {
    expect(names(py(['import json', '', 'def score(x):', '    return x', '', 'class Lead:', '    def __init__(self):', '        pass', 'return [score(1)]'].join('\n')))).toEqual([
      ['function', 'score', 3, 4],
      ['class', 'Lead', 6, 8],
      ['constructor', 'Lead.__init__', 7, 8],
    ])
    expect(names(py('\tdef tabbed():\n\t\treturn 1\n\treturn tabbed()'))).toEqual([['function', 'tabbed', 1, 2]])
  })

  it('reads CRLF bodies and one that ends in a comment, and never reports the wrapper', () => {
    expect(names(js('const a = 1\r\nfunction f() {\r\n  return a\r\n}\r\n// done'))).toEqual([['function', 'f', 2, 4]])
    expect(names(js('return $input.all()'))).toEqual([])
    expect(names(py('return _items'))).toEqual([])
  })

  it('keeps its lines inside the body when the code does not parse', () => {
    for (const code of ['function f() {\n  return 1', '}\nfunction f() {\n  return 1\n}', 'function f( {{{']) {
      const lines = code.split('\n').length
      for (const d of codeSymbols(js(code))) {
        expect(d.startLine).toBeGreaterThanOrEqual(1)
        expect(d.endLine).toBeLessThanOrEqual(lines)
      }
    }
  })

  it('leaves out a definition named by a string or a computed key, which is a literal from the code', () => {
    const body = js("class A {\n  'sk_live_SECRET'() {}\n  ['Bearer SECRET']() {}\n  #hidden() {}\n  ok() {}\n}")
    expect(codeSymbols(body).map((d) => d.qualname)).toEqual(['A', 'A.#hidden', 'A.ok'])
  })
})

describe('codeImports', () => {
  it('lists what a JavaScript body requires or imports, and nothing for Python', () => {
    const body = js("const _ = require('lodash')\nimport x from 'xlsx'\nconst d = require(name)")
    expect(codeImports(body).map((i) => [i.specifier, i.line])).toEqual([['lodash', 1], ['xlsx', 2]])
    expect(codeImports(py('import requests'))).toEqual([])
  })
})

describe('code steps in the graph', () => {
  let dir: string
  const REL = 'flows/score.json'
  const SECRET = 'sk_live_51SECRETVALUE'
  const scoreCode = ["const _ = require('lodash')", "const crypto = require('crypto')", `const key = '${SECRET}'`, 'function rate(x) { return x }', 'function rate(x) { return x + 1 }', 'const pick = (x) => _.pick(x, key)', 'return items'].join('\n')

  interface Opts { score?: string; extra?: Record<string, unknown>[]; toolDisabled?: boolean }
  const flow = ({ score = scoreCode, extra = [], toolDisabled = true }: Opts = {}) => ({
    id: 'wfScore00001',
    name: 'Score',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, parameters: {} },
      { name: 'Score #1', type: CODE, typeVersion: 2, parameters: { jsCode: score, pythonCode: 'def leftover(): pass' } },
      { name: 'Py', type: CODE, typeVersion: 2, parameters: { language: 'python', pythonCode: 'import requests\ndef clean(x):\n  return x' } },
      { name: 'Tool', type: TOOL, typeVersion: 1.3, disabled: toolDisabled, parameters: { jsCode: "const x = require('xlsx')\nfunction sheet() {}" } },
      ...extra,
    ],
    connections: { Start: { main: [[{ node: 'Score #1', type: 'main', index: 0 }]] } },
  })
  const lock = (withN8n: boolean) => {
    const deps = { lodash: '^4.17.0', xlsx: '^0.18.0', crypto: '^1.0.1', ...(withN8n ? { n8n: '3.4.4' } : {}) }
    return {
      'package.json': { name: 'shop', dependencies: deps },
      'package-lock.json': {
        name: 'shop',
        lockfileVersion: 3,
        packages: {
          '': { name: 'shop', dependencies: deps },
          'node_modules/lodash': { version: '4.17.21' },
          'node_modules/xlsx': { version: '0.18.5' },
          'node_modules/crypto': { version: '1.0.1' },
          ...(withN8n ? { 'node_modules/n8n': { version: '3.4.4' } } : {}),
        },
      },
    }
  }
  const write = async (files: Record<string, unknown>) => {
    for (const [rel, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
      await fs.writeFile(path.join(dir, rel), JSON.stringify(body, null, 2))
    }
  }
  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-code-'))
    await write({ ...lock(true), [REL]: flow() })
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })
  const sid = (qualname: string, ordinal?: number) => symbolId('shop', REL, qualname, ordinal)
  const contains = (from: string, to: string) => extractedEdgeId(from, to, EdgeType.CONTAINS)
  const inCode = () =>
    getGraph()
      .filterNodes((_id, a) => (a as Partial<SymbolNode>).step !== undefined)
      .sort()
  const depImports = () =>
    getGraph()
      .edges()
      .map((id) => getGraph().getEdgeAttributes(id) as GraphEdge)
      .filter((e) => e.type === EdgeType.IMPORTS && isDependencyNodeId(e.target))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
  const ALL = [sid('Py/clean'), sid('Score %231/pick'), sid('Score %231/rate', 0), sid('Score %231/rate', 1), sid('Tool/sheet')].sort()

  it("puts each symbol under its step, with lines in the step's code and the step's line on the edge", async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    expect(inCode()).toEqual(ALL)
    const owner = sid('Score %231')
    expect(graph.getNodeAttributes(sid('Score %231/pick'))).toEqual({
      id: sid('Score %231/pick'),
      type: 'SymbolNode',
      kind: 'function',
      qualname: 'Score #1/pick',
      span: { startLine: 6, endLine: 6 },
      service: 'shop',
      relPath: REL,
      step: owner,
      discoveredVia: 'static',
      ...((graph.getNodeAttributes(sid('Score %231/pick')) as SymbolNode).declaredBy ? { declaredBy: expect.anything() } : {}),
    })
    const edge = graph.getEdgeAttributes(contains(owner, sid('Score %231/pick'))) as GraphEdge
    const stepLine = (graph.getNodeAttributes(owner) as SymbolNode).span.startLine
    expect(stepLine).toBeGreaterThan(6)
    expect(edge.evidence).toEqual({ file: REL, line: stepLine })
    expect(edge.disabled).toBeUndefined()
    // Under the step, not directly under the file.
    expect(graph.hasEdge(contains(fileId('shop', REL), sid('Score %231/pick')))).toBe(false)
    expect((graph.getEdgeAttributes(contains(sid('Tool'), sid('Tool/sheet'))) as GraphEdge).disabled).toBe(true)
  })

  it('reaches the step, its workflow and its file from a changed code symbol', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const reached = getBlastRadius(graph, sid('Score %231/pick')).affectedNodes.map((n) => n.nodeId)
    for (const id of [sid('Score %231'), workflowId('n8n', 'wfScore00001'), fileId('shop', REL)]) expect(reached).toContain(id)
  })

  it('never stores the code', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const stored = JSON.stringify(graph.export())
    expect(stored).toContain('Score #1/pick')
    for (const text of [SECRET, 'jsCode', 'pythonCode', 'return items', '_.pick', "require('lodash')", 'leftover']) expect(stored).not.toContain(text)
  })

  it('never gives a code symbol an id a step holds, whichever comes first', async () => {
    const graph = getGraph()
    const clash = { name: 'Py/clean', type: 'n8n-nodes-base.noOp', typeVersion: 1, parameters: {} }
    await write({ [REL]: flow({ extra: [clash] }) })
    await extractFromDirectory(graph, dir)
    const node = graph.getNodeAttributes(sid('Py/clean')) as SymbolNode
    expect(node).toMatchObject({ kind: 'workflow-step', stepType: 'n8n-nodes-base.noOp' })
    expect(graph.hasEdge(contains(sid('Py'), sid('Py/clean')))).toBe(false)
  })

  it('drops a symbol the code no longer defines, on a full pass and in watch, and moves the ones that stay', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    await write({ [REL]: flow({ score: '\n\nconst pick = (x) => x\nfunction fresh() {}' }) })
    await extractFromDirectory(graph, dir)
    const edited = [sid('Py/clean'), sid('Score %231/fresh'), sid('Score %231/pick'), sid('Tool/sheet')].sort()
    expect(inCode()).toEqual(edited)
    expect((graph.getNodeAttributes(sid('Score %231/pick')) as SymbolNode).span).toEqual({ startLine: 3, endLine: 3 })

    await write({ [REL]: flow({ score: 'return items' }) })
    retireEdgesByFile(graph, REL)
    await runExtractPhases(graph, dir, classifyChange(REL))
    expect(inCode()).toEqual([sid('Py/clean'), sid('Tool/sheet')].sort())
  })

  it('drops the code symbols of a deleted export', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    await fs.rm(path.join(dir, REL))
    await extractFromDirectory(graph, dir)
    expect(inCode()).toEqual([])
    expect(graph.hasNode(sid('Score %231'))).toBe(false)
  })

  it('changes nothing on a second pass over the same export', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const before = JSON.stringify(graph.export())
    await extractFromDirectory(graph, dir)
    expect(JSON.stringify(graph.export())).toBe(before)
  })

  describe('package imports', () => {
    const lodash = dependencyId('npm', 'lodash', '4.17.21')
    const xlsx = dependencyId('npm', 'xlsx', '0.18.5')

    it("draws an import to the version n8n's own lockfile resolves, at the step's line and with no snippet", async () => {
      const graph = getGraph()
      await extractFromDirectory(graph, dir)
      const line = (graph.getNodeAttributes(sid('Score %231')) as SymbolNode).span.startLine
      // Not crypto, which is a Node built-in though the lockfile has a package of that
      // name, and not xlsx, which only a disabled step requires.
      expect(depImports().map((e) => [e.source, e.target, e.evidence])).toEqual([
        [fileId('shop', REL), lodash, { file: REL, line, specifier: 'lodash', bindings: ['_'] }],
      ])
      expect(isImportedDependency(graph, lodash)).toBe(true)
      expect(isImportedDependency(graph, xlsx)).toBe(false)
    })

    it('draws none when the lockfile does not resolve n8n', async () => {
      await write(lock(false))
      await extractFromDirectory(getGraph(), dir)
      expect(getGraph().hasNode(lodash)).toBe(true)
      expect(depImports()).toEqual([])
      expect(inCode()).toEqual(ALL)
    })

    it('draws none when n8n came from somewhere other than the lockfile that has the package', async () => {
      const graph = getGraph()
      await extractFromDirectory(graph, dir)
      expect(depImports()).toHaveLength(1)
      const n8nEdge = extractedEdgeId(serviceId('shop'), dependencyId('npm', 'n8n', '3.4.4'), EdgeType.DEPENDS_ON)
      graph.mergeEdgeAttributes(n8nEdge, { evidence: { file: 'Dockerfile' } })
      await addDependencyImports(graph, await discoverServices(dir), dir)
      expect(depImports()).toEqual([])
    })

    it('draws an enabled step\'s import, and drops it once the code stops importing', async () => {
      const graph = getGraph()
      await write({ [REL]: flow({ toolDisabled: false }) })
      await extractFromDirectory(graph, dir)
      expect(depImports().map((e) => e.target)).toEqual([lodash, xlsx])
      await write({ [REL]: flow({ toolDisabled: false, score: 'return items' }) })
      await extractFromDirectory(graph, dir)
      expect(depImports().map((e) => e.target)).toEqual([xlsx])
    })

    it('keeps the import when watch re-reads an edited export', async () => {
      const graph = getGraph()
      await extractFromDirectory(graph, dir)
      await write({ [REL]: flow({ score: `${scoreCode}\n// edited` }) })
      retireEdgesByFile(graph, REL)
      expect(depImports()).toEqual([])
      await runExtractPhases(graph, dir, classifyChange(REL))
      expect(depImports().map((e) => e.target)).toEqual([lodash])
    })

    it('draws it on a security pass too, which skips the workflows themselves', async () => {
      const graph = getGraph()
      await extractFromDirectory(graph, dir, { scope: 'security' })
      expect(depImports().map((e) => e.target)).toEqual([lodash])
      expect(inCode()).toEqual([])
    })
  })
})
