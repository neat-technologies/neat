// Pure graph logic for the NEAT PR action — no dependencies, so it runs and
// tests with plain Node. Given two NEAT `graph.json` snapshots (a PR's base and
// head), it computes what the graph gained/lost and the blast radius of the
// changed files, and renders the sticky PR comment.

import { readFileSync } from 'node:fs'

export const MARKER = '<!-- neat-action:graph-impact -->'

const shortId = (id) => String(id).split(':').slice(-1)[0]
const fence = (s) => '`' + s + '`'

// Load a NEAT snapshot (graph.json). Nodes/edges live under `.graph` (graphology
// export); tolerate a flat shape too.
export function loadGraph(path) {
  return graphFromExport(JSON.parse(readFileSync(path, 'utf8')))
}

// The same shape from an already-parsed snapshot or a graphology `export()` —
// what a host holding the graph in memory passes instead of a file path.
export function graphFromExport(raw) {
  const g = raw.graph ?? raw
  const nodes = new Map((g.nodes ?? []).map((n) => [n.key, n.attributes ?? {}]))
  const edges = (g.edges ?? []).map((e) => ({
    key: e.key,
    source: e.source,
    target: e.target,
    ...(e.attributes ?? {}),
  }))
  return { nodes, edges }
}

const namesByType = (entries, type) =>
  entries.filter(([, a]) => a.type === type).map(([k, a]) => a.name ?? shortId(k))

// A page a web framework declares (RouteNode.page). The comment is about what clients call, so a
// page is neither an added or removed route nor scanned for observed breaks (action-hosted-seam.md).
const isPage = (attrs) => attrs.type === 'RouteNode' && attrs.page === true

// The route/table delta between base and head, keyed on node id.
export function diffGraphs(base, head) {
  const added = [...head.nodes].filter(([k, a]) => !base.nodes.has(k) && !isPage(a))
  const removed = [...base.nodes].filter(([k, a]) => !head.nodes.has(k) && !isPage(a))
  return {
    routesAdded: namesByType(added, 'RouteNode'),
    routesRemoved: namesByType(removed, 'RouteNode'),
    tablesAdded: namesByType(added, 'InfraNode'),
    tablesRemoved: namesByType(removed, 'InfraNode'),
  }
}

// Map changed paths (repo-relative) to FileNode ids, matching a FileNode's
// service-relative `path` as a suffix so it works in both flat and monorepo repos.
// Each service's directory relative to the scanned checkout ('' at its root), from the
// ServiceNode's own `repoPath`, keyed by the name its FileNodes carry.
export function serviceRoots(graph) {
  const roots = new Map()
  for (const [, attrs] of graph.nodes) {
    if (attrs.type !== 'ServiceNode' || typeof attrs.repoPath !== 'string') continue
    const rel = attrs.repoPath.split('\\').join('/')
    roots.set(attrs.name, rel === '.' ? '' : rel)
  }
  return roots
}

// `git diff --name-only` paths are relative to the checkout root, while a graph
// extracted at `scan-path` holds paths relative to that directory. Re-base each path
// onto the scan directory and drop the ones outside it.
export function pathsUnderScan(changedPaths, scanPath) {
  const dir = (scanPath ?? '').split('\\').join('/').replace(/^(\.\/)+/, '').replace(/\/+$/, '')
  if (dir === '' || dir === '.') return [...changedPaths]
  const prefix = `${dir}/`
  return changedPaths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length))
}

// A changed path matches a file only at its own service's root: the service's
// `repoPath` plus the file's service-relative path. So a file that shares a relative
// path with another service's file is never counted there (#1854). A service with no
// `repoPath` (an older graph) falls back to matching any file the path ends with.
export function changedFileNodeIds(graph, changedPaths) {
  const ids = []
  const changed = new Set(changedPaths)
  const roots = serviceRoots(graph)
  for (const [key, attrs] of graph.nodes) {
    if (attrs.type !== 'FileNode' || !attrs.path) continue
    const root = roots.get(attrs.service)
    if (root !== undefined) {
      if (changed.has(root ? `${root}/${attrs.path}` : attrs.path)) ids.push(key)
    } else if (changedPaths.some((c) => c === attrs.path || c.endsWith('/' + attrs.path))) ids.push(key)
  }
  return ids
}

