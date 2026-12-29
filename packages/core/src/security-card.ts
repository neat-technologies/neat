import type { DependencyNode, GraphEdge, GraphNode, SecurityCard, ServiceNode } from '@neat.is/types'
import { EdgeType, NodeType, Provenance, SecurityCardSchema, fileId, isDependencySymbolId, parseInfraId, securityCardId, symbolId } from '@neat.is/types'
import type { NeatGraph } from './graph.js'
import type { AdvisoryMatch, AdvisorySnapshot } from './advisories/match.js'
import { fixActionFor, reconcileDepFixActions } from './advisories/fix-action.js'
import { advisorySymbolTargets, changedTargetSets } from './security/fix-diff-targets.js'
import { GO_STDLIB } from './extract/dependencies/go-mod.js'
import { callsIntoPackage, dependsOnEdge, importersOf, instrumented, reachPath } from './security/reachability.js'
import { headlineFor } from './security/presentation.js'
import { workflowStepUse } from './security/workflow-steps.js'
import { evaluatePrecondition, type PreconditionResult } from './security/precondition.js'

// The reachability ladder, fix-diff target resolution, headline and ranking each
// live in ./security/*; the fix-action compute is in ./advisories/fix-action. The
// public names stay reachable from here, re-exported below, so callers import them
// from './security-card.js' as before.
export { isImportedDependency, reachPath } from './security/reachability.js'
export { highestLevel, rankSecurityCards } from './security/presentation.js'

// The security card (ADR-274, security-card.md). Pure composition: a function of
// the graph, one advisory match and the snapshot it came from. No I/O, no clock,
// no mutation, no model. The ladder goes as high as merged evidence supports
// today: `present` from DEPENDS_ON, `imported` from first-party IMPORTS edges.
// `reachable-static` (a CALLS path into the fix-diff's changed set) and
// `reachable-observed` (instrumentation scope, stack frames) need producers that
// haven't landed, so no card claims them yet.

export const PRECONDITIONS_UNCHECKED =
  "The advisory's preconditions (the options it needs, the input that triggers it) are not checked, so reaching this code does not show the vulnerability can be triggered."
export const INPUT_PRECONDITION_UNCHECKED =
  "Whether input that triggers the vulnerability reaches this call is not checked, so reaching this code does not show the vulnerability can be triggered."

type PathHop = NonNullable<SecurityCard['reachability']['path']>[number]

/**
 * The card for one advisory match in one service, or null when the service
 * doesn't depend on that version or the advisory isn't in the snapshot.
 */
export interface SecurityCardContext {
  // Dependency versions whose code the caller tried to load and found no
  // installed copy of (dependency-inventory.md §5). Lets an `imported` card say
  // "not installed" instead of the generic "code not in the graph".
  notInstalled?: ReadonlySet<string>
}

