---
name: advisory-cache
description: Advisories are shared public reference data, never tenant graph data. Normalized OSV records, folded by alias, held in a cache that a NEAT-hosted mirror serves and that falls back locally to OSV querybatch or the bulk export (opt-out NEAT_ADVISORIES=off). Matching an inventory against a cache snapshot is a pure, deterministic function. For each advisory of a package some service imports, the cache also holds NEAT's own fix-diff, the symbols that changed between the last affected and first fixed release, computed once and shared.
governs:
  - "packages/core/src/advisories/**"
adr: [ADR-274, ADR-158]
enforcement: [lint, review]
---

# Advisory cache contract

Known vulnerabilities are public facts about packages. NEAT stores them once and shares them, and keeps them out of any project's graph (ADR-274).

## 1. What a cached advisory holds

A normalized OSV record:

```
{
  id, aliases[], summary, details,
  severity: { cvss?: string, score?: number, label: 'critical'|'high'|'moderate'|'low'|'unknown' },
  cwe[], published, modified,
  affected: [{ ecosystem, name, ranges[], versions?: string[], symbols?: string[], importPaths?: string[], goos?: string[] }],
  fixRefs[],
  fixCommits?: string[],   // GitHub commit URLs from any reference
  fixDiff?: { from, to, changed: [{ symbol, file, kind, namedInAdvisory, inFixCommit? }], fixScope?: 'fix-commit' | 'release', fixCommits?: string[], preconditions?: { hunks: OptionGuard[][], defaults } }
}
```