// Every node id the PR adds or removes — what the divergence findings are
// filtered against. With no base graph, everything in head counts.
export function changedNodeIds(base, head) {
  if (!base) return [...head.nodes.keys()]
  return [
    ...[...head.nodes.keys()].filter((k) => !base.nodes.has(k)),
    ...[...base.nodes.keys()].filter((k) => !head.nodes.has(k)),
  ]
}

// Keep the divergences that involve a node this PR changed, and format them.
// `data` is a host's /graph/divergences response (or the same result in
// memory); tolerant of its shape.
export function formatDivergences(data, changedIds) {
  const findings = Array.isArray(data)
    ? data
    : (data?.divergences ?? data?.findings ?? data?.items ?? [])
  const changed = new Set(changedIds)
  return findings
    .filter((f) => changed.has(f.source) || changed.has(f.target) || changed.has(f.nodeId))
    .slice(0, 10)
    .map((f) => {
      const kind = f.kind || f.type || 'divergence'
      const s = shortId(f.source ?? f.nodeId ?? '')
      const t = f.target ? ' → `' + shortId(f.target) + '`' : ''
      const why = f.reason || f.message || ''
      return `${kind}: \`${s}\`${t}${why ? ': ' + why : ''}`
    })
}

// Turn one node's /graph/observed-dependencies answer into an observed break,
// or null when production doesn't run the node. A node the OTel layer has seen
// (as caller or callee) is one production is live on, so removing or changing
// it is a break. Counts are reported as they come; nothing is invented.
export function observedBreakFrom(node, data) {
  const observed = Boolean(data?.observed)
  const dependentCount = Number(data?.inboundObservedCount ?? 0)
  const callCount = Array.isArray(data?.dependencies) ? data.dependencies.length : 0
  if (!observed && dependentCount === 0 && callCount === 0) return null
  // Node-level inbound block (ADR-190): how hard and how recently production
  // hits this node. New keys — never overwrite callCount (outbound deps) or
  // dependentCount (inbound edge count). Present only when the host serves
  // them; absent → the renderer degrades to counts and fabricates nothing.
  const inboundVolume = typeof data.inboundVolume === 'number' ? data.inboundVolume : undefined
  const window = typeof data.window === 'string' ? data.window : undefined
  const inboundLastObserved =
    typeof data.inboundLastObserved === 'string' ? data.inboundLastObserved : undefined
  return {
    id: node.id,
    type: node.type,
    label: node.label,
    change: node.change,
    dependentCount,
    callCount,
    ...(inboundVolume !== undefined ? { inboundVolume } : {}),
    ...(window !== undefined ? { window } : {}),
    ...(inboundLastObserved !== undefined ? { inboundLastObserved } : {}),
  }
}

// Transitive inbound dependents of a node — everything that would be affected if
// it changed. Follows edges *into* the node (an importer, or the owning service),
// bounded by depth. Mirrors the direction NEAT's getBlastRadius walks; the
// production action calls the engine's getBlastRadius, this is the CI-local form.
export function blastRadius(graph, nodeId, maxDepth = 10) {
  const inbound = new Map()
  for (const e of graph.edges) {
    if (!inbound.has(e.target)) inbound.set(e.target, [])
    inbound.get(e.target).push({ source: e.source, type: e.type })
  }
  const seen = new Set([nodeId])
  const dependents = []
  let frontier = [nodeId]
  for (let d = 0; d < maxDepth && frontier.length; d++) {
    const next = []
    for (const n of frontier) {
      for (const { source } of inbound.get(n) ?? []) {
        if (seen.has(source)) continue
        seen.add(source)
        dependents.push(source)
        next.push(source)
      }
    }
    frontier = next
  }
  return dependents
}