export function buildSecurityCard(
  graph: NeatGraph,
  match: AdvisoryMatch,
  snapshot: AdvisorySnapshot,
  serviceId: string,
  context: SecurityCardContext = {},
): SecurityCard | null {
  const advisory = snapshot.advisories.find((a) => a.id === match.advisoryId)
  if (!advisory || !graph.hasNode(match.dependencyId) || !graph.hasNode(serviceId)) return null
  const dep = graph.getNodeAttributes(match.dependencyId) as GraphNode
  const svc = graph.getNodeAttributes(serviceId) as GraphNode
  if (dep.type !== NodeType.DependencyNode || svc.type !== NodeType.ServiceNode) return null
  const edge = dependsOnEdge(graph, serviceId, match.dependencyId)
  if (!edge) return null
  const depNode = dep as DependencyNode
  const serviceName = (svc as ServiceNode).name

  const isStdlib = depNode.ecosystem === 'Go' && depNode.name === GO_STDLIB
  const ownEntries = advisory.affected.filter((a) => a.ecosystem === depNode.ecosystem && a.name === depNode.name)
  // The standard library is one node for every package in it, so a stdlib finding
  // concerns a service only through the packages the advisory names (OSV
  // imports[].path). An advisory that names none falls back to any stdlib import.
  const stdlibPaths = isStdlib ? new Set(ownEntries.flatMap((a) => a.importPaths ?? [])) : null
  const importers = importersOf(graph, serviceName, match.dependencyId, stdlibPaths && stdlibPaths.size > 0 ? stdlibPaths : undefined)
  const fixDiff = advisory.fixDiff
  const codeInGraph = graph.outNeighbors(match.dependencyId).some(isDependencySymbolId)
  // The functions the advisory names for this package are its own statement of the
  // vulnerable code: when it names any, they are the targets and the fix diff is not
  // consulted (ADR-290 decision 5). Otherwise the fix diff decides (§2b, §2c).
  // Every record folded into this advisory counts: a GO- record names symbols where
  // its GHSA alias for the same issue doesn't, and either may be the primary.
  const named = [
    ...new Set(ownEntries.flatMap((a) => a.symbols ?? [])),
  ]
  const bySymbols = named.length > 0 && codeInGraph
  const sets = bySymbols
    ? { strong: advisorySymbolTargets(graph, depNode, named), weak: new Set<string>() }
    : fixDiff && codeInGraph
      ? changedTargetSets(graph, depNode, fixDiff)
      : { strong: new Set<string>(), weak: new Set<string>() }
  const targets = new Set([...sets.strong, ...sets.weak])
  // A path to the advisory's own change (a fix-commit symbol, or one the advisory
  // names) first; only without one, a path to the rest of the release's changes,
  // which grades lower because it may be an unrelated change (§2c).
  // The Go stdlib has no symbols in the graph: a call into a function the advisory
  // names is an edge to the stdlib node itself, naming its callee (ADR-290 decision 6).
  const stdlibHop = isStdlib && importers.length > 0 && named.length > 0 ? stdlibCallInto(graph, serviceName, match.dependencyId, new Set(named)) : null
  // An n8n advisory about a node reaches the workflow steps of that type (§2f), whether
  // or not any first-party file imports n8n.
  const n8n = workflowStepUse(graph, advisory, depNode, serviceName)
  // The targets are what the advisory names: functions, as symbols in the graph or as
  // stdlib callees, or the n8n node types it is about.
  const curated = bySymbols || (isStdlib && named.length > 0) || !!n8n?.hop
  const strongHops: PathHop[] | null = n8n?.hop
    ? [n8n.hop]
    : stdlibHop
      ? [hopOf(stdlibHop)]
      : importers.length > 0 && sets.strong.size > 0
        ? hopsOf(reachPath(graph, serviceName, match.dependencyId, sets.strong))
        : null
  const weakHops = !strongHops && importers.length > 0 && sets.weak.size > 0 ? hopsOf(reachPath(graph, serviceName, match.dependencyId, sets.weak)) : null
  const path = strongHops ?? weakHops
  // A path to the advisory's own change, checked against the option guards that
  // change runs under (§2d, ADR-292). Only a fix commit's hunks carry guards.
  const precondition: PreconditionResult | null =
    strongHops && !n8n?.hop && fixDiff?.fixScope === 'fix-commit' && fixDiff.preconditions
      ? evaluatePrecondition(graph, serviceName, match.dependencyId, sets.strong, fixDiff.preconditions)
      : null
  const level = strongHops
    ? precondition?.status === 'unmet'
      ? 'precondition-unmet'
      : 'reachable-static'
    : weakHops
      ? 'reachable-release-change'
      : importers.length > 0
        ? 'imported'
        : 'present'
  const limits: string[] = []
  if (depNode.ecosystem === 'Go' && depNode.name === GO_STDLIB) {
    // ADR-290 decision 6: the stdlib version comes from go.mod, not the binary.
    limits.push(
      `The Go version (${depNode.version}) is inferred from go.mod: its toolchain line, else its go line as a minimum. The toolchain that actually builds the service may be newer, in which case this finding may not apply.`,
    )
  }
  if (level === 'reachable-release-change') {
    limits.push(
      fixDiff?.fixScope === 'release' && (advisory.fixCommits?.length ?? 0) > 0
        ? "The advisory's fix commit could not be read or matched to the release, and the advisory does not name the code this call reaches. The fix release also carries changes unrelated to this advisory, so this may not be the code the advisory is about."
        : 'The advisory names no fix commit and does not name the code this call reaches. The fix release also carries changes unrelated to this advisory, so this may not be the code the advisory is about.',
    )
  }
  if (precondition && precondition.sites.length > 0) {
    const where = (v: string) =>
      precondition.sites
        .filter((x) => x.verdict === v)
        .map((x) => `${x.file}:${x.line}`)
        .join(', ')
    if (precondition.status === 'unmet') {
      limits.push(
        `The code the fix changed runs only when ${precondition.guards}. Every resolved call site that reaches it was read and none meets that, every file that imports the package has a resolved call into it, and none uses it any other way (${precondition.sites.map((x) => `${x.file}:${x.line}: ${x.detail}`).join('; ')}). Options are read from the call's literal arguments merged over the library's defaults; a value set elsewhere at runtime (a global default, a wrapper) is not seen.`,
      )
    } else if (precondition.status === 'met') {
      limits.push(`The code the fix changed runs only when ${precondition.guards}, and that holds at ${where('met')}.`)
    } else if (precondition.reason === 'unresolved-importer') {
      limits.push(
        `Precondition could not be checked: the code the fix changed runs only when ${precondition.guards}, and no resolved call site meets that, but ${precondition.unresolved?.join(', ')} import${precondition.unresolved?.length === 1 ? 's' : ''} or use${precondition.unresolved?.length === 1 ? 's' : ''} the package in a way NEAT did not resolve as a call (no resolved call, or the package passed around as a value), so a use there could set it.`,
      )
    } else if (precondition.reason === 'unreadable-call-site') {
      limits.push(
        `Precondition could not be checked: the code the fix changed runs only when ${precondition.guards}, and the options at ${where('unreadable')} are not literals NEAT can read.`,
      )
    }
  }
  if (level === 'imported' && isStdlib) {
    limits.push(
      named.length > 0
        ? 'No call from first-party code to a function the advisory names was found. Calls on methods of standard-library types (such as Certificate.Verify), through function values and through reflection are not resolved, so this does not show the code is unreachable.'
        : "The advisory names no functions and the standard library's source is not read, so reachability past the import is unknown.",
    )
  } else if (level === 'imported') {
    if (!fixDiff && named.length === 0) limits.push('The fix release has not been diffed, so there is no changed code to reach; reachability past the import is unknown.')
    else if (!codeInGraph && context.notInstalled?.has(match.dependencyId)) {
      limits.push(
        `No installed copy of ${depNode.name} ${depNode.version} was found under the scanned directory, so its code was not read and reachability past the import is unknown. Install the project's dependencies and scan again to grade past the import; this does not show the code is unreachable.`,
      )
    } else if (!codeInGraph) limits.push("The package's own code is not in the graph, so reachability past the import is unknown.")
    else if (targets.size === 0) {
      limits.push(
        bySymbols
          ? 'None of the functions the advisory names exists under the same package and name in the installed version.'
          : 'None of the code the fix changed exists under the same file and name in the installed version.',
      )
    }
    else if (!callsIntoPackage(graph, serviceName, match.dependencyId)) {
      // The search never got into the package, which is a different statement
      // from "it got in and found no way to the changed code".
      limits.push(
        "No call from first-party code into this package was resolved, so its code was never searched. That is what an entry file whose exports are not read looks like (a bundled build, a re-export from another package), as well as use only through objects, dynamic requires or templates. It does not show the code is unreachable.",
      )
    } else {
      limits.push(
        bySymbols
          ? 'No call path from first-party code to a function the advisory names was found. Calls on interfaces, promoted methods and function values are not resolved, so this does not show the code is unreachable.'
          : 'No call path from first-party code to code changed in the fix was found. Calls on objects (method dispatch), dynamic requires, re-exports from other packages and calls made from templates are not resolved, so this does not show the code is unreachable.',
      )
    }
  }
  if (n8n) limits.push(...n8n.limits)
  // Last, after the specific reasons. A reachable card is a call path, not a triggered
  // vulnerability, so every reachable level says which preconditions weren't checked.
  // Where the option-guard check (security-card.md §2d, ADR-292) ran and the guard is
  // met, the options half is checked, and only the triggering input is left.
  if (level.startsWith('reachable')) {
    limits.push(precondition?.status === 'met' ? INPUT_PRECONDITION_UNCHECKED : PRECONDITIONS_UNCHECKED)
  }

  // An advisory every entry of which is limited to some operating systems (OSV goos) is
  // graded against the OS the service builds for, read from its Dockerfile's image
  // (security-card.md §2e). Without a Dockerfile NEAT can't tell, and the card counts.
  const limited = ownEntries.length > 0 && ownEntries.every((a) => (a.goos?.length ?? 0) > 0)
  const goos = limited ? [...new Set(ownEntries.flatMap((a) => a.goos ?? []))].sort() : []
  let platform: SecurityCard['reachability']['platform']
  if (goos.length > 0) {
    const target = serviceTargetOs(graph, serviceName)
    const only = goos.join(', ')
    if (!target) {
      platform = { goos }
      limits.push(`The advisory applies only on ${only}. NEAT could not tell which OS ${serviceName} builds for (no Dockerfile in its directory, or an image it can't read, such as a build arg), so the finding counts.`)
    } else {
      const applies = goos.includes(target.os)
      platform = { goos, target, applies }
      limits.push(
        applies
          ? `The advisory applies only on ${only}, and ${serviceName} builds for ${target.os} (its Dockerfile's image, ${target.image}).`
          : `The advisory applies only on ${only}, and ${serviceName} builds for ${target.os} (its Dockerfile's image, ${target.image}), so it does not apply here. Shown, not counted.`,
      )
    }
  }

  const card: Omit<SecurityCard, 'headline'> = {
    kind: 'security',
    id: securityCardId(advisory.id, match.dependencyId, serviceId),
    service: serviceName,
    advisory: {
      id: advisory.id,
      aliases: [...advisory.aliases],
      summary: advisory.summary,
      severity: { label: advisory.severity.label, ...(advisory.severity.cvss ? { cvss: advisory.severity.cvss } : {}) },
      cwe: [...advisory.cwe],
      ...(advisory.published ? { published: advisory.published } : {}),
      modified: advisory.modified,
      asOf: match.asOf,
    },
    dependency: {
      id: match.dependencyId,
      ecosystem: depNode.ecosystem,
      name: depNode.name,
      version: depNode.version,
      scope: edge.dependency?.scope ?? 'direct',
      dev: edge.dependency?.dev ?? false,
      introducedBy: [...(edge.dependency?.introducedBy ?? [])],
      manifest: { file: edge.evidence?.file ?? '', ...(edge.evidence?.line !== undefined ? { line: edge.evidence.line } : {}) },
    },
    fix: {
      fixedIn: match.fixedIn.length ? [...match.fixedIn] : null,
      // Base action for this one advisory; reconcileDepFixActions aggregates a
      // dependency's advisories into one shared target over the full card set.
      action: fixActionFor({
        fixedInByAdvisory: [match.fixedIn],
        installed: depNode.version,
        ecosystem: depNode.ecosystem,
        scope: edge.dependency?.scope ?? 'direct',
        introducedBy: [...(edge.dependency?.introducedBy ?? [])],
      }),
    },
    reachability: {
      level,
      grain: curated || fixDiff ? 'symbol' : 'package',
      grainSource: curated ? 'curated' : fixDiff ? 'fix-diff' : 'package',
      changedInFix: (fixDiff?.changed ?? []).map((c) => ({
        symbol: c.symbol,
        file: c.file,
        namedInAdvisory: c.namedInAdvisory,
        ...(fixDiff?.fixScope === 'fix-commit' ? { inFixCommit: c.inFixCommit === true } : {}),
      })),
      ...(fixDiff ? { fixScope: fixDiff.fixScope ?? 'release' } : {}),
      importers,
      path,
      observed: [],
      supporting: [],
      ...(precondition && (precondition.status !== 'unchecked' || precondition.reason === 'unreadable-call-site' || precondition.reason === 'unresolved-importer')
        ? { precondition: { status: precondition.status, guards: precondition.guards, sites: precondition.sites } }
        : {}),
      ...(platform ? { platform } : {}),
      ...(n8n?.use ? { workflowSteps: n8n.use } : {}),
      method: 'call-graph, no dataflow',
      limits,
    },
    coverage: { instrumented: instrumented(graph, serviceId, serviceName) },
  }
  return SecurityCardSchema.parse({ ...card, headline: headlineFor(card) })
}

