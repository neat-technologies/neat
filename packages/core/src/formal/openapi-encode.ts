import type { OpenApiCheck, Policy, PolicyRule } from '@neat.is/types'
import { serviceId } from '@neat.is/types'
import type { NeatGraph } from '../graph.js'
import { normalizePathTemplate } from '../identity/route.js'
import { normalizeSpecPath, type OpenApiOperation, type OpenApiSpec, type OpenApiSpecError } from '../openapi.js'
import {
  isJudgedRoute,
  OPENAPI_CHECKS,
  operationMatches,
  routesByService,
  serviceRoutesOf,
  specOwner,
  type ServiceRoute,
} from '../spec-divergences.js'
import { Interner } from './encode.js'

// The `unimplemented` and `undeclared` checks of an `openapi` rule at the gate (ADR-297
// decision 5, formal-proofs.md section 7). TypeScript reads each checkout's specs, resolves
// each rule's service, and does the matching of decision 2 with operationMatches, the
// function get_divergences matches by, so the two can't disagree on what matches. Each side
// of a rule goes to Lean as interned data: the rule's operations, the service's judged
// routes, and the matching pairs. `OpenApi.lean` decides from that which keys diverge on
// each side and that head has none base didn't. The encoding, the matching included, stays
// TypeScript and trusted (ADR-281 decision 5).

export type OpenApiRule = Extract<PolicyRule, { type: 'openapi' }>
export type OpenApiPolicy = Policy & { rule: OpenApiRule }

/** The checks of an `openapi` rule Lean holds. */
export const LEAN_OPENAPI_CHECKS: readonly OpenApiCheck[] = ['unimplemented', 'undeclared']

export function isOpenApiPolicy(p: Policy): p is OpenApiPolicy {
  return p.rule.type === 'openapi'
}

/**
 * What the run's sandbox holds for the policy proof (formal-proofs.md section 7). With
 * `openapiViolated`, the sandbox `openapi` check is in the run and holds every `openapi`
 * rule's `violated` check (sandbox-qa.md section 5, #2229); without it nothing does.
 */
export interface SandboxHolds {
  openapiViolated?: boolean
}

/**
 * The checks of an `openapi` rule nothing in this run holds. Lean holds `unimplemented` and
 * `undeclared`; the sandbox `openapi` check holds `violated` when it is in the run. This is
 * the one place a check counts as held.
 */
export function unheldChecks(rule: OpenApiRule, sandbox: SandboxHolds = {}): OpenApiCheck[] {
  return (rule.checks ?? OPENAPI_CHECKS).filter((c) => !LEAN_OPENAPI_CHECKS.includes(c) && !(c === 'violated' && sandbox.openapiViolated))
}

/** Whether the run's sandbox holds one of the rule's checks: its `violated`, with the sandbox `openapi` check in the run. */
export function sandboxHolds(rule: OpenApiRule, sandbox: SandboxHolds): boolean {
  return sandbox.openapiViolated === true && (rule.checks ?? OPENAPI_CHECKS).includes('violated')
}

/** The specs one checkout read for the head's `openapi` rules: `loadPolicySpecs`'s answer. */
export interface SpecRead {
  specs: ReadonlyMap<string, OpenApiSpec>
  errors: readonly OpenApiSpecError[]
}

/**
 * The specs the gate read from each checkout. `baseAbsent` lists the named files base doesn't
 * have at all; base is held to head's copy of each (formal-proofs.md section 7). A named file
 * neither read nor absent couldn't be read.
 */
export interface GateSpecs {
  head: SpecRead
  base: SpecRead
  baseAbsent: readonly string[]
}

/** What a refuted `openapi` check names: the operation for `unimplemented`, the route for `undeclared`. */
export interface OpenApiWitness {
  check: 'unimplemented' | 'undeclared'
  service: string
  /** The spec the rule names. */
  spec: string
  method: string
  template: string
  operationId?: string
  /** Where the operation is declared (`unimplemented`). */
  file?: string
  line?: number
  /** The route's node id (`undeclared`). */
  route?: string
}

