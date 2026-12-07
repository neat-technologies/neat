import path from 'node:path'
import { infraId } from '@neat.is/types'
import { goImportName, goStringValue, makeGoParser, parseGo, walkGo } from './go-ast.js'
import { snippet, toPosix, type ExternalEndpoint, type SourceFile } from './shared.js'

// The official MongoDB Go driver (#1828): a collection named by a literal.
//
//   orders := client.Database("shop").Collection("orders")
//   db.Collection("users").FindOne(ctx, filter)
//
// The collection lands on `infra:mongodb-collection:<name>`, the node a mongodb span's
// collection attribute mints at runtime and the one the mongoose reader targets, so the
// declared and observed sides fuse.
//
// Gated on the driver import, since `Collection` on its own is an ordinary method name.
// Only a literal name is read. A collection named by a variable or a config value is left
// unclaimed.

const isMongoDriver = (p: string): boolean => /^go\.mongodb\.org\/mongo-driver(\/v\d+)?\/mongo$/.test(p)

export function mongoGoEndpointsFromFile(file: SourceFile, serviceDir: string): ExternalEndpoint[] {
  if (path.extname(file.path) !== '.go') return []
  if (!file.content.includes('go.mongodb.org/mongo-driver')) return []
  const root = parseGo(makeGoParser(), file.content).rootNode
  if (goImportName(root, isMongoDriver, 'mongo') === null) return []

  const out: ExternalEndpoint[] = []
  const seen = new Set<string>()
  walkGo(root, (node) => {
    if (node.type !== 'call_expression') return
    const fn = node.childForFieldName('function')
    if (fn?.type !== 'selector_expression' || fn.childForFieldName('field')?.text !== 'Collection') return
    const name = goStringValue(node.childForFieldName('arguments')?.namedChild(0))
    if (!name || seen.has(name)) return
    seen.add(name)
    const line = node.startPosition.row + 1
    out.push({
      infraId: infraId('mongodb-collection', name),
      name,
      kind: 'mongodb-collection',
      edgeType: 'CALLS',
      confidenceKind: 'verified-call-site',
      evidence: {
        file: toPosix(path.relative(serviceDir, file.path)),
        line,
        snippet: snippet(file.content, line),
      },
    })
  })
  return out
}
