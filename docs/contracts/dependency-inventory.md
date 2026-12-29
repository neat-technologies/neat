---
name: dependency-inventory
description: Resolved third-party dependencies are graph nodes. One DependencyNode per resolved package version (ecosystem, name, version, purl), EXTRACTED from the lockfile; per-service facts (direct or transitive, dev, manifest locus, introducedBy) ride on a service→dependency DEPENDS_ON edge; first-party imports of a package are file→dependency IMPORTS edges carrying the specifier and bindings. Dependency code is extracted only for packages with an advisory match, and its symbols are owned by the DependencyNode, never by a first-party service.
governs:
  - "packages/core/src/extract/dependencies/**"
  - "packages/core/src/extract/dependency-symbols/**"
  - "packages/types/src/nodes.ts"
  - "packages/types/src/identity.ts"
adr: [ADR-274, ADR-028, ADR-030, ADR-032, ADR-158, ADR-293]
enforcement: [lint, review]
---

# Dependency inventory contract

A service runs third-party code, so the graph has to say which code. This contract defines how resolved dependencies enter the graph, and how a first-party file's use of one is recorded (ADR-274).

## 1. One node per resolved package version

`DependencyNode` is `{ id, type: 'DependencyNode', ecosystem, name, version, purl }`.

- `ecosystem` uses OSV's ecosystem names verbatim: `npm`, `PyPI`, `Go`, and later others. It's the key the advisory cache matches on (advisory-cache.md §3), so there's no translation step between the graph and the cache.
- `version` is the **resolved** version from a lockfile, or an exact pin. A declared range (`^4.17.0`) never becomes a node; guessing a version from a range would let NEAT report a CVE for code that isn't installed.
- An `n8nio/n8n:<x.y.z>` or `docker.n8n.io/n8nio/n8n:<x.y.z>` image tag in a Dockerfile `FROM` or a compose `image:` is an exact pin for `dep:npm:n8n@x.y.z`, with the image line as its `manifest` (ADR-293). A floating tag (`latest`, `1`, `1.2`) or a digest alone is not a pin. A lockfile that resolves `n8n` wins over an image tag. An n8n community package gets a node only from a lockfile: `.n8n/nodes/package-lock.json` committed to the repo, or a Dockerfile `npm i pkg@x.y.z`. §3 says which service each belongs to.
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

1. `npm-shrinkwrap.json` and `package-lock.json` (v1, v2 and v3), `pnpm-lock.yaml` (v5, v6 and v9), `yarn.lock`
2. `poetry.lock`, `uv.lock`, then `requirements.txt` exact pins (`==`)
3. `go.sum` together with `go.mod`

On main, the extractor uses the nearest `go.mod` at or above the service directory (`packages/core/src/extract/dependencies/index.ts:159`).

A uv workspace keeps one `uv.lock` at its root, so the nearest one at or above the service is read, and a service in a directory below it is resolved only when the lockfile lists that directory.

On main, `uv.lock` is read before `poetry.lock` (`packages/core/src/extract/dependencies/index.ts:126`).

For Go, `go.mod` since 1.17 is the complete build list and `go.sum` confirms it; before 1.17 the require block can omit indirect modules, so `go.sum` completes the module/version set.

A workspace's services share the JavaScript lockfile above them, so a pass parses each one once and resolves every service from that copy. The copy is used again only for the same path and the same content, nothing that receives it changes it, and it goes when the pass ends. A lockfile that doesn't parse is still reported for each service that needs it.

With no lockfile, only exact pins become nodes, and the service is marked `dependencyResolution: 'partial'` so a surface never presents an incomplete inventory as complete. A service whose directory holds more than one ecosystem is `partial` when any of its inventories is `partial`. On the extraction and install paths lockfiles are read and never written (init.md and sdk-install.md forbid writing them, ADR-047). The one exception is the remediation path: applying a proven fix (security-card.md §4, `security-apply.ts`) deliberately edits the manifest and regenerates the lockfile, a user-or-agent-triggered write that extraction and instrumentation never make.

A directory can hold more than one JavaScript lockfile, one of them often left over from another package manager. When `packageManager` in the `package.json` beside them names one of npm, pnpm or yarn and its lockfile is there, only that one is read. Otherwise the first in that order that resolves everything the manifest declares is used, and when none does, the first that can be read.

A `requirements.txt` that includes other files (`-r other.txt`) is read together with them, and theirs in turn, each once and only inside the scan root. Each file is the manifest of the packages it pins. An included file that isn't there, lies outside the scan root or is given by address can't be read, and is reported as such; an address is never shown. The first 100 files are read. Past that they are only compared with base's, and reported as one. A constraints file (`-c`) isn't read: it installs nothing itself.

