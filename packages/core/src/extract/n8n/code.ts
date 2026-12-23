import type { N8nStep } from '@neat.is/types'
import { collectJsImports, makeJsParser, makePyParser, parseSource, type RawImport } from '../imports.js'
import { collectSymbolDefsForExt, type SymbolDef } from '../symbols.js'

// The code an n8n step holds (static-extraction.md, "Code nodes", ADR-293 decision 11). A body
// is wrapped as a function, since that is how n8n runs it, and read with the parsers the file
// extractor uses. Pure: the producer turns what this returns into nodes and edges. The body is
// never returned past this module, and never stored.

export interface CodeBody {
  language: 'javascript' | 'python'
  code: string
}

type CodeParameter = 'jsCode' | 'pythonCode' | 'functionCode'

// The step types that hold code, and the parameter each language is read from. Closed. A step
// with no `language` runs JavaScript: the parameter's default, and all the legacy types have.
const CODE_STEPS: Readonly<Record<string, { javascript: CodeParameter; python?: CodeParameter }>> = {
  'n8n-nodes-base.code': { javascript: 'jsCode', python: 'pythonCode' },
  '@n8n/n8n-nodes-langchain.toolCode': { javascript: 'jsCode', python: 'pythonCode' },
  'n8n-nodes-base.function': { javascript: 'functionCode' },
  'n8n-nodes-base.functionItem': { javascript: 'functionCode' },
}

const LANGUAGES: Readonly<Record<string, CodeBody['language']>> = {
  javaScript: 'javascript',
  python: 'python',
  pythonNative: 'python',
}

/** The body a step runs. Null when the step holds no code, or none that can be read as code. */
export function codeBody(step: N8nStep): CodeBody | null {
  const held = Object.hasOwn(CODE_STEPS, step.type) ? CODE_STEPS[step.type]! : null
  if (!held || !step.parameters) return null
  const named = step.parameters.language
  const language = named === undefined ? 'javascript' : Object.hasOwn(LANGUAGES, named) ? LANGUAGES[named]! : null
  const parameter = language ? held[language] : undefined
  const code = parameter ? step.parameters[parameter] : undefined
  // A leading `=` is an expression: the code is whatever it evaluates to at run time.
  if (!language || code === undefined || code.startsWith('=') || code.trim() === '') return null
  return { language, code }
}

const WRAPPER = '__neat_step__'

// The wrapper is exactly one line above the body, so a parsed line less one is the body's line.
function wrap({ language, code }: CodeBody): string {
  if (language === 'javascript') return `async function ${WRAPPER}() {\n${code}\n}`
  // One space in front of every line nests the body, whatever it indents with.
  return `def ${WRAPPER}():\n${code.replace(/^(?=.*\S)/gm, ' ')}\n`
}

// A dotted chain of plain identifiers (`Foo.bar`, `this.#run`). Any other name is source text
// the body chose, such as a method keyed by a string, and could be a literal value.
const IDENTIFIER_CHAIN = /^#?[\p{L}\p{N}_$]+(\.#?[\p{L}\p{N}_$]+)*$/u

let jsParser: ReturnType<typeof makeJsParser> | undefined
let pyParser: ReturnType<typeof makePyParser> | undefined

function parse(body: CodeBody) {
  const parser = body.language === 'javascript' ? (jsParser ??= makeJsParser()) : (pyParser ??= makePyParser())
  return parseSource(parser, wrap(body)).rootNode
}

/** The symbols a body defines, their lines counted within it from 1. */
export function codeSymbols(body: CodeBody): SymbolDef[] {
  const lines = body.code.split('\n').length
  const out: SymbolDef[] = []
  for (const def of collectSymbolDefsForExt(body.language === 'javascript' ? '.js' : '.py', parse(body))) {
    const startLine = def.startLine - 1
    // Line 0 is the wrapper itself.
    if (startLine < 1 || startLine > lines || !IDENTIFIER_CHAIN.test(def.qualname)) continue
    out.push({ ...def, startLine, endLine: Math.min(def.endLine - 1, lines) })
  }
  return out
}

/** The modules a JavaScript body requires or imports, their lines counted within it from 1. */
export function codeImports(body: CodeBody): RawImport[] {
  if (body.language !== 'javascript') return []
  const out: RawImport[] = []
  collectJsImports(parse(body), out)
  return out.map((imp) => ({ ...imp, line: imp.line - 1 }))
}
