import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GateUnknownReason, Policy } from '@neat.is/types'
import { emptyPass, providerStatus, type GateConditionProvider, type GateProviderResult, type ProviderStatus } from '../gate-providers.js'
import { normalizePathTemplate } from '../identity/route.js'
import { loadOpenApiSpec, normalizeSpecPath, type OpenApiOperation, type OpenApiSpec } from '../openapi.js'
import { resolveOnViolation } from '../policy.js'
import { OPENAPI_CHECKS } from '../spec-divergences.js'
import { bootFailureReason, sendAll, withSandboxedApp, type AppResponse, type BootFailure } from './app.js'
import { isDestructiveGet } from './destructive-get.js'
import { DEFAULT_LIMITS, spawnExec, type Exec, type SandboxLimits } from './docker.js'
import { buildOpenApiRequest } from './openapi-request.js'
import { OpenApiResponseJudge, type OpenApiProblem } from './openapi-validate.js'
import { SAFE_METHODS } from './routes-provider.js'
import { currentSettingsRun } from './settings-run.js'

// The gate's sandbox `openapi` check (sandbox-qa.md section 5, ADR-297 decision 4): boot the head
// checkout's app, send each operation of the specs the head's `openapi` rules opt in for
// `violated` a request built from the spec, and judge the answer's status and body against the
// operation's declared response (openapi-validate.ts).
//
// Like `routes`, it fails only on a regression. When head has a violating operation, base is
// booted and sent the same requests, and each answer is judged against base's own copy of the
// spec. An operation that violates on both sides was already broken and is counted, not failed.
//
// Its weight follows the rules (policy-actions.md, What the gate holds): required when a `block`
// rule covers `violated`, and then only an operation a `block` rule covers can fail it. With it
// in the run, `proven-policies` counts those rules' `violated` check as held (formal/proofs.ts).

export interface SandboxOpenApiOptions {
  // The head's policies. The `openapi` rules whose checks include `violated` say what is called.
  policies: readonly Policy[]
  exec?: Exec
  limits?: Partial<SandboxLimits>
  installScripts?: boolean
  // Upper-case HTTP methods to call, from base's `routes.methods`. Defaults to GET and HEAD.
  methods?: readonly string[]
  // Destructive-GET words added to core's list (base's suite `flows.deny`).
  denyWords?: readonly string[]
}

/** An `openapi` rule that opts its spec in to the sandbox check, with the policy it belongs to. */
export interface OpenApiCheckRule {
  policyId: string
  spec: string
  block: boolean
}

/** The `openapi` rules whose checks include `violated` (all three when none are named). */
export function openApiCheckRules(policies: readonly Policy[]): OpenApiCheckRule[] {
  const out: OpenApiCheckRule[] = []
  for (const p of policies) {
    if (p.rule.type !== 'openapi') continue
    if (!(p.rule.checks ?? OPENAPI_CHECKS).includes('violated')) continue
    out.push({ policyId: p.id, spec: normalizeSpecPath(p.rule.spec), block: resolveOnViolation(p) === 'block' })
  }
  return out
}

export interface OpenApiOperationRef {
  method: string
  template: string
  operationId?: string
  // The spec the rule names, and where the operation is declared (a referenced file for a `$ref`'d path item).
  spec: string
  file: string
  line: number
}

export interface SkippedOperation extends OpenApiOperationRef {
  reason: 'method' | 'destructive-get'
}

export interface OpenApiViolation {
  operation: OpenApiOperationRef
  status: number | null
  // What base answered to the same request.
  baseStatus: number | null
  problem: OpenApiProblem
  // For `schema`: where each failing keyword sits in the spec, `file#pointer`. At most five.
  schemaPaths?: string[]
  standIn: boolean
  // The policies whose rules cover the operation's spec.
  policies: string[]
}