- **Alias folding.** Records that alias each other (a GHSA and a PYSEC for the same issue) fold into one entry. The canonical id is the GHSA id when one exists, and the rest go to `aliases`. A surface never shows the same vulnerability twice.
- `affected[].symbols` carries curated symbols where the source publishes them (vuln.go.dev's `ecosystem_specific.imports[].symbols` for Go).
- `affected[].importPaths` carries every `imports[].path` an entry names, with symbols or without. For the Go stdlib, these are the packages a service must import for the advisory to concern it (dependency-inventory.md §5).
- `affected[].goos` carries the operating systems an entry is limited to: the union of `imports[].goos`, present only when every import the entry names has a list. Absent means every OS (security-card.md §2e).
- `fixDiff` is NEAT's own derived data (§4).

On main, `severity` carries no `score`, `published` is optional, each `affected` entry may also carry `importPaths`, and each changed symbol carries a `status` (`modified` | `new` | `removed`) (packages/core/src/advisories/normalize.ts:25, packages/core/src/advisories/fixdiff.ts:24).

## 2. Where it comes from

NEAT checks three sources in order. The engine must work with only the local fallbacks, so nothing waits on the hosted mirror existing:

1. **The NEAT-hosted mirror.** A shared mirror of the OSV bulk exports, refreshed on a cadence, queried by package. Using it keeps a project's dependency inventory from going to any third party. The URL is configurable, in the same shape as `NEAT_COMPAT_URL`.
2. **OSV `querybatch`** (`https://api.osv.dev/v1/querybatch`), then `/v1/vulns/{id}` for full records. This sends the inventory's package names and versions to osv.dev. `neat doctor` says so in one line whenever this path is active.
3. **The OSV bulk export** (`<ecosystem>/all.zip`), for offline or bench use.

On main, one source is selected per environment rather than tried in order: the mirror when `NEAT_ADVISORIES_URL` is set, OSV otherwise, with no fallback between them (packages/core/src/advisories/source.ts:88). The bulk export is not built (source.ts:41). The OSV disclosure line is printed by `neat doctor` and by every `neat security` run (source.ts:55).

`NEAT_ADVISORIES=off` disables all three. Surfaces then report "advisories disabled" rather than "no vulnerabilities".

The local cache lives under `~/.neat/advisories/`, keyed by ecosystem and package, with each entry stamped with when it was fetched. The default refresh is 24 hours. A failed refresh keeps serving the last good snapshot, and says how old it is.

On main, the cache is under `<NEAT_HOME>/advisories/` when `NEAT_HOME` is set, with one file per ecosystem, package and version (packages/core/src/advisories/source.ts:95).

## 3. Matching is pure

`matchAdvisories(inventory, snapshot) → Match[]` is a pure function: no I/O, no clock, no mutation. The same inventory and the same snapshot always give the same matches.

- npm and Go: `semver` over `SEMVER`-type ranges.
- PyPI: exact membership in `affected[].versions`. OSV PyPI ranges are `ECOSYSTEM`-type (PEP 440), which `semver` doesn't order correctly, and PyPI records enumerate the affected versions.

  On main, a PyPI record that lists no versions is matched against its range with PEP 440 ordering, and npm and Go also match an explicit `versions` entry (packages/core/src/advisories/match.ts:69).
- Every match carries the snapshot's `asOf`, which reaches the security card.

## 4. The fix-diff

For each (advisory, package) with a known fixed version, where some service's own (non-test) code imports the package, NEAT works out what the fix changed:

1. `to` is the first fixed version. `from` is the release immediately before it in the registry's version list, inside the affected range.
2. Fetch both releases from the registry (npm tarball, PyPI wheel with an sdist fallback, Go module zip) and read their package source into import-rooted paths: a wheel is already import-rooted, an sdist's `<name>-<version>/` wrapper and a `src/` layout are stripped, and the npm `package/` and Go `<module>@<version>/` prefixes are stripped, so a changed symbol's file lines up with the dependency's SymbolNode. Archives are read in memory, size- and time-bounded, and never executed.
3. Run NEAT's symbol-grain producers (ADR-158) over both.
4. A symbol is in `changed` when its own tokens differ (excluding nested symbols, comments, docstrings and type annotations), or when it's new in or removed by `to` (a deleted vulnerable function still shipped in the affected version). Class-kind symbols are excluded; their methods carry the change.
5. `namedInAdvisory` is true when the symbol's name appears in the advisory's summary or details. It never removes a symbol from `changed`; the security card uses it to grade (security-card.md §2c).
6. **Scope to the fix commit.** `fixCommits` holds every reference URL shaped like `https://github.com/<owner>/<repo>/commit/<sha>`, whatever its OSV type (sources file fix commits under FIX or WEB). For up to five of them, NEAT fetches `https://github.com/<owner>/<repo>/commit/<sha>.patch` and reads it file by file, skipping the commit message. A commit touches a changed symbol's file when the repository path equals the package-relative file or ends with it, so `src/jinja2/utils.py` is `jinja2/utils.py`. Within a touched file, each hunk's changed lines are placed in the releases: a removed line in the vulnerable release, an added line in the fixed one, by the hunk's context. A changed symbol is `inFixCommit` when one of those lines falls inside it (the innermost function or method whose span holds the line). Context lines and hunk headers mark nothing, and neither do blank or comment-only lines, or a removed/added pair that differs only in formatting. A closer-only line (`}`, `);`) does count: moving one moves which statements a block holds. A line starting with `*` or `/*` counts as a comment only when the parsed release puts it inside one, since in Go it can be a pointer write and in Python an unpacking. Formatting means whitespace outside string literals and, outside Python, a trailing comma or semicolon; in Python a change of indentation or a trailing comma is behaviour, and whitespace inside a string is behaviour everywhere. A module-level line marks nothing when it is part of a new declaration, since code that reads a new name has to change to read it. Any other module-level line, or a line in a class body outside its methods (a class attribute), marks the changed symbols it names, or every changed symbol of the file when it names none. When either release's files can't be read, or a hunk with a behavioural change can't be placed (its context and changed lines aren't in the release, or match more than one place in it, as when a fix adds the same guard to two look-alike loops), that file falls back to the name rule: a changed symbol is marked when its base name appears in the file's hunks, headers included, and when they name none, all of them count (#1852). A commit only narrows: it never adds a symbol the release diff doesn't hold. When at least one symbol is marked, `fixScope` is `'fix-commit'` and `fixCommits` lists the commits that matched; otherwise (no commit, none readable, none touching a changed file) `fixScope` is `'release'`. An entry cached before this step has no `fixScope`, read as `'release'`.

   The patch fetch is the one allowance beyond the package registries: host `github.com`, path exactly `/<owner>/<repo>/commit/<hex sha>.patch`, no query, no credentials, no port, https only, redirects refused, the body capped at 4 MiB and time-bounded like every other fetch. The commit URL comes from the advisory, which the user already fetched, and names a public commit, so it discloses nothing about the project. A failed fetch falls open to `'release'`, and nothing in this step can remove the release fix-diff it narrows.

7. **Read the option guards (ADR-292).** For an npm fix-diff scoped to a fix commit, each hunk of the commit's patch is placed in the vulnerable release (the fixed release for a pure addition) and the option conditions dominating its changed rows are read: one or more conjunctions per hunk (any of them lets the hunk's code run), `{ key, test: truthy | falsy | equals | notEquals | includes | notIncludes }`, plus the library's defaults for those keys: a literal or a list of literals, `'?'` where a default is neither. A condition is read through a local one-expression helper, with a local compared to literals in a sibling conjunct pinned one alternative per literal (ADR-292 decision 5). When in doubt a condition is read as true, never as a guard (#1912): a pin needs `===` and a local declared in the row's own function that nothing rebinds, no closure names and no `arguments`, `eval` or `with` can reach; a helper needs exactly one declaration in its file and must not be async or a generator; a local destructured with a default or bound more than once in its function doesn't stand for its option; a string literal with an escape sequence, or a number `Number()` can't spell, isn't a literal; loose `==` / `!=` are read only against null, and strict `===` / `!==` never against null or undefined, which the call-site check can't tell apart. The result is `preconditions`. When no hunk can be placed and parsed, it is absent and the fix-diff unchanged. A hunk that adds code but can't be placed in either release counts as ungated, as does every hunk past the first 40; a pure deletion of code neither release carries is skipped, since the installed version doesn't run it.

- **Transient misses aren't cached.** When the release fetch itself fails in a way the next attempt may not (a network error, a timeout, HTTP 429 or a 5xx), the cache entry is written as `fixDiffsSkipped`, so the next read builds the fix-diff again rather than serving package grain for the rest of the TTL. A final miss (no fixed version, no release pair, a 404, an archive that can't be read) is cached as before.

The fix-diff is computed once per (advisory, package, from, to) and shared through the cache like the advisory itself. It is deterministic: the same two releases always give the same set.

- **Only for imported packages.** A fix-diff only serves a finding that's `imported` or above: one that stops at the lockfile (`present`) never walks into the package, whatever the fix changed. So a refresh builds fix-diffs for imported packages only, and a cache entry written without them says so (`fixDiffsSkipped`). When the package is imported later, the next read builds them from the cached advisories, without asking the source again. An entry that doesn't say so had its fix-diffs built.
- **Several advisories in one release.** When one release fixes several advisories, they share a changed set. Each advisory's card then says "changed in the fix release", never "the vulnerable function".
- **No fix-diff.** With no fixed version, or a release that can't be extracted, the advisory has no fixDiff, and findings fall back to package grain (security-card.md §3).

  On main, the Go standard library never gets a fix-diff, since it has no module release to fetch (packages/core/src/advisories/release-fetch.ts:420).
- **Curated symbols.** Where they exist (Go), they are used as-is. The fix-diff is computed alongside them as a cross-check.

## 5. Never in a tenant graph

Advisory bodies and fix-diffs never enter a project's graph or snapshot. A project's graph holds its DependencyNodes (dependency-inventory.md), and a security card references an advisory by id and `asOf`. A hosted tenant reads the shared mirror; it doesn't hold its own copy.
