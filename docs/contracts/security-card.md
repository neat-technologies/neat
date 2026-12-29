---
name: security-card
description: The security card is the work order for one vulnerability in one service, parallel to the incident card. One card per (advisory, dependency version, service), composed purely from the graph and an advisory snapshot. Reachability is a five-step ladder (present, imported, reachable-release-change, reachable-static, reachable-observed), each step with its evidence and provenance. Grain is the finest the evidence supports (symbol from the fix-diff or curated data, else package). Findings rank by exposure, then severity, then direct before transitive; present is context, never a finding. Observed coverage is stated on every card.
governs:
  - "packages/core/src/security-card.ts"
  - "packages/types/src/security-card.ts"
  - "packages/core/src/extract/n8n/advisory-node-types.ts"
adr: [ADR-274, ADR-221, ADR-158, ADR-029, ADR-293]
enforcement: [lint, review]
---

# Security-card contract

The incident card says "this broke, here is where and why". The security card says "this known vulnerability is in your service, here is whether your code reaches it and whether it ran" (ADR-274). It is a work order for an agent, ranked by exposure rather than by lockfile presence.

## 1. Pure composition

`buildSecurityCard(graph, match, snapshot)` in `security-card.ts` is a pure function over the graph, one advisory match (advisory-cache.md §3) and the advisory snapshot: no I/O, no mutation, no clock. It reads the DependencyNode, its `DEPENDS_ON` and `IMPORTS` edges, CALLS edges into and inside the dependency, and OBSERVED evidence. It computes reachability (§2) and nothing else. No LLM call takes part in composing, ranking or gating a card. A model may reason over a card; it never produces one.

On main, the signature is `buildSecurityCard(graph, match, snapshot, serviceId, context?)`, and the ladder, fix-diff targets, headline and ranking live in `packages/core/src/security/`, re-exported from security-card.ts (packages/core/src/security-card.ts:17, :46).

## 2. The reachability ladder

Each card has exactly one `level`, the highest step its evidence supports:

| Level | Evidence | Provenance |
|---|---|---|
| `present` | The service resolves the vulnerable version (a `DEPENDS_ON` edge) | EXTRACTED |
| `imported` | At least one non-test first-party file imports the package (`IMPORTS` edge) | EXTRACTED |
| `precondition-unmet` | A `reachable-static` path whose every reaching call site was read and fails the option guard the fix commit's changed code runs under (§2d) | EXTRACTED |
| `reachable-release-change` | The same EXTRACTED CALLS path, ending on a symbol the fix release changed that no fix commit ties to this advisory and the advisory doesn't name (§2c) | EXTRACTED |
| `reachable-static` | An EXTRACTED CALLS path from a first-party symbol, into the package's exported symbol, through package-internal CALLS, to a symbol in the advisory's own change: one its fix commit touches, or, with no fix commit, one the advisory names (§2c); or an enabled n8n workflow step of a node type the advisory names (§2f) | EXTRACTED |
| `reachable-observed` | Runtime evidence that the package's own code executed (§2a) | OBSERVED |

**2a. What counts as observed.** Two sources, both deterministic:
- an OTel instrumentation scope that names the package (otel-ingest.md keeps the scope name and version);
- a recorded exception stack frame inside the package's installed path (`node_modules/<name>/`, `site-packages/<name>/`).

A frame that lands on a changed-set symbol is recorded as such; it's the strongest evidence a card can carry.

**2b. The changed set on the installed version.** The fix-diff is taken between the last affected and first fixed releases (advisory-cache.md §4), and the installed version can be older than both, with its code laid out and named differently. A changed symbol is a target in the installed version when a SymbolNode with its exact file and qualname (disambiguator included) exists there. If there is no exact match and the symbol is named in the advisory, it still resolves by name: every installed symbol in the same file whose base name matches it is a target, where the base name drops the `~N` disambiguator and any `obj.` qualifier (`template~0` and `_.template` are both `template`). The fallback is for advisory-named symbols only, so a release that restructured a package doesn't turn its whole changed set into targets. Symbols new in the fixed release are never targets.

