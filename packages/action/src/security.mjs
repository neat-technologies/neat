// The security gate on a pull request (security-card.md §6, #1550). Renders the
// known vulnerabilities a PR introduces, leaves in place and removes, each with
// the fix, as its own sticky comment. Pure: main.mjs runs the scan and posts.
//
// Two inputs are accepted, both in the engine's own shapes (@neat.is/types):
//   - a SecurityDiff (scan_diff over base and head): the real gate, because it
//     separates what this PR introduced from what was already there.
//   - a SecurityScanResult (get_reachable_cves over head): what the code pulls
//     in at head, with no way to tell new from old. Used when the engine has no
//     diff yet; the comment says so rather than calling everything "introduced".

export const SECURITY_MARKER = '<!-- neat-action:security -->'

const SEVERITY_ORDER = ['critical', 'high', 'moderate', 'low', 'unknown']

const LEVEL_TEXT = {
  'reachable-observed': 'called in production',
  'reachable-static': 'reachable from your code',
  'reachable-release-change': 'your code calls code changed in the fix release (fix commit unknown)',
  'precondition-unmet': "your code calls the fixed code, but no call site sets the option it runs under",
  imported: 'imported by your code',
  present: 'in the lockfile only',
}

// A package name or path in a sentence, as code: `@scope/name` on its own is read as a mention.
export const codeNames = (text) =>
  String(text).replace(/`[^`]*`|[^\s():,;`]*[@/][^\s():,;`]*[^\s():,;.`]/g, (m) => (m.startsWith('`') ? m : `\`${m}\``))

const MAX_LISTED = 15
const MAX_IMPORTERS = 3

function cveOf(advisory) {
  if (/^CVE-/.test(advisory.id)) return advisory.id
  return (advisory.aliases || []).find((a) => /^CVE-/.test(a)) || null
}

function advisoryLabel(advisory) {
  const cve = cveOf(advisory)
  return cve && cve !== advisory.id ? `${advisory.id} (${cve})` : advisory.id
}

/** The remediation, as the engine knows it: the fixed versions, or that none is published. */
function fixedFact(card) {
  const fixed = card.fix?.fixedIn
  return fixed && fixed.length ? `Fixed in ${fixed.map(code).join(', ')}.` : 'No fixed version published yet.'
}

export function fixText(card) {
  const fixed = card.fix?.fixedIn
  if (fixed && fixed.length) return `upgrade \`${card.dependency.name}\` to ${fixed.map((v) => '`' + v + '`').join(' or ')}`
  return 'no fixed version published yet'
}

// One fix per package, as the engine decided it. Every card for a package carries
// the same reconciled `fix.action` (security-card.md §4): the lowest non-breaking
// version that clears all its advisories, or remove-or-replace with the breaking
// fix when that is the only one. The action never re-derives it, so the line can't
// disagree with the card on versions it would parse differently (Go
// pseudo-versions, PEP 440 epochs). An engine too old to set it gets no line.
export function packageFixes(cards) {
  const groups = new Map()
  for (const c of cards) {
    // Scope and parents are part of the key: a package that is direct in one
    // service and transitive in another needs different instructions.
    const via = c.fix?.action?.kind === 'bump-to-fixedIn' ? c.fix.action.via.join(',') : ''
    const key = [c.dependency.ecosystem, c.dependency.name, c.dependency.version, c.dependency.scope, via].join('\u0000')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(c)
  }
  return [...groups.values()].map((group) => {
    const dep = group[0].dependency
    return {
      ecosystem: dep.ecosystem,
      name: dep.name,
      version: dep.version,
      scope: dep.scope,
      action: group.find((c) => c.fix?.action)?.fix.action ?? null,
      findings: new Set(group.map((c) => c.advisory.id)).size,
    }
  })
}

const code = (v) => '`' + v + '`'

