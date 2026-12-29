---
name: action-hosted-seam
description: The neat-action reads its verdict from any NEAT host — GET /graph/divergences + GET /graph/observed-dependencies/:nodeId + GET /graph/evidence, a comment that is green only when it was checked against production traffic (static-only or unverified otherwise), Authorization Bearer when a token is set, degrading to the static tier on error. One client serves neat-local / self-hosted / hosted; the hosted plane's account-linking, repo→project resolution and multi-tenant scoping are the Action's requirement here, implemented in neat-infra.
governs:
  - "packages/action/**"
adr: [ADR-187, ADR-188, ADR-190, ADR-235]
enforcement: [review]
---

# Action ↔ NEAT-host seam

> **Status:** proposed. **Owners:** Action side = neat-core; hosted-plane side = neat-infra. Public: it governs public Action code. The hosted-plane specifics below are the Action's requirements, not neat-infra's final design: reconcile with the hosted v1 before locking.

The neat-action posts a verdict-first PR comment (ADR-187). Its verdict is only as good as the host it reads. This contract fixes what the Action sends and what a host must serve, so a **self-hosted daemon** and the **hosted plane** are drop-in interchangeable behind the same client: and so the hosted plane knows exactly what to implement.

## The three customers (the seam serves all three with one client)

| Customer | Host | Config the Action needs | Comment |
|---|---|---|---|
| **neat-local** | none | — | static graph-diff only (no observed breaks: the Action never invents them) |
| **self-hosted** | their own NEAT daemon | `neat-api-url` (their IP/port) + `neat-api-token` | full observed-break verdict |
| **hosted** | the hosted plane | *simple:* `neat-api-url` + `neat-api-token`; *zero-config:* App install + account link | full observed-break verdict |

The verdict logic is identical for self-hosted and hosted: only the host and its auth differ. That is the whole point of pinning this seam: the Action does not branch on which kind of host it's talking to.

## What the Action calls (the host MUST serve these)

Base URL = `neat-api-url` (trailing slashes trimmed). All requests carry `Accept: application/json`, `User-Agent: neat-action`, and (when `neat-api-token` is set) `Authorization: Bearer <token>`. The Action **degrades to the static tier on any error** (non-2xx, unreachable, shape mismatch) and never fails the PR check.

On main, the Action fails the check only through its two opt-in gates (`security-gate: fail`, `no-regression-gate: fail`), never on a host error (packages/action/src/exit.mjs:1). It also calls a third endpoint, `GET /graph/security/reachable-cves`, with the same headers, as the security comment's last source when the engine in CI could run neither `security diff` nor `security scan` (packages/action/src/security-step.mjs:31).