interface Entry {
  id: number
  key: number
}

interface SideData {
  ops: Entry[]
  routes: Entry[]
  pairs: Array<[number, number]>
  /** What each key of an unmatched head entry names, for the witness. */
  opAt: Map<number, OpenApiOperation>
  routeAt: Map<number, ServiceRoute>
  service?: string
}

export interface OpenApiPlan {
  /** The Lean defs: `sb<i>` and `sh<i>` for each encoded rule, and `specRules`. Empty when none is encoded. */
  source: string
  /** The rules Lean holds checks of, in `specRules` order. */
  rules: OpenApiPolicy[]
  /** Rules this run can't encode at all, with why, worded to follow `<id> (openapi: `. */
  unencoded: Array<{ policy: OpenApiPolicy; why: string }>
  /** Notes for the detail: specs base doesn't have, held to head's copy. */
  notes: string[]
  /** Each key's violation suffix after `<check>:`, by its number in Lean. */
  keyNames: readonly string[]
  /** The witness for a new divergence Lean named, by rule index, check and key. */
  witness(rule: number, check: 'unimplemented' | 'undeclared', key: number): OpenApiWitness | null
}

const LEAN_SIDE = 'NeatProofs.OpenApi.Side'

function readable(read: SpecRead, file: string): OpenApiSpec | undefined {
  return read.specs.get(file)
}

function whyUnread(read: SpecRead, file: string): string {
  return read.errors.some((e) => e.file === file) ? 'could not be read' : 'was not read'
}

/** The violation key an operation or route raises under a rule, as `policy.ts` writes it after `<policyId>:<check>:`. */
export function openApiKey(service: string, method: string, template: string): string {
  return `${service}:${method} ${normalizePathTemplate(template)}`
}

function sideOf(
  graph: NeatGraph,
  keys: Interner,
  rule: OpenApiRule,
  service: string | undefined,
  specs: ReadonlyMap<string, OpenApiSpec>,
  covering: ReadonlyMap<string, ReadonlyMap<string, OpenApiSpec>>,
  routes: ReturnType<typeof routesByService>,
): SideData {
  const empty: SideData = { ops: [], routes: [], pairs: [], opAt: new Map(), routeAt: new Map() }
  if (service === undefined) return empty
  const file = normalizeSpecPath(rule.spec)
  const checks = new Set(rule.checks ?? OPENAPI_CHECKS)
  // Every named spec covering the service decides whether a route is declared, as in specFindings.
  const covers = [...(covering.get(service) ?? new Map<string, OpenApiSpec>()).values()].sort((a, b) => a.file.localeCompare(b.file))
  const allOps = covers.flatMap((spec) => spec.operations.map((op) => ({ op, file: spec.file })))
  const serviceRoutes = serviceRoutesOf(graph, service, routes)
  const out: SideData = { ...empty, opAt: new Map(), routeAt: new Map(), service }
  if (checks.has('unimplemented') && specs.has(file)) {
    allOps.forEach(({ op, file: f }, id) => {
      if (f !== file) return
      const key = keys.of(openApiKey(service, op.method, op.template))
      out.ops.push({ id, key })
      out.opAt.set(id, op)
    })
  }
  if (checks.has('undeclared')) {
    serviceRoutes.forEach((r, id) => {
      if (!isJudgedRoute(r)) return
      out.routes.push({ id, key: keys.of(openApiKey(service, r.node.method, r.node.pathTemplate)) })
      out.routeAt.set(id, r)
    })
  }
  if (out.ops.length > 0 || out.routes.length > 0) {
    allOps.forEach(({ op }, o) => {
      serviceRoutes.forEach((r, ri) => {
        if (operationMatches(op, service, r.node)) out.pairs.push([o, ri])
      })
    })
  }
  return out
}

function leanSide(d: SideData): string {
  const entries = (es: Entry[]) => es.map((e) => `⟨${e.id}, ${e.key}⟩`).join(', ')
  return `\n  ops := [${entries(d.ops)}]\n  routes := [${entries(d.routes)}]\n  pairs := [${d.pairs.map(([o, r]) => `(${o}, ${r})`).join(', ')}]`
}

