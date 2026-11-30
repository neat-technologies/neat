import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

// OpenTelemetry Go automatic instrumentation (eBPF), the Go attach path (ADR-290,
// the ADR-232 default applied to Go). Upstream publishes no release binaries: the
// binary is the last layer of its container image. NEAT fetches that one layer from
// the registry by digest, checks its sha256, and unpacks the statically linked
// `otel-go-instrumentation` into NEAT_HOME, the same pinned-download pattern the
// Lean toolchain uses. No Docker is needed, here or at run time.

export const GO_AUTO_VERSION = 'v0.25.0'
export const GO_AUTO_IMAGE = 'open-telemetry/opentelemetry-go-instrumentation/autoinstrumentation-go'

/** The binary layer of the pinned image, per Linux architecture. Measured for v0.25.0 (ADR-290). */
export const GO_AUTO_LAYERS: Readonly<Record<string, { digest: string; bytes: number; binarySha256: string }>> = {
  x64: {
    digest: 'sha256:d7fc39d15ecd9b414d3cd936c079587ba62748e05ef2eb5cd305b362419b2de3',
    bytes: 35_766_956,
    binarySha256: 'ce9cd2f521e1718665f1249f6759fe561f14a0532bca16122a311974fd527071',
  },
  arm64: {
    digest: 'sha256:a8dd9462880ed8dd1d33844af64d137ad19ab0183563424f5c1f080e83af543b',
    bytes: 32_713_278,
    binarySha256: '744d9f6da8c65c231df712b419edcf6c69e3a5d26ffc349d50740ce954a300ec',
  },
}

export const GO_AUTO_BINARY = 'otel-go-instrumentation'

export class GoAttachUnavailableError extends Error {}

export interface GoAutoDeps {
  fetch?: typeof fetch
  platform?: NodeJS.Platform
  arch?: string
  neatHome?: string
  notice?: (line: string) => void
}

export function neatHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.NEAT_HOME ? path.resolve(env.NEAT_HOME) : path.join(os.homedir(), '.neat')
}

export function goAutoInstallNotice(dir: string, bytes: number): string {
  return `neat: fetching OpenTelemetry Go automatic instrumentation ${GO_AUTO_VERSION} into ${dir} (about ${Math.round(bytes / 1e6)} MB, once)\n`
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(() => true, () => false)
}

async function sha256File(p: string): Promise<string> {
  return createHash('sha256').update(await fs.readFile(p)).digest('hex')
}

/**
 * The path to the pinned instrumenter, fetching it on first use. Throws
 * GoAttachUnavailableError off Linux or on an architecture with no pinned layer, and
 * on any download or checksum failure: nothing unverified is ever left in place.
 */
export async function ensureGoAuto(deps: GoAutoDeps = {}): Promise<string> {
  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  if (platform !== 'linux') throw new GoAttachUnavailableError('Go runtime attach uses eBPF, which needs Linux')
  const layer = GO_AUTO_LAYERS[arch]
  if (!layer) throw new GoAttachUnavailableError(`no pinned Go instrumentation for ${arch}`)

  const dir = path.join(deps.neatHome ?? neatHomeDir(), 'go-auto', GO_AUTO_VERSION, arch)
  const binary = path.join(dir, GO_AUTO_BINARY)
  if ((await exists(binary)) && (await sha256File(binary)) === layer.binarySha256) return binary

  const doFetch = deps.fetch ?? fetch
  ;(deps.notice ?? ((l) => void process.stderr.write(l)))(goAutoInstallNotice(dir, layer.bytes))
  const tokenRes = await doFetch(`https://ghcr.io/token?scope=repository:${GO_AUTO_IMAGE}:pull`)
  if (!tokenRes.ok) throw new GoAttachUnavailableError(`registry token request failed (${tokenRes.status})`)
  const token = ((await tokenRes.json()) as { token?: string }).token
  if (!token) throw new GoAttachUnavailableError('registry returned no token')
  const blobRes = await doFetch(`https://ghcr.io/v2/${GO_AUTO_IMAGE}/blobs/${layer.digest}`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'follow',
  })
  if (!blobRes.ok) throw new GoAttachUnavailableError(`layer download failed (${blobRes.status})`)
  const blob = Buffer.from(await blobRes.arrayBuffer())
  const got = `sha256:${createHash('sha256').update(blob).digest('hex')}`
  if (got !== layer.digest) throw new GoAttachUnavailableError(`layer checksum mismatch: expected ${layer.digest}, got ${got}`)

  await fs.mkdir(dir, { recursive: true })
  const staging = await fs.mkdtemp(path.join(dir, '.staging-'))
  try {
    const archive = path.join(staging, 'layer.tar.gz')
    await fs.writeFile(archive, blob)
    await promisify(execFile)('tar', ['-xzf', archive, '-C', staging, GO_AUTO_BINARY])
    const unpacked = path.join(staging, GO_AUTO_BINARY)
    const sum = await sha256File(unpacked)
    if (sum !== layer.binarySha256) throw new GoAttachUnavailableError(`binary checksum mismatch: expected ${layer.binarySha256}, got ${sum}`)
    await fs.chmod(unpacked, 0o755)
    await fs.rename(unpacked, binary)
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
  return binary
}
