---
name: action-hosted-seam
description: The neat-action reads its verdict from any NEAT host. It calls GET /graph/divergences and GET /graph/observed-dependencies/:nodeId (and GET /graph/security/reachable-cves as the security fallback), sends Authorization Bearer when a token is set, and degrades to the static tier on error. One client serves neat-local, self-hosted and hosted. The hosted plane's account linking, repo-to-project resolution and multi-tenant scoping are the Action's requirements here, implemented in neat-infra.
governs:
  - "packages/action/**"
adr: [ADR-187, ADR-188, ADR-190, ADR-235]
enforcement: [review]
---

# Action ↔ NEAT-host seam

> **Status:** proposed. **Owners:** the Action side is neat-core; the hosted-plane side is neat-infra. Public, because it governs public Action code. The hosted-plane specifics below are the Action's requirements, not neat-infra's final design. Reconcile them with the hosted plane's design before locking.

The neat-action posts a verdict-first PR comment (ADR-187). The verdict is only as good as the host it reads. This contract fixes what the Action sends and what a host must serve, so a **self-hosted daemon** and the **hosted plane** are interchangeable behind the same client, and so the hosted plane knows exactly what to implement.

## The three customers (the seam serves all three with one client)

| Customer | Host | Config the Action needs | Comment |
|---|---|---|---|
| **neat-local** | none | none | static graph diff only (no observed breaks; the Action never invents them) |
| **self-hosted** | their own NEAT daemon | `neat-api-url` (their IP and port) + `neat-api-token` | full observed-break verdict |
| **hosted** | the hosted plane | *simple:* `neat-api-url` + `neat-api-token`; *zero-config:* App install + account link | full observed-break verdict |

The verdict logic is the same for self-hosted and hosted. Only the host and its auth differ. That is the point of pinning this seam: the Action does not branch on which kind of host it is talking to.

## What the Action calls (the host MUST serve these)

Base URL = `neat-api-url`, trailing slashes trimmed. Every request carries `Accept: application/json`, `User-Agent: neat-action`, and, when `neat-api-token` is set, `Authorization: Bearer <token>` (`apiHeaders` in `src/host.mjs`). The Action **degrades to the static tier on any error** (non-2xx, unreachable, shape mismatch) and never fails the PR check.

On main, the Action fails the check only through its two opt-in gates (`security-gate: fail`, `no-regression-gate: fail`), never on a host error (`packages/action/src/exit.mjs:1`).