/**
 * One shared fix target per dependency across its advisories (ADR-274 fix loop),
 * with each headline rewritten from the reconciled action. The headline is
 * composed per advisory in buildSecurityCard, before the full card set exists, so
 * without the rewrite it would name the advisory's own fix while `fix.action`
 * names the reconciled one.
 */
export function reconcileSecurityCards(cards: SecurityCard[], snapshot: AdvisorySnapshot): SecurityCard[] {
  return reconcileDepFixActions(cards, snapshot).map((c) => ({ ...c, headline: headlineFor(c) }))
}

/** One card per service that depends on the matched version, in service-id order. */
export function buildSecurityCards(
  graph: NeatGraph,
  match: AdvisoryMatch,
  snapshot: AdvisorySnapshot,
  context: SecurityCardContext = {},
): SecurityCard[] {
  if (!graph.hasNode(match.dependencyId)) return []
  const services = new Set<string>()
  graph.forEachInEdge(match.dependencyId, (_e, attrs, source) => {
    if ((attrs as GraphEdge).type === EdgeType.DEPENDS_ON) services.add(source)
  })
  return [...services]
    .sort()
    .map((s) => buildSecurityCard(graph, match, snapshot, s, context))
    .filter((c): c is SecurityCard => c !== null)
}

function hopOf(e: GraphEdge): PathHop {
  return { from: e.source, to: e.target, provenance: Provenance.EXTRACTED, ...(e.callee ? { callee: e.callee } : {}) }
}

