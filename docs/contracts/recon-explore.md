---
name: recon-explore
description: The QA agent's explore pass, local path (Recon S1, neat-infra#502). The user's coding agent asks for a bounded session, NEAT boots the checkout's app in the local sandbox with the stub and no route out, and the agent acts on it only through typed MCP tools that NEAT carries out from one container on the app's network. v1 has one action, an HTTP request; browser actions are a typed seam. Nothing the app returns is stored. The session ends with findings in recon-findings.md's shape, which every later local Recon run on the checkout replays with no model. Draft for Deniz's ruling.
governs:
  - "packages/types/src/recon-explore.ts"
  - "packages/core/src/sandbox/explore.ts"
  - "packages/core/src/recon-explore.ts"
  - "packages/core/test/recon-explore*.test.ts"
  - "packages/core/test/sandbox-explore*.test.ts"
adr: [ADR-286, ADR-297]
enforcement: [review]
---

# Recon explore contract

**Draft, waiting on Deniz's ruling.** Written for neat-infra#502 (S1) against neat-infra `recon-agents.md`
rules 1 to 6, which are themselves a draft waiting on his acceptance. Where this contract had to choose, the
choice is written as a rule and the options are listed under "Open for Deniz". Nothing here changes an
accepted contract's rule.

## What already exists

- **The rules this builds to.** neat-infra `recon-agents.md`: a pass runs only when asked (rule 1); the model
  runs on the customer's side and NEAT's sandbox never runs one (rules 2 and 3); the agent is black-box and gets
  no tool that reads the checkout (rule 4); it acts only through a fixed set of typed NEAT MCP tools, carried out
  from one container on the app's network (rule 5); nothing NEAT's action tools return is stored (rule 7).
- **The boot.** `withSandboxedApp` (`sandbox/app.ts`): the checkout's app built from a filtered copy and started
  on a Docker network created `--internal`, nothing published, every container capped, everything removed at the
  end ([`sandbox-qa.md`](./sandbox-qa.md) §1 and §3). The stub and its trust layer, through the boot's
  `beforeStart` seam, as the `cases` check boots one app ([`sandbox-qa.md`](./sandbox-qa.md) §8 and §9).
- **The request rules.** A QA step's request (`QaRequestSchema`, [`sandbox-qa.md`](./sandbox-qa.md) §4): a
  path that starts with `/`, a method of letters, string headers, a body of at most 8000 characters and none on a
  GET or HEAD. The deny list: `isDeniedStep` (`sandbox/flow-steps.ts`) with the suite's `flows.deny` words
  ([`recon-suite.md`](./recon-suite.md) §3).
- **Findings and the replay.** `ReconFindingSchema`, `ReconAgentPassSchema` and `recon-repro`, with
  `neat gate --sandbox --findings <file>` ([`recon-findings.md`](./recon-findings.md)).
- **The local Recon run.** `POST /recon/runs` spawns `neat gate --sandbox --json` in the project's checkout
  ([`rest-api.md`](./rest-api.md), the Recon run routes).

## 1. Who starts a session

- **Only the user's coding agent, by asking.** It calls `recon_explore_start` after building something
  substantial, as neat-infra `recon-agents.md` rule 1 has it. No trigger, hook, file or run starts one.
  `.neat/recon.yml` can't turn it on.
- **The model is the user's.** NEAT calls no model and holds no model credential. The session is a sandboxed app
  and a set of typed actions. What the agent reasons stays in its own session.
- **Local only in v1.** The daemon holds the session, in the user's own Docker. The hosted path is section 8's
  proposal and isn't built.

## 2. The session

- **One per project at a time.** Starting while one is live answers that session and starts nothing.
- **The boot is the `cases` boot of one app.** The checkout at the project's scan path is booted by
  `withSandboxedApp`, with the stub beside it through `beforeStart` and its trust layer `FROM` the app's image, as
  [`sandbox-qa.md`](./sandbox-qa.md) §8 and §9 boot one app. The stub's hosts come from `planStub` over the
  project's live graph. Its fixtures are the checkout's `.neat/stubs.json`: a session has one checkout, so it is
  both base and head for the fixture rule, as the flow proposal route reads one checkout's `recon.yml` as both
  ([`rest-api.md`](./rest-api.md)). Section 1 of `sandbox-qa.md` holds unchanged: no route out, nothing
  published, nothing from the host, capped, not root, a filtered build copy.
- **One app.** A checkout with a compose file is refused at start with the reason `compose-not-built`, and no
  image is built. Booting a topology for a session is the open point 3 below.
