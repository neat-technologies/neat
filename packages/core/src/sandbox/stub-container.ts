import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildImage, SANDBOX_LABEL, type Exec, type SandboxLimits } from './docker.js'
import { DRIVER_IMAGE } from './app.js'
import type { StubPlan } from './stub-plan.js'
import type { StubLogRow } from './stub-server.js'

// The stub container (sandbox-qa.md section 8): one NEAT-built image serving every external
// host of a run under network aliases, over HTTP and HTTPS with a CA made for the run in the
// image build (openssl, no npm dependency). Booted services trust the CA through a thin layer
// built FROM each service's image (section 7), so nothing is mounted at run time. Experiment 4
// (section 10): the key must be readable by the user the stub runs as.

/** Where the stub's files sit in its image. */
export const STUB_DIR = '/stub'
/**
 * Where a trust layer puts the run's CA in a service's image: at the root, so COPY creates no
 * directory. A directory COPY --chmod=0444 creates gets 0444 too, and with no execute bit no
 * user can reach the file inside it (found by the stub e2e).
 */
export const TRUST_CA_PATH = '/neat-ca.pem'
/** The variables that make each runtime trust the CA (section 8; experiment 3: Python needs both). */
export const TRUST_ENV: Readonly<Record<string, string>> = {
  NODE_EXTRA_CA_CERTS: TRUST_CA_PATH,
  SSL_CERT_FILE: TRUST_CA_PATH,
  REQUESTS_CA_BUNDLE: TRUST_CA_PATH,
}
/** The stub and the driver each get 256 MB and half a CPU (section 7). */
export const STUB_LIMITS = { memoryMb: 256, cpus: 0.5, pids: 128 } as const
/** Room on stdout for the whole stub log. */
const STUB_LOG_OUTPUT_CAP = 32 * 1024 * 1024
const STUB_USER = '65534:65534'
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/

/** The built stub entry in `stub-dist/`, from the bundle (dist/, one level up) or the source tree (two levels up). */
export function stubEntryPath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url))
  for (const up of [['..'], ['..', '..']]) {
    const candidate = path.resolve(here, ...up, 'stub-dist', 'stub-entry.cjs')
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * The script the image build runs: a CA for the run and one leaf certificate naming every host
 * the stub serves. The CA key is deleted once the leaf is signed, so the run's CA can sign
 * nothing else. The leaf key is made readable by the stub's user (experiment 4).
 */
export function caScript(hosts: readonly string[], certsDir = `${STUB_DIR}/certs`): string {
  // A hostname only: an IP literal can't be an alias (section 8), and nothing else reaches the shell.
  for (const h of hosts) if (!HOSTNAME.test(h) || /^[0-9.]+$/.test(h)) throw new Error('a stub host is not a hostname')
  // A run with no external host (an n8n case whose only service is the seeded database) still
  // gets a stub for its log; openssl refuses an empty subjectAltName, so the leaf names the stub's
  // own CN, which no service is ever reached by.
  const san = hosts.length > 0 ? hosts.map((h) => `DNS:${h}`).join(',') : 'DNS:neat-stub'
  return [
    'set -eu',
    `cd ${certsDir}`,
    'openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 2 -subj "/CN=NEAT Recon run CA" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"',
    'openssl req -newkey rsa:2048 -nodes -keyout stub.key -out stub.csr -subj "/CN=neat-stub"',
    `printf 'subjectAltName=${san}\\nbasicConstraints=CA:FALSE\\nkeyUsage=digitalSignature,keyEncipherment\\nextendedKeyUsage=serverAuth\\n' > stub.ext`,
    'openssl x509 -req -in stub.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out stub.pem -days 2 -extfile stub.ext',
    'rm -f ca.key ca.srl stub.csr stub.ext',
    'chmod 0444 ca.pem stub.pem stub.key',
    '',
  ].join('\n')
}

/**
 * The stub image's Dockerfile. The build is the only step with network (section 1). `base`, when a
 * caller gives one, is an image that is DRIVER_IMAGE with openssl already installed, for a machine
 * whose builds can't reach apt; the install step is then left out. The daemon never sets it.
 */
export function stubDockerfile(base?: string): string {
  return [
    `FROM ${base ?? DRIVER_IMAGE}`,
    ...(base ? [] : ['RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*']),
    `COPY stub-entry.cjs plan.json ca.sh ${STUB_DIR}/`,
    `RUN mkdir -p ${STUB_DIR}/certs && sh ${STUB_DIR}/ca.sh && chmod 0444 ${STUB_DIR}/stub-entry.cjs ${STUB_DIR}/plan.json`,
    `USER ${STUB_USER}`,
    `CMD ["node", "${STUB_DIR}/stub-entry.cjs", "serve"]`,
    '',
  ].join('\n')
}

/** Write the stub's build context: its Dockerfile, the entry, the plan and the CA script. */
export async function writeStubContext(dir: string, plan: StubPlan, entryPath: string, base?: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'Dockerfile'), stubDockerfile(base))
  await fs.copyFile(entryPath, path.join(dir, 'stub-entry.cjs'))
  await fs.writeFile(path.join(dir, 'plan.json'), JSON.stringify(plan))
  await fs.writeFile(path.join(dir, 'ca.sh'), caScript(plan.hosts.map((h) => h.host)))
}

