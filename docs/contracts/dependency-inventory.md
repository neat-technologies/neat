---
name: dependency-inventory
description: Resolved third-party dependencies are graph nodes. One DependencyNode per resolved package version (ecosystem, name, version, purl), EXTRACTED from the lockfile; per-service facts (direct or transitive, dev, manifest locus, introducedBy) ride on a service→dependency DEPENDS_ON edge; first-party imports of a package are file→dependency IMPORTS edges carrying the specifier and bindings. Dependency code is extracted only for packages with an advisory match, and its symbols are owned by the DependencyNode, never by a first-party service.
governs:
  - "packages/core/src/extract/dependencies/**"
  - "packages/core/src/extract/dependency-symbols/**"
  - "packages/types/src/nodes.ts"
  - "packages/types/src/identity.ts"
adr: [ADR-274, ADR-028, ADR-030, ADR-032, ADR-158]
enforcement: [lint, review]
---

# Dependency inventory contract

A service runs third-party code, so the graph has to say which code. This contract defines how resolved dependencies enter the graph, and how a first-party file's use of one is recorded (ADR-274).

## 1. One node per resolved package version

`DependencyNode` is `{ id, type: 'DependencyNode', ecosystem, name, version, purl }`.

- `ecosystem` uses OSV's ecosystem names verbatim: `npm`, `PyPI`, `Go`, and later others. It's the key the advisory cache matches on (advisory-cache.md §3), so there's no translation step between the graph and the cache.
- `version` is the **resolved** version from a lockfile, or an exact pin. A declared range (`^4.17.0`) never becomes a node; guessing a version from a range would let NEAT report a CVE for code that isn't installed.
- `id` is `dep:<ecosystem>:<name>@<version>`, built by `dependencyId(ecosystem, name, version)` in `@neat.is/types/identity`. Hand-rolled ids are a violation (identity.md).
- Provenance is EXTRACTED. The node is shared across every service in the project that resolves the same version.

`ServiceNode.dependencies` (the declared name → range map) stays as it is. It's the declared view; the DependencyNode is the resolved view.

## 2. Per-service facts live on the edge

The same version can be a direct dependency of one service and a transitive one of another, so those facts belong to the relationship, not the node. Each service that resolves a version gets an EXTRACTED `DEPENDS_ON` edge `service → dependency` carrying:

- `scope: 'direct' | 'transitive'`
- `dev: boolean`: a dev-only dependency. It's kept on the graph, and the security card says so (security-card.md §4).
- `manifest: { file, line? }`: the lockfile entry that resolved it, or the manifest line for an exact pin. This is the edge's `evidence.file`, so ghost-edge cleanup keyed on `evidence.file` (static-extraction.md) retires it when the lockfile changes.
- `introducedBy: string[]`: for a transitive dependency, the names of the direct dependencies whose subtree pulls it in. It's the handle a fix needs ("bump express to pull a fixed qs").

## 3. Sources

A service directory holds the manifests of every ecosystem it runs. The extractor reads them all and unions the result, independent of the service's primary language, so a directory carrying more than one ecosystem's manifest (a Go or Python backend that ships a bundled JS frontend from the same folder, for example) contributes DependencyNodes for each. Each dependency's own manifest is the `evidence.file` of its `DEPENDS_ON` edge, so a directory's npm and Go dependencies retire independently when their respective manifests change.

Within an ecosystem the extractor reads, in priority order:

1. `package-lock.json` (v2 and v3), `pnpm-lock.yaml`, `yarn.lock`
2. `poetry.lock`, `uv.lock`, then `requirements.txt` exact pins (`==`)
3. `go.sum` together with `go.mod`

For Go, `go.mod` since 1.17 is the complete build list and `go.sum` confirms it; before 1.17 the require block can omit indirect modules, so `go.sum` completes the module/version set.

With no lockfile, only exact pins become nodes, and the service is marked `dependencyResolution: 'partial'` so a surface never presents an incomplete inventory as complete. A service whose directory holds more than one ecosystem is `partial` when any of its inventories is `partial`. On the extraction and install paths lockfiles are read and never written (init.md and sdk-install.md forbid writing them, ADR-047). The one exception is the remediation path: applying a proven fix (security-card.md §4, `security-apply.ts`) deliberately edits the manifest and regenerates the lockfile, a user-or-agent-triggered write that extraction and instrumentation never make.

## 4. First-party imports are edges