// Render the sticky comment. `changedFiles` are FileNode ids (from git ∩ graph);
// `connected` flips the footer to the fused-tier message.
export function renderComment({
  graph,
  delta,
  changedFiles = [],
  divergences = [],
  connected = false,
}) {
  const L = [MARKER, '### 🔷 NEAT: graph impact of this PR', '']

  const anyDelta =
    delta.routesAdded.length +
    delta.routesRemoved.length +
    delta.tablesAdded.length +
    delta.tablesRemoved.length
  L.push('**What changed in the graph**')
  if (delta.routesAdded.length) L.push('- ➕ routes: ' + delta.routesAdded.map(fence).join(', '))
  if (delta.routesRemoved.length) L.push('- ➖ routes: ' + delta.routesRemoved.map(fence).join(', '))
  if (delta.tablesAdded.length) L.push('- ➕ tables: ' + delta.tablesAdded.map(fence).join(', '))
  if (delta.tablesRemoved.length)
    L.push(
      '- ➖ tables: ' +
        delta.tablesRemoved.map(fence).join(', ') +
        '  ⚠️ removed reference: confirm nothing else still reads it',
    )
  if (!anyDelta) L.push('- no route/table/dependency changes detected')

  const filesInGraph = changedFiles.filter((f) => graph.nodes.has(f))
  if (filesInGraph.length) {
    L.push('', '**Blast radius**')
    for (const f of filesInGraph) {
      const deps = blastRadius(graph, f)
        .filter((d) => d.startsWith('file:'))
        .map(shortId)
      L.push(
        '- ' +
          fence(shortId(f)) +
          ' → depended on by ' +
          (deps.length ? deps.map(fence).join(', ') : '_nothing else in-repo_'),
      )
    }
  }

  if (divergences.length) {
    L.push('', '**Divergence (declared vs observed)**, from the connected NEAT host')
    for (const d of divergences) L.push('- ' + d)
  }

  L.push(
    '',
    connected
      ? '> _Weighted against production traffic (OBSERVED) via the connected NEAT host._'
      : '> _Static graph (EXTRACTED) only: this run cannot see production. Without the OBSERVED layer the Action has no way to know whether anything here is called in prod, so it does not flag observed breaks. Point `neat-api-url` at a connected NEAT host to weight this by production traffic (OBSERVED), flag declared-vs-observed divergence, and get observed-break detection._',
  )
  return { marker: MARKER, body: L.join('\n') }
}

// The set of nodes this PR removes or changes — the surface the observed-break
// scan runs against. "Removed" is the classic break (present in base, gone in
// head); "changed" is a same-id node whose attributes moved under it (a route
// whose handler changed, a table whose columns shifted). Each carries the id the
// host's /graph/observed-dependencies endpoint is keyed on, plus a label/type for
// rendering. Bounded so a huge PR can't fan out into hundreds of host calls.
const stable = (obj) =>
  JSON.stringify(obj, Object.keys(obj ?? {}).sort())

export function changedNodesForObservedScan(base, head, { limit = 25 } = {}) {
  const out = []
  for (const [key, attrs] of base.nodes) {
    if (!head.nodes.has(key) && !isPage(attrs)) {
      out.push({ id: key, type: attrs.type, label: attrs.name ?? shortId(key), change: 'removed' })
    }
  }
  for (const [key, attrs] of head.nodes) {
    const b = base.nodes.get(key)
    if (b && !isPage(attrs) && stable(b) !== stable(attrs)) {
      out.push({ id: key, type: attrs.type, label: attrs.name ?? shortId(key), change: 'changed' })
    }
  }
  return out.slice(0, limit)
}

const plural = (n) => (n === 1 ? '' : 's')