1. `GET /graph/divergences` → declared-vs-observed divergences. The Action keeps the findings whose `source`/`target`/`nodeId` is a node this PR changed. *(Already served by the engine, ADR-060.)*
2. `GET /graph/observed-dependencies/:nodeId` → for each node the PR **removes or changes**, does production actually run it. Response fields the Action reads: `observed` (bool), `inboundObservedCount` (number: OBSERVED callers), `dependencies` (array: the OBSERVED calls it makes), and the node-level **inbound block** `inboundVolume` / `window` / `inboundLastObserved` (ADR-190, §Traffic volume below). A node observed at all = an **observed break** if the PR removes/changes it. *(Already served, issue #593; inbound block ADR-190.)*

3. `GET /graph/evidence` → the project's evidence line ([`evidence-line.md`](./evidence-line.md) §4). The Action reads `env`, `production`, `productionEdges` and `staticOnly`, and prints them; it never counts edges itself. A `409` (several environments and none production) is kept as the reason the line is absent. Any other failure, a malformed line, or a host from before this read leaves the evidence unknown.

## The comment's tier, and when it may be green (neat-infra#527)

The verdict comment is green ("all clear") only when it was checked against production traffic. The one signal is the evidence line; the renderer (`renderVerdict` in `graph.mjs`, shared by the Action and the daemon) prints its fields and decides nothing from edges it counted itself.

- **Red:** one or more observed breaks.
- **Yellow:** divergences or static concerns, and no break.
- **Green:** no findings, and the evidence line counted production edges (`staticOnly: false`) in the project's production environment (`production: true`). The comment prints the count.
- **Static-only:** no findings, and either the line says `staticOnly: true`, or it counted edges in an environment that isn't production (`production` false or absent: staging, unlabelled traffic, or a host from before the field). The comment says no production traffic was in scope and that it is not a green result, and shows a non-production count for information only. It never says "all clear".
- **Unverified:** no findings and no evidence line. Absence is never read as static-only ([`evidence-line.md`](./evidence-line.md) §4): the comment says production evidence is unknown, with the verdict's `evidenceAbsent` reason in fixed words when it has one. It is not green either (ADR-282: an unknown never passes).

- **Unread:** what would be green, when base or head holds a file NEAT could not read in full ([`no-regression-gate.md`](./no-regression-gate.md)). The daemon passes those files as `unreadFiles`. In every tier the comment names them, at most five, and says it is not a green result.

A yellow comment carries the same evidence sentence. A red one adds the count when the line has one.

- **Which scope.** The daemon passes the gate verdict's own line, which counts the PR's touched set (evidence-line.md §3). The Action has no verdict from the host, so it passes the project's line from `GET /graph/evidence`, and the comment says "for this project" rather than "what this PR touches".
- **Which environment.** The host decides whether the environment it counted is the project's production one (`production` unless the project sets `productionEnv`) and says so in the line's `production` field, so the Action never needs the project's settings. When it isn't, the comment names the environment, so staging traffic never reads as production evidence. A line with no `env` is unlabelled traffic and is named as that.
- **The tier never decides the gate.** `passed` is the gate's (no-regression-gate.md). A static-only comment on a passing gate is a comment that isn't green, not a failed check.

## Auth

`Authorization: Bearer <neat-api-token>`. A self-hosted daemon on the customer's own network sets its own token; the hosted plane issues one per account. Unset → no header (an open host, or the static tier). The token is a workflow **secret**, never a plaintext input.

## What the HOSTED PLANE must add beyond a bare daemon (neat-infra's half)

A daemon serves the two endpoints above for one project. To be the Vercel-style, zero-config, account-linked bot, the hosted plane adds:

- **Account linking + repo→project resolution.** The GitHub App installation maps a repo (and installation id) to the NEAT project whose graph to query, so the zero-config flow needs no `neat-api-url`/`neat-api-token` in the workflow at all: the App holds the account credential and resolves the project.
- **Multi-tenant auth + scoping.** The bearer (or App installation token) scopes to exactly one account's projects; cross-tenant reads must be impossible. This is the security boundary the standalone bot repo exists to isolate (see repo-structure note below).
- **Freshness/availability the verdict can cite honestly.** The `<sub>` line wants "OBSERVED as of Nm ago"; the host should expose graph freshness so the Action states it truthfully rather than guessing.

## The zero-config hosted path: the daemon computes the verdict (ADR-235)

The App-installed flow has no workflow file, so nothing runs the Action. The control plane receives the `pull_request` webhook, but the verdict needs the engine (the PR's base and head extracted and diffed before any host is asked about them) and the control plane runs none (neat-infra `tenant-agnostic-core`). So on the hosted path **the tenant daemon produces the comment**:

`POST /pr-verdict` (or `/projects/:project/pr-verdict`), `Authorization: Bearer <project auth token>`, body `{ owner, name, baseSha, headSha, mergeSha?, cloneUrl, changedFiles?, tone? }` → `200 { project, marker, body, base, head, changedFiles, observedBreaks, divergences, durationMs }`. `body` carries no marker: the caller stamps its own sticky marker, since a comment carrying the Action's would be taken for the Action's on a repo that runs both. `marker` is the Action's, returned so a caller can recognise an Action comment.

On main, the 200 response also carries `newDivergences` and `gate` (the no-regression gate verdict, ADR-277), and a body that fails `PrVerdictBodySchema` is a `400` with the issues in `details` (packages/core/src/pr-verdict.ts:89, packages/core/src/api.ts:1523).

- **Same verdict, same code.** The daemon imports the Action's module (`graph.mjs`) for the diff, the divergence formatting, the observed-break shaping and the renderer. It asks the same two questions this contract lists, of its own live graph in process instead of over HTTP. A change to the verdict lands on both paths at once.
- **What it needs from the caller:** the clone URL with a short-lived installation token, held to `https://github.com/<owner>/<name>` matching the request; full commit SHAs; and, preferably, GitHub's changed-files list for the PR, since depth-1 clones have no merge base.
- **Checking a change combined with its base:** `mergeSha`, when sent, is GitHub's test merge of `headSha` into `baseSha` (`refs/pull/N/merge`), and it is read in place of the head. Its parents must be exactly those two commits, in that order, or the answer is `422` at `clone-head`. The verdict stays about `headSha`, and `merge: { sha }` in the answer says the combined tree was read. Without `mergeSha`, the head is read by itself and `merge` is absent, as it is from a daemon that doesn't know the field. What to do when the two conflict, and so have no merge, is the caller's.
- **What it guarantees:** both commits are extracted into scratch graphs and discarded with their checkouts; the live graph is only read; the token never reaches disk, a log or a response; one verdict at a time (`429` + `Retry-After` otherwise); a wall-clock limit (`504`); a failed clone or extraction is `422` with the `stage` that failed. A failed clone (`clone-base`, `clone-head`) also carries `cloneFailure` (neat#2486): `timeout` (the fetch stalled, or hit the clone ceiling), `aborted` (the connection failed or closed mid-transfer, or the server answered 5xx or 429), `not-found` (the commit or repository isn't there), `no-access` (401 or 403), `bad-ref` (a malformed sha or ref) or `other`. `timeout` and `aborted` are NEAT's side and worth retrying; the rest are final, and so is a value the caller doesn't know. The status and the `error` text are unchanged, so a caller that matches the text keeps working.
- **Pages are not in the comment (neat#2452).** A declared page (`RouteNode.page`) a pull request adds or removes is not an added or removed route, and is not scanned for observed breaks, so the comment's severity never rests on a page.
- **Policies (ADR-297 decision 6).** The gate holds the head's `policy.json` and `.neat/conditions.json` the way `neat gate` does: after both extractions it runs the proof providers that apply to the head (no-regression-gate.md section 5) and adds their conditions to `gate`. The proofs get what is left of the wall-clock limit, less a reserve for the rest of the verdict (`PROVE_RESERVE_MS`). A prover that can't run in that time, whether Lean can't be installed or its check outlasts the budget, leaves each proof condition `unknown` with `prover-unavailable` ([`no-regression-gate.md`](./no-regression-gate.md) section 5), and the verdict is still answered, never a `504`: the other conditions ran and stand. A head with neither file gets the four built-in conditions alone.
- **Tests come from Recon (neat#1932).** The gate runs no sandbox, so its built-in `tests` is `unknown` with `tests-not-run`. The control plane hands `tests` to the subject's Recon run (`neat recon worker`, which runs `neat gate --sandbox`, [`recon-worker.md`](./recon-worker.md)) and concludes one `NEAT gate` check from both: a gate held back by `tests` alone waits for the Recon run's verdict, and the check passes only when both pass (neat-infra `recon-runs` rule 8). A condition left `unknown` concludes `action_required` when its reason is NEAT's side and `failure` otherwise ([`no-regression-gate.md`](./no-regression-gate.md) section 5), which is why every unknown the gate makes carries a reason.
- The control plane posts `body` as the PR's comment. Account linking, repo→project resolution and the comment's lifecycle stay in the hosted plane, as above.

## Traffic volume and recency — the node-level inbound block (ADR-190, shipped)

`observed-dependencies` carries a node-level **inbound block** so the RED line can say "served **1,000×** (lifetime), last seen 14m ago" instead of only "4 observed dependents":

- `inboundVolume`: aggregate production call volume *into* the node (summed inbound-edge count). Distinct from `inboundObservedCount`, which is the *number* of inbound edges.
- `window`: the label for `inboundVolume` (`"7d"` | `"lifetime"`). The OBSERVED signal is cumulative today, so the honest label is `"lifetime"`.
- `inboundLastObserved`: when production last *called* the node, **raw ISO8601**, never pre-formatted.

The Action pushes these onto the break object under **new keys**, never overwriting the break object's existing `callCount` (its outbound `dependencies.length`) or `dependentCount` (`inboundObservedCount`), and renders "served {inboundVolume}× {windowLabel}, last seen {age}" when present. **Honesty rules, non-negotiable:** recency comes raw and is formatted in the renderer; the window label prints only when the API's `window` names it (a lifetime count is never rendered as "in 7d"); and when the fields are absent the Action degrades to "N observed dependents": it never fabricates a volume or a window.

ADR-188 first sketched this fast-follow as per-edge `callCount` / `windowDays` / `lastSeenAt`; **ADR-190 refined it to the node-level block above and this contract is amended to pin those names**. The verdict's question is *how hard and how recently production hit the changed node* (an inbound aggregate on the node, not a property of any one dependent edge) and reusing `callCount` would collide with the break object's existing key.

## Repo structure (context, not part of the wire contract)

The Action (engine-coupled, tested against real engine snapshots) stays in the monorepo. The **hosted bot service** (account-linking, OAuth, deploy pipeline, customers' production data) belongs in its own repo in the hosted plane (neat-infra), split cleanly on this HTTP seam. The engine's `/graph/*` API is the shared surface both sides hold to.
