// A parent node process that inherited NODE_OPTIONS and starts the app as a
// child whose own command also carries a preload. The argv after this file is
// the child's node flags, then the app file. The child inherits the
// environment, NODE_OPTIONS included, and its output; SIGTERM is passed on and
// the child's exit code becomes the parent's.
import { spawn } from 'node:child_process'

const child = spawn(process.execPath, process.argv.slice(2), { stdio: 'inherit' })
process.on('SIGTERM', () => child.kill('SIGTERM'))
child.on('exit', (code) => process.exit(code ?? 1))