// Recency comes RAW from the host and is formatted HERE, never consumed
// pre-formatted (ADR-190 honesty rule). A raw ISO timestamp → "14m ago".
function formatAge(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return null
  const ms = Date.now() - t
  if (ms < 0) return 'just now'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

// The window phrase prints ONLY when the host names a window (ADR-190). A
// lifetime count must never be rendered as "in 7d" — a fabricated window is
// banned — so an unknown/absent window yields no phrase, never a guessed one.
function windowPhrase(window) {
  if (window === '7d') return 'in 7d'
  if (window === 'lifetime') return '(lifetime)'
  return ''
}

// "served 3,214× in 7d, last seen 14m ago" when the host serves the inbound
// block; null when it doesn't, so the caller degrades to counts. Never
// fabricates a volume or a window.
function observedTraffic(b) {
  if (typeof b.inboundVolume !== 'number') return null
  const win = windowPhrase(b.window)
  const served = `served ${b.inboundVolume.toLocaleString('en-US')}×${win ? ' ' + win : ''}`
  const age = b.inboundLastObserved ? formatAge(b.inboundLastObserved) : null
  return age ? `${served}, last seen ${age}` : served
}

// The fusion/freshness footnote. We state the provenance we actually have —
// EXTRACTED static graph fused with OBSERVED traffic from the connected host —
// and never invent a "last seen 14m ago" timestamp the host doesn't hand us.
const FUSION_NOTE =
  '<sub>Fused view: the static graph (EXTRACTED) weighted against production traffic (OBSERVED) from the connected NEAT host. Observed-break checks ran live against that host.</sub>'

// The two tiers a PR with no findings lands in when it wasn't checked against
// production (neat-infra#527). Neither is green, and neither changes with the tone.
const NOT_CHECKED_COPY = {
  'static-only': '## ⚪ NEAT: static-only check',
  unverified: '## ⚪ NEAT: production evidence unknown',
  unread: '## ⚪ NEAT: not every file could be read',
}

const STATIC_NOTE =
  '<sub>Static view: this PR was compared against the extracted graph (EXTRACTED) only. Once production traffic (OBSERVED) is in scope, NEAT checks it against what production runs.</sub>'

const EVIDENCE_ABSENT_WORDS = {
  'no-live-graph': 'this check ran without a live graph to count against',
  'environment-required': 'the project has several environments and none is named production',
}

// An environment's name as it goes into a comment: one line, no backticks, bounded.
// It comes from telemetry labels, so it is never trusted to be tidy.
const envLabel = (env) => fence(String(env).replace(/[`\r\n]/g, '').trim().slice(0, 64) || 'unnamed')

// What the verdict was checked against, from the evidence line (evidence-line.md §4).
// The renderer prints the line's fields and never counts edges itself.
//   checked     — production edges were in scope, counted in the project's production
//                 environment (the line's `production`, decided by the host)
//   static-only — no production edges in scope (`staticOnly`), or edges counted in an
//                 environment that isn't production (staging, unlabelled traffic, or a
//                 host that doesn't say); that count is shown for information only
//   unverified  — no line at all; its absence is never read as static-only
// `scope` says what the count covers: the PR's touched set (the daemon's verdict) or
// the whole connected project (the Action, which reads the project's line).
function evidenceNote({ evidence, evidenceAbsent, evidenceScope }) {
  if (!evidence || typeof evidence.staticOnly !== 'boolean') {
    const why = Object.hasOwn(EVIDENCE_ABSENT_WORDS, evidenceAbsent ?? '')
      ? EVIDENCE_ABSENT_WORDS[evidenceAbsent]
      : 'the connected NEAT host did not report an evidence line'
    return {
      kind: 'unverified',
      line: `**Production evidence unknown:** ${why}. Nothing here was checked against production traffic, so this is not a green result.`,
    }
  }
  const n = evidence.productionEdges
  const scope = evidenceScope === 'project' ? 'on the connected project' : "in this PR's scope"
  if (!evidence.staticOnly && evidence.production === true) {
    return {
      kind: 'checked',
      line: `Checked against ${n.toLocaleString('en-US')} observed edge${plural(n)} ${scope} in production.`,
    }
  }
  // Not production: name where the count came from, so staging traffic never reads
  // as production evidence.
  const where =
    evidence.env === undefined
      ? 'traffic with no environment label'
      : `the ${envLabel(evidence.env)} environment`
  const none =
    evidenceScope === 'project'
      ? 'No production traffic is connected for this project'
      : 'No production traffic reaches what this PR touches'
  const info = evidence.staticOnly
    ? evidence.production === true
      ? ''
      : ` (counted in ${where})`
    : `. NEAT counted ${n.toLocaleString('en-US')} observed edge${plural(n)} ${scope} in ${where}, shown for information only: it is not production evidence`
  return {
    kind: 'static-only',
    line: `**Static-only check.** ${none}${info}, so nothing here was checked against production. This is not a green result.`,
  }
}

// The files NEAT could not read in full, on base or head, and the blank line after them.
function unreadNote(files) {
  if (files.length === 0) return []
  const shown = files.slice(0, 5).map((f) => fence(f.replace(/[`\p{Cc}]/gu, '?').slice(0, 200))).join(', ')
  const more = files.length > 5 ? ` and ${files.length - 5} more` : ''
  return [
    `**Not everything was read.** NEAT could not read all of ${shown}${more}, so it may have missed something here. This is not a green result.`,
    '',
  ]
}

const TONE_COPY = {
  loud: {
    green: '## ✅ NEAT: all clear',
    yellow: '## ⚠️ NEAT: a few minor problems',
    red: '## 🛑 NEAT: FUCK NO. Here are the problems:',
  },
  professional: {
    green: '## ✅ NEAT: all clear',
    yellow: '## ⚠️ NEAT: Minor issues to review',
    red: '## 🛑 NEAT: Critical, production will break',
  },
}