function fixLine(f) {
  const all = f.findings === 1 ? 'its finding' : `all ${f.findings} of its findings`
  const a = f.action
  if (a.kind === 'bump-to-fixedIn') {
    if (f.scope === 'transitive' && !a.via?.length) {
      // The lockfile named no parent, so an override is the only lever we can name.
      return `- Add an override so ${code(f.name)} resolves to ${code(a.to)} or later: clears ${all}.`
    }
    if (a.via?.length) {
      return `- Bump ${a.via.map(code).join(' or ')}, or add an override, so ${code(f.name)} resolves to ${code(a.to)} or later: clears ${all}.`
    }
    return `- Upgrade ${code(f.name)} from ${code(f.version)} to ${code(a.to)}: clears ${all}.`
  }
  if (a.majorTo) {
    return `- Upgrade ${code(f.name)} from ${code(f.version)} to ${code(a.majorTo)} (a major version bump): no non-breaking version clears ${all}.`
  }
  const reason = String(a.reason || '').trim().replace(/\.+$/, '')
  return `- Remove or replace ${code(f.name + '@' + f.version)}${reason ? `: ${reason}` : ''}.`
}

const pkgKey = (d) => [d.ecosystem, d.name, d.version].join('\u0000')

// Renders How to fix and returns the packages it covered, so their per-finding
// lines state the fixed version as a fact instead of a competing instruction.
function fixSection(L, cards) {
  const fixes = packageFixes(cards).filter((f) => f.action)
  if (!fixes.length) return new Set()
  L.push('**How to fix**')
  for (const f of fixes) L.push(fixLine(f))
  L.push('')
  return new Set(fixes.map(pkgKey))
}

function importersText(card) {
  const importers = card.reachability?.importers || []
  if (!importers.length) return ''
  const shown = importers.slice(0, MAX_IMPORTERS).map((i) => `\`${i.file}:${i.line}\``)
  const more = importers.length > MAX_IMPORTERS ? ` and ${importers.length - MAX_IMPORTERS} more` : ''
  return ` Imported at ${shown.join(', ')}${more}.`
}

