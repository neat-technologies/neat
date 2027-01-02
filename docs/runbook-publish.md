# Runbook, publishing to npm

Seven packages ship to the npm registry. Six move in version lockstep on every release: `@neat.is/types`, `@neat.is/core`, `@neat.is/mcp`, `@neat.is/claude-skill`, the `neat.is` umbrella, and `@neat.is/otel-node` (the Node attachment package, ADR-232). The seventh, `@neat.is/instrumentation-registry`, ships alongside them on its own independent version line.

Before tagging, `e2e/release/run.sh` packs all seven from the build, installs them fresh on each Node you give it, and runs `e2e/phase0` against the installed bins ([`e2e/release/README.md`](../e2e/release/README.md)). They publish in dependency order, npm rejects the umbrella if its deps aren't already on the registry.

`publish.yml` also runs the practice gate on the tagged commit and publishes nothing unless it passes ([Practice gate](#practice-gate)).

The preferred path is **CI on tag push**. Local publish is a fallback for when CI isn't an option.

## One-time setup

### 1. npm account + 2FA

The owning account is `denizdogan-neat`. Confirm 2FA is enabled at https://www.npmjs.com/settings/denizdogan-neat/profile so any token rotation requires explicit auth, not just login credentials.

### 2. Granular npm token

Create at https://www.npmjs.com/settings/denizdogan-neat/tokens with these settings:

- **Type:** Granular access token
- **Expiration:** 1 year (or longer; rotate on calendar)
- **Packages and scopes:** read+write to the `@neat.is` scope and to the unscoped `neat.is` package
- **Organizations:** read+write to `neat.is` (if the org exists; otherwise leave blank, scope-level write is sufficient)

Copy the token. It's shown once.

### 3. GitHub Actions secret

Add the token as `NPM_TOKEN`:

```bash
gh secret set NPM_TOKEN --repo NEAT-Technologies/Neat
# paste token at the prompt
```

Or via the web UI: repo Settings → Secrets and variables → Actions → New repository secret.

The publish workflow at `.github/workflows/publish.yml` references this secret as `NODE_AUTH_TOKEN` and won't run without it.

## What lands on a tag push

A successful `vX.Y.Z` push lights up three publish surfaces in one workflow run:

1. **npm**: six lockstep packages (`@neat.is/{types,core,mcp,claude-skill,otel-node}` plus the `neat.is` umbrella), plus the independently-versioned `@neat.is/instrumentation-registry`.
2. **ghcr.io**: the generic `neat` container image, tagged `vX.Y.Z` and `latest`.
3. **GitHub Release**: auto-created via `gh release create --generate-notes --latest`. The default body lists merged PRs since the previous tag; the maintainer edits it afterwards with curated forward-looking prose (comms-voice rules apply).

The README's release badge and the GitHub repo header reflect the new tag the moment all three land.

Before any of them, `image_build` (the reusable `image-build.yml`) builds the image for amd64 and arm64, each on its own native runner, and checks it. If that fails, nothing has been published: fix it and tag again.

They then land in that order, as separate jobs: `publish` (npm), then `image` (the reusable `container-image.yml`: the multi-arch manifest and the auth smoke), then `release`, then `mcp_registry` (the reusable `mcp-registry.yml`). If one of them fails after npm is out, re-run the failed jobs from the same run within 7 days, while the checked images are still recorded: `gh run rerun <run-id> --failed`. The npm step skips versions already on the registry, so a re-run only redoes what failed.

To check the image without releasing, run `gh workflow run image-build.yml --ref <branch>`. A pull request that changes the Dockerfile or the lockfile runs it by itself.

## Practice gate

A release goes out only when NEAT, packed from the tagged commit, passes a good change to a practice app and catches a broken one ([`e2e/practice/README.md`](../e2e/practice/README.md)). `publish.yml` runs it by itself, beside the image build.

- **To know before tagging**, look at the `Practice gate` run on the version bump: it starts when the bump reaches `main`. On another branch, start it by hand: `gh workflow run practice-gate.yml --ref <branch>`.
- **When it's red**, nothing has been published. The run's summary names what NEAT got wrong (FAIL) or didn't answer (NOT PROVEN), and the `practice-*` artifacts hold NEAT's own answers. If a registry or a runner was the cause, `gh run rerun <run-id> --failed`. Otherwise fix it, and delete the tag and make it again on the fixed commit: nothing holds the version yet.
- **A security release can go first**, with this exact line in the tag:

  ```bash
  git tag -a vX.Y.Z -m "vX.Y.Z" -m "Skip-practice-gate: security release"
  ```

  Write nothing else about it in the tag, which is public the moment it's pushed. The gate runs right after the npm publish, in `practice_gate_after`. Watch it: if it fails, the next release has to fix it.

`scripts/publish.sh` runs the same gate on what it built, before it publishes anything, so it needs Docker, `psql`, pnpm and `PRACTICE_DATABASE_URL` ([`e2e/practice/README.md`](../e2e/practice/README.md)).

## Cold-boot budget for the container smoke gate

The `manifest` job in `container-image.yml` merges the pushed per-arch digests into the tagged manifest and then runs an auth smoke against it: `docker run -e NEAT_AUTH_TOKEN=test image` and a 30-second wait loop on `/health`, followed by 401-without-bearer and 200-with-bearer checks on `/graph`. Two facts about that budget worth knowing:

- **Cold-boot wall-clock is around 2 seconds** on the GitHub Actions runner against the locally-built image, well inside the 30s budget. Fastify's listen plus the default project's empty-`/workspace` extraction is what dominates; nothing in the image pulls or builds at runtime.
- **The image ships an active `default` project pointed at `/workspace`.** `neatd start` refuses to boot without a registry per ADR-049 #6, the laptop CLI's "you forgot `neat init`" guardrail. The container's complementary shape is `docker run image` as the "bring up the daemon" command, so the Dockerfile pre-seeds `/root/.neat/projects.json` and `/workspace` to satisfy the same guardrail in this surface. An operator's `-v $(pwd):/workspace` mount turns their repo into the default project on next extract.

If a future container smoke regresses past 30 seconds, the dominant step won't be Fastify or the auth wiring, it'll be something new the image started pulling at boot. Check `docker logs` against a locally-built image first.

## Nightly channel (`@nightly`)

A daily build of `main` ships to npm under the `nightly` dist-tag, the same shape
TypeScript uses for `@next`. `.github/workflows/nightly.yml` runs on a UTC cron (and
`workflow_dispatch`): it stamps an ephemeral `<next-patch>-dev.<YYYYMMDD>` version across the
six version-locked packages (`scripts/set-nightly-version.mjs`, never committed, only npm
carries the `-dev` versions), runs `build`/`test`/`lint`, and publishes each in dependency order
with `npm publish --tag nightly`.

A publish returning isn't the same as the version being installable: npm can take many minutes
to serve a large tarball, and a package that resolves ahead of its dependencies fails to install
with `No matching version found` (see #1357, #1974). So the job publishes `types`, `core`,
`claude-skill` and `otel-node` with no wait, then publishes the two front doors, each only once
`scripts/wait-for-deps.sh` (the same wait `publish.yml` uses, up to 60 min here, failing otherwise)
sees the registry serve what it depends on: `@neat.is/mcp`, then the `neat.is` umbrella. The job
ends by waiting for the umbrella itself. Neither `npx -y @neat.is/mcp@nightly` nor `npm i neat.is@nightly` ever points
at a dependency the registry can't serve.

Two things keep `latest` users safe: the `nightly` dist-tag, and the `-dev` prerelease string (a
prerelease is never the default `npm install` target). `@neat.is/instrumentation-registry` rides
its own `1.0.0` line and is left untouched.

```bash
npx neat.is@nightly                 # the newest nightly
npm i -g neat.is@nightly
npm view neat.is@nightly gitHead    # the exact commit it was built from
```

`@nightly` is bleeding-edge and build-gated only, the flow-harness validates each nightly
downstream and promotes a green one to `@next`; releases to `@latest` are cut from a
`@next`-validated commit.

## Routine publish (CI path)

Five steps from a clean working tree on `main`:

```bash
# 1. Bump versions in lockstep across all six version-locked packages
#    AND server.json (the MCP-registry manifest, #891).
#    Edit by hand or use a small script — we don't have changesets.
#    Files: packages/{types,core,mcp,claude-skill,neat.is,otel-node}/package.json
#           server.json  ← two "version" fields (manifest + package entry)
#    Don't forget the cross-package deps (`@neat.is/types: ^X.Y.Z` in core/mcp,
#    `@neat.is/core: ^X.Y.Z` in neat.is and mcp). On 0.x a caret pins the minor,
#    so a missed cross-dep resolves to the previous release.
#    server.json must match the package version or the ADR-153 lockstep contract
#    test fails the build (this is a hard gate — it will block the tag's publish).
#    @neat.is/instrumentation-registry rides its own version line — leave it
#    out of this bump (see "Nightly channel" above).

# 1b. Write the release notes: docs/releases/vX.Y.Z.md
#    Line 1 is the release name and becomes the GitHub Release title —
#    "vX.Y.Z — <a short name for what this release is>".
#    Then a short paragraph on what the release means for someone running
#    NEAT, then a Highlights list with PR numbers, then the compare link.
#    Forward-looking prose (comms-voice). If the file is absent, the workflow
#    falls back to notes generated from merged PRs.

# 2. Commit + push.
git commit -am "Bump to X.Y.Z"
git push origin main

# 3. Tag.
git tag -a vX.Y.Z -m "vX.Y.Z"

# 4. Push the tag — this triggers the publish workflow.
git push origin vX.Y.Z

# 5. Watch it ship.
gh run watch --repo NEAT-Technologies/Neat
```

The workflow:

1. Checks out the tagged commit.
2. Runs `npm ci` + `npx turbo build test lint` (gates the publish on green).
3. Verifies all six lockstep package versions match (catches a half-bumped state).
4. Publishes in dependency order, the six lockstep packages plus `@neat.is/instrumentation-registry` on its own version line. Before each publish, `scripts/wait-for-deps.sh` waits until the registry serves the in-repo packages that package depends on, at the versions being released. A published version is `latest` at once, so this is what keeps `npx -y @neat.is/mcp` and `npx neat.is` from resolving to a version whose dependencies can't be installed yet (#1974). Skips any package whose target version is already on the registry, re-runs after partial failure are safe.

A successful run produces six new lockstep package versions visible at https://www.npmjs.com/package/neat.is and the five scoped packages (`@neat.is/types`, `@neat.is/core`, `@neat.is/mcp`, `@neat.is/claude-skill`, `@neat.is/otel-node`), plus a new `@neat.is/instrumentation-registry` version whenever its independent line is bumped.

## Dry run via CI

To verify everything without publishing:

1. Go to repo Actions tab → Publish workflow → Run workflow.
2. Set `dry_run` input to `true`.
3. Run.

Same checks fire; `npm publish --dry-run` runs per package; nothing actually ships.

## Local fallback

When CI isn't an option (offline, hotfix, debugging the workflow itself):

```bash
# Make sure your local token is fresh.
npm whoami
# If 401, run `npm login` and retry.

# Then:
bash scripts/publish.sh             # publish for real
bash scripts/publish.sh --dry-run   # preflight + simulate
```

The script preflights aggressively:

- Verifies `npm whoami`. Fails fast on 401.
- Refuses to run if you're not on `main` (overridable with a confirm prompt).
- Refuses to run if the working tree has uncommitted changes.
- Verifies all six lockstep package versions match before publishing anything.
- Skips packages already at the target version (idempotent re-runs).

## Troubleshooting

| npm error | Cause | Fix |
|---|---|---|
| `E401 Unauthorized` from `npm whoami` or publish | Local auth token expired or revoked. | `npm login` to refresh. Verify with `npm whoami`. |
| `E404 Not Found - PUT https://registry.npmjs.org/...` | Misleading error, usually means **auth failure** for an existing scoped package. npm hides 401/403 as 404 for some publish operations. | Same fix as 401. Run `npm whoami` first; re-login if needed. Verify scope membership: `npm access list packages` should include `@neat.is/*`. |
| `E403 Forbidden` | Token doesn't have publish scope on `@neat.is/*`, or 2FA `--otp` was required and not provided. | Recreate the granular token with the right scope, or pass `--otp=<code>` on a publish that requires it. |
| `E409 Conflict — version already published` | Trying to republish an existing immutable version. | Bump the version in all six lockstep package.jsons; tag a new vX.Y.Z. The local script auto-skips this case; you'd only see it in the CI workflow if version-sync check passed but a previous run already shipped this version. |
| Workflow runs but no packages publish | The version-sync check found mismatched versions, OR every package was already at the target version (no-op publish). | Look at the workflow log for the "Verify versions are in lockstep" step output. |
| `gyp ERR! find Python` or similar build errors during `prepublishOnly` | C toolchain missing on the runner. | CI runners come with build tools; locally install Xcode CLT (macOS), `build-essential` (Ubuntu), or MSVS Build Tools (Windows). |
| `E403 ... You cannot publish over the previously published versions` on a **re-run** | npm accepted the publish and is still processing it, so `npm view` can't see the version yet. The workflow's idempotency check reads `npm view`, concludes "not published", and publishes again, the write side then correctly refuses. | Nothing. The workflow treats this exact message as "already published" and continues (#1270). If you see it in a local publish, the version is on its way; wait and check `npm view <pkg>@<version>`. |

## npm's asynchronous processing

A publish no longer means the version is immediately visible. npm answers with `npm notice Your package is being processed…` and surfaces it some time later, usually within a minute, but **0.10.2 took about fifty**, while 0.10.0 and 0.10.1 took about one. Nothing is wrong when this happens; the delay is npm's and there is no way to hurry it.

Three consequences, all handled in `publish.yml` (#1270, #1974):

- **The idempotency check is blind during the window.** `publish_one` asks `npm view` whether the version exists; during processing it doesn't, so the workflow publishes again and npm answers `E403 … cannot publish over the previously published versions`. That 403 is agreement, not failure, and is now treated as "already published, continue". A 403 with any *other* message (a token without publish scope, a missing `--otp`) is still fatal, because the match is on npm's wording rather than on the status code.
- **Nothing publishes ahead of its dependencies.** Before each `npm publish`, `scripts/wait-for-deps.sh` polls `npm view` (15 s, up to 30 min) until the registry serves every in-repo dependency of that package at the release version. `mcp` and the `neat.is` umbrella are the front doors (`npx -y @neat.is/mcp`, `npx neat.is`), and they become `latest` the moment they publish, so publishing them straight after `core` left both failing with `notarget` for as long as npm took to surface core: about 26 minutes for 0.12.4. Dry runs skip the wait. `scripts/publish.sh` runs the same script.
- **The smoke gate waits for visibility.** The per-package wait is ~30 minutes (15 s polls, elapsed time logged). It breaks the instant a version appears, so a normal publish still costs seconds; the budget is a ceiling for the slow case, not a delay added to the fast one. Past the window it still fails hard, and the message still says the publish itself likely succeeded and the workflow should be re-run.

If a release is stranded past thirty minutes: check the version really is live (`npm view neat.is version`), then re-run the workflow. The publish step will skip everything already on the registry and the smoke will proceed.

## What ships and what doesn't

**Published:** `@neat.is/types`, `@neat.is/core`, `@neat.is/mcp`, `@neat.is/claude-skill`, `neat.is`, `@neat.is/otel-node` (the six version-locked packages) plus `@neat.is/instrumentation-registry`, which ships on its own independent version line (see "Nightly channel" above).

**Not in the umbrella:** anything outside the `core`/`mcp`/`claude-skill` runtime deps. The `neat.is` umbrella's job is to put `neat`, `neatd`, and `neat-mcp` on PATH, nothing else.

## VS Code extension (`packages/vscode`)

The editor extension ships on its **own** tag, `vscode-vX.Y.Z`, independent of the npm `vX.Y.Z` train (ADR-171). It is `private` and not in the six-package lockstep, bumping it never touches the npm release, and vice-versa. The workflow is `.github/workflows/publish-vscode.yml`: it packages the `.vsix` once and pushes that single file to both Open VSX and the VS Code Marketplace.

### One-time setup

Two publisher credentials and one namespace claim. The extension's `publisher` is `neat`, claim that name on **both** registries and keep them identical.

1. **VS Code Marketplace token → `VSCE_PAT`.**
   - Create (or reuse) an Azure DevOps organization and, under Marketplace → Publishers, create the `neat` publisher.
   - Mint a Personal Access Token scoped to **Marketplace → Manage** (all accessible orgs). This is the Azure DevOps PAT `vsce` authenticates with.
   - Add it as the GitHub Actions secret `VSCE_PAT`.

2. **Open VSX token + namespace → `OVSX_PAT`.**
   - Sign the Eclipse Foundation publisher agreement at open-vsx.org (log in with GitHub, then Settings → sign the agreement).
   - Generate an access token (Settings → Access Tokens) and add it as the GitHub Actions secret `OVSX_PAT`.
   - Claim the namespace once: `npx ovsx create-namespace neat -p $OVSX_PAT`.

Until both secrets exist and a `vscode-v*` tag is pushed, the workflow simply doesn't run, the same gating shape as the npm publish.

### Routine publish

```bash
# 1. Bump packages/vscode/package.json "version" and add a CHANGELOG.md entry.
# 2. Commit + push.
# 3. Tag on its own namespace and push — this triggers publish-vscode.yml.
git tag vscode-v0.1.0
git push origin vscode-v0.1.0
```

The job runs `npm ci`, builds/tests/lints the extension, packages `neat-vscode.vsix`, and publishes that one artifact to Open VSX (`ovsx publish`) then the Marketplace (`vsce publish --packagePath`).

## Finishing a release that stopped after npm

If the publish run puts the packages on npm and then fails in a later step (the container build has timed out this way), the release is half out: npm has the version, ghcr and the MCP Registry do not. Re-running the same run repeats the failure, because a re-run uses the workflow file at the tag.

Finish it with the `Finish release` workflow, which runs for a tag that already exists:

```bash
gh workflow run release-finish.yml -R neat-technologies/neat -f tag=vX.Y.Z
```

It builds and pushes the image for that tag, runs the same auth smoke as the publish workflow, and publishes `server.json` to the MCP Registry. It publishes nothing to npm and creates no tag or Release. Use `-f image=false` or `-f registry=false` to run only one half.

If the GitHub Release is also missing, create it from the curated notes:

```bash
gh release create vX.Y.Z -R neat-technologies/neat \
  --title "$(head -n 1 docs/releases/vX.Y.Z.md)" \
  --notes-file <(tail -n +2 docs/releases/vX.Y.Z.md) --verify-tag --latest
```

## Undoing a broken release

For a release that doesn't install or import at all. It moves `latest` on npm back to the last good version and deprecates the broken one, so a fresh install gets the good code again. Fix forward with the next patch the same day: an undo puts people back on an older version, with whatever that version lacked.

### One-time setup: the `npm-undo` environment and its token

The workflow refuses to run until this exists, because GitHub creates a missing environment with no protection. In the repository, as an admin:

1. **Settings → Environments → New environment.** Name it exactly `npm-undo`. **Configure environment.**
2. Tick **Required reviewers** and add the people who may approve an undo (Deniz, Kurt). One approval is enough. Leave **Prevent self-review** off, so the person on call at night can start and approve their own undo.
3. Under **Deployment branches and tags**, choose **Selected branches and tags**, **Add deployment branch or tag rule**, type `main` (Ref type: Branch), and add it. Add no other rule.
4. **Save protection rules.**
5. Make a token for it on npm, as in "Granular npm token" above but on its own: **Packages and scopes** read and write to `@neat.is` and to `neat.is`, an expiry you will renew, and a name such as `npm-undo`.
6. Back in the environment, under **Environment secrets**, **Add environment secret**: name `NPM_UNDO_TOKEN`, value the token. It is never a repository secret: the environment hands it only to an approved job on `main`.

### Running it

1. **Actions → npm undo → Run workflow**, on `main`. Fill `bad` (the broken version) and `good` (the version `latest` goes back to), and leave **dry_run** on. Run it. The `plan` job checks the inputs, the environment and npm, and lists the exact npm commands. It sends nothing.
2. If the plan is right, run it again with **dry_run** off and `bad` typed a second time in **confirm_bad**. The `undo` job waits for an approver; once approved, it checks npm again, sends the commands and prints each package's `latest`.

It refuses: a missing environment, one with no required reviewer or one that accepts runs from anything but `main`, a run from a branch other than `main`, versions that aren't plain `x.y.z`, the same version twice, a version missing on npm, a `latest` that is neither version, and a send without `NPM_UNDO_TOKEN`. If it stops halfway, its summary says which packages moved back and which were deprecated. Run it again with the same inputs: packages already back on `good` are skipped, so the rerun finishes the job. `@neat.is/instrumentation-registry` is never moved.

### What it can't do

- **Installs already made keep the broken version.** Whoever installed it keeps it until they install again. Deprecation only makes npm print a warning on that install.
- **The container image.** `ghcr.io/neat-technologies/neat:latest` still points at the broken build. Point it back by hand, with write access to the package: `docker buildx imagetools create -t ghcr.io/neat-technologies/neat:latest ghcr.io/neat-technologies/neat:v<good>` (images are tagged with the release tag, `v` included). Hosted tenants roll back by image tag through the infra script.
- **The GitHub Release.** It still shows the broken version as the latest release. Mark the good one as latest (`gh release edit v<good> -R neat-technologies/neat --latest`) and add a line at the top of the broken one's notes saying not to use it.
- **The version number.** It stays used forever (npm immutability); the fix ships as the next patch.

## When this runbook is wrong

- npm changes their token UI or 2FA flow, update the "One-time setup" section.
- Provenance attestations get added (`npm publish --provenance`), update the workflow + setup section.
- A successor scope or org structure replaces `@neat.is`, update everywhere, including the publish workflow's idempotency check (`npm view <pkg>@<version>`).
