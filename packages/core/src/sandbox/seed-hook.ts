import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UiSeedHookOutputSchema, type GateUnknownReason } from '@neat.is/types'
import type { BootedApp } from './app.js'
import { holdResources, type SandboxResources } from './cleanup.js'
import { copyBuildContext } from './context.js'
import { buildImage, imageRunsAsRoot, labelStagesIfSafe, removeBuild, removeContainer, UNPRIVILEGED_USER, type Exec, type SandboxLimits } from './docker.js'
import { readQaConfig } from './qa-config.js'
import { planImage } from './runtime.js'
import { fileInCheckout } from './seeded-postgres.js'

// The seed hook (recon-ui-flows.md §4c, neat#2334): base's own script, which makes the accounts a
// recorded UI flow signs in with. It is the repo's code, so it runs only in the sandbox: a container
// from an image of base's checkout, on the run's internal network, capped, unprivileged, nothing
// mounted. Its stdout carries the accounts, so it is parsed here and never kept, logged or quoted.

/** How long one call of the hook may take. */
export const SEED_HOOK_TIMEOUT_MS = 60_000

const INTERPRETER: Record<string, string> = { '.js': 'node', '.mjs': 'node', '.cjs': 'node', '.py': 'python', '.sh': 'sh' }

/** What the hook gave a replay, or the gate's reason it gave nothing. `why` never quotes its output. */
export type SeededAccounts = { ok: true; accounts: Record<string, string> } | { ok: false; reason: GateUnknownReason; why: string }

export interface SeedHook {
  accounts(app: Pick<BootedApp, 'network' | 'url'>, flow: string, names: readonly string[]): Promise<SeededAccounts>
  close(): Promise<void>
}

/** The declared names' values out of the hook's stdout: its last line, one JSON object (§4c). */
export function parseSeedHookOutput(stdout: string, names: readonly string[]): SeededAccounts {
  const bad = (why: string): SeededAccounts => ({ ok: false, reason: 'no-runtime-plan', why })
  let raw: unknown
  try {
    raw = JSON.parse(stdout.trimEnd().split('\n').pop() ?? '')
  } catch {
    return bad("the seed hook's last line isn't JSON")
  }
  const parsed = UiSeedHookOutputSchema.safeParse(raw)
  if (!parsed.success) return bad('the seed hook\'s answer isn\'t { "accounts": { name: value } }')
  const accounts: Record<string, string> = {}
  for (const name of names) {
    if (!Object.hasOwn(parsed.data.accounts, name)) return bad(`the seed hook gave no ${name}`)
    accounts[name] = parsed.data.accounts[name]!
  }
  return { ok: true, accounts }
}

/** The hook's `docker run`: sandbox-qa.md §1's flags, the run's internal network, and no log. */
export function seedHookArgs(o: { image: string; name: string; network: string; file: string; env: Record<string, string>; limits: SandboxLimits; user?: string }): string[] {
  return [
    'run', '--name', o.name, '--network', o.network,
    '--log-driver', 'none',
    '--memory', `${o.limits.memoryMb}m`, '--memory-swap', `${o.limits.memoryMb}m`,
    '--cpus', String(o.limits.cpus), '--pids-limit', String(o.limits.pids),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...(o.user ? ['--user', o.user] : []),
    ...Object.entries(o.env).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    '--entrypoint', INTERPRETER[path.extname(o.file)] ?? 'sh',
    // `./`, so a name that starts with a dash is a file and not an option.
    o.image, `./${o.file}`,
  ]
}

/** A hook that can't run: every flow that needs an account gets the same reason. */
const cannot = (reason: GateUnknownReason, why: string): SeedHook => ({ accounts: async () => ({ ok: false, reason, why }), close: async () => undefined })

/**
 * Build the hook's image from base's checkout, once for the run. `file` is base's `testData.seedHook`.
 * The caller closes it on every path, which removes the image.
 */
