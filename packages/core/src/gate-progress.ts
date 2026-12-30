// Progress from a gate run (recon-worker.md, neat#2208). The hosted Recon worker runs
// `neat gate --sandbox` as one child process and has nothing to say while it runs, which on
// a large repo is the whole run. The gate reports where it is: extraction, each check in
// turn, and inside a sandboxed check its image build, boot and run. With
// NEAT_GATE_PROGRESS=1 each report is one stderr line, `NEAT-PROGRESS {json}`, which the
// worker turns into progress callbacks. A stage is a fixed step name, never a path, a host
// or a value, so it can be shown anywhere.

export interface GateProgress {
  /** `extract:base`, `check:tests`, `check:tests:build`. Lower case, at most 64 characters. */
  stage: string
  /** Which check of how many, on a `check:<name>` report. */
  done?: number
  total?: number
}

export const PROGRESS_PREFIX = 'NEAT-PROGRESS '

/** A stage name a report may carry: a NEAT step name, nothing from the repository. */
export const PROGRESS_STAGE = /^[a-z0-9][a-z0-9:._-]{0,63}$/

type Sink = (p: GateProgress) => void

let sink: Sink | null = null
let check: string | null = null

/** Where reports go. Null turns them off (the default). */
export function setProgressSink(s: Sink | null): void {
  sink = s
}

/** The NEAT_GATE_PROGRESS sink: one `NEAT-PROGRESS {json}` line on stderr per report. */
export function stderrProgressSink(write: (line: string) => void = (l) => process.stderr.write(l)): Sink {
  return (p) => write(`${PROGRESS_PREFIX}${JSON.stringify(p)}\n`)
}

/** A check name as a stage segment: lower case, with anything outside the stage charset as `-`. */
function segment(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+/, '').slice(0, 40)
  return s === '' ? 'check' : s
}

function emit(p: GateProgress): void {
  if (!sink || !PROGRESS_STAGE.test(p.stage)) return
  try {
    sink(p)
  } catch {
    // Progress never affects the run.
  }
}

/** A top-level stage: `extract:base`, `verdict`. */
export function reportStage(stage: string): void {
  check = null
  emit({ stage })
}

/** A check starting, `check:<name>`, as check `done` of `total`. Steps inside it report under it. */
export function reportCheck(name: string, done: number, total: number): void {
  check = `check:${segment(name)}`
  emit({ stage: check, done, total })
}

/** A step inside the current check (`build`, `boot`, `run`): `check:<name>:<step>`. Outside a check, the step alone. */
export function reportStep(step: string): void {
  emit({ stage: check ? `${check}:${segment(step)}` : segment(step) })
}

// ── The run's deadline (neat#2208) ──────────────────────────────────────────────

/** Below this much time left, a check isn't started: it couldn't build, boot and run. */
export const MIN_CHECK_START_MS = 60_000

let overran = false

/** Set when a check was stopped, or left unstarted, because the run's deadline came. */
export function markDeadlineOverrun(): void {
  overran = true
}

/** Whether this gate run stopped a check at its deadline, so the caller tears the sandbox down and exits. */
export function deadlineOverrun(): boolean {
  return overran
}

/** NEAT_GATE_DEADLINE: the epoch ms by which the gate prints its verdict. Undefined when unset or malformed. */
export function gateDeadlineFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.NEAT_GATE_DEADLINE
  if (raw === undefined || !/^\d{10,16}$/.test(raw)) return undefined
  return Number(raw)
}