// One observed break → its ranked one-liner and its detail line. `dependentCount`
// is the host's inboundObservedCount (OBSERVED callers of the node); `callCount`
// is the number of OBSERVED outbound edges it makes. When the host serves the
// node-level inbound block (ADR-190) we lead with the visceral "served N×
// {window}, last seen {age}"; the volume and recency come raw and are formatted
// here. When those fields are absent we degrade to honest counts of observed
// dependents and fabricate neither a volume nor a window.
function breakHeadline(b) {
  const verb = b.change === 'removed' ? 'deletes' : 'changes'
  const what = fence(b.label) + (b.type === 'InfraNode' ? ' (data store)' : '')
  const consequence =
    b.type === 'RouteNode'
      ? 'Live callers 404.'
      : b.type === 'InfraNode'
        ? 'Live readers and writers fail.'
        : 'Live callers break.'
  const traffic = observedTraffic(b)
  if (traffic) {
    return `**🔴 Production will break**: this PR ${verb} ${what}, ${traffic} (OBSERVED). ${consequence}`
  }
  if (b.dependentCount > 0) {
    return `**🔴 Production will break**: this PR ${verb} ${what}, ${b.dependentCount} observed dependent${plural(b.dependentCount)} (OBSERVED). ${consequence}`
  }
  return `**🔴 Production will break**: this PR ${verb} ${what}, seen live in production making ${b.callCount} observed call${plural(b.callCount)} (OBSERVED). Runtime behavior changes.`
}

function breakDetail(b) {
  return (
    '- ' +
    fence(b.label) +
    `: ${b.change} ${b.type ?? 'node'}; ` +
    `${b.dependentCount} observed inbound dependent${plural(b.dependentCount)}, ` +
    `${b.callCount} observed outbound call${plural(b.callCount)}. ` +
    'Provenance: OBSERVED (live traffic on the connected host).'
  )
}

