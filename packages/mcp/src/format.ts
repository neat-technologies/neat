import { AsyncLocalStorage } from 'node:async_hooks'
import { notCountedHere } from './not-counted.js'
import { NEAT_PORTS, isLoopbackHost } from '@neat.is/core/project-resolve'

// Standardized three-part response format for every MCP tool (ADR-039,
// issue #143). Output shape:
//
//   {summary — NL paragraph: what was found, why it matters}
//
//   {block — typed payload, formatted}
//
//   confidence: 0.94 · provenance: OBSERVED
//
// Empty result → footer reads "confidence: n/a · provenance: n/a". Every tool
// in packages/mcp/src/tools.ts routes through this helper so consumers get a
// consistent shape — agents can pattern-match on the footer to know how much
// to trust the answer.

export interface ToolResponse {
  [x: string]: unknown
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

export interface FormatToolResponseInput {
  // NL paragraph. One or two sentences. What was found and why it matters.
  summary: string
  // Structured block. The formatted typed payload — usually a bullet list,
  // sometimes a multi-section breakdown. May be empty when the summary
  // already conveys everything.
  block?: string
  // Per-result confidence in [0, 1]. Undefined → footer reads "n/a".
  confidence?: number
  // Per-result provenance. Single value, or an array if the result spans
  // mixed provenances (e.g. a path of OBSERVED + EXTRACTED edges). Undefined
  // → footer reads "n/a".
  provenance?: string | string[]
  // Set on transport / 5xx errors. Routes through ToolResponse.isError so
  // MCP clients can surface a non-"normal" return.
  isError?: boolean
}

// §6 of the project-identity contract (docs/contracts/project-identity.md) —
// the binding line ("project=<name> (<id>) · binding=<local|hosted@org|pinned>
// · daemon=<endpoint|pid:port>") that says which project and daemon answered.
// It is one value for the server's lifetime, resolved once at startup
// (packages/mcp/src/index.ts, WO-0.4 step 2) and set here, so every tool result
// AND every tool error carries it without threading it through all the tool
// call sites. `formatErrorResponse` / `formatEmptyResponse` route through
// `formatToolResponse`, so the error path inherits it for free. Unset keeps the
// output exactly as before.
let sessionBindingLine: string | undefined

// A host that serves many projects from one process (mcp-tools.md, "Hosting the
// surface in another process") runs each server's tool calls inside its own
// scope, so a result stamps the line of the server that produced it. The
// process-wide line above is the fallback outside any scope: the entry point's
// one server.
const bindingScope = new AsyncLocalStorage<{ line: string | undefined }>()

/** Run `fn` with `line` as the binding line every result inside it carries. */
export function runWithBindingLine<T>(line: string | undefined, fn: () => T): T {
  return bindingScope.run({ line }, fn)
}

function currentBindingLine(): string | undefined {
  const scoped = bindingScope.getStore()
  return scoped ? scoped.line : sessionBindingLine
}

// mcp-tools.md, "A local daemon off the default ports says so" (#1975): a local
// daemon that moved off 8080/4318 because they were taken still answers, but an
// agent reading the footer would expect the defaults. Say it moved; leave every
// other line alone.
export function withMovedPortNote(line: string, endpoint: string | undefined): string {
  if (!endpoint || !/\bbinding=local\b/.test(line)) return line
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return line
  }
  const [rest, otlp] = NEAT_PORTS
  if (!isLoopbackHost(url.hostname) || url.port === '' || Number(url.port) === rest) return line
  return `${line} · daemon moved off ${rest}/${otlp} (port ${url.port})`
}

export function setBindingLine(line: string | undefined): void {
  sessionBindingLine = line
}

function formatFooter(
  confidence: number | undefined,
  provenance: string | string[] | undefined,
): string {
  const c = confidence === undefined ? 'n/a' : confidence.toFixed(2)
  const p =
    provenance === undefined
      ? 'n/a'
      : Array.isArray(provenance)
        ? [...new Set(provenance)].join(', ')
        : provenance
  return `confidence: ${c} · provenance: ${p}`
}

export function formatToolResponse(input: FormatToolResponseInput): ToolResponse {
  const sections: string[] = [input.summary.trim()]
  if (input.block && input.block.trim().length > 0) {
    sections.push(input.block.trimEnd())
  }
  // What core couldn't count in the reads behind this answer (not-counted.ts).
  sections.push(...notCountedHere())
  // The binding line rides directly under the footer (single newline, not a
  // blank-separated section) so the two read as one trailer block: per-result
  // trust on top, per-session "who answered" beneath it.
  const footer = formatFooter(input.confidence, input.provenance)
  const bindingLine = currentBindingLine()
  sections.push(bindingLine ? `${footer}\n${bindingLine}` : footer)
  const text = sections.join('\n\n')
  return {
    content: [{ type: 'text', text }],
    ...(input.isError ? { isError: true } : {}),
  }
}

// Convenience for the "node not found / empty graph" path. Keeps the
// three-part shape (summary still landed) but sets the footer to n/a / n/a
// since there's nothing to confidence-tag or provenance-tag.
export function formatEmptyResponse(summary: string): ToolResponse {
  return formatToolResponse({ summary })
}

// Convenience for transport / 5xx errors at the MCP boundary. isError set
// so MCP clients route the response into their error path.
export function formatErrorResponse(message: string): ToolResponse {
  return formatToolResponse({ summary: message, isError: true })
}
