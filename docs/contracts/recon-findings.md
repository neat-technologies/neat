---
name: recon-findings
description: A QA agent's findings and the replay that decides whether one blocks (Recon S4, neat-infra#505). A finding is a closed code, graph ids and the agent's actions as QA steps. `recon-agent` files the agent's own call and is advisory. `recon-repro` replays every finding's steps on base and head in the sandbox with no model, and fails only when a step that passes on base fails on head. A finding that fails on base too is pre-existing and never blocks. Draft, decided by Sinan for the AI seat on 2026-12-13.
governs:
  - "packages/types/src/recon-findings.ts"
  - "packages/core/src/sandbox/recon-repro.ts"
  - "packages/core/test/sandbox-recon-repro.test.ts"
adr: [ADR-277, ADR-286, ADR-297]
enforcement: [review]
---

# Recon findings contract

Recon's QA agent (S1, neat-infra#502) runs only when asked, on the user's own Claude, outside NEAT's sandbox. It
can find a bug, but its call can't block a merge on its own (the epic's principle: deterministic oracles gate). This
contract turns a finding into something an oracle can judge: the agent hands over the steps it took, and the sandbox
replays them with no model.

**Draft.** Sinan, who owns AI at NEAT, decided this in his session on 2026-12-13, on the S4 options scoped for the
epic (neat-infra#509). The hosted side is neat-infra `recon-agents.md`. Contracts are Deniz's rulings, so this one
waits on his acceptance.

## What already exists

- **QA steps.** `QaStepSchema` (`@neat.is/types`, `sandbox.ts`): one HTTP request and what a passing answer looks
  like. `gradeStep` (`sandbox/steps-provider.ts`) grades an answer against it.
- **Booting both sides.** `withSandboxedApp` and `sendAll` (`sandbox/app.ts`), as the `replay` check uses them: base
  and head each boot from empty state and get the same requests in the same order ([`sandbox-qa.md`](./sandbox-qa.md)
  §1, §5).
- **The deny list.** `isDeniedStep` (`sandbox/flow-steps.ts`) with base's words (`suiteDenyWords`,
  [`recon-suite.md`](./recon-suite.md) §3).
- **Advisory conditions.** A non-required provider is listed and never affects `passed`
  ([`no-regression-gate.md`](./no-regression-gate.md) §5). neat-infra `recon-runs.md` rule 7 maps it to source
  `agent`.

## 1. A finding

`ReconFindingSchema` in `@neat.is/types` (`recon-findings.ts`), strict:

| Field | What |
|---|---|
| `code` | one of `ReconFindingCodeSchema`: `server-error`, `unexpected-client-error`, `page-broken`, `not-saved`, `duplicate-side-effect`, `wrong-access`, `dead-end` |
| `nodes` | the graph ids it concerns, at most 20 |
| `steps` | the agent's actions as QA steps, 1 to 50, in `QaStepSchema`'s shape |

- **At most 20 findings** in one pass (`RECON_FINDINGS_LIMIT`), and 50 steps per finding
  (`RECON_FINDING_STEPS_LIMIT`). These limits are proposed until a real pass measures them.
- **A replay set** is what `recon-repro` replays: the findings of one or more passes, `{ findings }`, at most 100
  (`RECON_REPLAY_SET_LIMIT`, `ReconReplaySetSchema`), each a `ReconFindingSchema`. A hosted subject gathers passes up
  to that many (neat-infra `recon-api.md`, "Agent findings"), so a replay set can be larger than one pass. One pass is
  still held to 20.
- **A finding's id** is `finding:` plus the first 12 hex characters of the sha256 of its `code` and `steps` as
  canonical JSON (`reconFindingId`). The same finding has the same id on every run, so a run can say which one
  regressed without quoting anything the agent wrote.
- **Only browser-free steps for now.** A finding's steps are HTTP requests. A finding the agent saw only in a browser
  is reported with the HTTP calls behind it, or it is advisory only. Replaying browser actions waits on recon-ui
  ([`recon-ui.md`](./recon-ui.md) §8).

## 2. `recon-agent`: the agent's call, advisory

- **Non-required**, in the `sandbox` section. Never affects `passed`.
- In the run only when the caller hands over a pass's result. With none, it is left out (`applies`).
- **Fails** when the pass reported at least one finding, and **passes** when it ran and reported none.
- The detail gives the count by code. Never a step name, a path or anything else the agent wrote: the agent is a
  model, and its text never reaches a verdict ([`sandbox-qa.md`](./sandbox-qa.md) §2).