- **One action container.** When the app is ready, NEAT starts one more container on the app's internal network:
  the pinned driver image (`DRIVER_IMAGE`) running an idle Node, with the driver's caps (256 MB, one CPU, 128
  processes, every capability dropped, `no-new-privileges`, user `node`). Every action of the session runs in it
  with `docker exec`. It is never on another network, has nothing mounted or published, and is removed with the
  session. There is no second path to the app.
- **Bounded.** A session lives at most `minutes` from its start, boot included: 20 by default and 30 at most (a
  pull request run's budget, neat#1932), as the start asks. It takes at most 200 actions
  (`RECON_EXPLORE_ACTIONS_LIMIT`). At the deadline the session is torn down whatever it is doing. Past the action
  cap every action is refused, and the session stays up until it is ended or times out, so the agent can still
  report. Both numbers are proposed until a real pass measures them.
- **Removed at the end.** Ending the session, its deadline, a failed boot and the daemon closing each tear down
  the action container, the app, the stub, the network, every image and the scratch directory, through
  `withSandboxedApp`'s own `finally` and the signal-time cleanup (`holdResources`). A daemon restart forgets the
  session. Its objects carry the run's `neat-sandbox` label, so the same cleanup finds them.
- **States.** `booting`, `ready` or `ended`. An ended session says why: `ended` (the agent ended it), `timeout`,
  `boot-failed` (with the boot's reason where one fits: `sandbox-unavailable`, `build-failed`, `repo-timeout`,
  `no-runtime-plan`, or `compose-not-built`), or `daemon-closed`. The last ten ended sessions per project are
  kept in memory, so a late `end` can still report findings.

## 3. The actions

- **A fixed, typed set.** `ReconExploreActionSchema` in `@neat.is/types` is a union on `kind`. v1 carries one
  out:
  - **`http`:** one request to the booted app, `{ method?, path, headers?, body? }`, in `QaRequestSchema`'s
    shape and under its rules (section 4 of `sandbox-qa.md`), sent to the app's own address from the action
    container.
- **Browser actions are a typed seam.** `navigate { path }`, `click { selector }`, `type { selector, text }`,
  `back {}` and `read {}` are declared in the same union, so the tool surface and the route take their final
  shape now. Each is refused `501` with `not-built` until recon-ui's driver image (`recon-ui.md` §2) carries them
  out from the same action container. Computer-use stays out (`recon-agents.md` rule 5).
- **Refused under the deny list.** A GET or HEAD whose path is a destructive GET under core's list plus the
  checkout's `flows.deny` (`isDeniedStep`) is refused and not sent. A refused action doesn't count against the
  cap.
- **What comes back.** The status (or no answer), the response headers, and the body capped at 32 KiB
  (`RECON_EXPLORE_BODY_LIMIT`), with whether it was cut. A textual media type (`text/*`, JSON, XML, JavaScript,
  form data, or none) comes back as UTF-8, anything else as base64. At most 50 headers, each value cut at 1024
  characters and all of them at 12 KiB, with whether any were cut. The body crosses from the action container as
  base64 on one line of output, which the sandbox's exec caps at 64 KiB, and those numbers keep an answer under
  it. Redirects are reported, never followed, so a redirect to an outside host is never chased. One request may
  take 10 seconds.
- **Nothing the app returns is stored.** An answer passes from the action container through the daemon to the
  agent and is dropped. It isn't logged, written to disk, kept on the session, or put in a verdict
  (`recon-agents.md` rule 7, `recon-runs.md` rule 10). The session keeps only its counts.
- **No other tool reaches in.** There is no shell, no file read of the checkout, and no tool that runs a command
  in a container. The agent's other NEAT tools stay the graph reads (`recon-agents.md` rule 4).

## 4. Ending and findings

- **The report.** `end` takes `{ findings }` in `ReconAgentPassSchema`'s shape and nothing else, so extra fields
  are refused without being reflected. Each finding is a code, graph ids and the agent's actions as QA steps
  ([`recon-findings.md`](./recon-findings.md) §1). Findings may be empty.
- **Held to the replay's rules.** A finding with a step that is a destructive GET under the same deny list is
  refused at the report, named by its index and its id, and not kept. The rest are kept.
- **Kept on the user's machine, beside the gate ledger.** The daemon writes the kept findings to one file per
  project in its own data directory, `recon-findings.<project>.json` next to the gate-runs ledger, mode 0600,
  never in the checkout. Its contents are exactly `ReconAgentPassSchema`'s `{ findings }`. A later session's
  findings are merged in, deduplicated by `reconFindingId`, up to `RECON_FINDINGS_LIMIT` (20). Past it, the
  newest are refused with `limit`, never truncated silently. These are the agent's own steps, not what the app
  answered.
- **Replayed by every later local Recon run.** `POST /recon/runs` adds `--findings <that file>` to its fixed
  arguments when the file exists, so `recon-agent` and `recon-repro` join the run ([`recon-findings.md`](./recon-findings.md)
  §2 and §3). The path is the daemon's own, never from a request. A finding therefore keeps being replayed on
  every later change to the checkout until a person removes the file: one that regressed blocks until the code
  is fixed, one that fails on base too is pre-existing and never blocks, and a re-run can't shed one.
- **The answer** names each kept finding by id and code, each refused one by index and reason, and the file. It
  never echoes a step.

## 5. The routes and tools

The routes are [`rest-api.md`](./rest-api.md)'s, the tools [`mcp-tools.md`](./mcp-tools.md)'s. Both sit behind
the REST bearer, answer `403` on a public-read daemon and `409` with no scan path, as the Recon run routes do.

- `POST /recon/explore` `{ minutes? }`: starts a session. `202 { started: true, session }`, or `200 { started:
  false, session }` with the live one.
- `GET /recon/explore/:sessionId`: the session.
- `POST /recon/explore/:sessionId/actions`: one action. `409` while booting or once ended, `429` past the cap,
  `422` refused by the deny list, `501` for a browser action.
- `POST /recon/explore/:sessionId/end` `{ findings }`: tears the session down and reports.
- MCP: `recon_explore_start`, `recon_explore_http` and `recon_explore_end`, in the `recon` family. Start waits
  briefly for the boot and otherwise says the session is booting; asking again answers the same session.

## 6. What may appear where

- **To the agent:** everything an action returned, once.
- **In the session view and its errors:** the session id, state, times, counts, the boot's reason, and the
  boot's own detail line ([`sandbox-qa.md`](./sandbox-qa.md) §2 holds no test output or error message, and the
  boot details are NEAT's fixed sentences).
- **In a verdict:** only what [`recon-findings.md`](./recon-findings.md) §4 allows, unchanged.

## 7. Evidence

- **Unit tests** with the boot stood in for (tests may mock, the runtime has none): the route shapes, the
  limits, the deny list, the deadline teardown, the findings file and its merge, and the local run's
  `--findings` argument.
- **A real-Docker e2e** (`NEAT_DOCKER_E2E=1`): a tiny app with a planted bug on head, booted in a session; the
  session sends requests through the action container and reports a finding; `recon-repro` then replays the
  finding with no model on base and head and fails it as regressed. Every container, network and image the run
  made is gone afterwards.
- **Not measured yet:** a real pass by Claude or Codex on the demo shop, token use per pass, and the action and
  time limits against it (neat-infra `recon-agents.md`, Evidence).

## 8. The hosted path (proposal, not built)

On a hosted project the app runs on a runner VM with no inbound route, and the runner only calls the control
plane back (neat-infra#499, `recon-runs.md`). So an action can't be pushed to it. Proposed:

1. The customer's agent calls the same three tools through the project's agent relay (#456, #554). The control
   plane opens a session as a Recon run kind (`explore`) with its own budget and the same caps.
2. Core's `neat recon worker` (not built) on the runner boots the app as section 2 says, then long-polls the
   control plane for the session's pending actions with the run's credential, carries each out from the one
   action container, and posts the result back. The control plane hands it to the waiting tool call and keeps
   nothing (`recon-runs.md` rule 10).
3. The deadline and the action cap are the control plane's, and the worker enforces its own copy, so a lost
   control plane still ends the session. `end` posts findings to the run, and they bind to its subject
   (`recon-agents.md` rule 11), replayed by the hosted `recon-repro`.

This needs `recon-runs.md` and `recon-api.md` changes in neat-infra and the worker in core. None is built here.

## Open for Deniz

1. **Where findings bind locally** (section 4). Taken: one file per project, replayed by every later local run
   until removed. Other options: bind them to the subject the session booted, as hosted rule 11 does, which loses
   them the moment the agent commits its fix; or return them only and leave the replay to the agent
   (`neat gate --sandbox --findings`).
2. **Whether the daemon may hold the findings at all.** They are the agent's steps, which can carry a token the
   agent copied out of an answer. Taken: yes, on the user's own machine, 0600, outside the checkout. The hosted
   twin waits on #501.
3. **Compose topologies.** Taken: refused in v1. Option: boot through `bootCompose` and route an action by
   `service`, as `steps` does ([`sandbox-qa.md`](./sandbox-qa.md) §5).
4. **The limits:** 20 minutes by default and 30 at most, 200 actions, 32 KiB per body, 10 seconds per request.
5. **The tools' family.** Taken: in `recon`, on by default, since a pass only runs when the agent asks. Option:
   an opt-in family to keep the default surface flatter.
6. **Which checkout's deny words.** Taken: the checkout's own `flows.deny` plus core's list, since a session has
   one checkout. Replay still uses base's at run time.
