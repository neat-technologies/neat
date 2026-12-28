// What a repo's own CI files say about installing, building and testing it (sandbox-qa.md
// section 3, ADR-326): the typed plan every CI reader returns, whichever CI wrote the file.
// GitHub Actions is the first reader (github-actions.ts); GitLab CI and CircleCI would return
// the same shape.

export type CiSystem = 'github-actions'

export type CiRuntimeName = 'node' | 'python' | 'go'

export interface CiRuntime {
  name: CiRuntimeName
  /** As CI wrote it, or as the version file it points to says it. Null when neither gave a literal. */
  version: string | null
  /** The version file the version came from, relative to the checkout. Null when the workflow says it. */
  file: string | null
}

export interface CiPackageManager {
  name: 'npm' | 'pnpm' | 'yarn'
  version: string | null
}

/** A tool a set-up action installs that the runtime's image doesn't have. */
export interface CiTool {
  name: 'uv' | 'poetry'
  version: string | null
}

/** Which tests a test command runs, as far as its words say. Lower comes first when choosing. */
export type CiSuite = 'unit' | 'plain' | 'integration' | 'e2e'

export interface CiStep {
  kind: 'install' | 'build' | 'prepare' | 'test'
  /** One command, or one script the reader couldn't split. */
  script: string
  /** Relative to the checkout, POSIX, '.' for its root. */
  cwd: string
  /** Literal values only. */
  env: Record<string, string>
  /** CI ran it with `pipefail` (`shell: bash`). */
  pipefail: boolean
  /** Test steps only. */
  suite?: CiSuite
}

export interface CiServiceHealth {
  command: string
  interval?: string
  timeout?: string
  retries?: number
}

/** A container CI starts beside the job. Parsed and reported, never started (ADR-326 decision 6). */
export interface CiService {
  name: string
  image: string
  env: Record<string, string>
  /** As written: `5432:5432`, or a bare container port. */
  ports: string[]
  health: CiServiceHealth | null
}

export interface CiMatrixChoice {
  /** The entry the plan was read for: each axis and its literal value. */
  entry: Record<string, string>
  /** How many entries the matrix has. */
  of: number
  /** Every entry runs the same tests, so one stands for all: only the runtime or the like differs. */
  same: boolean
}

/** The files a change has to touch for CI to start the workflow. Null when the filter is absent. */
export interface CiPathFilter {
  include: string[] | null
  ignore: string[] | null
}

/** Why something in a CI file wasn't read. A closed list, so a report never quotes the file. */
export type CiUnreadWhy =
  | 'file-too-large'
  | 'too-many-files'
  | 'bad-yaml'
  | 'unreadable-file'
  | 'privileged-trigger'
  | 'reusable-workflow'
  | 'dynamic-matrix'
  | 'not-linux'
  | 'own-container'
  | 'other-checkout'
  | 'secret'
  | 'expression'
  | 'condition'
  | 'third-party-action'
  | 'local-action'
  | 'deploy-step'
  | 'needs-root'
  | 'needs-docker'
  | 'missing-tool'
  | 'unknown-command'
  | 'runner-variable'
  | 'env-file'
  | 'background-process'
  | 'shell'
  | 'script'
  | 'outside-checkout'
  | 'ignored-failure'
  | 'git-history'
  | 'other-runtime'
  | 'version'
  | 'service'
  | 'needs-service'
  | 'slower-suite'
  | 'too-much'

