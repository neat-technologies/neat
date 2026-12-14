// Calls NEAT's MCP tools the way an agent does: spawns the installed `neat-mcp` stdio
// server from the project directory (it finds the daemon through neat-out/daemon.json)
// and prints each tool's text answer.
//
//   node mcp.mjs <mcp-package-dir> '<tool>' '<json args>' ['<tool>' '<json args>' ...]
//
// The MCP SDK is resolved from the installed @neat.is/mcp, so nothing extra is installed.
import { createRequire } from 'node:module'
import path from 'node:path'

const [pkgDir, ...rest] = process.argv.slice(2)
const require = createRequire(path.join(pkgDir, 'package.json'))
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')

const env = { ...process.env }
for (const k of ['NEAT_CORE_URL', 'NEAT_API_URL', 'NEAT_PROFILE', 'NEAT_AUTH_TOKEN']) delete env[k]
const transport = new StdioClientTransport({ command: 'neat-mcp', args: [], cwd: process.cwd(), env, stderr: 'ignore' })
const client = new Client({ name: 'neat-go-attach-e2e', version: '0.0.0' })
await client.connect(transport)
let failed = 0
try {
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i]
    const args = JSON.parse(rest[i + 1] ?? '{}')
    const r = await client.callTool({ name, arguments: args })
    const text = (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
    console.log(`>>> ${name} ${JSON.stringify(args)}${r.isError ? ' (isError)' : ''}`)
    console.log(text)
    console.log('<<<')
    if (r.isError) failed++
  }
} finally {
  await client.close().catch(() => {})
}
process.exit(failed ? 1 : 0)