export interface SandboxOpenApiEvidence {
  outcome:
    | 'passed'
    | 'failed'
    | 'no-operations'
    | 'spec-unreadable'
    | 'base-spec-unreadable'
    | 'calls-failed'
    | 'base-not-bootable'
    | 'base-calls-failed'
    | BootFailure
  // The specs the rules name, by repo-relative path.
  specs: string[]
  // Every operation in those specs, and how many were called and with stand-ins.
  operations: number
  called: number
  calledWithStandIns: number
  // Bodies validated against a schema on head, and bodies that should have been but weren't
  // (over the cap, or a schema the validator couldn't compile).
  bodiesValidated: number
  bodiesNotJudged: number
  // The operations that violate their spec on head and didn't on base. Capped; `violationCount`
  // is the full count.
  violations: OpenApiViolation[]
  violationCount: number
  // How many of those only `log` or `alert` rules cover, so they don't fail a required check.
  advisory: number
  // How many operations violate their spec on head and on base alike.
  alreadyViolating: number
  skipped: SkippedOperation[]
  skippedCount: number
  // Parts of the specs skipped when they were read (a remote or escaping ref).
  specErrors: number
  bootMs: number | null
  baseFailure?: BootFailure
}

const CAP = 50

interface Planned {
  spec: OpenApiSpec
  op: OpenApiOperation
  ref: OpenApiOperationRef
  policies: string[]
  block: boolean
}

const refOf = (spec: string, op: OpenApiOperation): OpenApiOperationRef => ({
  method: op.method,
  template: op.template,
  ...(op.operationId !== undefined ? { operationId: op.operationId } : {}),
  spec,
  file: op.file,
  line: op.line,
})

const byTemplate = (a: { template: string; method: string }, b: { template: string; method: string }): number =>
  a.template < b.template ? -1 : a.template > b.template ? 1 : a.method.localeCompare(b.method)

/**
 * Each named spec read from one checkout. A file that isn't there at all is `absent`, not
 * `unreadable`: base is judged from head's copy of a spec it doesn't have (sandbox-qa.md
 * section 5), as the gate's proof holds base to it.
 */
async function loadSpecs(root: string, files: readonly string[]): Promise<{ specs: Map<string, OpenApiSpec>; unreadable: string[]; absent: string[]; skippedParts: number }> {
  const specs = new Map<string, OpenApiSpec>()
  const unreadable: string[] = []
  const absent: string[] = []
  let skippedParts = 0
  for (const file of files) {
    const loaded = await loadOpenApiSpec(root, file, { shapes: true })
    if (loaded.spec) specs.set(file, loaded.spec)
    else if (await isAbsent(path.resolve(root, file))) absent.push(file)
    else unreadable.push(file)
    skippedParts += loaded.spec ? loaded.errors.length : 0
  }
  return { specs, unreadable, absent, skippedParts }
}