## 3. `recon-repro`: the replay, required

- **Required** like every Recon condition, in the `sandbox` section. `.neat/recon.yml` can set it to `warn`
  ([`recon-suite.md`](./recon-suite.md) §3). In the run only when findings are handed over: `--findings` locally, and on a
  hosted run the findings the control plane holds for the attempt, which the Recon worker fetches and hands over
  (recon-worker.md rule 12). A hosted run reports each finding's outcome, never this condition, and the control plane
  files it.
- **The replay.** Base and head each boot once, from empty state. Every finding's steps are sent in order, finding by
  finding, the same requests in the same order on both sides, built by the steps check's own `toRequest` and graded
  with `gradeStep`, so a finding is sent and judged exactly as a QA step is. No model is involved.
- **Per finding**, comparing step by step:
  - **regressed:** a step passes on base and fails on head;
  - **pre-existing:** a step fails on head, and every step that fails on head fails on base too;
  - **not reproduced:** every step passes on head.
- **The condition:**
  - **fails** when any finding regressed;
  - otherwise **unknown** when any finding was refused (below), with the reason `finding-refused`, or when either side couldn't boot or answer, with the boot's own reason where one fits (`sandbox-unavailable` without Docker, `build-failed`, `repo-timeout` for a build that ran out of time, `no-runtime-plan` with no plan or start command; [`no-regression-gate.md`](./no-regression-gate.md) §5);
  - otherwise **passes**. Pre-existing findings are listed in the detail and evidence, and never block.
- **Refused findings.** The findings don't parse (the whole condition is `unknown`), or a finding has a step that is a
  destructive GET under base's deny list (that finding is refused, and its steps aren't sent). A refusal is `unknown`
  with the reason `finding-refused` (the repo's side: the findings are the user's agent's, and a re-run can't change
  them), never a skip, so a pass can't hide a step by getting it refused. The deny list is base's only
  (`suiteDenyWords`), and `isDeniedStep` judges a step's path after percent-decoding it, as for every step
  ([`recon-flows.md`](./recon-flows.md) §5).
- **The deadline.** The replay stops sending before the gate's deadline (`NEAT_GATE_DEADLINE`), so it can still report.
  Base is given the first half of the time left and head the rest, and head is sent only the findings base answered
  in full. A finding answered in full on both sides keeps its outcome. Every other finding is listed as not replayed
  (`notReplayed` in the evidence, by id). The condition then **fails** when a finding that finished regressed, and is
  otherwise **unknown** with the reason `budget`. It never passes over a finding it didn't replay. The replay runs after
  every other check, and reports progress on each batch it sends.
- **No answer from base.** A finding that didn't regress, where head failed a step base gave no answer to, can't be
  compared: it has no outcome (`uncompared` in the evidence, by id), never `pre-existing`, and the condition is
  **unknown** with `repo-timeout` unless another finding regressed.
- **Flakes** follow D5 when D5's re-run lands (neat#1986): a fail re-run once, a flip `unknown` with `quarantined`.
  Until then a fail is a fail.

## 4. What may appear in a verdict

Finding ids, codes, counts, node ids, and the index and HTTP status of a step, for both sides. Never a step's name, a
path, a header, a body or anything else from the finding's text, because the agent wrote it.

## 5. The CLI

`neat gate --sandbox --findings <file>` reads a replay set: `{ "findings": [...] }`, at most 100 findings (section 1), so
one pass's result or several passes' together. It adds `recon-agent` and
`recon-repro` to the run. It is a usage error without `--sandbox`, or when the file can't be read
([`cli-surface.md`](./cli-surface.md), `neat gate`).

## 6. Not built, and not decided here

- The agent pass's hosted path, its tool container on the runner and its trigger (neat-infra `recon-agents.md`). The local path, a session on the user's own Docker that keeps findings for the local run's `--findings`, is [`recon-explore.md`](./recon-explore.md), a draft.
- `recon_run` taking a pass's findings (`mcp-tools.md`, neat#1991).
- Browser-action replay.
- Holding a finding's steps between attempts on a hosted run (neat-infra#501).

## 7. Evidence

Unit tests with Docker stood in for by a scripted `Exec`, as for `replay`. Not yet measured: a real pass on the demo
shop, and a planted regression replayed three times in real Docker (neat-infra `recon-agents.md`, Evidence).