**2c. The advisory's own change, not the whole release.** A fix release often carries changes unrelated to the advisory (#1796). A call that lands on one of those is not evidence that the advisory's code is reached, so the card splits the changed set by how sure it can be:
- **A fix commit was read.** Where the advisory references GitHub commits and one of them matches the release diff (advisory-cache.md §4, `fixScope: 'fix-commit'`), only the changed symbols that commit touches (`inFixCommit`) are targets. A path to one grades `reachable-static`, and the headline says the code was "changed by the advisory's fix commit". The rest of the release is dropped: a path that only reaches it stays `imported`.
- **No fix commit.** With none referenced, none readable, or none matching the release (`fixScope: 'release'`), the symbols the advisory names are the strong targets and a path to one grades `reachable-static`. A path that lands only on a changed symbol the advisory doesn't name grades `reachable-release-change`. Its headline says the service "calls code changed in the fix release, fix commit unknown", and `limits` says the release also carries changes unrelated to the advisory.

A fix commit never costs the card its fix-diff. A referenced commit that can't be fetched, parsed or matched leaves the release-scoped answer in place: advisory-named symbols still grade `reachable-static` and the rest `reachable-release-change`. The card never drops to package grain ("not yet analysed") because of a fix commit. Package grain means the release itself couldn't be diffed (advisory-cache.md §4).

A path to a strong target always wins over one to a weak target. The by-name fallback of §2b applies to strong targets only (an in-commit symbol, or an advisory-named one). `reachable-release-change` is a finding everywhere `reachable-static` is (finding-triggers.md, the no-regression gate), ranked below it (§5).

**2d. The option precondition (ADR-292).** When a path reaches a fix-commit target and the fix-diff carries `preconditions` (advisory-cache.md §4), the card checks every first-party call site in the service that reaches the targets. A site meets the precondition when, for some conjunction of the fix's guards, every option guard holds with the options the site passes (`callOptions` on its CALLS edge) merged over the library's defaults. A list option includes a value when a member is that value, doesn't when every member is a literal and none is, and is unreadable otherwise. Every resolved site read and none meeting it, with every file that imports the package holding a resolved call into it and no file using it any other way (an `unresolvedUse` entry, dependency-inventory.md §5), grades `precondition-unmet`. An importing file with no resolved call, or with such a use, keeps `reachable-static` with "Precondition could not be checked" naming the file. On `precondition-unmet`, the path stays, the headline says no call site sets the option, and `limits` names each site and the guard that fails there, and says options set outside the call aren't seen. A site that meets it keeps `reachable-static`, and `limits` names where the guard holds. No site meeting it but one unreadable keeps `reachable-static`, with "Precondition could not be checked" in `limits`. A fix with an ungated hunk, a fix-diff without `preconditions` and a release-scoped card are unchanged. `precondition-unmet` is never a finding (finding-triggers.md) and never fails the no-regression gate or the action's security check.

**2e. An advisory limited to some operating systems.** OSV names the operating systems a Go advisory applies to in `imports[].goos` (advisory-cache.md §1). When every entry the card folds is limited, the card carries `platform.goos`, the union, and grades it against the OS the service builds for.
- **The service's OS** is read from the image its Dockerfile runs on: the RUNS_ON edge from the service's `Dockerfile` to a `container-image` InfraNode. A final `FROM` that names an earlier stage (`FROM base AS final`) is read as that stage's image, never as the alias. A name containing `windows`, `nanoserver` or `servercore` is Windows, and any other image is Linux. A security-scoped pass reads each service's Dockerfile for this, and nothing else from infra.
- **The OS is outside the list:** `platform.applies` is false. The level is unchanged, since the call is still reachable on those systems. The headline and `limits` say the advisory applies only there and the service builds for another OS, and the card is shown but not counted. It is never a finding (finding-triggers.md), and never fails the no-regression gate or the action's security check.
- **The OS is in the list:** `applies` is true, and the card counts as usual, saying which OS.
- **No Dockerfile, images that disagree, or an image NEAT can't read:** `target` is absent. An image is unreadable when it is a build arg (`FROM ${BASE}`) or a `--platform` flag whose value is an arg; a literal `--platform=windows/...` or `linux/...` names the OS. The card counts, and still says which operating systems the advisory is limited to.
- A stdlib hop names its `callee`, and the headline names the function rather than the stdlib node: "`handle` calls `path/filepath.Dir`".