**Declared packages and the lockfile.** The pass also reports, per service and ecosystem, what the manifest declares and whether the lockfile that governs the service resolves it (`packageCoverage` on the extraction result). It is never on the graph; the gate compares the two sides ([`no-regression-gate.md`](./no-regression-gate.md) section 3).

- **Which lockfile governs.** The one a service's packages are read from, when it sits beside the manifest or belongs to the workspace that lists the service. For a workspace member that is the lockfile at the workspace root; one inside the member is read only when the root has none, or has one without that member. A package outside the workspace isn't governed by a lockfile above it.
- **What counts as resolved.** The lockfile has a version the declared range allows, or it lists the same range for this service. An override, resolution, alias (`npm:`) or catalog counts through what the lockfile says of it. For Yarn a `catalog:` range is the one `.yarnrc.yml` beside the lockfile gives it, and a patch is the entry for that patch, bound to the package that asks for it; with no such range or entry it isn't resolved. An optional dependency with no entry counts when the lockfile lists that it was asked for, since one for another platform may have none.
- **An override, resolution or catalog entry the lockfile doesn't follow** is reported as unresolved. Not every form of one is compared.
- **Every locked version counts.** A `uv.lock` or `poetry.lock` split by platform or Python version lists a package more than once, and each version is a dependency. An alias is the package it installs. A peer dependency the service declares is a dependency when the lockfile has it.
- **An entry with no version** resolves nothing, whatever it is keyed by. Nor does one whose version isn't a version, or an npm or Berry entry whose version and resolution name different ones. A `yarn.lock` with an unresolved merge is one that can't be read, and so is a `pnpm-lock.yaml` with a key twice. A Berry `yarn.lock` and `.yarnrc.yml` are read as Yarn reads them: every value is text, so a range such as `2` or `1.10` without quotes stays as written, and of an entry given twice the last one counts. `pnpm-workspace.yaml` is read as text too, as pnpm 12 does. A `uv.lock` entry for the repository's own code (`editable`, `virtual` or `directory`) needs no version.
- **pnpm's own packages.** A `pnpm-lock.yaml` can hold two documents, the first with only what pnpm runs itself with (`packageManagerDependencies`, `configDependencies`). The second is the project's lockfile and is the one read. The first document's packages are left out of the inventory. The limits of the shared YAML reader hold over the whole file.
- **What is left out.** Peer dependencies, `workspace:`, `file:`, `link:`, `portal:`, path and git dependencies, and packages of the same workspace. A peer dependency the lockfile has is still in the inventory.
- **A lockfile that can't be read** is recorded as an extraction error and reported as unread. It is never taken for an empty one.

**n8n versions** (ADR-293 decision 10). An n8n export has no manifest, so its version sources are the repo's container files. They are read in this phase, on a full pass and a `scope: 'security'` pass alike.