// Workflow and step names come from the PR's own files: in backticks, with nothing that
// could close them or start a new line.
const name = (v) => '`' + String(v).replace(/[`\s]+/g, ' ').trim().slice(0, 80) + '`'

// The n8n workflow steps that use the node an advisory is about (security-card.md §2f).
function workflowStepsText(card) {
  const w = card.reachability?.workflowSteps
  if (!w?.steps?.length) return ''
  const shown = w.steps.slice(0, MAX_IMPORTERS).map((s) => `${name(s.step)} in workflow ${name(s.workflow)} (${name(`${s.file}:${s.line}`)})`)
  const more = w.steps.length - shown.length + (w.more || 0)
  return ` The affected node is used by step ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}. Its mode and options are not checked.`
}

/** One finding as a markdown list item: severity, advisory, package, how exposed, the fix, where. */
export function cardLine(card, covered = false) {
  const sev = card.advisory.severity?.label || 'unknown'
  const dep = card.dependency
  const scope = dep.scope === 'transitive' ? 'transitive' : 'direct'
  const reached = LEVEL_TEXT[card.reachability?.level] || card.reachability?.level || 'matched'
  // An advisory limited to some operating systems says so, and whether it applies here.
  const p = card.reachability?.platform
  const os = p?.goos?.length
    ? p.applies === false
      ? `; ${p.goos.join('/')} only, not counted: this service builds for ${p.target.os}`
      : `; ${p.goos.join('/')} only`
    : ''
  const byStep = (card.reachability?.workflowSteps?.steps?.length || 0) > 0
  const level = (byStep ? 'affected node used by a workflow step' : reached) + os
  const text = (card.advisory.summary || '').trim().replace(/\s+/g, ' ').replace(/\.+$/, '')
  const summary = text ? ` ${text}.` : ''
  return (
    `- **${sev}** ${advisoryLabel(card.advisory)} in \`${dep.name}@${dep.version}\` (${scope}, ${level}, service \`${card.service}\`).` +
    `${summary} ${covered ? fixedFact(card) : `Fix: ${fixText(card)}.`}${importersText(card)}${workflowStepsText(card)}`
  )
}

function bySeverity(cards) {
  const rank = (c) => {
    const i = SEVERITY_ORDER.indexOf(c.advisory.severity?.label || 'unknown')
    return i < 0 ? SEVERITY_ORDER.length : i
  }
  // Stable: the engine already ranks by exposure, so severity only breaks into tiers.
  return cards.map((c, i) => [c, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([c]) => c)
}

function list(L, cards, covered = new Set()) {
  for (const c of cards.slice(0, MAX_LISTED)) L.push(cardLine(c, covered.has(pkgKey(c.dependency))))
  if (cards.length > MAX_LISTED) L.push(`- and ${cards.length - MAX_LISTED} more`)
}

function sourceNote(result) {
  const parts = []
  if (result.advisories === 'osv') parts.push('Advisories from OSV')
  else if (result.advisories === 'mirror') parts.push('Advisories from the NEAT mirror')
  if (result.asOf) parts.push(`as of ${result.asOf}`)
  let note = parts.join(' ')
  if (result.stale) note += `${note ? '. ' : ''}${result.stale} package(s) served from a stale cache because the refresh failed`
  if (result.errors?.length) note += `${note ? '. ' : ''}${result.errors.length} advisory lookup error(s), so this may be incomplete`
  note += `${note ? '. ' : ''}Reachability is call-graph, no dataflow.`
  return note
}

// "Reachable" only for what the evidence reaches (security-card.md §2): a card at
// `imported` says the package is imported, not that a call path gets to the bug.
function countText(cards) {
  const n = cards.length
  const reachable = cards.filter((c) => /^reachable-/.test(c.reachability?.level || '')).length
  const byStep = cards.some((c) => c.reachability?.workflowSteps?.steps?.length)
  const base = `${n} known vulnerabilit${n === 1 ? 'y' : 'ies'} in imported dependencies${byStep ? ' or n8n nodes a workflow uses' : ''}`
  if (!reachable) return base
  return reachable === n ? `${base}, ${n === 1 ? 'it is' : 'all'} reachable from your code` : `${base}, ${reachable} reachable from your code`
}

// A version the repo doesn't pin can't be matched to advisories (dependency-inventory.md
// §3). When nothing was found and the result carries one, the comment leads with that
// rather than "no known vulnerabilities", which would read as a clean bill.
const UNKNOWN_WORDS = {
  'unpinned-tag': 'its image tag pins no version',
  'env-interpolated': 'its image tag is a variable',
  'digest-only': 'its image is pinned by digest only',
  'no-image-found': 'no container file names its image',
}
function unknownHeadline(result) {
  const unknown = Array.isArray(result?.unknownVersions) ? result.unknownVersions : []
  if (!unknown.length) return null
  const pkgs = [...new Set(unknown.map((u) => u.package))]
  return `### NEAT security: ${pkgs.join(', ')} version unknown, so advisories can't be matched`
}
function unknownSection(L, result) {
  const unknown = Array.isArray(result?.unknownVersions) ? result.unknownVersions : []
  if (!unknown.length) return
  L.push('NEAT could not tell which version of these runs, so their known vulnerabilities were not checked:')
  for (const u of unknown) {
    const where = u.file ? ` (\`${u.file}${u.line ? `:${u.line}` : ''}\`)` : ''
    L.push(`- \`${u.package}\` in ${u.service}: ${UNKNOWN_WORDS[u.reason] || u.reason}${where}`)
  }
  L.push('Pin a full version (`x.y.z`) to have it checked.')
  L.push('')
}

const isDiff = (r) => Array.isArray(r?.introduced) && Array.isArray(r?.stillPresent)

/**
 * The security comment. `result` is a SecurityDiff or a SecurityScanResult.
 * Returns the marker, the body and the counts the gate reads.
 */
export function renderSecurity(result) {
  const L = [SECURITY_MARKER]

  if (result.advisories === 'disabled') {
    L.push('### NEAT security: advisories disabled')
    L.push('')
    L.push('The advisory lookup is turned off (`NEAT_ADVISORIES=off`), so this PR was not checked for known vulnerabilities. That is not the same as having none.')
    return { marker: SECURITY_MARKER, body: L.join('\n'), introduced: 0, present: 0, checked: false }
  }

  if (isDiff(result)) {
    const introduced = bySeverity(result.introduced.map((e) => e.after).filter(Boolean))
    const still = bySeverity(result.stillPresent.map((e) => e.after ?? e.before).filter(Boolean))
    const removed = bySeverity(result.removed.map((e) => e.before).filter(Boolean))

    if (introduced.length) {
      L.push(`### NEAT security: this PR introduces ${countText(introduced)}`)
    } else if (result.packagesUnknown) {
      L.push('### NEAT security: not every dependency could be checked')
    } else if (still.length) {
      L.push('### NEAT security: no new known vulnerabilities in imported dependencies')
    } else {
      L.push(unknownHeadline(result) ?? '### NEAT security: no known vulnerabilities in imported dependencies')
    }
    L.push('')
    if (result.packagesUnknown) L.push(`${codeNames(result.packagesUnknown)} Zero findings says nothing of what was not looked up.`, '')
    unknownSection(L, result)
    // One upgrade per package for everything still open at head, introduced or not.
    const covered = fixSection(L, [...introduced, ...still])
    if (introduced.length) {
      L.push('**Introduced by this PR**')
      list(L, introduced, covered)
      L.push('')
    }
    if (removed.length) {
      L.push('**Removed by this PR**')
      list(L, removed)
      L.push('')
    }
    if (still.length) {
      L.push(`<details><summary>Already present before this PR (${still.length})</summary>`)
      L.push('')
      list(L, still, covered)
      L.push('')
      L.push('</details>')
      L.push('')
    }
    const ctxIn = result.context?.introduced?.length || 0
    if (ctxIn) {
      L.push(`${ctxIn} more matched advisor${ctxIn === 1 ? 'y is' : 'ies are'} new in the lockfile but not imported by your code, so ${ctxIn === 1 ? 'it is' : 'they are'} not counted as findings.`)
      L.push('')
    }
    L.push(`<sub>Base and head checked against one advisory snapshot, so every difference comes from this PR. ${sourceNote(result)}</sub>`)
    // A card whose every call site fails the fix's option precondition (§2d), or whose
    // advisory is limited to an OS this service doesn't build for (§2e), is listed but
    // never fails the check.
    const gating = introduced.filter((c) => c.reachability?.level !== 'precondition-unmet' && c.reachability?.platform?.applies !== false).length
    return { marker: SECURITY_MARKER, body: L.join('\n'), introduced: gating, present: still.length, checked: true, unknown: Boolean(result.packagesUnknown) }
  }

  // Head-only scan: what the code pulls in now, new or not.
  const findings = bySeverity(result.findings || [])
  L.push(
    findings.length
      ? `### NEAT security: ${countText(findings)} at this PR's head`
      : (unknownHeadline(result) ?? "### NEAT security: no known vulnerabilities in imported dependencies at this PR's head"),
  )
  L.push('')
  unknownSection(L, result)
  if (findings.length) {
    const covered = fixSection(L, findings)
    list(L, findings, covered)
    L.push('')
    L.push('This scan covers the head only, so it lists what the code pulls in after this PR without separating what the PR introduced from what was already there.')
    L.push('')
  }
  const ctx = result.context?.length || 0
  if (ctx) {
    L.push(`${ctx} more matched advisor${ctx === 1 ? 'y is' : 'ies are'} in the lockfile but not imported by your code, so not counted as findings.`)
    L.push('')
  }
  L.push(`<sub>${sourceNote(result)}</sub>`)
  return { marker: SECURITY_MARKER, body: L.join('\n'), introduced: null, present: findings.length, checked: true }
}

/**
 * Whether the gate fails the check. Only `fail` mode ever does, and only on a
 * reachable vulnerability this PR introduced, or when the engine couldn't tell which
 * packages the PR uses: a head-only scan can't attribute
 * anything to the PR, so it never fails a check on its own.
 */
export function securityGateFails(rendered, mode) {
  return mode === 'fail' && rendered.checked && typeof rendered.introduced === 'number' && (rendered.introduced > 0 || rendered.unknown === true)
}