**2f. An n8n advisory about a node (ADR-293 decision 10).** A workflow step is first-party, and its node type is what the advisory names, so an n8n advisory reaches the steps of that type in one hop, the way a Go standard-library advisory reaches a call to a function it names (§3).
- **The map.** `extract/n8n/advisory-node-types.ts` takes an advisory id to the node types it affects. It is curated and closed. An advisory is in it only when its own summary or details puts the flaw in what a node it names does. Nothing is inferred from a CWE. A flaw in the platform (sign-in, the API, OAuth, the expression engine, the editor, the task runner) stays out, even when a node is how it is reached or a workaround names one. So does an advisory about "several" nodes it doesn't name; when it names only some, only those are listed. Each entry quotes the advisory's words. A node type is limited to the `typeVersion`s the advisory names, and covers every version when it names none. The `<type>Tool` variant n8n generates from a node marked `usableAsTool` runs the same code, so it is listed beside it.
- **Matching.** The advisory's id and each of its `aliases` are looked up, so a record folded under another id (advisory-cache.md §1) still matches. A withdrawn duplicate is not in the map: it aliases nothing, so it is never folded, and its range has no fixed version, so it also matches releases that hold the fix.
- **The steps** are the SymbolNodes of kind `workflow-step` in the card's service whose `stepType` (and `typeVersion`, where one is named) the map lists. They are read from the graph, and no edge is minted for them.
- **An enabled step** grades `reachable-static`, `grain: 'symbol'`, `grainSource: 'curated'`, before any other path is considered. `path` is the one hop from the first step to the dependency, with the node type as its `callee`. `workflowSteps` names each step with its workflow, file and line, at most 20, and `more` counts the rest.
- **A disabled step** reaches nothing, since n8n doesn't run it. `workflowSteps.disabled` counts them. When they are the only use, the level is what it was without them, and `limits` names them and says why they don't count.
- **No step of the type** leaves the level and grain as they were, and `limits` says so, and that a workflow kept only in the n8n instance is not read.
- **What it doesn't show.** The step's mode, operation and options are not checked, so a listed step may not use the part the advisory is about. `limits` says that, and names the part when the advisory does ("the Merge node's SQL Query mode"), beside the usual line that reaching code doesn't show the vulnerability can be triggered.
- **An advisory not in the map** gives the same card as before.

On main, the map is `N8N_ADVISORY_NODE_TYPES` (packages/core/src/extract/n8n/advisory-node-types.ts:60), the steps are found by `workflowStepUse` (packages/core/src/security/workflow-steps.ts:25), called once per card (packages/core/src/security-card.ts:95), and `workflowSteps` is at packages/types/src/security-card.ts:136. ADR-293 names the map as a `.json` file. It is a module, as the vendor host table is, so it ships in the bundle and its entries are typed.

**"The importing file ran" never promotes a card to `reachable-observed`.** An OBSERVED edge from a first-party symbol that imports the package goes in `supporting` as `importer-observed`, and that is all it does. It shows the importer executed, not the package.

**Limits stated on the card.** `method` is `'call-graph, no dataflow'`. NEAT does not claim that untrusted input reaches the symbol. Every `reachable-*` card also says, in `limits`, that the advisory's preconditions (the options it needs, the input that triggers it) are not checked, so reaching the code does not show the vulnerability can be triggered. The line changes only where a precondition check has actually run: on a card whose option guard was checked and met (§2d, ADR-292), the options half is checked, so the line says only that the triggering input is not checked. A card says it once, curated or not. A call that doesn't go through code (a template string invoking a filter, a dynamic `require`, reflection) isn't resolved. When an import exists but no path is found, the card stays at `imported`, and `limits` names the reason where one is known. When the caller that loaded dependency code looked for the installed copy and found none (dependency-inventory.md §5), the limit says the package was not found installed, so a reader can tell "not installed" from "not reachable".

## 3. Grain

`grain` is the finest the evidence supports: `'symbol' | 'file' | 'package'`. `grainSource` records where it came from:
- `'fix-diff'`: NEAT's diff of the fix release (advisory-cache.md §4)
- `'curated'`: symbols published with the advisory (Go). For the Go standard library, whose source is not read, the path is one hop: a first-party symbol's `CALLS` edge to the `stdlib` node whose `callee` the advisory names (dependency-inventory.md §5). For an n8n advisory in the map, it is one hop from a workflow step to the dependency (§2f)
- `'package'`: neither was available