/**
 * The `openapi` rules of `policies`, planned for the gate's proof. `specs` is what each
 * checkout read; without it no `openapi` rule can be encoded. A rule is left unencoded when
 * its spec couldn't be read in head, or base has it and couldn't read it; when it checks
 * `undeclared` for a service a spec that couldn't be read also covers, on either side; and
 * when it names no service and no ServiceNode in head contains its spec, where it would hold
 * vacuously.
 */
export function openApiPlan(input: { base: NeatGraph; head: NeatGraph; policies: readonly Policy[]; specs?: GateSpecs }): OpenApiPlan {
  const all = input.policies.filter(isOpenApiPolicy)
  const plan: OpenApiPlan = { source: '', rules: [], unencoded: [], notes: [], keyNames: [], witness: () => null }
  if (all.length === 0) return plan
  const specs = input.specs
  if (!specs) {
    for (const p of all) {
      if (unheldChecks(p.rule).length < (p.rule.checks ?? OPENAPI_CHECKS).length) plan.unencoded.push({ policy: p, why: 'its spec was not read' })
    }
    return plan
  }

  const files = [...new Set(all.map((p) => normalizeSpecPath(p.rule.spec)))].sort()
  // Base is held to head's copy of a spec it doesn't have (formal-proofs.md section 7).
  const absent = new Set(specs.baseAbsent.map(normalizeSpecPath))
  const baseSpecs = new Map(specs.base.specs)
  for (const file of files) {
    if (!absent.has(file) || baseSpecs.has(file)) continue
    const copy = readable(specs.head, file)
    if (copy) {
      baseSpecs.set(file, copy)
      plan.notes.push(`base has no ${file}, so base is held to head's copy`)
    }
  }
  const sides = {
    head: { graph: input.head, specs: specs.head.specs as ReadonlyMap<string, OpenApiSpec>, read: specs.head, name: 'head' },
    base: { graph: input.base, specs: baseSpecs as ReadonlyMap<string, OpenApiSpec>, read: specs.base, name: 'base' },
  }
  const serviceOf = (graph: NeatGraph, p: OpenApiPolicy) => p.rule.service ?? specOwner(graph, normalizeSpecPath(p.rule.spec))

  // Per side: the specs covering each service, and the services a spec that couldn't be read covers.
  const view = (side: typeof sides.head) => {
    const covering = new Map<string, Map<string, OpenApiSpec>>()
    const tainted = new Map<string, string>()
    for (const p of all) {
      const file = normalizeSpecPath(p.rule.spec)
      const service = serviceOf(side.graph, p)
      if (service === undefined) continue
      const spec = side.specs.get(file)
      if (spec) {
        const m = covering.get(service) ?? new Map<string, OpenApiSpec>()
        m.set(file, spec)
        covering.set(service, m)
      } else if (side.name === 'head' || !absent.has(file)) {
        if (!tainted.has(service)) tainted.set(service, file)
      }
    }
    return { covering, tainted, routes: routesByService(side.graph) }
  }
  const views = { head: view(sides.head), base: view(sides.base) }

  const keys = new Interner()
  const encoded: Array<{ policy: OpenApiPolicy; base: SideData; head: SideData }> = []
  for (const p of all) {
    const file = normalizeSpecPath(p.rule.spec)
    const checks = (p.rule.checks ?? OPENAPI_CHECKS).filter((c) => LEAN_OPENAPI_CHECKS.includes(c))
    if (checks.length === 0) continue
    const why = (() => {
      if (!sides.head.specs.has(file)) return `${file} ${whyUnread(specs.head, file)} in head`
      if (!sides.base.specs.has(file)) return `${file} ${whyUnread(specs.base, file)} in base`
      const headService = serviceOf(input.head, p)
      if (headService === undefined) return `no service in head contains ${file}, so the rule would hold vacuously`
      if (checks.includes('undeclared')) {
        for (const side of ['head', 'base'] as const) {
          const service = side === 'head' ? headService : serviceOf(input.base, p)
          const bad = service === undefined ? undefined : views[side].tainted.get(service)
          if (bad !== undefined) return `undeclared for ${service} needs ${bad}, which ${whyUnread(sides[side].read, bad)} in ${side}`
        }
      }
      return undefined
    })()
    if (why !== undefined) {
      plan.unencoded.push({ policy: p, why })
      continue
    }
    const data = (side: 'head' | 'base') =>
      sideOf(sides[side].graph, keys, p.rule, serviceOf(sides[side].graph, p), sides[side].specs, views[side].covering, views[side].routes)
    encoded.push({ policy: p, head: data('head'), base: data('base') })
  }
  if (encoded.length === 0) return plan

  plan.rules = encoded.map((e) => e.policy)
  plan.keyNames = keys.names
  plan.source =
    encoded.map((e, i) => `def sb${i} : ${LEAN_SIDE} where${leanSide(e.base)}\n\ndef sh${i} : ${LEAN_SIDE} where${leanSide(e.head)}\n`).join('\n') +
    `\ndef specRules : List (${LEAN_SIDE} × ${LEAN_SIDE}) := [${encoded.map((_, i) => `(sb${i}, sh${i})`).join(', ')}]\n\n`
  plan.witness = (rule, check, key) => {
    const e = encoded[rule]
    if (!e) return null
    const head = e.head
    const matched = (which: 0 | 1, id: number) => head.pairs.some((p) => p[which] === id)
    const spec = normalizeSpecPath(e.policy.rule.spec)
    if (check === 'unimplemented') {
      const entry = head.ops.find((o) => o.key === key && !matched(0, o.id))
      const op = entry && head.opAt.get(entry.id)
      if (!op) return null
      return {
        check,
        service: head.service!,
        spec,
        method: op.method,
        template: op.template,
        ...(op.operationId !== undefined ? { operationId: op.operationId } : {}),
        file: op.file,
        line: op.line,
      }
    }
    const entry = head.routes.find((r) => r.key === key && !matched(1, r.id))
    const r = entry && head.routeAt.get(entry.id)
    if (!r) return null
    return { check, service: head.service!, spec, method: r.node.method, template: r.node.pathTemplate, route: r.id }
  }
  return plan
}