- **Whose dependency it is.** The service that owns an n8n export (static-extraction.md) runs n8n, so it gets the `DEPENDS_ON` edge, and the scan root's ServiceNode does when no service contains the export. A service with no export gets none, and a repo with no export gets no `n8n` node from its image tags.
- **Which pin.** A pin in a file the service owns, else the repo's other pins. When that gives more than one version, each is a dependency with its own line: the repo runs them all, and choosing one would hide the other's advisories. The same goes for a community package.
- **What is read.** Every `Dockerfile`, `Dockerfile.*`, `*.Dockerfile` and compose file (`isComposeFileName`) the source walk reaches, test and fixture paths left out as they are for exports. In a Dockerfile, each `FROM`; in a compose file, each service's `image:`, a merged (`<<`) one included. `docker.io/n8nio/n8n` is the same image as `n8nio/n8n`. A tag with a digest beside it is a pin by its tag. A tag with a suffix (`1.2.3-debian`) or a variable (`${N8N_VERSION}`, a default value included) is not a pin, and `.env` is never read for one.
- **Community packages.** A package is one an export names: the step type's prefix, when it is `n8n-nodes-<name>` or `@<scope>/n8n-nodes-<name>` and not `n8n-nodes-base` or under `@n8n/`. From the committed lockfile come the package and its whole tree; from a Dockerfile, the package alone. The lockfile wins. A package no export names is not inventoried.
- **Partial.** An image tag or a Dockerfile install says nothing about what n8n or the package depends on, so the service is `dependencyResolution: 'partial'`.
- **Version unknown.** A service that owns an export but gets no `n8n` version (no lockfile resolves it, and no container file pins it) records why on its ServiceNode, as `unknownVersions: [{ package: 'n8n', reason, side: 'repo', file?, line?, image? }]`, so no surface reads the missing version as "no n8n advisories". `reason` is one of four values:
  - `unpinned-tag`: the image names no tag (`n8nio/n8n`, which is `latest`), `latest`, or a tag that isn't a full `x.y.z`, such as `next`, `1.2` or `1.2.3-debian`;
  - `env-interpolated`: the tag is a variable (`${N8N_VERSION}`), with or without a default;
  - `digest-only`: a digest with no tag;
  - `no-image-found`: no container file names an n8n image.

  One entry is recorded per unpinned image, at its file and line. `side` is `repo`: the repo doesn't pin a version. The entry is dropped when a later pass finds a pin. `GET /graph/security/reachable-cves` carries these as `unknownVersions`, one per service, and the answer says the package's advisories can't be matched there, instead of saying none were found. So does every other surface that reports a security result. `GET /graph/security/scan-diff` carries the head checkout's `unknownVersions`, and `scan_diff` names them. The GitHub Action's security comment leads with `<package> version unknown, so advisories can't be matched` instead of `no known vulnerabilities`, whenever the result carries one and nothing was found.
- **Fixing one.** The version lives in the container file, not in `package.json`, so the remediation path never applies it: `neat security fix` lists it as not auto-fixable and names the file, the line and the version to move to.

## 4. First-party imports are edges

When a first-party file imports a package, extraction records an EXTRACTED `IMPORTS` edge `file → dependency`. Its evidence carries:

- `specifier`: the import string as written (`lodash`, `lodash/template`, `jinja2.filters`)
- `importSites`: each import of the package in the file, `{ specifier, line, bindings }`, sorted by specifier, when there is more than one. The edge is one per file and package, and `specifier` and `line` are the earliest.
- `bindings`: the names bound locally (`{ template }`, `_`, `Template`)
- `line`

The code steps of an n8n export import the same way, from the export's file and with no snippet, when the service's lockfile resolves `n8n` (static-extraction.md, "Code nodes").

Test files are excluded under the existing test-scope precision filter (static-extraction.md). The edge is what makes a finding `imported` (security-card.md §2). It also lets the symbol-grain resolver (§5) turn a call on a binding into a call into the package.

## 5. Dependency code is extracted only where it matters

NEAT extracts a dependency's own source with the same symbol-grain producers it runs on first-party code (ADR-158), but only for dependency versions with at least one advisory match (advisory-cache.md §3). Extraction cost is bounded by the number of matched packages, never by the size of the lockfile.

- **Source.** The source is the installed copy when the project has one (`node_modules/<name>`, the active `site-packages/<name>`, the Go module cache), and only when its version is the matched one. The registry release fetched by the advisory cache (advisory-cache.md §4) is not yet used in its place: with no installed copy, the package's code stays out of the graph, the card stays at `imported`, and its limits say the package was not found installed, which is a different statement from "no path was found" (security-card.md §2). Dependency code is read, never executed: no install scripts, no imports.
- **Who loads it.** Two callers run this extraction, both for the matched versions only. The daemon (and `neat watch`) runs it in the dependency-code loop on its own cadence, after the advisory match, so the security queries read what the loop left in the graph. The one-shot `neat security scan` / `diff` / `fix` (cli-surface.md) runs it once in-process, between the advisory match and the card build, on its own scratch graph. Both give the same card for the same checkout. A read surface over a live graph (REST, MCP) never loads dependency code itself.

  On main, only the daemon starts the dependency-code loop; `neat watch` does not (`packages/core/src/daemon.ts:734`).
- **Ownership.** Dependency symbols are owned by the DependencyNode: `symbol:dep:<ecosystem>:<name>@<version>:<relPath>#<qualname>`, built by `dependencySymbolId(...)`. They never appear under a first-party service, so every first-party query (blast radius, divergences, incident cards) is unchanged by their presence.
- **Calls into the package.** First-party → package calls resolve through the IMPORTS bindings. A call on an imported binding (`template(...)`) or on an imported namespace (`_.template(...)`) becomes an EXTRACTED `CALLS` edge from the calling first-party symbol to the package's exported symbol. Python resolves the same shape (ADR-285): `fn()` after `from pkg.mod import fn`, or `pkg.mod.fn()` after `import pkg`, keyed by the distribution's import root so `yaml` resolves to PyYAML. Package-internal CALLS edges come from the same producers, function-level for Python (`dependency-symbols/python-internal-edges.ts`): a bare call to a same-file module-level function or one imported `from .mod import fn`, and `mod.fn()` to a function in an imported module. A name an enclosing function rebinds (a parameter, a local, a nested def) is left unresolved rather than resolved to a module-level symbol, and one level of `__init__` re-export is followed, so `pkg.entry` resolves to the submodule `pkg/__init__.py` re-exports it from. Go resolves the same way (ADR-290): a `pkg.Func` call through the file's import binding into the located module, where an import binds its alias, else the `package` clause the located package's built files agree on (an import whose code isn't located, or whose files disagree, binds nothing), a method only on a receiver whose struct type and method the same package declares, and never through a local that shadows the binding (#1798). When an OSV entry carries `ecosystem_specific.imports[].symbols`, those functions are the card's targets; otherwise the advisory's fix diff decides. A JS/TS call into a package also records on its edge the options it passes (`callOptions`, one entry per call site, at most 20; past that the last entry is unreadable), for the option precondition (security-card.md §2d, ADR-292). The options argument's position is the called function's options parameter in the installed package (named like options, else a destructured object parameter; none for a function that reads `arguments` or reassigns a parameter from another). At that position an absent argument is no options, and an object literal or a same-scope `const` object is read key by key. A `const` object, or a `const` array in an option value, is followed only when every other reference to it is the same kind of read, as an argument (or an object argument's property value) of a call to the same function. An alias, a place in another object or array, a property read or write, another call, or an export lets something else change it, in this module or another, so the site is unreadable; anything else is unreadable. With no position known, every argument must be a literal, a function or such an object. A spread or a computed key is unreadable. Any other reference to the package binding in the same file (`const p = qs.parse`, `{ p: qs.parse }`, `qs.parse.call(...)`, `Reflect.apply(qs.parse, ...)`) adds an unreadable `unresolvedUse` entry to every edge from that file into the package, since the package may be called there with options no edge records. So does a use with no binding to follow: a re-export (`export { parse } from 'qs'`), a dynamic `import('qs')`, or a `require('qs')` that isn't a declaration's whole value. A file that names the package in a string is read for these even without an IMPORTS edge, and a use in a file with no resolved call into the package is recorded on every edge into it from the service, with the entry's `file` naming where it is.
- **The Go standard library** (ADR-290 decision 6). Its version is read from `go.mod`'s `toolchain` line, else its `go` line as a floor (a trailing comment is allowed, with or without a space before it, and a prerelease such as `go1.23rc1` reads as `1.23.0-rc.1`, as the Go vulnerability database writes it), and inventoried as OSV package `stdlib` in the `Go` ecosystem, a direct dependency of the service. A first-party file that imports a standard-library package (an import path with no dot in its first element, other than the service's own module) has an IMPORTS edge to it, whose evidence lists every standard-library path the file imports (`importSites`). A stdlib advisory concerns a service only through the packages its entries name (`imports[].path`): a service whose files import none of them is `present`, not `imported`. Its importers carry the line and bindings of the named packages' own imports. An advisory that names no package falls back to any stdlib import. Every stdlib card says the version was inferred from go.mod. No stdlib source is loaded and no stdlib symbols are minted. A first-party call `pkg.F()` through a standard-library import binding (its alias, else the path's last element, or the one before a `/vN` suffix) to a function a matched advisory names becomes an EXTRACTED `CALLS` edge from the calling symbol to the `stdlib` DependencyNode, carrying `callee` (`crypto/x509.ParseCertificate`) and the call site as evidence, one edge per caller and callee (`calleeEdgeId`). A call to a function no advisory names mints nothing, and a method on a value of a stdlib type stays unresolved (decision 4). These edges end at a DependencyNode, which first-party traversals never cross, so blast radius, dependencies and root cause are unchanged by them. That includes the declared callees a hang is traced through. The `toolchain` package is out of scope.
- **What it cannot see.** A call that doesn't go through code isn't resolved: a template string invoking a filter, a dynamic `require`, reflection. A method or selector call on a value or `self` (`obj.fn()`, `self.fn()`) is not resolved either, since its target needs the receiver's type, so a chain that dispatches through methods (PyYAML's `load` reaching its resolver through instance methods) is not connected, which is out of scope here and would be its own ruling (ADR-285). The resolver records nothing in those cases, and the security card states the limit: a path that found no route to changed code is not the same as a proof none exists (security-card.md §2).

## 6. Authority

Mutation stays with `extract/*` (ADR-030). Lockfile parsing lives in `packages/core/src/extract/dependencies/`, and dependency symbol extraction in `packages/core/src/extract/dependency-symbols/`. Neither touches first-party nodes except to add the `DEPENDS_ON` and `IMPORTS` edges above.