1. `GET /graph/divergences` returns declared-vs-observed divergences. The Action keeps the findings whose `source`, `target` or `nodeId` is a node this PR changed (`formatDivergences` in `src/graph.mjs`). *(Served by the engine, ADR-060.)*
2. `GET /graph/observed-dependencies/:nodeId` answers, for each node the PR **removes or changes**, whether production actually runs it. The Action reads `observed` (bool), `inboundObservedCount` (the number of OBSERVED callers), `dependencies` (the OBSERVED calls it makes), and the node-level **inbound block** `inboundVolume` / `window` / `inboundLastObserved` (ADR-190, §Traffic volume below). A node observed at all is an **observed break** if the PR removes or changes it (`observedBreakFrom` in `src/graph.mjs`). A failed request for one node degrades that node only. *(Served, issue #593; inbound block ADR-190.)*
3. `GET /graph/security/reachable-cves` is the security comment's last source (`src/security-step.mjs`). The Action asks it only when the engine in CI could run neither `security diff` nor `security scan`. A host error leaves the PR without a security comment, never a failed check.

## Auth

`Authorization: Bearer <neat-api-token>`. A self-hosted daemon on the customer's own network sets its own token; the hosted plane issues one per account. Unset means no header (an open host, or the static tier). The token is a workflow **secret**, never a plaintext input.

## What the HOSTED PLANE must add beyond a bare daemon (neat-infra's half)

A daemon serves the endpoints above for one project. To be the zero-config, account-linked bot, the hosted plane adds:

- **Account linking and repo-to-project resolution.** The GitHub App installation maps a repo (and installation id) to the NEAT project whose graph to query. The zero-config flow then needs no `neat-api-url` or `neat-api-token` in the workflow: the App holds the account credential and resolves the project.
- **Multi-tenant auth and scoping.** The bearer (or App installation token) scopes to exactly one account's projects. Cross-tenant reads must be impossible. This is the security boundary the standalone bot repo exists to isolate (see the repo-structure note below).
- **Freshness the verdict can cite honestly.** The `<sub>` line wants "OBSERVED as of Nm ago", so the host should expose graph freshness and the Action states it truthfully rather than guessing.

## The zero-config hosted path: the daemon computes the verdict (ADR-235)

The App-installed flow has no workflow file, so nothing runs the Action. The control plane receives the `pull_request` webhook, but the verdict needs the engine (the PR's base and head extracted and diffed before any host is asked about them), and the control plane runs none (neat-infra `tenant-agnostic-core`). So on the hosted path **the tenant daemon produces the comment**.

`POST /pr-verdict` (or `/projects/:project/pr-verdict`) with `Authorization: Bearer <project auth token>` takes the body `{ owner, name, baseSha, headSha, cloneUrl, changedFiles?, tone? }` (`PrVerdictBodySchema`; `tone` is `loud` or `professional`) and answers `200 { project, marker, body, base, head, changedFiles, observedBreaks, divergences, newDivergences, gate, durationMs }`. `newDivergences` and `gate` carry the no-regression gate verdict (ADR-277, [`no-regression-gate.md`](./no-regression-gate.md)) beside the rendered body. `body` carries no marker: the caller stamps its own sticky marker, because a comment carrying the Action's marker would be taken for the Action's on a repo that runs both. `marker` is the Action's, returned so a caller can recognise an Action comment. The route is in `packages/core/src/api.ts`; the work is in `packages/core/src/pr-verdict.ts`.

- **Same verdict, same code.** The daemon imports the Action's module (`@neat.is/action/src/graph.mjs`) for the diff, the divergence formatting, the observed-break shaping and the renderer. It asks the same questions this contract lists, of its own live graph in process instead of over HTTP. A change to the verdict lands on both paths at once.
- **What it needs from the caller:** the clone URL with a short-lived installation token, an `https://github.com/<owner>/<name>` URL that matches the request (anything else is a `400`); full 40-character commit SHAs; and, preferably, GitHub's changed-files list for the PR, since depth-1 clones have no merge base. The daemon caps that list at 3000 paths.
- **What it guarantees:** both commits are extracted into scratch graphs and discarded with their checkouts; the live graph is only read; the token never reaches disk, a log or a response; one verdict at a time (`429` with `Retry-After` otherwise); a wall-clock limit (`504`, 240 seconds by default); a failed clone or extraction is `422` with the `stage` that failed (`clone-base`, `clone-head`, `extract-base`, `extract-head`); a body that fails the schema is `400` with the issues in `details`.
- The control plane posts `body` as the PR's comment. Account linking, repo-to-project resolution and the comment's lifecycle stay in the hosted plane, as above.

## Traffic volume and recency — the node-level inbound block (ADR-190, shipped)

`observed-dependencies` carries a node-level **inbound block** so the RED line can say "served **1,000×** (lifetime), last seen 14m ago" instead of only "4 observed dependents":

- `inboundVolume`: aggregate production call volume *into* the node (the summed call counts of its OBSERVED inbound edges). Distinct from `inboundObservedCount`, which is the *number* of inbound edges.
- `window`: the label for `inboundVolume` (`"7d"` | `"lifetime"`). The OBSERVED signal is cumulative today, so the engine serves `"lifetime"`.
- `inboundLastObserved`: when production last *called* the node, **raw ISO8601**, never pre-formatted.

The Action puts these on the break object under **new keys**. It never overwrites the break object's existing `callCount` (its outbound `dependencies.length`) or `dependentCount` (`inboundObservedCount`), and it renders "served {inboundVolume}× {windowLabel}, last seen {age}" when they are present. **Honesty rules, non-negotiable:** recency comes raw and is formatted in the renderer; the window label prints only when the API's `window` names it (a lifetime count is never rendered as "in 7d"); and when the fields are absent the Action degrades to "N observed dependents". It never fabricates a volume or a window.

ADR-188 first sketched this as per-edge `callCount` / `windowDays` / `lastSeenAt`. **ADR-190 refined it to the node-level block above, and this contract pins those names.** The verdict's question is *how hard and how recently production hit the changed node*. That is an inbound aggregate on the node, not a property of any one dependent edge, and reusing `callCount` would collide with the break object's existing key.

## Repo structure (context, not part of the wire contract)

The Action (engine-coupled, tested against real engine snapshots) stays in the monorepo. The **hosted bot service** (account linking, OAuth, deploy pipeline, customers' production data) belongs in its own repo in the hosted plane (neat-infra), split cleanly on this HTTP seam. The engine's `/graph/*` API is the shared surface both sides hold to.