// Verdict-first report for the connected (fused) tier. The severity model:
//   🛑 RED    — one or more observed breaks (prod calls something this PR removes/changes)
//   ⚠️ YELLOW — divergences, or removed routes/tables (static blast-radius risk), no break
//   ✅ GREEN   — nothing observed is touched and no new divergence
// `observedBreaks` come from the host's /graph/observed-dependencies scan (see
// main.mjs). `divergences` are the pre-formatted strings from /graph/divergences.
// The Sniper dispatch and full-graph-diff links render only when their URLs are
// supplied — the Action points at those seams, it does not drive them.
export function renderVerdict({
  graph,
  delta,
  changedFiles = [],
  divergences = [],
  observedBreaks = [],
  tone = 'loud',
  sniperDispatchUrl = '',
  graphDiffUrl = '',
  evidence,
  evidenceAbsent,
  evidenceScope = 'pr',
  unreadFiles = [],
}) {
  const copy = TONE_COPY[tone] ?? TONE_COPY.loud
  const checked = evidenceNote({ evidence, evidenceAbsent, evidenceScope })
  const unread = unreadNote(unreadFiles)

  // Dedupe: a removed route/table that is an observed break is a 🔴 finding, so
  // don't also list it as a 🟠 static "removed reference."
  const brokenRoutes = new Set(
    observedBreaks.filter((b) => b.type === 'RouteNode').map((b) => b.label),
  )
  const brokenTables = new Set(
    observedBreaks.filter((b) => b.type === 'InfraNode').map((b) => b.label),
  )
  const staticConcerns = []
  for (const r of delta.routesRemoved ?? []) {
    if (brokenRoutes.has(r)) continue
    staticConcerns.push({
      headline: `**🟠 Removed route**: ${fence(r)} no longer exists; confirm nothing in-repo still calls it.`,
      detail: `- Route ${fence(r)} removed. The connected host observed no production traffic on it, so this is a static-only concern.`,
    })
  }
  for (const t of delta.tablesRemoved ?? []) {
    if (brokenTables.has(t)) continue
    staticConcerns.push({
      headline: `**🟠 Removed reference**: ${fence(t)} no longer exists; confirm nothing in-repo still reads it.`,
      detail: `- Table/infra ${fence(t)} removed. The connected host observed no production traffic on it, so this is a static-only concern.`,
    })
  }

  // Ranked findings: observed breaks first (🔴), then divergences (🟠), then
  // static concerns (🟠).
  const findings = [
    ...observedBreaks.map((b) => ({ headline: breakHeadline(b), detail: breakDetail(b) })),
    ...divergences.map((d) => ({
      headline: `**🟠 Divergence**: ${d}`,
      detail: `- ${d}`,
    })),
    ...staticConcerns,
  ]

  // Green needs production evidence to have been checked against. With none in
  // scope, or with no evidence line, a PR with no findings is not green (ADR-282:
  // an unknown never passes; neat-infra#527).
  const tier =
    observedBreaks.length > 0
      ? 'red'
      : findings.length > 0
        ? 'yellow'
        : checked.kind === 'checked'
          ? unread.length > 0
            ? 'unread'
            : 'green'
          : checked.kind

  const actionLinks = []
  if (sniperDispatchUrl)
    actionLinks.push(`**[⚡ Dispatch Sniper to fix these →](${sniperDispatchUrl})**`)
  if (graphDiffUrl) actionLinks.push(`[Full graph diff →](${graphDiffUrl})`)

  const L = [MARKER, '']

  if (tier === 'green') {
    L.push(
      copy.green,
      '',
      'Nothing this PR touches breaks what is observed in production, and it introduces no new divergences.',
      '',
      checked.line,
      '',
      FUSION_NOTE,
    )
    return { marker: MARKER, body: L.join('\n'), tier }
  }

  if (tier === 'static-only' || tier === 'unverified' || tier === 'unread') {
    L.push(
      NOT_CHECKED_COPY[tier],
      '',
      checked.line,
      '',
      ...unread,
      'The static check found no new divergences and no removed routes or tables.',
      '',
      tier === 'unread' ? FUSION_NOTE : STATIC_NOTE,
    )
    return { marker: MARKER, body: L.join('\n'), tier }
  }

  if (tier === 'yellow') {
    L.push(
      copy.yellow,
      '',
      `${findings.length} minor problem${plural(findings.length)}; read ${findings.length === 1 ? 'it' : 'them'} below.`,
      '',
      '<details><summary>Read them →</summary>',
      '',
    )
    findings.forEach((f, i) => L.push(`${i + 1}. ${f.headline}`))
    L.push('', ...findings.map((f) => f.detail))
    L.push('', '</details>')
    if (actionLinks.length) L.push('', ...actionLinks)
    // A yellow verdict says what it was checked against too: its findings may be
    // all there is only because no production traffic was in scope.
    L.push('', ...unread, checked.line, '', checked.kind === 'checked' ? FUSION_NOTE : STATIC_NOTE)
    return { marker: MARKER, body: L.join('\n'), tier }
  }

  // red
  L.push(copy.red, '')
  findings.forEach((f, i) => L.push(`${i + 1}. ${f.headline}`))
  L.push('', '<details><summary>Full detail →</summary>', '')
  L.push(...findings.map((f) => f.detail))

  // Fold the raw graph delta and in-repo blast radius into the detail block so
  // the structural context isn't lost under the verdict.
  const anyDelta =
    (delta.routesAdded?.length ?? 0) +
    (delta.routesRemoved?.length ?? 0) +
    (delta.tablesAdded?.length ?? 0) +
    (delta.tablesRemoved?.length ?? 0)
  if (anyDelta) {
    L.push('', '**Graph delta**')
    if (delta.routesAdded?.length) L.push('- ➕ routes: ' + delta.routesAdded.map(fence).join(', '))
    if (delta.routesRemoved?.length)
      L.push('- ➖ routes: ' + delta.routesRemoved.map(fence).join(', '))
    if (delta.tablesAdded?.length) L.push('- ➕ tables: ' + delta.tablesAdded.map(fence).join(', '))
    if (delta.tablesRemoved?.length)
      L.push('- ➖ tables: ' + delta.tablesRemoved.map(fence).join(', '))
  }
  const filesInGraph = (changedFiles ?? []).filter((f) => graph?.nodes?.has(f))
  if (filesInGraph.length) {
    L.push('', '**Blast radius (in-repo)**')
    for (const f of filesInGraph) {
      const deps = blastRadius(graph, f)
        .filter((d) => d.startsWith('file:'))
        .map(shortId)
      L.push(
        '- ' +
          fence(shortId(f)) +
          ' → depended on by ' +
          (deps.length ? deps.map(fence).join(', ') : '_nothing else in-repo_'),
      )
    }
  }
  L.push('', '</details>')
  if (actionLinks.length) L.push('', ...actionLinks)
  // A red verdict rests on observed breaks, so it says how much production
  // evidence was in scope only when the line has a count to give.
  if (checked.kind === 'checked') L.push('', checked.line)
  if (unread.length > 0) L.push('', unread[0])
  L.push('', FUSION_NOTE)
  return { marker: MARKER, body: L.join('\n'), tier }
}
