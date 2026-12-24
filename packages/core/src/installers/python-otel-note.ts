import { promises as fs } from 'node:fs'
import path from 'node:path'

// What a Python service needs while PyPI serves only neat-otel 0.1.0 (sdk-install.md, "neat-otel's
// version"). 0.1.0 can't find the local daemon by itself: that discovery came in 0.1.1, whose publish
// failed with 0.1.2's. So a zero-setup local run under `opentelemetry-instrument` exports to the SDK
// default, where no daemon listens, and NEAT sees nothing, silently. Until a newer version is served,
// init and the bare `neat` say, per Python service, what to set. A deployed service that sets its own
// endpoint also has to name the protocol: OpenTelemetry's Python distro defaults to gRPC, and NEAT takes HTTP.

/** The first neat-otel that finds the local daemon by itself. */
const DISCOVERY_VERSION = [0, 1, 1] as const
const PYPI_JSON = 'https://pypi.org/pypi/neat-otel/json'
/** One question to the index, bounded so init never waits on it. */
export const INDEX_TIMEOUT_MS = 2500
/** Where the release tag's neat-otel can be installed from, for the note only: never written into a file. */
export const NEAT_OTEL_TAG_INSTALL = 'pip install "neat-otel @ git+https://github.com/NEAT-Technologies/Neat@neat-otel-v0.1.2#subdirectory=python/neat-otel"'

function atLeastDiscovery(version: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!m) return false
  const v = [Number(m[1]), Number(m[2]), Number(m[3])]
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== DISCOVERY_VERSION[i]) return v[i]! > DISCOVERY_VERSION[i]!
  }
  return true
}

/**
 * Whether PyPI serves a neat-otel that finds the local daemon by itself: true, false, or undefined
 * when the index couldn't be asked (offline, a timeout, a private index). Asked once, with a short
 * timeout. A release with no files, or only yanked ones, doesn't count.
 */
export async function discoveryServedOnPyPI(fetchFn: typeof fetch = fetch, timeoutMs = INDEX_TIMEOUT_MS): Promise<boolean | undefined> {
  try {
    const res = await fetchFn(PYPI_JSON, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return undefined
    const body = (await res.json()) as { releases?: Record<string, Array<{ yanked?: boolean }>> }
    if (!body.releases) return undefined
    return Object.entries(body.releases).some(([v, files]) => atLeastDiscovery(v) && files.some((f) => !f.yanked))
  } catch {
    return undefined
  }
}

/**
 * The lines for one Python service: the exact variables neat-otel 0.1.1 would have set for a local
 * run (the daemon's project route over OTLP/HTTP protobuf, and the service's name), or the install
 * from the release tag.
 */
export function pythonEndpointNote(service: { dir: string; name: string; project: string; otlpPort?: number }): string[] {
  // With no daemon record yet, the port is the default the daemon tries first; it takes another
  // when 4318 is in use, and records the one it took.
  const port = service.otlpPort ?? 4318
  const portNote = service.otlpPort === undefined
    ? [`  The port is the daemon's OTLP port: ${port} unless that was in use. \`neat up\` prints the one it took, and neat-out/daemon.json records it under ports.otlp.`]
    : []
  return [
    `neat: ${service.dir}: the neat-otel on PyPI (0.1.0) can't find the local NEAT daemon by itself, so a local run of this service sends its spans nowhere and NEAT sees nothing. Until a newer neat-otel is on PyPI, start it with these set:`,
    `    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:${port}/projects/${service.project}/v1/traces`,
    `    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`,
    `    OTEL_SERVICE_NAME=${service.name}`,
    ...portNote,
    `  or install neat-otel from its release tag first: ${NEAT_OTEL_TAG_INSTALL}`,
    `  A deployed service needs its own OTLP endpoint and OTEL_SERVICE_NAME, plus OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf (Python defaults to gRPC, which NEAT's endpoint does not take).`,
  ]
}

/**
 * Print the note for each Python service, unless PyPI serves a neat-otel that finds the daemon by
 * itself. The index is asked once; when it can't be asked, the note is printed.
 */
export async function printPythonEndpointNotes(
  services: ReadonlyArray<{ dir: string; name: string }>,
  context: { project: string; otlpPort?: number },
  log: (line: string) => void = console.log,
  served: () => Promise<boolean | undefined> = () => discoveryServedOnPyPI(),
): Promise<boolean> {
  const declared: Array<{ dir: string; name: string }> = []
  for (const s of services) if (await declaresNeatOtel(s.dir)) declared.push(s)
  if (declared.length === 0) return false
  if ((await served()) === true) return false
  for (const s of declared) for (const line of pythonEndpointNote({ ...s, ...context })) log(line)
  return true
}

/** Whether a Python service's manifest declares neat-otel (requirements.txt or pyproject.toml), so the note is about it. */
export async function declaresNeatOtel(dir: string): Promise<boolean> {
  for (const f of ['requirements.txt', 'pyproject.toml']) {
    const raw = await fs.readFile(path.join(dir, f), 'utf8').catch(() => '')
    if (/neat[-_.]otel/i.test(raw)) return true
  }
  return false
}