async function isAbsent(p: string): Promise<boolean> {
  try {
    await fs.lstat(p)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export function sandboxOpenApiProvider(options: SandboxOpenApiOptions): GateConditionProvider {
  const exec = options.exec ?? spawnExec
  const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...options.limits }
  const rules = openApiCheckRules(options.policies)
  const required = rules.some((r) => r.block)
  const files = [...new Set(rules.map((r) => r.spec))].sort()
  const allowed = new Set((options.methods ?? SAFE_METHODS).map((m) => m.toUpperCase()))

  return {
    name: 'openapi',
    required,
    section: 'sandbox',
    async run(ctx) {
      const notes = new Set<string>()
      const out = await (async (): Promise<GateProviderResult> => {
        const base: SandboxOpenApiEvidence = {
          outcome: 'passed',
          specs: files,
          operations: 0,
          called: 0,
          calledWithStandIns: 0,
          bodiesValidated: 0,
          bodiesNotJudged: 0,
          violations: [],
          violationCount: 0,
          advisory: 0,
          alreadyViolating: 0,
          skipped: [],
          skippedCount: 0,
          specErrors: 0,
          bootMs: null,
        }
        const result = (status: ProviderStatus, detail: string, evidence: SandboxOpenApiEvidence, extra: { reason?: GateUnknownReason; note?: string } = {}): GateProviderResult => ({
          name: 'openapi',
          ...providerStatus(status),
          detail,
          evidence,
          ...(status === 'unknown' && extra.reason ? { reason: extra.reason } : {}),
          ...(extra.note ? { coverage: { note: extra.note, covered: evidence.called, total: evidence.operations } } : {}),
        })

        const head = await loadSpecs(ctx.headDir, files)
        base.specErrors = head.skippedParts
        const missingOnHead = [...head.unreadable, ...head.absent].sort()
        if (missingOnHead.length > 0) {
          // The rule opts a spec in that can't be read, so nothing holds it: never a pass.
          return result('unknown', `the spec named by an openapi rule could not be read on head: ${missingOnHead.join(', ')}`, { ...base, outcome: 'spec-unreadable' }, { reason: 'spec-unreadable' })
        }

        // Each operation once, with the rules that cover its spec.
        const planned: Planned[] = []
        const skipped: SkippedOperation[] = []
        for (const file of files) {
          const spec = head.specs.get(file)!
          const covering = rules.filter((r) => r.spec === file)
          for (const op of spec.operations) {
            const ref = refOf(file, op)
            if (!allowed.has(op.method)) skipped.push({ ...ref, reason: 'method' })
            else if (isDestructiveGet(op.template, options.denyWords ?? [])) skipped.push({ ...ref, reason: 'destructive-get' })
            else planned.push({ spec, op, ref, policies: [...new Set(covering.map((r) => r.policyId))], block: covering.some((r) => r.block) })
          }
        }
        skipped.sort(byTemplate)
        planned.sort((a, b) => byTemplate(a.ref, b.ref) || a.ref.spec.localeCompare(b.ref.spec))
        base.operations = planned.length + skipped.length
        base.skipped = skipped.slice(0, CAP)
        base.skippedCount = skipped.length
        const skipNote = skipped.length === 0 ? '' : `; ${skipped.length} skipped (${[...new Set(skipped.map((s) => s.reason === 'method' ? 'method not in routes.methods' : 'destructive GET'))].join(', ')})`
        if (planned.length === 0) {
          const why = base.operations === 0 ? 'no operations declared in the named specs' : `none of ${base.operations} operations can be called`
          const evidence = { ...base, outcome: 'no-operations' as const }
          return emptyPass('openapi', `${why}, not applicable`, { note: `called 0 of ${base.operations} operations${skipNote}`, covered: 0, total: base.operations, empty: 'nothing-to-check' }, { evidence })
        }

        const requests = planned.map((p) => buildOpenApiRequest(p.spec, p.op))
        base.called = planned.length
        base.calledWithStandIns = requests.filter((r) => r.standIn).length
        const appOptions = { exec, limits, installScripts: options.installScripts }
        const ran = await withSandboxedApp(ctx.headDir, appOptions, async (app) => ({
          responses: await sendAll(app, requests.map((r) => r.request)),
          bootMs: app.bootMs,
        }))
        for (const n of ran.notes) notes.add(n)
        if (!ran.ok) {
          return result('unknown', `the app could not be booted in the sandbox: ${ran.detail}`, { ...base, called: 0, calledWithStandIns: 0, outcome: ran.failure }, { reason: bootFailureReason(ran.failure) })
        }
        const { responses, bootMs } = ran.value
        base.bootMs = bootMs
        if (responses === null) {
          return result('unknown', 'the app booted, but the operation calls could not be made', { ...base, outcome: 'calls-failed' }, { reason: 'sandbox-unavailable' })
        }

        // Judge head. Each answer is used here and dropped: only what the judge says is kept.
        const judges = new Map([...head.specs].map(([file, spec]) => [file, new OpenApiResponseJudge(spec)]))
        const onHead: Array<{ index: number; problem: OpenApiProblem; schemaPaths?: string[]; status: number | null }> = []
        planned.forEach((p, i) => {
          const answer: AppResponse = responses[i] ?? { status: null, contains: null }
          const j = judges.get(p.ref.spec)!.judge(p.op, answer)
          if (j.violates) {
            onHead.push({ index: i, problem: j.problem, ...(j.schemaPaths ? { schemaPaths: j.schemaPaths } : {}), status: answer.status })
            // A body that fails its schema was validated too.
            if (j.problem === 'schema') base.bodiesValidated++
          } else if (j.validated) base.bodiesValidated++
          else if (j.unjudged) base.bodiesNotJudged++
        })
        const noun = planned.length === 1 ? 'operation' : 'operations'
        const unjudgedNote = base.bodiesNotJudged === 0 ? '' : `; ${base.bodiesNotJudged} response bod${base.bodiesNotJudged === 1 ? 'y' : 'ies'} not judged`
        const note = `called ${planned.length} of ${base.operations} operations${skipNote}${unjudgedNote}`
        if (onHead.length === 0) {
          return result('judged', `called ${planned.length} ${noun} in the sandbox, none violates its spec`, base, { note })
        }

        // Something violates on head. Ask base the same requests and judge against base's spec,
        // or head's copy of one base doesn't have. One base has and can't read holds nothing.
        const baseSpecs = await loadSpecs(ctx.baseDir, files)
        const violatedSpecs = new Set(onHead.map((v) => planned[v.index]!.ref.spec))
        const unreadableOnBase = baseSpecs.unreadable.filter((f) => violatedSpecs.has(f))
        if (unreadableOnBase.length > 0) {
          return result('unknown', `${onHead.length} of ${planned.length} operations violate their spec on head, and base's copy of ${unreadableOnBase.join(', ')} could not be read to compare`, { ...base, outcome: 'base-spec-unreadable' }, { note, reason: 'spec-unreadable' })
        }
        for (const file of baseSpecs.absent) baseSpecs.specs.set(file, head.specs.get(file)!)
        const baseRan = await withSandboxedApp(ctx.baseDir, appOptions, (app) => sendAll(app, onHead.map((v) => requests[v.index]!.request)))
        for (const n of baseRan.notes) notes.add(n)
        if (!baseRan.ok) {
          return result('unknown', `${onHead.length} of ${planned.length} operations violate their spec on head, and base could not be booted to compare`, { ...base, outcome: 'base-not-bootable', baseFailure: baseRan.failure }, { note, reason: bootFailureReason(baseRan.failure) })
        }
        if (baseRan.value === null) {
          return result('unknown', `${onHead.length} of ${planned.length} operations violate their spec on head, and the calls to base could not be made`, { ...base, outcome: 'base-calls-failed' }, { note, reason: 'sandbox-unavailable' })
        }
        const baseAnswers = baseRan.value
        const baseJudges = new Map([...baseSpecs.specs].map(([file, spec]) => [file, new OpenApiResponseJudge(spec)]))
        const fresh: Array<OpenApiViolation & { block: boolean; held: boolean }> = []
        onHead.forEach((v, i) => {
          const p = planned[v.index]!
          const answer: AppResponse = baseAnswers[i] ?? { status: null, contains: null }
          // Base's operation: the same method and normalised template in base's copy of the spec.
          const key = normalizePathTemplate(p.op.template)
          const baseSpec = baseSpecs.specs.get(p.ref.spec)
          const baseOp = baseSpec?.operations.find((o) => o.method === p.op.method && o.templates.some((t) => normalizePathTemplate(t) === key))
          const violatedOnBase = baseOp !== undefined && baseJudges.get(p.ref.spec)!.judge(baseOp, answer).violates
          if (violatedOnBase) return
          fresh.push({
            operation: p.ref,
            status: v.status,
            baseStatus: answer.status,
            problem: v.problem,
            ...(v.schemaPaths ? { schemaPaths: v.schemaPaths } : {}),
            standIn: requests[v.index]!.standIn,
            policies: p.policies,
            block: p.block,
            // Whether base's answer fits: an operation only head declares is held to head's copy.
            held: baseOp !== undefined || !judges.get(p.ref.spec)!.judge(p.op, answer).violates,
          })
        })
        // A required check is failed only by an operation a block rule covers.
        const failing = required ? fresh.filter((f) => f.block) : fresh
        const evidence: SandboxOpenApiEvidence = {
          ...base,
          violations: fresh.slice(0, CAP).map(({ block: _block, held: _held, ...v }) => v),
          violationCount: fresh.length,
          advisory: fresh.length - failing.length,
          alreadyViolating: onHead.length - fresh.length,
        }
        const advisoryNote = evidence.advisory === 0 ? '' : `; ${evidence.advisory} more only log or alert rules cover`
        if (fresh.length === 0) {
          return result('judged', `called ${planned.length} ${noun} in the sandbox, ${evidence.alreadyViolating} violate their spec on base and head alike, none newly`, evidence, { note })
        }
        if (failing.length === 0) {
          return result('judged', `called ${planned.length} ${noun} in the sandbox, ${fresh.length} newly violate their spec, each covered only by log or alert rules`, evidence, { note })
        }
        // With example settings, base has to have passed one of them (section 11).
        const way = currentSettingsRun()
        if (way) way.onBase = failing.some((f) => f.held) ? 'passed' : 'failed'
        return result('fail', `${failing.length} of ${planned.length} operations violate their spec on head and did not on base${advisoryNote}`, { ...evidence, outcome: 'failed' }, { note })
      })()
      return notes.size === 0 ? out : { ...out, detail: `${out.detail}; ${[...notes].join('; ')}` }
    },
  }
}
