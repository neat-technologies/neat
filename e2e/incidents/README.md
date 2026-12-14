# e2e/incidents, an incident on a real running system, through to a fix branch

This is #1919 item 6. It runs a small real system in Docker under real traffic, breaks it with a real commit, and checks what NEAT tells an agent about it: OBSERVED edges, divergences, the incident card, and the trigger a Sniper run would start from. Then it walks the fix path as far as core owns it, against a throwaway local git remote.

```bash
npx turbo build --filter=@neat.is/core... --filter=@neat.is/mcp... --filter=@neat.is/otel-node
node e2e/incidents/run.mjs        # exit code = number of failed checks
```

Needs Docker (Docker Desktop on Windows and macOS works, `host.docker.internal` reaches the daemon on the host) and ports 13000 and 8081 free. It takes a few minutes, mostly image builds. `KEEP=1` keeps the temp folder. `APP_PORT` moves the shop off 13000.

## The system

Two services from `demo/`, unchanged app code: service-a calls service-b over HTTP, and service-b reads PostgreSQL 15 (`postgres:15-alpine`) with `pg`. The script writes them into a temp git repo with a bare `origin` beside it, and leaves out demo's hand-written `otel.js`. NEAT's installer instruments them instead: `neat init --apply` adds `@neat.is/otel-node` and writes `.env.neat`, and compose passes that file to the containers, so `NODE_OPTIONS` loads the preload. The images install this checkout's packed `@neat.is/otel-node` rather than the registry copy, so the run tests main.

The daemon is the one `neat up` starts, in a throwaway `NEAT_HOME`, with the Sniper intake streams on.

## The fault

Healthy first: 60 requests, all 200, with pg 8.11.3. Then a commit pins service-b's `pg` to 7.4.0, below `compat.json`'s pg >= 8.0.0 floor for PostgreSQL 14+, and service-b is redeployed from that commit under more traffic. On the image's Node 20 that driver never completes a connection (pg before 8.0.3 breaks on Node 14 and later), so service-b times out and every request turns 500. That's the breaking dependency change the demo was built around.

A local daemon doesn't watch commits (only a hosted daemon syncs bound repositories), so the script runs `neat sync` after the commit, the way a local user would. If the live graph still shows the old pin after that, it falls back to `POST /graph/scan`, the local re-extract route, and records a `KNOWN` gap.

## What it checks

- OBSERVED `CALLS` service-a to service-b and `CONNECTS_TO` service-b to the database land from the live spans.
- Incidents are recorded, and each one arrives on `GET /projects/:project/incident-triggers` with only the five lean fields.
- `GET /graph/divergences` grows after the fault.
- `GET /projects/:project/finding-triggers` is tried too. On a local daemon it answers 409 and that's expected: the findings ledger starts only at an evaluation with a `ready` source baseline, and source baselines are recorded only by a hosted daemon's repository sync ([`source-baseline.md`](../../docs/contracts/source-baseline.md), ADR-279 "a hosted and git-backed feature in practice"). The script records it as a `KNOWN` gap.
- The incident card for the failing node has a recorded incident, a locus, a root cause with a provenance-stamped chain, a blast radius, the governing policy and a grade.
- The same answers come back over MCP from the built stdio server: `get_divergences`, `get_incident_card`, `get_root_cause`, `get_blast_radius`, `get_observed_dependencies`, `get_incident_history`.
- The fix path (below), then the candidate is deployed and traffic is all 200 again.

Gaps that need a ruling or a fix elsewhere print as `KNOWN` and don't fail the run, so the script stays green on what works and turns a gap into a PASS when it closes.

## Where the fix PR comes from

Core has no code that writes a fix branch, commits a patch or opens a pull request. Nothing under `packages/core/src` runs `git commit`, `git push` or the GitHub pulls API. The only pull request call in the repo is neat-action merging a PR that already exists (`packages/action/src/github.mjs`).

That split is decided, not missing:

- [`docs/direction.md`](../../docs/direction.md) section 5: "On hosted, a sandboxed Sniper finishes the composed incident through FRONTIER and opens one pull request ... Locally, policies and NEAT's own checks keep the pull request clean and the user finishes it."
- ADR-279: a trigger starts a Sniper run with no click, and the control plane prevents a second fix PR for the same finding. Both are the control plane's (neat-infra).
- ADR-106's autonomous-remediation runner was never built, and ADR-217 retired its contract.

What core does own on that path, and what this script runs for real:

1. **The trigger.** The incident stream ([`incident-trigger-stream.md`](../../docs/contracts/incident-trigger-stream.md)) and the finding stream ([`finding-triggers.md`](../../docs/contracts/finding-triggers.md)), under their own token.
2. **The work order.** The incident card ([`incident-card.md`](../../docs/contracts/incident-card.md)), which a run reads.
3. **The verdict on a candidate.** `neat assess` ([`candidate-assessment.md`](../../docs/contracts/candidate-assessment.md)), the hidden verb Sniper runs in its sandbox. The script runs it on the candidate (it should pass) and on a bad candidate that moves to pg 7.18.2, still below the pg >= 8.0.0 floor (it should be refused with `policy-block` by the shop's `driver-engine-compat` policy).

Two things are stood in, and the output labels both:

- **Sniper writing the patch.** The stand-in reads the card's `rootCause.fix`. If that names a pg version it uses it. If not, it restores the last healthy pin and logs a `KNOWN` gap, because then the patch didn't come from NEAT.
- **The control plane opening the PR.** The stand-in pushes `neat/fix-<incident>` to the bare local origin, never GitHub, and prints the branch's log, its diff and the PR body it would open.

## The durability stand-in

The trigger streams are served only when the incident ledger is durable (`NEAT_INCIDENT_REPLAY_DURABLE=1` plus a 32-byte `NEAT_INCIDENT_DURABLE_TOKEN`). With that token set, core commits every runtime incident to the hosted snapshot sidecar on `127.0.0.1:8081` before it counts. The sidecar lives in neat-infra. The script runs a small stand-in on that port that does the local half of the job: it appends the incident to the project's ledger (`neat-out/errors.<project>.ndjson`), accepts finding commits, and answers 204. That's test scaffolding, so the core stream code can run end to end on a laptop. It isn't a production path.

The stand-in also creates the empty incident ledger before the daemon starts, standing in for the sidecar's restore. Without it the stream answers 409 on a project that has never had an incident, because the replay reads the ledger file and there isn't one yet.

## What the run turns up

These print as `KNOWN` on main today (cf65dd4e):

- **The driver-engine compatibility check can't see this database.** `detectCompatDivergences` (`packages/core/src/divergences.ts:422`) and the `compatibility` policy evaluator (`packages/core/src/policy.ts:232`) both walk `CONNECTS_TO` edges out of the ServiceNode. Every `CONNECTS_TO` to payments-db here starts at a file (`file:service-b:db-config.yaml` EXTRACTED, `file:service-b:index.js` OBSERVED), the file-first shape of ADR-089. So no `version-mismatch` divergence (the type the driver-engine rule emits) shows up, and `neat assess` passes a candidate that stays below the floor (pg 7.18.2). divergence-query.md says the rule fires "against an OBSERVED edge", not only a service's own.
- **The card names the symptom, not the cause.** The card is for `file:service-b:index.js`: root cause the file itself, "unknown error", fix "Inspect /app/index.js:18". The pg 7.4.0 / PostgreSQL 15 cause isn't on it, so the stand-in Sniper can't patch from NEAT's answer.
- **A service's policies don't reach an incident on one of its files.** `selectApplicablePolicies` gives a compatibility policy to a ServiceNode or a DatabaseNode only (`packages/core/src/policy.ts:706`), so the file card lists no policies and its blocking-policy gate reads clear.
- **`neat sync` doesn't move a changed dependency on a running daemon.** `mergeSnapshot` skips a node it already has and retires nothing (`packages/core/src/ingest.ts:974`), so after the fault commit service-b still declares pg 8.11.3 until `POST /graph/scan`. Even then `dep:npm:pg@8.11.3` stays in the graph.
- **Finding triggers need a hosted daemon** (see above).

Two more things show in the output without a check of their own. While the shop is healthy and every request reaches `GET /query`, there's a `missing-observed` divergence for `file:service-a:index.js -> route:service-b:GET /query`, because the OBSERVED call lands on `service:service-b` rather than the route. And every service-b incident's message is "unknown error", so the driver's own error text doesn't reach the card.

## Cleanup

On exit, including Ctrl-C and failures, the script runs `docker compose down -v --rmi local --remove-orphans`, then removes every image carrying the compose project label (service-b is built three times, and `--rmi local` skips the two builds whose tag moved on), lists anything left with that label, untagged images included (it should be empty, and a failed listing says so rather than reading as empty), stops the daemon and deletes the temp folder. The `postgres:15-alpine` and `node:20-bookworm-slim` base images are pulled once and kept, the way any compose run keeps them.
