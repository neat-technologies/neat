import path from 'node:path'
import { infraId } from '@neat.is/types'
import { goImportName, goQualifiedName, goStringValue, makeGoParser, parseGo, walkGo } from './go-ast.js'
import { lineOf, snippet, toPosix, type ExternalEndpoint, type SourceFile } from './shared.js'
import { authorityHost } from '../../identity/host.js'
import type Parser from 'tree-sitter'

// Redis URLs in source — `redis://host[:port]` or `rediss://...`. We only
// catch literal strings; env-driven URLs go through the database parsers
// (.env, ormconfig, etc.) and don't need a CALLS edge.
// The host is read by `authorityHost`, so a password in the URL is never taken for it.
const REDIS_URL_RE = /redis(?:s)?:\/\/([^'"`\s]+)/g

export function redisEndpointsFromFile(
  file: SourceFile,
  serviceDir: string,
): ExternalEndpoint[] {
  const out: ExternalEndpoint[] = []
  const seen = new Set<string>()
  REDIS_URL_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = REDIS_URL_RE.exec(file.content)) !== null) {
    const host = authorityHost(m[1]!)?.host
    if (!host || seen.has(host)) continue
    seen.add(host)
    const line = lineOf(file.content, host)
    out.push({
      infraId: infraId('redis', host),
      name: host,
      kind: 'redis',
      edgeType: 'CALLS',
      // `redis://host` URL literal — the scheme is structural support, but no
      // call expression is verified to wire it through. URL-with-structural-
      // support tier (ADR-066).
      confidenceKind: 'url-with-structural-support',
      evidence: {
        file: path.relative(serviceDir, file.path),
        line,
        snippet: snippet(file.content, line),
      },
    })
  }
  return out
}

// go-redis (#1828). The client is built from an options literal that names the server by
// address, never by URL:
//
//   rdb := redis.NewClient(&redis.Options{Addr: "cache:6379"})
//   rdb := redis.NewClusterClient(&redis.ClusterOptions{Addrs: []string{"r1:6379", "r2:6379"}})
//
// Gated on the go-redis import, under whatever name the file gives it. Only a literal address
// in the constructor's own options literal is read. An address from a variable, a flag or the
// environment is left unclaimed. A `redis://` URL handed to `redis.ParseURL` is already read
// by the URL reader above.

const isGoRedis = (p: string): boolean =>
  /^github\.com\/redis\/go-redis(\/v\d+)?$/.test(p) || /^github\.com\/go-redis\/redis(\/v\d+)?$/.test(p)

const GO_REDIS_CONSTRUCTORS = new Set(['NewClient', 'NewClusterClient', 'NewFailoverClient', 'NewUniversalClient', 'NewRing'])

// The host of a `host:port` address. A bare `:6379` names no host.
function hostOfAddr(addr: string): string | null {
  const host = addr.startsWith('[') ? addr.slice(1, addr.indexOf(']')) : addr.split(':')[0]!
  return host.length > 0 ? host : null
}

export function goRedisEndpointsFromFile(file: SourceFile, serviceDir: string): ExternalEndpoint[] {
  if (path.extname(file.path) !== '.go') return []
  if (!file.content.includes('go-redis')) return []
  const root = parseGo(makeGoParser(), file.content).rootNode
  const redis = goImportName(root, isGoRedis, 'redis')
  if (redis === null) return []

  const out: ExternalEndpoint[] = []
  const seen = new Set<string>()
  const add = (addrNode: Parser.SyntaxNode | null | undefined): void => {
    const addr = goStringValue(addrNode)
    const host = addr === null ? null : hostOfAddr(addr)
    if (host === null || seen.has(host)) return
    seen.add(host)
    const line = addrNode!.startPosition.row + 1
    out.push({
      infraId: infraId('redis', host),
      name: host,
      kind: 'redis',
      edgeType: 'CALLS',
      confidenceKind: 'verified-call-site',
      evidence: {
        file: toPosix(path.relative(serviceDir, file.path)),
        line,
        snippet: snippet(file.content, line),
      },
    })
  }

  walkGo(root, (node) => {
    if (node.type !== 'call_expression') return
    const ctor = goQualifiedName(node.childForFieldName('function'), redis)
    if (!ctor || !GO_REDIS_CONSTRUCTORS.has(ctor)) return
    let options = node.childForFieldName('arguments')?.namedChild(0)
    if (options?.type === 'unary_expression') options = options.childForFieldName('operand')
    if (options?.type !== 'composite_literal') return
    const body = options.childForFieldName('body')
    for (let i = 0; i < (body?.namedChildCount ?? 0); i++) {
      const element = body!.namedChild(i)
      if (element?.type !== 'keyed_element') continue
      const key = element.namedChild(0)?.text
      const value = element.namedChild(1)
      // The value sits in a wrapper node in some grammar versions; unwrap one level.
      const inner = value && goStringValue(value) === null && value.namedChildCount === 1 && value.type !== 'composite_literal' ? value.namedChild(0) : value
      if (key === 'Addr') add(inner)
      else if (key === 'Addrs' && inner?.type === 'composite_literal') {
        const list = inner.childForFieldName('body')
        for (let j = 0; j < (list?.namedChildCount ?? 0); j++) {
          const item = list!.namedChild(j)
          add(item && goStringValue(item) === null && item.namedChildCount === 1 ? item.namedChild(0) : item)
        }
      }
    }
  })
  return out
}