When a first-party file imports a package, extraction records an EXTRACTED `IMPORTS` edge `file → dependency`. Its evidence carries:

- `specifier`: the import string as written (`lodash`, `lodash/template`, `jinja2.filters`)
- `bindings`: the names bound locally (`{ template }`, `_`, `Template`)
- `line`

Test files are excluded under the existing test-scope precision filter (static-extraction.md). The edge is what makes a finding `imported` (security-card.md §2). It also lets the symbol-grain resolver (§5) turn a call on a binding into a call into the package.

## 5. Dependency code is extracted only where it matters

NEAT extracts a dependency's own source with the same symbol-grain producers it runs on first-party code (ADR-158), but only for dependency versions with at least one advisory match (advisory-cache.md §3). Extraction cost is bounded by the number of matched packages, never by the size of the lockfile.

- **Source.** The source is the installed copy when the project has one (`node_modules/<name>`, the active `site-packages/<name>`, the Go module cache), and only when its version is the matched one. The registry release fetched by the advisory cache (advisory-cache.md §4) is not yet used in its place: with no installed copy, the package's code stays out of the graph, the card stays at `imported`, and its limits say the package was not found installed, which is a different statement from "no path was found" (security-card.md §2). Dependency code is read, never executed: no install scripts, no imports.
- **Who loads it.** Two callers run this extraction, both for the matched versions only. The daemon (and `neat watch`) runs it in the dependency-code loop on its own cadence, after the advisory match, so the security queries read what the loop left in the graph. The one-shot `neat security scan` / `diff` / `fix` (cli-surface.md) runs it once in-process, between the advisory match and the card build, on its own scratch graph. Both give the same card for the same checkout. A read surface over a live graph (REST, MCP) never loads dependency code itself.
- **Ownership.** Dependency symbols are owned by the DependencyNode: `symbol:dep:<ecosystem>:<name>@<version>:<relPath>#<qualname>`, built by `dependencySymbolId(...)`. They never appear under a first-party service, so every first-party query (blast radius, divergences, incident cards) is unchanged by their presence.
<<<<<<< HEAD
- **Calls into the package.** First-party → package calls resolve through the IMPORTS bindings. A call on an imported binding (`template(...)`) or on an imported namespace (`_.template(...)`) becomes an EXTRACTED `CALLS` edge from the calling first-party symbol to the package's exported symbol. Python resolves the same shape (ADR-285): `fn()` after `from pkg.mod import fn`, or `pkg.mod.fn()` after `import pkg`, keyed by the distribution's import root so `yaml` resolves to PyYAML. Package-internal CALLS edges come from the same producers, function-level for Python (`dependency-symbols/python-internal-edges.ts`): a bare call to a same-file module-level function or one imported `from .mod import fn`, and `mod.fn()` to a function in an imported module. A name an enclosing function rebinds (a parameter, a local, a nested def) is left unresolved rather than resolved to a module-level symbol, and one level of `__init__` re-export is followed, so `pkg.entry` resolves to the submodule `pkg/__init__.py` re-exports it from. Go resolves the same way (ADR-290, built in #1832): a `pkg.Func` call through the file's import binding (path or alias) into the located module, a method only on a receiver whose struct type and method the same package declares, and never through a local that shadows the binding (#1798). When an OSV entry carries `ecosystem_specific.imports[].symbols`, those functions are the card's targets; otherwise the advisory's fix diff decides. Until #1832 merges, a Go finding stops at `imported`. A JS/TS call into a package also records on its edge the options it passes (`callOptions`, one entry per call site, at most 20; past that the last entry is unreadable), for the option precondition (security-card.md §2d, ADR-292). The options argument's position is the called function's options parameter in the installed package (named like options, else a destructured object parameter; none for a function that reads `arguments` or reassigns a parameter from another). At that position an absent argument is no options, and an object literal or a same-scope `const` object never written to afterwards is read key by key; anything else is unreadable. With no position known, every argument must be a literal, a function or such an object. A spread or a computed key is unreadable. Any other reference to the package binding in the same file (`const p = qs.parse`, `{ p: qs.parse }`, `qs.parse.call(...)`, `Reflect.apply(qs.parse, ...)`) adds an unreadable `unresolvedUse` entry to every edge from that file into the package, since the package may be called there with options no edge records. So does a use with no binding to follow: a re-export (`export { parse } from 'qs'`), a dynamic `import('qs')`, or a `require('qs')` that isn't a declaration's whole value. A file that names the package in a string is read for these even without an IMPORTS edge, and a use in a file with no resolved call into the package is recorded on every edge into it from the service, with the entry's `file` naming where it is.
=======
- **Calls into the package.** First-party → package calls resolve through the IMPORTS bindings. A call on an imported binding (`template(...)`) or on an imported namespace (`_.template(...)`) becomes an EXTRACTED `CALLS` edge from the calling first-party symbol to the package's exported symbol. Python resolves the same shape (ADR-285): `fn()` after `from pkg.mod import fn`, or `pkg.mod.fn()` after `import pkg`, keyed by the distribution's import root so `yaml` resolves to PyYAML. Package-internal CALLS edges come from the same producers, function-level for Python (`dependency-symbols/python-internal-edges.ts`): a bare call to a same-file module-level function or one imported `from .mod import fn`, and `mod.fn()` to a function in an imported module. A name an enclosing function rebinds (a parameter, a local, a nested def) is left unresolved rather than resolved to a module-level symbol, and one level of `__init__` re-export is followed, so `pkg.entry` resolves to the submodule `pkg/__init__.py` re-exports it from. Go resolves the same way (ADR-290, built in #1832): a `pkg.Func` call through the file's import binding (path or alias) into the located module, a method only on a receiver whose struct type and method the same package declares, and never through a local that shadows the binding (#1798). When an OSV entry carries `ecosystem_specific.imports[].symbols`, those functions are the card's targets; otherwise the advisory's fix diff decides. Until #1832 merges, a Go finding stops at `imported`. A JS/TS call into a package also records on its edge the options it passes (`callOptions`, one entry per call site, at most 20; past that the last entry is unreadable), for the option precondition (security-card.md §2d, ADR-292). The options argument's position is the called function's options parameter in the installed package (named like options, else a destructured object parameter; none for a function that reads `arguments` or reassigns a parameter from another). At that position an absent argument is no options, and an object literal or a same-scope `const` object is read key by key. A `const` object, or a `const` array in an option value, is followed only when every other reference to it is the same kind of read, as an argument (or an object argument's property value) of a call to the same function. An alias, a place in another object or array, a property read or write, another call, or an export lets something else change it, in this module or another, so the site is unreadable; anything else is unreadable. With no position known, every argument must be a literal, a function or such an object. A spread or a computed key is unreadable. Any other reference to the package binding in the same file (`const p = qs.parse`, `{ p: qs.parse }`, `qs.parse.call(...)`, `Reflect.apply(qs.parse, ...)`) adds an unreadable `unresolvedUse` entry to every edge from that file into the package, since the package may be called there with options no edge records. So does a use with no binding to follow: a re-export (`export { parse } from 'qs'`), a dynamic `import('qs')`, or a `require('qs')` that isn't a declaration's whole value. A file that names the package in a string is read for these even without an IMPORTS edge, and a use in a file with no resolved call into the package is recorded on every edge into it from the service, with the entry's `file` naming where it is.
>>>>>>> origin/main
- **The Go standard library** (ADR-290, not built yet: a follow-up on #1827). Its version is to be read from `go.mod`'s `toolchain` line, else its `go` line as a floor, and inventoried as OSV package `stdlib` in the `Go` ecosystem. Every stdlib finding will say "version inferred from go.mod". Reachability will use the entry's `imports[].path` and `symbols` against first-party calls, with no stdlib source loaded. The `toolchain` package is out of scope. Until then the stdlib is not inventoried.
- **What it cannot see.** A call that doesn't go through code isn't resolved: a template string invoking a filter, a dynamic `require`, reflection. A method or selector call on a value or `self` (`obj.fn()`, `self.fn()`) is not resolved either, since its target needs the receiver's type, so a chain that dispatches through methods (PyYAML's `load` reaching its resolver through instance methods) is not connected, which is out of scope here and would be its own ruling (ADR-285). The resolver records nothing in those cases, and the security card states the limit: a path that found no route to changed code is not the same as a proof none exists (security-card.md §2).

## 6. Authority

Mutation stays with `extract/*` (ADR-030). Lockfile parsing lives in `packages/core/src/extract/dependencies/`, and dependency symbol extraction in `packages/core/src/extract/dependency-symbols/`. Neither touches first-party nodes except to add the `DEPENDS_ON` and `IMPORTS` edges above.