function hopsOf(edges: GraphEdge[] | null): PathHop[] | null {
  return edges ? edges.map(hopOf) : null
}

// A Docker image name that is a Windows image. Every other image runs on Linux.
const WINDOWS_IMAGE = /windows|nanoserver|servercore/i

// The OS a service builds for, from the image its Dockerfile runs on (the RUNS_ON edge
// the Dockerfile extractor draws). Null without a Dockerfile, or with images that
// disagree.
function serviceTargetOs(graph: NeatGraph, serviceName: string): { os: string; image: string } | null {
  const dockerfile = fileId(serviceName, 'Dockerfile')
  if (!graph.hasNode(dockerfile)) return null
  const found: Array<{ os: string | null; image: string }> = []
  graph.forEachOutEdge(dockerfile, (_id, attrs, _source, target) => {
    const e = attrs as GraphEdge
    if (e.type !== EdgeType.RUNS_ON) return
    const image = parseInfraId(target)
    if (image?.kind !== 'container-image') return
    found.push({ os: imageOs(image.name), image: image.name })
  })
  if (found.length === 0 || found.some((f) => f.os === null || f.os !== found[0]!.os)) return null
  return found[0] as { os: string; image: string }
}

// The OS an image name says, or null when the name can't be read. A build arg
// (`FROM ${BASE}`) could be any image. The Dockerfile reader records the first word
// after FROM, so `FROM --platform=... img` arrives as the flag: a literal platform
// names its OS, and an arg (`$BUILDPLATFORM`) can't be read. When in doubt the card
// counts.
function imageOs(name: string): string | null {
  if (name.includes('$')) return null
  const platform = /^--platform=([a-z0-9]+)\//i.exec(name)
  if (platform) return platform[1]!.toLowerCase() === 'windows' ? 'windows' : platform[1]!.toLowerCase() === 'linux' ? 'linux' : null
  if (name.startsWith('-')) return null
  return WINDOWS_IMAGE.test(name) ? 'windows' : 'linux'
}

// A first-party symbol of this service calling a stdlib function the advisory names:
// an EXTRACTED CALLS edge into the stdlib node whose callee is named. The smallest edge
// id wins, so the card is stable across runs.
function stdlibCallInto(graph: NeatGraph, serviceName: string, depId: string, named: ReadonlySet<string>): GraphEdge | null {
  const prefix = symbolId(serviceName, "", "").slice(0, -1)
  let best: GraphEdge | null = null
  graph.forEachInEdge(depId, (id, attrs, source) => {
    const e = attrs as GraphEdge
    if (e.type !== EdgeType.CALLS || e.provenance !== Provenance.EXTRACTED || !e.callee || !named.has(e.callee)) return
    if (!source.startsWith(prefix)) return
    if (!best || id < best.id) best = e
  })
  return best
}
