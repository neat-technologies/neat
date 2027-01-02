---
name: publish-system
description: Bin-wrapper subpath validity, version lockstep across six packages, tarball smoke-test gate with post-neatd liveness, dependency order, idempotency, npm immutability, engines field. Catches the 0.2.6 broken-publish and 0.3.0 broken-tarball failure shapes mechanically.
governs:
  - "packages/neat.is/bin/**"
  - "packages/neat.is/package.json"
  - "packages/core/package.json"
  - "packages/mcp/package.json"
  - "packages/types/package.json"
  - "packages/claude-skill/package.json"
  - ".github/workflows/publish.yml"
  - "scripts/publish.sh"
  - "server.json"
  - "packages/vscode/package.json"
  - ".github/workflows/publish-vscode.yml"
  - "scripts/check-release-pins.mjs"
  - ".github/workflows/practice-gate.yml"
  - "scripts/practice-gate-skip.mjs"
  - "e2e/practice/**"
  - ".github/workflows/npm-undo.yml"
  - "scripts/npm-undo.mjs"
adr: [ADR-052, ADR-064, ADR-059, ADR-153, ADR-171, ADR-289, ADR-346]
enforcement: [lint, review]
---

# Publish system contract

The npm publish pipeline. Six packages ship to the registry on every release; the system has been load-bearing since 0.2.5 but had no contract coverage, which is how the 0.2.6 broken-publish bug shipped and how the 0.3.0 broken-tarball followed. ADR-052 closed the first failure shape; ADR-064 closes the second.

On main, the workflow also publishes `@neat.is/instrumentation-registry`, versioned on its own (1.x) and outside the lockstep, first, then `@neat.is/otel-node`, ahead of `types` (.github/workflows/publish.yml:126, .github/workflows/publish.yml:127).

## Six packages, dependency-ordered

```
@neat.is/types  →  @neat.is/core  →  @neat.is/mcp  →  @neat.is/claude-skill  →  neat.is
```

The umbrella has no code of its own: three bin wrappers in `packages/neat.is/bin/` that delegate to dist files in `core` and `mcp` via `require()`. That delegation is what `npm install -g neat.is` relies on to put `neat` / `neatd` / `neat-mcp` on PATH.

## Bin-wrapper subpath validity

Every `require('@scope/pkg/subpath')` in `packages/neat.is/bin/*` must resolve to a path exposed in the target package's `exports` field.

Today's wrappers (post-0.2.7):

| Wrapper | `require()` target | Must appear in |
|---|---|---|
| `bin/neat` | `@neat.is/core/dist/cli.cjs` | `core/package.json` exports |
| `bin/neatd` | `@neat.is/core/dist/neatd.cjs` | `core/package.json` exports |
| `bin/neat-mcp` | `@neat.is/mcp/dist/index.cjs` | `mcp/package.json` exports |

**Why this matters:** in monorepo dev, workspace symlinks bypass Node's `exports` enforcement, so a wrapper can `require()` any path inside a sibling package and it works. Tarball installs don't have that escape hatch: Node refuses any subpath not listed in `exports`. The 0.2.6 publish broke exactly here: wrappers worked locally, failed for everyone who ran `npm install -g neat.is`.

A contract test parses each wrapper file, extracts the require target via regex, splits into `@scope/pkg` + `subpath`, walks the target package.json's `exports`, and asserts the subpath is exposed. Literal-key match for MVP; wildcard patterns are successor work.

## Version lockstep

