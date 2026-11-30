import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { GO_AUTO_LAYERS, GoAttachUnavailableError, ensureGoAuto, type GoAutoDeps } from './go-ebpf.js'

// `neat attach go` (cli-surface.md, ADR-290): run the pinned OpenTelemetry Go automatic
// instrumentation against a Go service's built binary, so its net/http and database/sql
// traffic reaches the daemon with no source edit. The service name and the endpoint come
// from the service's `.env.neat`, written by the bare run's Go installer, so the spans
// land under the extracted service's name and project.

const USAGE = [
  'usage: neat attach go (--exe <path> | --pid <n>) [--service <dir>]',
  '',
  '  Attach OpenTelemetry Go automatic instrumentation (eBPF) to a running Go service,',
  '  with no change to its source. Linux only, and it needs root.',
  '',
  '  --exe <path>     the binary the service runs as; attaches when a process runs it',
  '  --pid <n>        attach to this one running process instead',
  '  --service <dir>  the Go service directory, holding the .env.neat that `neat`',
  '                   wrote (default: the working directory)',
  '',
  '  Exit 0 after the target exits or on interrupt, 1 when the instrumenter fails,',
  '  2 on a usage error, 4 when this host cannot attach (not Linux, or not root).',
  '',
].join('\n')

export interface GoAttachDeps extends GoAutoDeps {
  cwd?: string
  isRoot?: () => boolean
  argv0?: string
  run?: (binary: string, args: string[], env: NodeJS.ProcessEnv) => Promise<number>
  // The instrumenter's path. Defaults to ensureGoAuto (fetch and verify on first use).
  ensure?: () => Promise<string>
  out?: (s: string) => void
  err?: (s: string) => void
}

/** Parse a dotenv file's KEY=VALUE lines. Quotes are stripped; comments and blanks skipped. */
export function parseEnvNeat(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (!m) continue
    let v = m[2]!
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1)
    out[m[1]!] = v
  }
  return out
}

function defaultRun(binary: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { env, stdio: ['ignore', 'inherit', 'inherit'] })
    const forward = (sig: NodeJS.Signals) => () => child.kill(sig)
    const onInt = forward('SIGINT')
    const onTerm = forward('SIGTERM')
    process.on('SIGINT', onInt)
    process.on('SIGTERM', onTerm)
    child.on('error', () => resolve(1))
    child.on('exit', (code, signal) => {
      process.off('SIGINT', onInt)
      process.off('SIGTERM', onTerm)
      // Interrupted by the user: a clean stop, not a failure.
      resolve(signal === 'SIGINT' || signal === 'SIGTERM' ? 0 : (code ?? 1))
    })
  })
}

export async function runGoAttach(argv: string[], deps: GoAttachDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => void process.stdout.write(s))
  const err = deps.err ?? ((s: string) => void process.stderr.write(s))
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE)
    return 0
  }
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const v = argv[i + 1]
    if (!['--exe', '--pid', '--service'].includes(a) || v === undefined || v.startsWith('--') || flags.has(a)) {
      err(USAGE)
      return 2
    }
    flags.set(a, v)
    i++
  }
  const exe = flags.get('--exe')
  const pid = flags.get('--pid')
  if ((exe === undefined) === (pid === undefined) || (pid !== undefined && !/^[1-9]\d*$/.test(pid))) {
    err(USAGE)
    return 2
  }
  const cwd = deps.cwd ?? process.cwd()
  const serviceDir = path.resolve(cwd, flags.get('--service') ?? '.')
  const envFile = path.join(serviceDir, '.env.neat')
  const raw = await fs.readFile(envFile, 'utf8').catch(() => undefined)
  if (raw === undefined) {
    err(`neat attach go: no .env.neat in ${serviceDir}. Run \`neat\` on the project first, so the service has a name and an endpoint.\n`)
    return 2
  }
  const envNeat = parseEnvNeat(raw)
  const service = envNeat.OTEL_SERVICE_NAME
  const endpoint = envNeat.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  if (!service || !endpoint) {
    err(`neat attach go: ${envFile} has no OTEL_SERVICE_NAME or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT. Run \`neat\` on the project again.\n`)
    return 2
  }

  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  const target = exe !== undefined ? ['--exe', exe] : ['--pid', pid!]
  if (platform !== 'linux' || !GO_AUTO_LAYERS[arch]) {
    err(
      platform !== 'linux'
        ? 'neat attach go: Go runtime attach uses eBPF, which needs Linux. On this machine, `neat --source-edit` instruments the service in its source instead.\n'
        : `neat attach go: no pinned Go instrumentation for ${arch}.\n`,
    )
    return 4
  }
  const isRoot = deps.isRoot ?? (() => process.getuid?.() === 0)
  if (!isRoot()) {
    const svc = flags.has('--service') ? ['--service', flags.get('--service')!] : []
    err(`neat attach go: eBPF needs root. Run:\n  sudo ${deps.argv0 ?? 'neat'} attach go ${[...target, ...svc].join(' ')}\n`)
    return 4
  }

  let binary: string
  try {
    binary = await (deps.ensure ?? (() => ensureGoAuto(deps)))()
  } catch (e) {
    err(`neat attach go: ${e instanceof GoAttachUnavailableError ? e.message : 'could not fetch the Go instrumentation'}\n`)
    return 1
  }
  const args = exe !== undefined ? ['-target-exe', path.resolve(cwd, exe)] : ['-target-pid', pid!]
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OTEL_SERVICE_NAME: service,
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint,
  }
  err(`neat attach go: attaching to ${exe !== undefined ? path.resolve(cwd, exe) : `pid ${pid}`} as ${service}\n`)
  return (deps.run ?? defaultRun)(binary, args, env)
}
