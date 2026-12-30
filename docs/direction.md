# Where NEAT is going

This is the direction of the product, written down so that every session, human or agent, builds toward the same thing. It is loaded with `CLAUDE.md`. It is not a contract and not an ADR: work toward a goal becomes an ADR only after the research and the experiment behind it hold (ADR-212), and a contract only once the ADR is accepted. What this file does is name the destination. If you are about to build something that is not on this path, say so first.

Work on NEAT is graded against this file the same way code is graded against the contracts.

## The purpose

An agent must not be able to create a regression, either in NEAT itself or in the system of anyone using NEAT. Everything below serves that one sentence. Autonomy is the first number NEAT is measured on; regressions introduced per task is the second, and it is the one that quantifies the purpose.

## What NEAT is

Neat is the gate between your agents and your users that allows them to ship code autonomously without your review. The canonical statement is the [README](../README.md). The mechanism underneath it: a live graph of a running software system, built for an agent to query instead of investigate. Every edge carries its provenance; fusion joins what the code declares, what the runtime did and what the system was given, at the same grain; every feature, the gate included, is a read of that one graph. AI may block a pull request on the gate's own result, or by itself with proof it shows on the pull request; with no proof it does not block (ADR-332).

Features are products of the graph in the multiplying sense: graph × provenance × time × a question. Divergences, root cause, blast radius, dependencies, policies, incidents and grades are each a read of the same substrate. None of them is its own layer.

## Rules that are decided now

These are binding today. Where a rule has no contract home yet, the home it moves into is named; until then this file is the authority.

1. **NEAT is built like circuitry.** A feature is a module on the substrate with one entry point; it reads the graph through the query surface and never through another module's internals; a new capability is a new module plus additive schema, never a special-case branch in an existing one. Dependency direction runs one way: types → substrate (`graph`, `ingest`, `extract/*`, `persist`, `traverse`) → queries → surfaces (REST, MCP, CLI) → edges (installers, connectors, deploy). Home: the substrate contract and the layer lint under #1373.
2. **Pull and push return the same answer.** An agent working on its own task queries the graph; it never fetches a card. NEAT pushes a composed incident when it detects something worth pushing. The card is the shape of the answer, not a layer (ADR-244, `incident-card.md`).
3. **Ask NEAT every time.** Every agent-facing surface routes investigation through the graph before raw search, in order: incidents, divergences, root cause, blast radius, dependencies, then grep. In debugging mode the search hook is loud when NEAT was not consulted; the default and the detection are the maintainer's switch (`NEAT_SEARCH_DEBUG_LOUD`).
4. **Enforcement lives in NEAT's own surfaces first.** A policy that blocks is refused by the daemon, the MCP tool and the CLI; hooks into an agent runtime are the ceiling on top of that floor, never the only gate.
5. **The human stays where the grade puts them.** A composed incident whose grade bands `out` goes to a person, said plainly as "human needed". NEAT may merge a pull request only on a passing `neat gate`, by one of three routes: GitHub auto-merge, neat-action, or the agent. It never merges on a gate that failed or did not run (Deniz, 2026-11-29). On hosted, the user decides whether NEAT may. Home: the incident-card contract for the band, the no-regression-gate contract for merge on pass, the hosted-platform contract for the merge setting.
6. **NEAT writes the rule, not the human.** When an incident resolves, the policy that stops it recurring is authored from the graph (root cause, blast radius, the incident as its evidence) and staged for acceptance the way a FrontierNode is, never typed by a person. A console view of those rules comes later.
7. **What gets pushed is a policy.** The default set is regressions, CI failures and divergences, the regular things, not every small finding. The set is configurable in the project's policies.
8. **No absolute outcome claims.** Repo and public text never says NEAT makes something impossible, or that an agent cannot or will never do a thing. Say what the tooling does; let the reader draw the outcome (`comms-voice.md`).

## Goals

Deniz set three goals on 2026-12-30. They replace the nine directions this file listed before.

### 1. Sniper does the whole job

> sniper is neat's agent. / anywhere an agent is needed, sniper is there.

### 2. NEAT never forgets a mistake

### 3. NEAT knows as much as possible

> as much as possible

### Later

Time as an axis: the graph as a function of time, with snapshots at incidents, deploys and commits, and every query accepting `at:`.

## How work toward a goal graduates

A goal (this file) → research and experiment on the box or the demo → ADR with the numbers (ADR-212) → contract with an enforcement tag (`contract-enforcement.md`) → code. Nothing skips a step, and nothing in this file is cited as if it were already true.