export const CI_UNREAD_TEXT: Readonly<Record<CiUnreadWhy, string>> = {
  'file-too-large': 'the file is over the size limit',
  'too-many-files': 'there are more CI files than NEAT reads',
  'bad-yaml': "it isn't YAML NEAT accepts",
  'unreadable-file': "it couldn't be opened",
  'privileged-trigger': 'it runs on pull_request_target',
  'reusable-workflow': 'it calls a reusable workflow',
  'dynamic-matrix': 'its matrix is worked out while CI runs',
  'not-linux': "it doesn't run on Linux",
  'own-container': 'it runs in a container image of its own',
  'other-checkout': 'it checks out another repository, or into another folder',
  secret: 'it needs a secret',
  expression: 'it holds an expression with no literal value',
  condition: "NEAT couldn't tell whether CI runs it",
  'third-party-action': 'it is a third-party action, which NEAT never runs',
  'local-action': "it is one of the repo's own actions, which NEAT doesn't read yet",
  'deploy-step': 'it deploys, publishes or releases',
  'needs-root': 'it needs root',
  'needs-docker': 'it needs Docker',
  'missing-tool': "it runs a tool the sandbox's image doesn't have",
  'unknown-command': "it runs a command before its tests that isn't one NEAT allows there",
  'runner-variable': "it uses GitHub's own runner variables",
  'env-file': 'it reads an env file, which never enters the sandbox',
  'background-process': 'it leaves a process running in the background',
  shell: "its shell isn't bash or sh",
  script: "NEAT couldn't tell its install and its tests apart",
  'outside-checkout': 'it works outside the checkout',
  'ignored-failure': 'CI ignores its failure',
  'git-history': 'it picks tests from git history, which the sandbox has none of',
  'other-runtime': "its runtime isn't one NEAT reads",
  version: "its runtime version isn't one NEAT can name",
  'needs-service': "it needs something CI starts beside it, which NEAT doesn't start yet",
  'slower-suite': 'it is a slower suite than the one NEAT runs',
  'too-much': 'there is more in it than NEAT reads',
  service: "its service isn't written out in full",
}

export interface CiUnread {
  file: string
  job?: string
  /** The step's place in its job, from 1. */
  step?: number
  why: CiUnreadWhy
  /** It looks like the repo's own unit tests, so what NEAT did read may not be them. */
  tests?: true
}

/** One CI job that tests the repo, for one entry of its matrix. */
export interface CiJobPlan {
  system: CiSystem
  file: string
  job: string
  /** Every runtime the job sets up, in order. */
  runtimes: CiRuntime[]
  packageManager: CiPackageManager | null
  tools: CiTool[]
  /** In CI's order, up to the last test step. At least one is a test. */
  steps: CiStep[]
  services: CiService[]
  matrix: CiMatrixChoice | null
  paths: CiPathFilter
  /** CI runs the job only on a condition the reader couldn't settle, such as another job's output. */
  conditional: boolean
  /** The best suite among its test steps. */
  suite: CiSuite
  /** Its names say it tests something beside the app: the docs, a chart, the repo's own scripts. */
  beside: boolean
  /** What in this job wasn't read, up to its last test step. */
  unread: CiUnread[]
}

export interface CiRead {
  /** Whether the checkout has any CI file a reader knows. */
  found: boolean
  /** Every job that tests the repo, best first. */
  jobs: CiJobPlan[]
  /** What wasn't read outside those jobs: whole files, jobs, and test steps that couldn't be used. */
  unread: CiUnread[]
}

/** A checkout's files, as a reader sees them: text by relative path, or null when it can't be read. */
export interface CiFiles {
  /** The CI system's own files, by relative path. */
  workflows: Array<{ path: string; text: string | null; why?: 'file-too-large' | 'unreadable-file' }>
  /** More files than the reader takes were there. */
  truncated: boolean
  /** Any other small file CI points to, such as `.nvmrc`. */
  read(relPath: string): string | null
}

/** What the evidence keeps: where the commands came from, never the commands or a value. */
export interface CiTestsEvidence {
  file: string
  job: string
  /** Whether the condition's answer is from CI's commands. */
  used: boolean
  /** The matrix entry run, of how many. */
  matrix?: { entry: Record<string, string>; of: number }
  /** Head's CI says something else for this job. */
  changedOnHead?: true
  /** What CI starts beside the job, which NEAT doesn't. */
  services?: Array<{ name: string; image: string }>
  /** Other jobs that test the repo, which this run didn't. */
  otherJobs?: number
  unread?: Array<{ job?: string; step?: number; why: CiUnreadWhy }>
}
