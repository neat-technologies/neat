#!/usr/bin/env node
// Checks a built container image before it is pushed (publish-system.md, "Image check"):
//   node scripts/check-image.mjs <image>
// It starts each command the image ships, asks the daemon for the graph with and without its token, and compares every dependency a shipped package declares with the version
// that package would load. A wrong version can start fine and fail later, so starting the commands isn't enough.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const image = process.argv[2]
if (!image) {
  console.error('usage: node scripts/check-image.mjs <image>')
  process.exit(2)
}

const COMMANDS = ['neat', 'neat-mcp', 'neatd']
const problems = []
const ok = (what) => console.log(`  ok      ${what}`)
const bad = (what, detail = '') => {
  problems.push(what)
  console.log(`  FAILED  ${what}${detail ? `\n${detail.trim().split('\n').slice(0, 40).map((l) => `          ${l}`).join('\n')}` : ''}`)
}
const docker = (args, input) => {
  const r = spawnSync('docker', args, { input, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: r.stdout ?? '', err: `${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}` }
}

// Runs in the image. Finds each dependency as Node does, from the package's own folder up, reading package.json
// directly because many packages don't export theirs.
const INSPECT = `
const fs = require('fs'), path = require('path')
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))
const find = (from, name) => {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const f = path.join(dir, 'node_modules', name, 'package.json')
    if (fs.existsSync(f)) return { file: f, version: read(f).version }
    if (dir === path.dirname(dir)) return null
  }
}
const root = '/app/packages', packages = fs.readdirSync(root)
const semver = require(require.resolve('semver', { paths: [path.join(root, 'core')] }))
const wrong = []
let checked = 0
for (const p of packages) {
  const dir = path.join(root, p), pkg = read(path.join(dir, 'package.json'))
  for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    checked++
    const hit = find(dir, name)
    if (!hit) { if (!pkg.optionalDependencies?.[name]) wrong.push(pkg.name + ' needs ' + name + ' ' + range + ': not in the image') }
    else if (!semver.satisfies(hit.version, range)) wrong.push(pkg.name + ' needs ' + name + ' ' + range + ': would load ' + hit.version + ' from ' + path.dirname(hit.file))
  }
}
const commands = fs.readdirSync('/usr/local/bin').filter((f) => f.startsWith('neat')).sort()
console.log(JSON.stringify({ wrong, checked, commands, version: read(path.join(root, 'core', 'package.json')).version }))
`

console.log(`Checking ${image}`)
const seen = docker(['run', '--rm', '-i', '--entrypoint', 'node', image, '-'], INSPECT)
if (seen.code !== 0) {
  bad('read the packages in the image', seen.err)
  process.exit(1)
}
const { wrong, checked, commands, version } = JSON.parse(seen.out)
if (wrong.length > 0) bad(`every package finds the dependency versions it declares (${wrong.length} of ${checked} don't)`, wrong.join('\n'))
else ok(`every package finds the dependency versions it declares (${checked})`)
if (commands.join() === COMMANDS.join()) ok(`the image ships ${commands.join(', ')}`)
else bad(`the image ships ${commands.join(', ')}, and this checks ${COMMANDS.join(', ')}`)

const cli = docker(['run', '--rm', image, 'neat', '--version'])
if (cli.code === 0 && cli.out.includes(version)) ok(`neat --version says ${version}`)
else bad(`neat --version says ${version}`, cli.err || cli.out)

const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'image-check', version: '0' } } }
const mcp = docker(['run', '--rm', '-i', image, 'neat-mcp'], `${JSON.stringify(hello)}\n`)
if (mcp.out.includes('"serverInfo"')) ok('neat-mcp answers initialize')
else bad('neat-mcp answers initialize', mcp.err || mcp.out)

// The image's own default command, neatd start.
const token = randomBytes(16).toString('hex')
const daemon = docker(['run', '-d', '-e', `NEAT_AUTH_TOKEN=${token}`, '-p', '127.0.0.1::8080', image])
const id = daemon.out.trim()
if (daemon.code !== 0) bad('neatd start serves /health', daemon.err)
else {
  let up = false
  const port = docker(['port', id, '8080']).out.trim().split('\n')[0].split(':').pop()
  for (const end = Date.now() + 60_000; !up && Date.now() < end; await sleep(1000)) {
    up = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)
  }
  if (up) {
    ok('neatd start serves /health')
    // ADR-073 section 3: the graph needs the token.
    const graph = (headers) =>
      fetch(`http://127.0.0.1:${port}/graph`, { headers, signal: AbortSignal.timeout(10_000) }).then((r) => String(r.status), (e) => e.message)
    const [without, mistaken, right] = [await graph({}), await graph({ authorization: 'Bearer wrong' }), await graph({ authorization: `Bearer ${token}` })]
    if (without === '401' && mistaken === '401' && right === '200') ok('/graph answers 401 without the token or with a wrong one, and 200 with it')
    else bad(`/graph answers 401 without the token or with a wrong one, and 200 with it (got ${without}, ${mistaken}, ${right})`)
  } else {
    const logs = docker(['logs', id])
    bad('neatd start serves /health', logs.err || logs.out)
  }
  docker(['rm', '-f', id])
}

if (problems.length > 0) {
  console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${problems.length} check(s) failed on ${image}; it must not be pushed.`)
  process.exit(1)
}
console.log('The image starts everything it ships.')