/** The Lean claim a new divergence makes, in the plain terms of `OpenApi.lean`, and the proof the kernel checks at mask speed. */
export function openApiClaim(rule: number, check: 'unimplemented' | 'undeclared', key: number): { statement: string; proof: string } {
  return {
    statement: `(NeatProofs.OpenApi.${check} sh${rule} ${key} && !NeatProofs.OpenApi.${check} sb${rule} ${key}) = true`,
    proof: `NeatProofs.OpenApi.new_${check} (by decide +kernel)`,
  }
}

/** One line naming a witness, for the condition's detail. Names, methods, templates, files and lines only. */
export function describeOpenApiWitness(w: OpenApiWitness): string {
  return w.check === 'unimplemented'
    ? `unimplemented ${w.method} ${w.template}${w.operationId ? ` (${w.operationId})` : ''}, declared at ${w.file}:${w.line}, has no route in ${w.service}`
    : `undeclared ${w.method} ${w.template} (${w.route}) is served by ${w.service} and not declared in ${w.spec}`
}

/** What to change (formal-proofs.md section 7). */
export function openApiFix(w: OpenApiWitness): string {
  return w.check === 'unimplemented'
    ? `Implement ${w.method} ${w.template} in ${w.service}, or take it out of ${w.spec} if ${w.service} no longer offers it.`
    : `Declare ${w.method} ${w.template} in ${w.spec}, or remove the route from ${w.service} if it should not be served.`
}

/** The node a witness is about: the service for `unimplemented`, the route for `undeclared`. */
export function openApiSubject(w: OpenApiWitness): string {
  return w.route ?? serviceId(w.service)
}
