import { promises as fs } from 'node:fs'
import path from 'node:path'
import { DRIVER_IMAGE } from './app.js'
import { SANDBOX_LABEL, UNPRIVILEGED_USER, type Exec } from './docker.js'
import { STUB_LIMITS } from './stub-container.js'

// neat-sink (recon-oracles.md section 2, neat#1982 D1b): a container on the run's internal
// network, under the alias `neat-sink`, that answers `POST /v1/traces` and appends each
// OTLP/JSON body as one line of a span file. Past its cap it stops storing and writes its
// truncation flag to a second file, out of band: nothing a body carries can set or clear it.
// Each side's boot gets its own sink, so spans never cross between sides or attempts. It runs
// in the pinned driver image (`node -e`), so it needs no image build and no new dependency.

export const SINK_ALIAS = 'neat-sink'
export const SINK_PORT = 4318
/** What the sink stores before it truncates (recon-oracles.md section 2). */
export const SINK_CAP_BYTES = 64 * 1024 * 1024
const SINK_DIR = '/tmp/neat-sink'

/**
 * The sink, as a script: `node -e SINK_SCRIPT <dir> <capBytes> [port]`. Port 0 binds a free port.
 * Once it listens it prints `neat-sink listening on <port>` on stdout. Writes `<dir>/spans.ndjson`,
 * and `<dir>/truncated`: `0` from the start, `1` once over the cap, so a flag that can't be read
 * is never read as "not truncated". A body that isn't JSON is answered and dropped. One body over
 * 16 MB isn't held (its parse would need several times that against the 256 MB budget): it's
 * dropped and the flag set, so the run is truncated, never silently short.
 */
export const SINK_SCRIPT = `
const http = require('http'), fs = require('fs'), path = require('path')
const [dir, capArg, portArg] = process.argv.slice(1)
const cap = Number(capArg)
const bodyCap = Math.min(cap, 16 * 1024 * 1024)
fs.mkdirSync(dir, { recursive: true })
const spans = path.join(dir, 'spans.ndjson'), flag = path.join(dir, 'truncated')
fs.writeFileSync(spans, ''); fs.writeFileSync(flag, '0')
let stored = 0, truncated = false
http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url.split('?')[0] !== '/v1/traces') { res.statusCode = 404; return res.end() }
  const chunks = []; let size = 0
  req.on('data', (c) => { size += c.length; if (size <= bodyCap) chunks.push(c) })
  req.on('end', () => {
    let line = null
    try { if (size <= bodyCap) line = JSON.stringify(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch {}
    if (line !== null) {
      const bytes = Buffer.byteLength(line) + 1
      if (truncated || stored + bytes > cap) {
        if (!truncated) { truncated = true; fs.writeFileSync(flag, '1') }
      } else { fs.appendFileSync(spans, line + '\\n'); stored += bytes }
    } else if (size > bodyCap && !truncated) { truncated = true; fs.writeFileSync(flag, '1') }
    res.setHeader('content-type', 'application/json'); res.end('{}')
  })
}).listen(Number(portArg || ${SINK_PORT}), function () { process.stdout.write('neat-sink listening on ' + this.address().port + '\\n') })
`

/** The `docker run` arguments for one side's sink. */
export function sinkRunArgs(opts: { name: string; network: string; id: string; capBytes?: number }): string[] {
  return [
    'run', '--detach', '--name', opts.name,
    '--label', `${SANDBOX_LABEL}=${opts.id}`,
    '--network', opts.network, '--network-alias', SINK_ALIAS,
    '--memory', `${STUB_LIMITS.memoryMb}m`, '--cpus', String(STUB_LIMITS.cpus), '--pids-limit', String(STUB_LIMITS.pids),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', UNPRIVILEGED_USER,
    DRIVER_IMAGE, 'node', '-e', SINK_SCRIPT, SINK_DIR, String(opts.capBytes ?? SINK_CAP_BYTES),
  ]
}

/** Start one side's sink. Null when it couldn't be started. */
export async function startSink(exec: Exec, network: string, id: string): Promise<string | null> {
  const name = `neat-sink-${id}`
  const r = await exec('docker', sinkRunArgs({ name, network, id }), { timeoutMs: 120_000 })
  return r.code === 0 ? name : null
}

/**
 * Read a sink's span file and its truncation flag back with `docker cp`, before the container
 * goes. Null when the sink isn't still running, was OOM-killed, or either file couldn't be read.
 */
export async function readSink(exec: Exec, name: string, scratch: string): Promise<{ text: string; truncated: boolean } | null> {
  // A sink that died during the run (killed for memory on a huge body, or crashed) stopped
  // storing without setting its flag, so its files read as complete when they aren't. Only a
  // sink still running, never OOM-killed, is read; anything else is unreadable.
  const state = await exec('docker', ['inspect', '--format', '{{.State.Running}} {{.State.OOMKilled}}', name], { timeoutMs: 30_000 })
  if (state.code !== 0 || state.stdout.trim() !== 'true false') return null
  const dest = await fs.mkdtemp(path.join(scratch, 'sink-'))
  const spans = path.join(dest, 'spans.ndjson')
  const flag = path.join(dest, 'truncated')
  if ((await exec('docker', ['cp', `${name}:${SINK_DIR}/spans.ndjson`, spans], { timeoutMs: 60_000 })).code !== 0) return null
  // The flag is written at start, so a copy that fails is a sink that can't be read, never "not truncated".
  if ((await exec('docker', ['cp', `${name}:${SINK_DIR}/truncated`, flag], { timeoutMs: 30_000 })).code !== 0) return null
  const text = await fs.readFile(spans, 'utf8').catch(() => null)
  const marker = await fs.readFile(flag, 'utf8').catch(() => null)
  if (text === null || marker === null) return null
  return { text, truncated: marker.trim() !== '0' }
}