`changedInFix` lists the changed symbols with `namedInAdvisory`, and with `inFixCommit` when a fix commit scoped the set. `fixScope` says which scope the card used (§2c). Card copy never calls a reached symbol "the vulnerable function": with a fix commit it says "changed by the advisory's fix commit", without one "changed in the fix release", and a `reachable-release-change` card adds "fix commit unknown".

## 4. Shape

`SecurityCardSchema` lives in `@neat.is/types` next to `IncidentCardSchema`:

```
{
  kind: 'security',
  id,                 // sec:<advisoryId>:<dependencyId>:<serviceId>
  service,
  advisory:   { id, aliases[], summary, severity, cwe[], published, modified, asOf },
  dependency: { id, ecosystem, name, version, scope, dev, introducedBy[], manifest: { file, line? } },
  fix:        { fixedIn: string[] | null },
  reachability: {
    level, grain, grainSource,
    changedInFix: [{ symbol, file, namedInAdvisory, inFixCommit? }],
    fixScope?: 'fix-commit' | 'release',   // absent without a fix-diff
    importers:    [{ file, symbol?, line, provenance: 'EXTRACTED' }],
    path:         [{ from, to, provenance, callee? }] | null,   // callee: the function a hop into the Go stdlib reaches, or a step's n8n node type
    observed:     [{ source: 'instrumentation-scope' | 'stack-frame', locus?, at, provenance: 'OBSERVED' }],
    supporting:   [{ kind: 'importer-observed', symbol, at }],
    precondition?: { status: 'met' | 'unmet' | 'unchecked', guards, sites: [{ file, line, verdict: 'met' | 'unmet' | 'unreadable', detail }] },  // §2d
    platform?:     { goos: string[], target?: { os, image }, applies?: boolean },  // §2e
    workflowSteps?: { steps: [{ workflow, step, symbol, file, line, type, typeVersion, provenance: 'EXTRACTED' }], more, disabled },  // §2f
    method: 'call-graph, no dataflow',
    limits: string[],
  },
  coverage: { instrumented: 'yes' | 'no' | 'unknown' },
  headline,
}
```

On main, `fix` also carries an optional `action` (`SecurityFixActionSchema`) and each importer an optional `bindings` (packages/types/src/security-card.ts:59, :181).

Every claim on the card carries its provenance.
- `coverage.instrumented` is per service. When it isn't `'yes'`, the absence of `reachable-observed` is never presented as "not running". The headline says the service isn't instrumented.
- `dev: true` is shown on the card. A dev-only dependency is context unless it is `reachable-observed`.

## 5. Ranking

A list surface orders cards by:
1. `level`: `reachable-observed` > `reachable-static` > `reachable-release-change` > `precondition-unmet` > `imported`. `present` cards are context and are never ranked as findings.
2. then `advisory.severity`;
3. then `scope`: direct before transitive.

## 6. Surfaces

A scan or diff run by the CLI carries `coverage` (`ScanCoverage`): whether every source file was read, which were skipped after crashing a native parser, and whether the time budget ran out ([`cli-surface.md`](./cli-surface.md), the scan guard). A card's grade is only as complete as that coverage. A daemon's live-graph answer isn't an extraction run, and leaves `coverage` absent.

A diff carries `packagesUnknown`, one line, when what head uses isn't known by the rule the gate holds ([`no-regression-gate.md`](./no-regression-gate.md) section 3). Zero introduced findings then says nothing of the packages it names. The CLI prints it first, `security fix` doesn't call a fix cleared over it, and the action's `security-gate: fail` fails the check.

The MCP and REST surfaces that return cards (`get_cves`, `get_reachable_cves`, `is_reachable`, `scan_diff`, with REST parity) return this shape. Their names and parameters are set by the surface PR under mcp-tools.md and rest-api.md, against this card.

On main, there is no `get_cves` tool; the security tools are `get_reachable_cves`, `is_reachable`, `scan_diff` and `security_fix_plan` (packages/mcp/src/session-surface.ts:51).
