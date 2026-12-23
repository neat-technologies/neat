---
name: recon-external-runs
description: A QA run made outside NEAT (a simulator, a device, a browser farm) posted to NEAT (neat#2336). POST /recon/external-runs takes the build it tested and its checks, each pass, fail or unknown with links to its log and screenshot; a run with no build id or no checks is refused with a plain reason. It is kept as an outside runner's claim, never as OBSERVED evidence, writes no node or edge, and never enters a verdict. A check is placed on a node that is already in the graph, or says why it isn't. A failing check rides on the incident card with its runner named. Draft.
governs:
  - "packages/types/src/recon-external.ts"
  - "packages/core/src/recon-external.ts"
adr: [ADR-221, ADR-061, ADR-302]
enforcement: [lint, review]
---

# Recon external runs contract

A team that already runs simulator or device QA posts its results to NEAT, so they show beside Recon's own runs and a failing check reaches the incident card. The runner is not NEAT's: nothing here booted an app, sent a request or saw a screen.

**Draft**, waiting on the maintainer's acceptance (neat#2336). The hosted side is neat-infra `recon-runs.md`.

One sentence governs it: **an external run is what its runner said, and NEAT repeats it with the runner's name on it.**

## 1. The run

`ExternalQaRunSchema` in `@neat.is/types`, strict at every level:

| Field | What |
|---|---|
| `runId` | the runner's own id for the run, 1 to 128 of `A-Z a-z 0-9 . _ : -`, starting with a letter or digit |
| `source` | the runner's name, shown wherever a check from it is |
| `build` | `{ id, commit?, app?, platform? }`: the build it tested. `id` is required, `commit` is a full lowercase sha, `platform` is `ios`, `android` or `web` |
| `device` | optional, the simulator or device, as the runner names it |
| `ranAt` | ISO 8601 with a zone, when the run finished. More than 10 minutes in the future is refused |
| `link` | optional, the run's own page |
| `checks` | 1 to 200, each named once |

A check is `{ name, status, reason?, note?, on?, log?, screenshot? }`:

- `status` is `pass`, `fail` or `unknown`, read without regard to case, so a runner's `PASS` and `FAIL` go in as they are.
- `reason` is only for an unknown check, from a closed set: `skipped`, `timed-out`, `stuck` (the runner could not go on), `not-judged` (it finished and nothing could say pass or fail), `runner-error`. An unknown check posted with no reason is kept as `not-said`. Every one is the runner's side, so the repo's in the sense of [`no-regression-gate.md`](./no-regression-gate.md) section 5, never NEAT's. They are not gate reasons: an external check is not a gate condition.
- `note` is one short line of the runner's own words, such as its judge's reason.
- `on` is what the check exercised, one of `{ screen, file?, service? }`, `{ route, method?, service? }` or `{ service }`.

**Refusals.** Every refusal is a 400 with one plain sentence and never quotes what was sent. No build id and no checks each have their own. A run past 256 KiB is a 413.

**Posting twice.** The same `runId` from the same `source` with the same content answers 200 and stores nothing. With different content it is a 409: a stored run never changes.

## 2. What is kept out

- **Links** are untrusted. A link is `https` only, at most 2,048 characters, with no user name or password in it and no credential in its query or fragment (a presigned storage URL is refused: post the page a signed-in teammate opens). NEAT stores a link and hands it back. **It never fetches one**, not to check it, preview it or unfurl it. A renderer checks the scheme again and opens it with `rel="noopener noreferrer"`.
- **Text** (`source`, `build`, `device`, names, notes, `on`) is scrubbed of credentials and email addresses before it is stored, control and direction-changing characters are removed, and each has a length bound.
- **A route** is a path with no query and no fragment.
- A public-read daemon serves neither route and puts no external check on a card.

## 3. Placing a check on the graph

Placed at read time, over the live graph, so a check posted before an extraction is placed once the node exists. **It writes nothing:** no node, no edge, no attribute, and never an OBSERVED edge. OBSERVED means NEAT received the runtime evidence itself ([`provenance.md`](./provenance.md)); a runner's word is not that.

- **service:** the ServiceNode with that name.
- **route:** the RouteNode whose method (any, when none is given) and template match, by the same rule a served span joins a route (`routeMatchesTemplate`, then `templateMatchesPath`), in the service when one is named.
- **screen:** the graph has no screen node, so a screen is the code that declares it. With `file`, the FileNode at that path from the repository root, else from its service's directory. Without, the UI source file (`.tsx`, `.jsx`, `.vue`, `.svelte`, `.swift`, `.kt`, `.dart`, `.storyboard`, `.xib`) whose base name is the screen's name, else the symbol of that name in such a file.

Exactly one match places the check. Anything else keeps it, unplaced, with a reason and a side: `not-in-graph` (NEAT's: its graph holds no such node), `ambiguous` (the repo's: more than one node matches, so name the service, the method or the file) or `not-named` (the repo's: the check didn't say what it exercised). NEAT never picks one of several.

## 4. Reading

`GET /recon/external-runs?limit=` answers `{ project, count, total, runs, unreadable? }`, newest `ranAt` first (default 20, at most 50). Each run is the stored run with `receivedAt`, `result` and `counts`, and each check with its `placed`. `result` is `failed` when any check failed, `unknown` when none failed and any is unknown, and `passed` only when every check passed. It is a summary for a reader, not a verdict: it authorizes no commit, and no gate or Recon verdict reads it. `unreadable` counts rows that could not be read, so a damaged ledger is never shown as an empty one.

## 5. On the incident card

A check is **failing now** when it is the newest `pass` or `fail` for its source, app, platform and name, and that is `fail`. A later unknown does not clear it.

The card carries `externalChecks` ([`incident-card.md`](./incident-card.md) section 5) with the checks failing now that are placed on the card's subject, on a node of its root-cause chain, or, when the subject is a service, on a node that service owns. The card's locus, cause, grade, candidates and headline never read it.

## 6. The ledger

`external-qa-runs.ndjson` ([`persistence.md`](./persistence.md)), append-only, one row per run. On a durable hosted tenant a run is acknowledged only once the sidecar has committed it, like a graph write; a post it couldn't commit answers 503 and is safe to send again.