/** `docker run` for the stub: on the run's network, an alias per served host, unprivileged. */
export function stubRunArgs(opts: { image: string; name: string; network: string; plan: StubPlan; limits?: Pick<SandboxLimits, 'memoryMb' | 'cpus' | 'pids'> }): string[] {
  const l = opts.limits ?? STUB_LIMITS
  return [
    'run', '--detach', '--name', opts.name,
    '--network', opts.network,
    ...opts.plan.hosts.flatMap((h) => ['--network-alias', h.host]),
    '--memory', `${l.memoryMb}m`, '--memory-swap', `${l.memoryMb}m`,
    '--cpus', String(l.cpus), '--pids-limit', String(l.pids),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', STUB_USER,
    opts.image,
  ]
}

/**
 * The thin layer that makes a service trust the run's CA (section 7): FROM the service's image,
 * the CA copied in readable by any user, and the trust variables set. The service's own user,
 * command and entrypoint are unchanged.
 */
export function trustLayerDockerfile(serviceImage: string): string {
  return [
    `FROM ${serviceImage}`,
    `COPY --chmod=0444 ca.pem ${TRUST_CA_PATH}`,
    ...Object.entries(TRUST_ENV).map(([k, v]) => `ENV ${k}=${v}`),
    '',
  ].join('\n')
}

/**
 * Build the trust layer FROM `image` as `tag`, its context written to `dir`. False when it didn't
 * build. The one way a service comes to trust the run's CA.
 */
export async function buildTrustLayer(exec: Exec, o: { image: string; caPath: string; dir: string; tag: string; id: string; timeoutMs?: number }): Promise<boolean> {
  await fs.mkdir(o.dir, { recursive: true })
  await fs.copyFile(o.caPath, path.join(o.dir, 'ca.pem'))
  const dockerfile = path.join(o.dir, 'Dockerfile')
  await fs.writeFile(dockerfile, trustLayerDockerfile(o.image))
  return (await buildImage(exec, { contextDir: o.dir, dockerfile, tag: o.tag, id: o.id, timeoutMs: o.timeoutMs ?? 600_000 })).code === 0
}

/**
 * `docker exec` into the stub's control port. A case's payload goes on argv: it carries faults and
 * effects without expected recipient values (stripped by the caller, the stub never needs them).
 * `hash` takes its values on stdin (`-i`), so no recipient value is ever on a command line.
 */
export function stubControlArgs(name: string, action: 'case' | 'log' | 'reset' | 'hash', payload?: unknown): string[] {
  if (action === 'hash') return ['exec', '-i', name, 'node', `${STUB_DIR}/stub-entry.cjs`, 'ctl', 'hash']
  return ['exec', name, 'node', `${STUB_DIR}/stub-entry.cjs`, 'ctl', action, ...(action === 'case' ? [JSON.stringify(payload ?? {})] : [])]
}

/** The stub's log, every row since it started or since the active case did. Null when it couldn't be read. */
export async function readStubLog(exec: Exec, name: string): Promise<{ rows: StubLogRow[]; truncated: boolean } | null> {
  // The log can hold 10,000 rows, past the default output cap; the last line is the answer.
  const r = await exec('docker', stubControlArgs(name, 'log'), { timeoutMs: 30_000, outputCap: STUB_LOG_OUTPUT_CAP })
  if (r.code !== 0) return null
  try {
    const got = JSON.parse(r.stdout.trim().split('\n').pop() ?? '') as { rows?: StubLogRow[]; truncated?: boolean }
    return Array.isArray(got.rows) ? { rows: got.rows, truncated: got.truncated === true } : null
  } catch {
    return null
  }
}

/** Copy the run's CA out of the built stub image, for the services' trust layers. */
export function caCopyArgs(container: string, dest: string): string[] {
  return ['cp', `${container}:${STUB_DIR}/certs/ca.pem`, dest]
}

/** The stub, built and started on `network`, its CA copied out. Null when it couldn't be. */
export async function startStub(exec: Exec, network: string, plan: StubPlan, id: string, scratch: string, base?: string): Promise<{ name: string; image: string; caPath: string } | null> {
  const entry = stubEntryPath()
  if (!entry) return null
  const ctx = path.join(scratch, 'stub')
  await writeStubContext(ctx, plan, entry, base)
  const image = `neat-stub-${id}`
  const built = await buildImage(exec, { contextDir: ctx, dockerfile: path.join(ctx, 'Dockerfile'), tag: image, id, timeoutMs: 600_000 })
  if (built.code !== 0) return null
  const name = `neat-stub-${id}`
  const args = stubRunArgs({ image, name, network, plan })
  args.splice(1, 0, '--label', `${SANDBOX_LABEL}=${id}`)
  if ((await exec('docker', args, { timeoutMs: 60_000 })).code !== 0) return null
  const caPath = path.join(scratch, 'ca.pem')
  if ((await exec('docker', caCopyArgs(name, caPath), { timeoutMs: 30_000 })).code !== 0) return null
  return { name, image, caPath }
}