All six publishable packages carry the same `version` string (the five of the CLI train plus `@neat.is/otel-node`, the Node attachment package ADR-232 ships into the user's running app) in their `package.json` on `main`. Cross-package dependencies in the packages that depend on others (`core` → `types`, `mcp` → `types`, `umbrella` → `core`/`mcp`/`claude-skill`) are **exact pins** to that same `X.Y.Z`: `"@neat.is/core": "0.13.10"`, never `^0.13.10` (#2406). `mcp` builds against `core` as a devDependency and bundles the few core helpers it uses into its `dist`, so installing it installs no engine (mcp-tools.md, #2110); that pin is exact too.

- **Why exact.** On a 0.x version a caret allows every later patch of the same minor, so with ranges an older umbrella resolves the newest core, mcp and types in range: `npm i neat.is@0.13.8` after 0.13.9 was published ran core 0.13.9. With ranges, pinning an old version to reproduce a bug runs newer code, moving the `latest` dist-tag back is not a rollback, and `neat --version` (core's) can differ from the umbrella installed. Exact pins make an umbrella version name exactly the code it runs.
- **What it costs.** A release of one lockstep package alone reaches nobody who installs the umbrella until the umbrella is released pointing at it. The lockstep release publishes all six together, so a hotfix is always a release of the set.
- **Outside the pins.** `@neat.is/instrumentation-registry` keeps its caret range (`^1.0.0`), by its own contract (instrumentation-registry.md §5). `@neat.is/otel-node` has no `@neat.is` dependencies; the range the installer writes into a user's app is the next rule.

## otel-node: what a version tells a user's app (#2406)

The installer writes `"@neat.is/otel-node": "^<core version>"` into each instrumented package (`attachPackageRange`, sdk-install.md), so a user's next install without a lockfile, or a lockfile update, takes the newest otel-node patch in that minor without re-running NEAT. That is how privacy and crash fixes reach running apps, and it is why the range stays a caret. It also means every otel-node patch lands in users' apps unannounced, so a change of a different kind ships as a minor:
- **A minor bump (0.x.0) is required** when any of otel-node's runtime dependencies moves to a new release line (its major, or its minor on 0.x: the range a caret allows), is added or removed, or when its `engines` change. Every runtime dependency reaches users' apps through the caret, not only `@opentelemetry/*`. The release check fails a patch release that does any of these, and reports a range moved within its line (a security floor).
- **A change to what the preload does on load** (`register.cjs`, `register.mjs`, `copies.cjs`, `src/wire.ts`) is reported by the release check with its commits, for the person cutting the release to judge: redaction and fail-closed fixes in those files ship as patches, and a change to the SDK's wiring or start-up behaviour ships as a minor. Either way the release notes (`docs/releases/v<version>.md`) must mention otel-node; the check fails when they don't.

On main, the check is `scripts/check-release-pins.mjs`, run by `.github/workflows/publish.yml` before publishing and by the contract test.

## What the installer requires from another index is served (#2421)

An npm release ships installers that write NEAT packages published from other indexes into users' projects. Today that is `neat-otel` on PyPI, at the range in `NEAT_OTEL_PACKAGE` in `packages/core/src/installers/python.ts`. The release check reads that constant from the installer source (never a copy; the check fails if it can't find it) and takes the version the range names as its floor (`>=0.1.1` names `0.1.1`). The npm release fails, naming the version, when:

- PyPI does not serve that exact version (a release counts when it has files and they are not all yanked), or
- the last `publish-python` workflow run for its tag (`neat-otel-v<version>`) did not succeed.

A version PyPI serves with no `publish-python` run for its tag (published before the workflow existed) passes with a warning. A PyPI or GitHub API error fails the check rather than passing it: a release is cut online, and an unverified requirement is what this rule exists to stop. `@neat.is/otel-node` is in the lockstep set and published by the same run, so the smoke test covers it instead.

Half-bumped state on `main` is a contract violation. The CI workflow's "Verify versions are in lockstep" step blocks publish; a contract test on `main` blocks merge.

## `packages/vscode` is outside the lockstep (ADR-171)

The VS Code / Open VSX editor extension lives at `packages/vscode` and is **not** one of the six version-locked packages. It is:

- **`private: true`**: never published to npm. The publish loop (`.github/workflows/publish.yml` + `scripts/publish.sh`) lists only the six; the `PUBLISHABLE_PACKAGES` set in `contracts.test.ts` names them literally, so the extension is excluded from the lockstep-version, cross-dep-range, `engines.node`, and dependency-order assertions by construction. Nothing to add there: the enumerated set is closed, not a `packages/*` glob.
- **esbuild-bundled, single CJS**: one `dist/extension.cjs` with `vscode` marked external, no ESM and no DTS. This is the documented exception to the "every package emits ESM + CJS + DTS via tsup" rule: nothing imports an extension, the editor host loads one CommonJS entry. It carries its own `version` line (starts `0.1.0`) with no relation to the npm train.
- **shipped on its own `vscode-v*` tag**: a dedicated workflow (`.github/workflows/publish-vscode.yml`) packages the `.vsix` once and pushes that one artifact to both Open VSX (`ovsx publish`) and the Marketplace (`vsce publish --packagePath`). Its own tag namespace keeps a marketplace hiccup from wedging npm and vice-versa. The job is gated on `OVSX_PAT` + `VSCE_PAT` secrets and a `vscode-v*` tag: until both exist it never runs, the same shape as the npm publish gate.

The `neat.is` umbrella does not depend on it; `npm install -g neat.is` has nothing to do with the extension.

## Tarball smoke-test gate (ADR-064)

The publish workflow must verify the documented happy path against the just-published tarball before declaring success. "The bin entrypoint resolves" is necessary but not sufficient: the 0.3.0 publish passed that check and shipped a stack that couldn't serve `npm install -g neat.is && neatd start && curl http://localhost:8080/graph` on any fresh install.

The smoke step does three things, in order:

1. **Per-dep visibility wait.** Before installing the umbrella, the workflow waits for every package in the lockstep set (`@neat.is/{types,core,mcp,claude-skill}`, `neat.is`) to appear at the target version on the registry. The umbrella propagates faster than its deps in practice, which once false-failed a smoke test (`ETARGET`) because the retry loop only checked the umbrella.

  On main, the wait also covers `@neat.is/otel-node` and lasts up to about 30 minutes (.github/workflows/publish.yml:153).

2. **Post-`neatd start` liveness.** The smoke step seeds `NEAT_HOME=$(mktemp -d)` with a fixture project registry, spawns `neatd start`, and within 30 seconds asserts:
   - `curl http://localhost:8080/graph` returns 200 (NEAT-BUG-2 / ADR-063).
   - `:4318` is bound by the daemon process (NEAT-BUG-2 OTLP side).

   The daemon is killed after the asserts.

3. **Fixture registry shape.** At least two projects, including one named `default` (so the ADR-026 unprefixed legacy paths resolve), and at least one whose project directory has a populated `node_modules/` (so `neatd`'s chokidar trigger exercises the polling fallback from NEAT-BUG-3 / #233).

Failure on any step exits non-zero. Per ADR-052 §6, npm immutability means the broken version stays on the registry: the operator has to bump and re-publish. The smoke gate is the last-chance check before users hit the bug.

## Practice gate: no release unless NEAT judges a real app right (ADR-346, #2662)

Nothing reaches npm until NEAT, packed from the commit being released, has **passed a good change to a practice app and caught a deliberately broken one**. The apps, and what each answer has to be, are in [`e2e/practice/README.md`](../../e2e/practice/README.md).

- **On that exact commit.** `publish.yml` calls `practice-gate.yml` itself, and its `publish` job needs it. No earlier run is looked up, so a green answer for another commit can't be used. The gate packs the commit's own build; the packages are built again for npm from the same commit.
- **What a change really does is settled without NEAT**: the app is run and its database asked, on every run of the gate.
- **Only PASS counts.** NEAT being wrong is FAIL. No verdict, a crash, a timeout, or any required check answering `unknown` is NOT PROVEN. Both stop the release. A broken change has to be caught by the check that should catch it, with the reason, and with nothing else failing.
- **A security release may go first**, only when its annotated tag has the line `Skip-practice-gate: security release`, exactly. The wording is fixed because a tag is public the moment it's pushed: a reason could describe the hole. The tag keeps the choice and who made it, and the run says both. A commit message can't do it, and a line written another way stops the release and isn't repeated in the log. The gate then runs on the same commit right after the npm publish, and turns that run red if it fails.
- **A skipped gate still runs its jobs**, each doing nothing, because a skipped job would also skip the image and the Release after it.
- **The local fallback holds to it too.** `scripts/publish.sh` packs what it just built and runs the same command before its first publish, and stops unless it passes. It reads the same tag line, when the release's tag is on the commit it's publishing.
- `@nightly` doesn't go through this gate.

## Dependency order

Publish proceeds in this order, never another:

```
types → core → mcp → claude-skill → neat.is
```

Out of order produces 404s: npm rejects publishes whose deps aren't on the registry yet. Encoded in both `.github/workflows/publish.yml` and `scripts/publish.sh`.

## Idempotency

Re-running the publish workflow after partial failure must skip packages already at the target version. Implementation: `npm view <pkg>@<version>` returns non-zero if the version isn't published; if it returns zero, skip. Re-runs after a 401 / network blip don't 409 on the packages that already landed.

On main, a 403 "cannot publish over the previously published version" is read as already published, because npm can still be processing the version (.github/workflows/publish.yml:118).

## npm immutability

Once `name@version` is published, that slot is permanently sealed. `npm unpublish` does not free it for re-publish: the version number is reserved forever. Therefore:

- Publishing a broken version forces a patch-version bump (e.g. 0.2.6 broken → 0.2.7 fix).
- No tooling around `npm unpublish` recovery exists or should be built; npm policy makes the obvious recovery shape impossible.

Documented in `docs/runbook-publish.md`'s troubleshooting table.

## `engines.node: ">=20"`

Every publishable package and the umbrella. Older Node fails at install, not at runtime. The 20+ floor is what `chokidar@4`, modern `fastify@5`, and the rest of the dep tree assume.

## MCP Registry manifest (ADR-153)

`server.json` at the repo root is the manifest that lists NEAT's MCP server in the official MCP Registry under `io.github.neat-technologies/neat`. It rides the release, and it obeys the same lockstep discipline as the six packages:

- **Name matches the ownership marker.** `server.json`'s `name` equals the `mcpName` field in `packages/mcp/package.json`, and both start with `io.github.` (the GitHub-verifiable namespace form the OIDC publish authenticates). The registry proves package ownership by fetching the published `@neat.is/mcp` and matching `mcpName` against the server name: a mismatch fails the publish.
- **Version lockstep.** `server.json`'s `version` and its `packages[0].version` carry the same `X.Y.Z` as the six publishable packages. Bumping a release bumps `server.json` too; a half-bumped manifest on `main` is a contract violation, caught by the same test that guards package lockstep.
- **Additive publish, not a release gate.** The registry publish is a separate `mcp_registry` job in `publish.yml` that `needs: release` and runs only on a real tag release, after the npm publish, the container image and the GitHub Release (the registry validates against the live package, so it must already be on npm). It authenticates with `mcp-publisher login github-oidc` and `publish`. A failure isolates to this job; it never unpublishes the npm / ghcr / Release trio, and the release does not depend on it.

## Job order: image check, npm, image, then Release (ADR-073, #336, #2514)

`publish.yml` runs the trio as a chain of jobs, each `needs:` the one before, so a later surface never lands without the earlier one:

1. **`image_build`**: calls the reusable `image-build.yml`. Its matrix builds the image natively per architecture, `linux/amd64` on `ubuntu-latest` and `linux/arm64` on `ubuntu-24.04-arm`. No QEMU emulation: building arm64 under emulation timed out the v0.12.0 publish. Each leg runs `scripts/check-image.mjs` on its image and pushes nothing if that fails. The check starts every command the image ships (`neat --version`, `neatd start`, `neat-mcp`), asks the daemon for `/graph` with and without its token (ADR-073 §3), and compares each dependency a shipped package declares with the version it would load, because a wrong version can start and fail later. The image carries each shipped package's own `node_modules`, where npm puts a dependency when the root holds another version of it. Each leg then pushes the image it checked to `ghcr.io/neat-technologies/neat` by digest, with no tag, and `scripts/same-image.mjs` confirms the pushed layers are the checked ones. Layers are cached in the GitHub Actions cache, scoped per architecture.
2. **`publish`**: build, test, lint, the lockstep check, the npm publish in dependency order, and the umbrella tarball smoke gate. It needs `image_build` and `practice_gate` (above): an npm version can't be replaced, so a broken image, or a NEAT that misjudges a practice app, stops the release before npm has anything.
3. **`image`**: calls the reusable `container-image.yml` with the tag. Its `manifest` job stitches the two digests from step 1 into one multi-arch manifest tagged `vX.Y.Z` and `latest` (`docker buildx imagetools create`), then runs the ADR-073 §3 container auth smoke against that tag.
4. **`release`**: creates the GitHub Release, only on a tag ref and only once `image` is green.
5. **`mcp_registry`**: calls the reusable `mcp-registry.yml` with the tag. Additive, above.

`image-build.yml` also runs by hand, and on a pull request that changes the Dockerfile, a manifest it installs from, the lockfile or the check. Those runs build and check both architectures and push nothing. A dry run of `publish.yml` (`workflow_dispatch` with `dry_run: true`) does the same, then runs `publish` in dry-run mode, and skips every job after it.

`mcp-registry.yml` takes a `tag` input (`workflow_call`), checks out that tag, and validates it as `vX.Y.Z`. `release-finish.yml` rebuilds the image, through the same two image workflows, or lists the registry entry for an existing tag without re-running the npm half.

## Repo-hosted plugin + marketplace (ADR-159)

The Claude Code plugin at `/plugin` and its marketplace manifest at `/.claude-plugin/marketplace.json` are a distributed artifact, but not an npm one. They ship straight from the GitHub repo: a user runs `claude plugin marketplace add NEAT-Technologies/Neat` then `claude plugin install neat@neat`, which reads the manifest and the `./plugin` source out of `main`. Nothing about the plugin is published to npm.

Consequences for the publish system:

- **Not in the six-package lockstep.** The plugin has no `package.json`, does not appear in the `types → core → mcp → claude-skill → neat.is` dependency order, and is not versioned in lockstep with the npm packages. It is not gated by the tarball smoke test. The publish workflow (`publish.yml` / `scripts/publish.sh`) is unchanged by it.
- **Version is independent and documented.** `plugin/.claude-plugin/plugin.json` carries its own `version` (0.7.1 at introduction), tracking the release train for coherence but not bound to the lockstep: the MCP server the plugin points at is pinned by npm (`npx -y @neat.is/mcp`), not by the plugin manifest. The plugin ships whenever `main` moves; there is no separate publish step to run.
- **Installability is validated, not published.** `claude plugin validate ./plugin` and `claude plugin validate ./.claude-plugin/marketplace.json` are the correctness checks (both pass `--strict`); a repackaging test (`packages/core/test/plugin-packaging.test.ts`) keeps the bundle's MCP config and hook matcher aligned with the à-la-carte surface.

If the plugin ever needs a tagged release independent of `main`, `claude plugin tag` cuts a `neat--v<version>` git tag after checking `plugin.json` and the marketplace entry agree: a future option, not part of the current release flow.

## Undo through CI (#2699)

A release that doesn't install or import is undone by moving `latest` on npm back to the last good version and deprecating the broken one. With exact pins inside the lockstep set (Version lockstep, above), that puts a fresh install back on exactly the good code. `.github/workflows/npm-undo.yml`, started by hand, does it from CI, so nobody needs an npm login at hand:

- **Inputs:** `bad` (the broken version), `good` (the version `latest` goes back to), `dry_run` (default true), `confirm_bad`, `deprecate` (default true) and `message` (the deprecation text).
- **A dry run is the default.** It checks everything below and prints the commands a real run would send, and changes nothing. A real run needs `dry_run` off and `bad` typed a second time in `confirm_bad`. The sending step checks the dry run again itself.
- **One approver.** A real run waits in the GitHub environment `npm-undo`, which needs one required reviewer (Deniz or Kurt). An undo that waits for a second person at night isn't one, and whoever starts it may approve it.
- **Its own token.** The send uses `NPM_UNDO_TOKEN`, a secret of the `npm-undo` environment, never the repository's `NPM_TOKEN`. The environment accepts runs from `main` only, so the token reaches only an approved job on `main`.
- **It refuses** before any job names the environment (GitHub creates a missing one with no protection when a job refers to it) when the environment doesn't exist, has no required reviewer, or accepts runs from anything but the one branch `main`. It also refuses when it isn't run from `main`, when either version isn't a plain `x.y.z`, when they are the same, and when any lockstep package lacks either version on npm or has a `latest` that is neither of them. The send refuses without the token.
- **Inputs are printed clean.** An input is shown on one line, with control characters replaced and cut short, so a newline in it can't start a workflow command. A `message` with a control character is refused.
- **Order:** the six lockstep packages, umbrella first (`neat.is`, `claude-skill`, `mcp`, `core`, `types`, `otel-node`), so a fresh `npm i neat.is` stops reaching the broken version first. A package whose `latest` is already `good` is left as it is. The first failed command stops the run, which then says which packages moved back and which were deprecated, and that running it again with the same inputs finishes the job.
- **Never moved:** `@neat.is/instrumentation-registry`, which older cores take through a caret range and which has its own version line.

What an undo can't do:

- Anyone who already installed the broken version keeps it until they install again. Deprecation makes npm print a warning on that install, nothing more.
- The container image on ghcr and the GitHub Release are not touched. The image's `latest` tag and the Release need their own steps (`docs/runbook-publish.md`), and hosted tenants roll back by image tag through the infra script.
- A version can't be freed for re-publishing (npm immutability, above). The fix ships as the next patch.

## Authority

- **Bin wrappers**: `packages/neat.is/bin/{neat,neatd,neat-mcp}`
- **Package metadata**: each publishable `package.json`
- **MCP Registry manifest**: `server.json` + the `mcpName` marker in `packages/mcp/package.json`
- **CI publish**: `.github/workflows/publish.yml`, calling `.github/workflows/image-build.yml`, `.github/workflows/container-image.yml` and `.github/workflows/mcp-registry.yml`
- **Local fallback**: `scripts/publish.sh`
- **Process docs**: `docs/runbook-publish.md`

## Enforcement

`describe` block in `contracts.test.ts`. Live assertions:

- **Subpath validity**: parses wrappers, walks exports, asserts every required subpath is exposed.
- **Version lockstep**: reads all six package.jsons, asserts versions match and cross-package dep ranges match the version.
- **`engines.node: ">=20"`**: every publishable package + umbrella has the field.
- **Dependency order**: the publish loop in `.github/workflows/publish.yml` and `scripts/publish.sh` references the six packages in `types → core → mcp → claude-skill → neat.is` order, with `otel-node` (no NEAT dependencies) published ahead of them.
- **Smoke-test gate (umbrella `neat --help`)**: workflow installs the umbrella from the registry and runs `neat --help`.
- **Smoke-test gate (ADR-064 per-dep wait)**: workflow waits for every lockstep package's target version on the registry before installing.
- **Smoke-test gate (ADR-064 post-`neatd` liveness)**: workflow spawns `neatd start` and asserts `:8080`, `:4318` reachable.
- **Smoke-test gate (ADR-064 fixture registry)**: workflow seeds a fixture with a `default` project and at least one nested-`node_modules` project.
- **Registry manifest name ↔ marker (ADR-153)**: `server.json` `name` equals `packages/mcp/package.json` `mcpName`, and both start with `io.github.`.
- **Registry manifest lockstep (ADR-153)**: `server.json` `version` and `packages[0].version` match the six-package lockstep version, and `packages[0].identifier` is `@neat.is/mcp`.
- **Registry publish is additive + OIDC (ADR-153)**: `publish.yml` carries an `mcp_registry` job that `needs` the release job and uses `mcp-publisher login github-oidc` + `publish`.
- **Image check before npm and before the push**: `publish.yml`'s `publish` job needs `image_build`. `image-build.yml` runs `scripts/check-image.mjs` before the step that pushes and asks for no permissions of its own, `release-finish.yml` builds only through it, and the Dockerfile copies the own `node_modules` of every package it ships.
- **Practice gate before npm**: `publish.yml`'s `publish` job needs `practice_gate`, which calls `practice-gate.yml` and is skipped only on `practice_gate_choice`'s answer. No job of `practice-gate.yml` has an `if:`, so a skip never reaches the jobs after it. `scripts/practice-gate-skip.test.mjs` and `e2e/practice/judge.test.mjs` hold the rules themselves, and the gate runs both. `scripts/publish.sh` runs the gate before its publish loop.
- **Undo through CI (#2699)**: `npm-undo.yml`'s `undo` job names the environment `npm-undo`, needs the `plan` job, runs only when `dry_run` is false, sends with `secrets.NPM_UNDO_TOKEN` (the file never names `NPM_TOKEN`), and calls `scripts/npm-undo.mjs apply`; `plan` asks for no more than read permissions and runs `scripts/npm-undo.mjs plan`. The script's rules (inputs and how they are printed, the environment's reviewer and its main-only rule, the dry run checked again at the send, npm's state, the order, the report of a halfway stop, and the registry left alone) are tested in `packages/core/test/npm-undo.test.ts`.
- **Native per-arch image, then Release**: `image-build.yml` builds on `ubuntu-24.04-arm` and `ubuntu-latest` without QEMU and pushes by digest; `container-image.yml` merges the digests with `docker buildx imagetools create`; `publish.yml` calls both, and its `release` job `needs: image`.

Documented invariants without mechanized tests (policy, not code):

- npm immutability and the no-unpublish-recovery rule (rules 6, 7).
- Idempotency (rule 5): exercised by every re-run; failure mode is a re-publish 409 which is loud enough.

Full rationale: [ADR-052](../decisions.md#adr-052--publish-system-contract), [ADR-064](../decisions.md#adr-064--tarball-smoke-test-verifies-built-web-artifact--post-neatd-start-liveness-amends-adr-052).
