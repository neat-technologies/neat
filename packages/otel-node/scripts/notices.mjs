// Writes THIRD-PARTY-NOTICES.txt for the code bundled into dist/lean.cjs (neat#2687): every package esbuild put in it,
// with its name, version, licence and licence text. Reads the metafile tsup wrote for that build, then removes it.
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const metaPath = path.join(root, 'dist', 'metafile-cjs.json')
const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
const dirs = new Set()
for (const input of Object.keys(meta.inputs)) {
  const abs = path.resolve(root, input)
  const i = abs.lastIndexOf('/node_modules/')
  if (i === -1) continue
  const rest = abs.slice(i + '/node_modules/'.length).split('/')
  const name = rest[0].startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0]
  dirs.add(abs.slice(0, i + '/node_modules/'.length) + name)
}
const entries = [...dirs]
  .map((dir) => {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(f))
    const text = file ? readFileSync(path.join(dir, file), 'utf8').trim() : `No licence file shipped; package.json names ${pkg.license ?? 'no licence'}.`
    return { id: `${pkg.name}@${pkg.version}`, license: typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license), text }
  })
  .sort((a, b) => a.id.localeCompare(b.id))
const unique = [...new Map(entries.map((e) => [e.id, e])).values()]
const out = [
  'Third-party code bundled into dist/lean.cjs of @neat.is/otel-node, with each package\'s licence.',
  '',
  ...unique.map((e) => `${'='.repeat(78)}\n${e.id} (${e.license})\n${'='.repeat(78)}\n${e.text}\n`),
].join('\n')
writeFileSync(path.join(root, 'THIRD-PARTY-NOTICES.txt'), out)
if (existsSync(metaPath)) rmSync(metaPath)
console.log(`THIRD-PARTY-NOTICES.txt: ${unique.length} packages`)
