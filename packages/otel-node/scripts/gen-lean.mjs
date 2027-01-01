// Writes src/lean.ts from scripts/lean.tpl.ts and the instrumentation list of the @opentelemetry/auto-instrumentations-node
// this package depends on (neat#2687). Run after upgrading it: node scripts/gen-lean.mjs. test/lean.test.ts fails when
// the bundled list and the package's differ.
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const main = createRequire(path.join(root, 'package.json')).resolve('@opentelemetry/auto-instrumentations-node')
const utils = readFileSync(path.join(path.dirname(main), 'utils.js'), 'utf8')
const requires = new Map([...utils.matchAll(/const (instrumentation_[a-z0-9_]+) = require\("(@opentelemetry\/instrumentation-[a-z0-9.-]+)"\)/g)].map((m) => [m[1], m[2]]))
const pairs = [...utils.matchAll(/'(@opentelemetry\/instrumentation-[a-z0-9.-]+)': (instrumentation_[a-z0-9_]+)\.(\w+)/g)].map((m) => {
  if (requires.get(m[2]) !== m[1]) throw new Error(`unexpected mapping for ${m[1]}`)
  return { pkg: m[1], cls: m[3] }
})
const excluded = [...(/const defaultExcludedInstrumentations = \[(.*?)\];/s.exec(utils)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1])
const out = readFileSync(path.join(root, 'scripts', 'lean.tpl.ts'), 'utf8')
  .replace('/*IMPORTS*/', pairs.map((p) => `import { ${p.cls} } from '${p.pkg}'`).join('\n'))
  .replace('/*ROWS*/', pairs.map((p) => `  '${p.pkg}': ${p.cls},`).join('\n'))
  .replace('/*EXCLUDED*/', `[${excluded.map((e) => `'${e}'`).join(', ')}]`)
writeFileSync(path.join(root, 'src', 'lean.ts'), out)
console.log(`${pairs.length} instrumentations; excluded ${excluded.join(', ')}`)