export async function prepareSeedHook(o: { exec: Exec; limits: SandboxLimits; baseDir: string; file: string | undefined; installScripts?: boolean }): Promise<SeedHook> {
  const { exec, limits, baseDir, file } = o
  if (file === undefined) return cannot('no-runtime-plan', "base's .neat/recon.yml names no testData.seedHook")
  const found = await fileInCheckout(baseDir, file, 'seed hook')
  if (!found.ok) return cannot('no-runtime-plan', found.detail)
  // The image holds the checkout the app is built from, so the hook has to be in it.
  const inImage = path.relative(await fs.realpath(baseDir), found.real)
  if (inImage.startsWith('..')) return cannot('no-runtime-plan', `the seed hook ${file} is outside the app's checkout`)
  const qa = await readQaConfig(baseDir)
  if (!qa.ok) return cannot('no-runtime-plan', qa.reason)
  const planned = await planImage(baseDir, { installScripts: o.installScripts })
  const source = planned.ok ? planned.plan.dockerfile : await fs.readFile(path.join(baseDir, 'Dockerfile'), 'utf8').catch(() => null)
  if (source === null) return cannot('no-runtime-plan', "no image to run the seed hook in: base has no plan and no Dockerfile")

  const id = randomBytes(6).toString('hex')
  const image = `neat-sandbox-${id}`
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-seed-hook-'))
  const resources: SandboxResources = { containers: [], networks: [], images: [image], labels: [id], dirs: [scratch] }
  const release = holdResources(resources)
  const close = async (): Promise<void> => {
    await removeBuild(exec, image, id)
    await fs.rm(scratch, { recursive: true, force: true })
    release()
  }
  let user: string | undefined
  try {
    const contextDir = path.join(scratch, 'context')
    await copyBuildContext(baseDir, contextDir)
    const dockerfile = path.join(scratch, 'Dockerfile')
    await fs.writeFile(dockerfile, labelStagesIfSafe(source, id).dockerfile)
    const build = await buildImage(exec, { contextDir, dockerfile, tag: image, id, timeoutMs: limits.buildTimeoutMs })
    if (build.code !== 0 || build.timedOut) {
      await close()
      return cannot(build.timedOut ? 'repo-timeout' : 'build-failed', "base's image for the seed hook did not build")
    }
    // The repo's own Dockerfile may leave the image running as root. The sandbox does not.
    if (!planned.ok && (await imageRunsAsRoot(exec, image))) user = UNPRIVILEGED_USER
  } catch {
    // Only NEAT's own copy of its checkout throws here.
    await close()
    return cannot('sandbox-unavailable', "base's checkout could not be copied for the seed hook")
  }

  let calls = 0
  return {
    async accounts(app, flow, names) {
      const name = `neat-sandbox-hook-${id}-${calls++}`
      resources.containers.push(name)
      try {
        const env = { ...(qa.config.app?.env ?? {}), NEAT_APP_URL: app.url, NEAT_FLOW: flow, NEAT_RUN_ID: randomBytes(8).toString('hex') }
        const ran = await exec('docker', seedHookArgs({ image, name, network: app.network, file: inImage, env, limits, ...(user ? { user } : {}) }), { timeoutMs: SEED_HOOK_TIMEOUT_MS })
        if (ran.timedOut) return { ok: false, reason: 'repo-timeout', why: `the seed hook gave no answer in ${SEED_HOOK_TIMEOUT_MS / 1000}s` }
        // 125 is Docker's own refusal, and null means the client never ran: NEAT's side.
        if (ran.code === null || ran.code === 125) return { ok: false, reason: 'sandbox-unavailable', why: "the seed hook's container did not start" }
        if (ran.code !== 0) return { ok: false, reason: 'no-runtime-plan', why: `the seed hook exited with code ${ran.code}` }
        return parseSeedHookOutput(ran.stdout, names)
      } finally {
        await removeContainer(exec, name)
      }
    },
    close,
  }
}
