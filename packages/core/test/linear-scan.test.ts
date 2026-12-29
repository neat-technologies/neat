import { describe, expect, it } from 'vitest'
import { closedSpans, firstBlock, lineAt, lineText, replaceSpans, xmlBlocks, xmlText } from '../src/extract/linear-scan.js'
import { goImports, parseGoMod, parseGopkgLock } from '../src/extract/go.js'
import { parsePomXml } from '../src/extract/java.js'
import { grpcMethodsFromProto } from '../src/extract/proto.js'
import { parseFirestoreRules } from '../src/extract/firestore-rules.js'
import { prismaConfigSchema, schemaEnablesTracingPreview } from '../src/extract/databases/prisma-schema.js'
import { dockerfilePins } from '../src/extract/n8n/versions.js'

const bodies = (text: string, open: RegExp, close: string, tail?: RegExp): string[] => [...closedSpans(text, open, close, tail)].map((s) => s.body)

describe('reading a file once', () => {
  it('gives each block up to its first close', () => {
    expect(bodies('a{1} a{2{3} a{4', /a\{/g, '}')).toEqual(['1', '2{3'])
    expect(firstBlock('a{1} a{2}', /a\{/g, '}')).toBe('1')
    expect(firstBlock('a{1', /a\{/g, '}')).toBeUndefined()
  })

  it('goes on past an opening whose close is not followed by the tail', () => {
    expect(bodies('f(1] f(2]) f(f(3])', /f\(/g, ']', /\]\)/y)).toEqual(['2', 'f(3'])
  })

  it('removes and replaces blocks', () => {
    expect(replaceSpans('a/*b*/c/*d', closedSpans('a/*b*/c/*d', /\/\*/g, '*/'))).toBe('ac/*d')
    expect(replaceSpans('x{{a}}y', closedSpans('x{{a}}y', /\{\{/g, '}', /\}\}/y), '_')).toBe('x_y')
  })

  it('reads blocks and texts of an XML file', () => {
    expect([...xmlBlocks('<a x="1">1</a><ab>2</ab><a>3', 'a')].map((s) => s.body)).toEqual(['1'])
    expect(xmlText('<v> 1.2 \n</v>', 'v')).toBe('1.2')
    expect(xmlText('<v> </v><v><b/></v>', 'v')).toBeUndefined()
  })

  it('counts lines the way splitting does, for any text and order', () => {
    for (const text of ['', 'a', '\n', 'a\nb\r\nc\n', '\n\n\nx']) {
      for (let at = text.length; at >= 0; at--) expect(lineAt(text, at)).toBe(text.slice(0, at).split('\n').length)
      for (let line = 0; line < 7; line++) expect(lineText(text, line)).toBe(text.split('\n')[line - 1])
    }
  })
})

describe('the file readers built on it', () => {
  it('reads go.mod, Go imports and Gopkg.lock with blank lines around them', () => {
    const mod = '\n\n  module x/y\n\ngo 1.22\n\n\nrequire (\n\n  a/b v1.0.0 // indirect\n\n)\n\n require c/d v2.0.0\n'
    expect(parseGoMod(mod)).toEqual({ module: 'x/y', goVersion: '1.22', dependencies: { 'a/b': 'v1.0.0', 'c/d': 'v2.0.0' } })
    expect(goImports('package a\n\nimport (\n\n  "fmt"\n  l "x/log"\n)\n\nimport "os"\nimport (\n  "net"\n')).toEqual(['fmt', 'x/log', 'os'])
    expect(parseGopkgLock('\n\n[[projects]]\n\n  name = "a"\n  version = "1"\n\n\n[[projects]]\n  name = "b"\n')).toEqual({ a: '1', b: '*' })
  })

  it('reads a pom.xml, and its own name past the blocks', () => {
    const pom = '<project><parent><artifactId>p</artifactId></parent><dependencies><dependency><groupId>g</groupId><artifactId> d </artifactId></dependency></dependencies><artifactId>me</artifactId></project>'
    expect(parsePomXml(pom)).toEqual({ name: 'me', dependencies: { 'g:d': '' } })
  })

  it('reads the methods of a proto service with their lines', () => {
    expect(grpcMethodsFromProto('service A {\n rpc B (stream C) returns (D);\n\n rpc E (F) returns (G) {}\n rpc H (', 'p').map((m) => [m.rpcMethod, m.line, m.streaming ?? false])).toEqual([
      ['B', 2, true],
      ['E', 4, false],
    ])
  })

  it('reads the field lists of Firestore rules, and skips an allow without an end', () => {
    const rules = "service cloud.firestore {\n match /a/{id} {\n  allow write: if x.hasOnly(['f', 'g']) && !y.hasAny(['z']);\n  allow write\n }\n}"
    expect([...parseFirestoreRules(rules)]).toEqual([['a', ['f', 'g']]])
  })

  it('reads a Prisma config and generator past comments', () => {
    expect(prismaConfigSchema("/* schema: 'x' */ export default { schema: 'a.prisma' } /* open")).toEqual({ path: 'a.prisma' })
    expect(schemaEnablesTracingPreview([{ path: 'a', content: 'generator a {\n}\ngenerator b {\n previewFeatures = ["tracing"]\n}' }])).toBe(true)
  })

  it('takes a package only from an npm install command', () => {
    const pins = dockerfilePins('FROM node\nRUN npm -g install n8n-nodes-a@1.0.0 && echo n8n-nodes-b@1.0.0 && pnpm add n8n-nodes-c@1.0.0\n')
    expect(pins.map((p) => p.name)).toEqual(['n8n-nodes-a'])
  })
})
