import { INSTRUMENTATION_RELEASE } from '../installers/python-instrumentations.js'
import { placeWrapper, shellTokens, WRAPPER } from '../installers/python-start-path.js'
import { RECON_ENV } from '../recon-coverage.js'
import { neatFetchFlags, type SandboxRuntime } from './runtime.js'
import { SINK_ALIAS, SINK_PORT } from './sink.js'

// How a service whose image NEAT planned runs with NEAT's instrumentation (recon-oracles.md
// section 2): a layer built FROM its image, the build being the only phase with network, the
// variables it runs with, and for Python its start command under `opentelemetry-instrument`.
// Node loads otel-node through NODE_OPTIONS, so its command is unchanged. Python has no such
// variable, so the command is placed by the start-path plan `neat init` uses (ADR-322), and a
// command that plan can't place leaves the service unattached, never guessed at.

/** The @neat.is/otel-node release a planned Node image installs. */
export const OTEL_NODE_VERSION = '0.14.0'
/** The neat-otel release a planned Python image installs, from PyPI. */
export const NEAT_OTEL_PY_VERSION = '0.1.0'

/** The OTLP variables every attached service gets, whatever its runtime. */
function exportEnv(serviceName: string | null): Record<string, string> {
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://${SINK_ALIAS}:${SINK_PORT}`,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
    ...(serviceName ? { OTEL_SERVICE_NAME: serviceName } : {}),
    OTEL_RESOURCE_ATTRIBUTES: `deployment.environment.name=${RECON_ENV}`,
    OTEL_BSP_SCHEDULE_DELAY: '200',
  }
}

/**
 * The variables a planned Node service gets (recon-oracles.md section 2), the preload included: every
 * planned Node app is attached, also one whose own start loads otel-node (neat#2448).
 */
export function otlpEnv(serviceName: string | null): Record<string, string> {
  return {
    // --import, not --require: it installs the ESM loader hook, so an ES-module app's own imports are
    // traced too; a CommonJS app gets the same spans either way (recon-oracles.md, neat#2397).
    NODE_OPTIONS: `--import ${OTEL_PREFIX}/node_modules/@neat.is/otel-node/register.mjs`,
    ...exportEnv(serviceName),
  }
}

/**
 * Where the attach layer installs otel-node: a directory of its own in the unprivileged user's
 * home, outside the app's tree, that must not exist yet (a repo's install script could have made it).
 */
export const OTEL_PREFIX = '/home/node/.neat-otel'

/**
 * The attach layer FROM a planned Node image (recon-oracles.md). It runs as the image's
 * unprivileged user, never root: the image already holds the repo's code, and no root step runs
 * after that (sandbox-qa.md section 1). otel-node goes into a directory of its own, never the app's
 * node_modules (npm in a pnpm or Yarn tree re-resolves and rebuilds the app's own dependencies,
 * neat#2375), fetched with no user, project or global npm config, from the public registry.
 */
export function nodeAttachDockerfile(image: string): string {
  return [
    `FROM ${image}`,
    `RUN test ! -e ${OTEL_PREFIX} && mkdir -m 0755 ${OTEL_PREFIX} && cd ${OTEL_PREFIX} && : > ${OTEL_PREFIX}/.npm-globalconfig && npm install ${neatFetchFlags(OTEL_PREFIX)} @neat.is/otel-node@${OTEL_NODE_VERSION}`,
    '',
  ].join('\n')
}

/**
 * The attach layer FROM a planned Python image: neat-otel, an exporter that speaks the sink's
 * OTLP/JSON, and the instrumentation for each library the image has, which
 * `opentelemetry-bootstrap` lists. What the app installed is a constraint on every install here,
 * so the layer adds packages and never changes one of the app's. When the two can't both be met
 * the layer doesn't build, and the service runs without it. It runs as the image's unprivileged
 * user, and fetches from the public index with no config file or PIP_* variable to redirect it
 * (sandbox-qa.md section 1).
 */
export function pythonAttachDockerfile(image: string): string {
  const pip = 'PIP_CONFIG_FILE=/dev/null python -m pip --isolated install --no-cache-dir --index-url https://pypi.org/simple/ -c /tmp/neat-app.txt'
  return [
    `FROM ${image}`,
    'RUN python -m pip list --format=freeze --exclude-editable > /tmp/neat-app.txt \\',
    ` && ${pip} neat-otel==${NEAT_OTEL_PY_VERSION} opentelemetry-instrumentation==${INSTRUMENTATION_RELEASE} opentelemetry-exporter-otlp-json-http==${INSTRUMENTATION_RELEASE} \\`,
    // System metrics are no part of a trace graph (python-instrumentations.ts leaves them out too).
    ' && opentelemetry-bootstrap -a requirements | grep -v system-metrics > /tmp/neat-instrumentation.txt \\',
    ` && ${pip} -r /tmp/neat-instrumentation.txt \\`,
    ' && rm /tmp/neat-app.txt /tmp/neat-instrumentation.txt',
    '',
  ].join('\n')
}

/**
 * A Python start command under `opentelemetry-instrument`, or null when it can't be placed: a
 * chained shell command, a script, a launcher the start-path plan doesn't know, or one that lives
 * in an environment of its own (a path, `uv run`), where the layer's packages aren't.
 */
export function wrapPythonCommand(command: readonly string[]): string[] | null {
  const place = (words: readonly string[]): number | 'already' | null => {
    const placed = placeWrapper(words)
    if (placed.kind === 'already') return 'already'
    if (placed.kind === 'unplaced' || placed.wrapper !== WRAPPER) return null
    const own = words.slice(0, placed.index).every((w) => w === 'exec' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
    return own ? placed.index : null
  }
  // `app.start` in .neat/qa.json, and a compose command written the same way.
  if (command.length === 3 && (command[0] === 'sh' || command[0] === 'bash') && command[1] === '-c') {
    const script = command[2]!
    const tokens = shellTokens(script)
    const at = tokens && place(tokens.map((t) => t.text))
    if (!tokens || at === null) return null
    if (at === 'already') return [...command]
    const start = tokens[at]!.start
    return [command[0], '-c', `${script.slice(0, start)}${WRAPPER} ${script.slice(start)}`]
  }
  const at = place(command)
  if (at === null) return null
  return at === 'already' ? [...command] : [...command.slice(0, at), WRAPPER, ...command.slice(at)]
}

/** What a planned service needs to run attached, or why it runs without. */
export type Attach =
  | {
      ok: true
      /** The layer's Dockerfile, FROM the service's built image. */
      dockerfile: string
      env: Record<string, string>
      /** The whole command to run instead, entrypoint included. Absent when it's unchanged. */
      command?: string[]
      /** Where the layer keeps its files, when the app can't start without them. */
      folder?: string
      /** Whether the service runs without its layer when the layer doesn't build, or the app doesn't start under it. */
      optional: boolean
    }
  | { ok: false; reason: string }

/** Why a service runs unattached, for the coverage note. Never the command's text, which is the repo's. */
export const NOT_PLANNED = 'NEAT did not plan its image'
export const NOT_PLACED = "its start command is not one NEAT can attach to"
export const NOT_INSTALLED = 'neat-otel did not install beside its dependencies'
export const NOT_STARTED = 'it did not start with neat-otel attached'

export function planAttach(o: { runtime: SandboxRuntime; image: string; serviceName: string | null; command: readonly string[] }): Attach {
  if (o.runtime === 'node') {
    return { ok: true, dockerfile: nodeAttachDockerfile(o.image), env: otlpEnv(o.serviceName), folder: OTEL_PREFIX, optional: false }
  }
  const command = wrapPythonCommand(o.command)
  if (!command) return { ok: false, reason: NOT_PLACED }
  return {
    ok: true,
    dockerfile: pythonAttachDockerfile(o.image),
    // The SDK has no exporter behind `http/json`, so the JSON one is named. Traces only: the sink
    // takes nothing else, and the distro turns logs and metrics on by default.
    env: { ...exportEnv(o.serviceName), OTEL_TRACES_EXPORTER: 'otlp_json_http', OTEL_METRICS_EXPORTER: 'none', OTEL_LOGS_EXPORTER: 'none' },
    command,
    optional: true,
  }
}
