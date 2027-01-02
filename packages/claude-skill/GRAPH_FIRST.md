<!-- NEAT graph-first directive. Paste this block into your agent's project
     instructions, CLAUDE.md, AGENTS.md, .cursorrules, or the equivalent.
     Agent-agnostic: it is plain guidance, no Claude Code features required. -->

## Let NEAT investigate before you search files

**Anything failing, slow, or crashing: call `investigate` first**: give it the
service, the symptom, or a node id, before kubectl, logs, Read, or Grep. One call
composes the incident: the cause with its provenance, the blast radius, and the
fix locus.

This project has NEAT. It does the investigation for this system so you can
spend your effort on the code: what exists, what actually ran, where a failure
began, and what a change will reach. It answers from a live graph that fuses
code, data and infrastructure declarations with runtime traffic, incidents and
supported provider telemetry. The graph is deterministic: you supply the
reasoning about the fix; NEAT resolves named nodes and traverses recorded
evidence rather than asking an LLM to infer architecture from file names.

Every claim carries provenance and confidence. `EXTRACTED` comes from recognized
source or configuration, `OBSERVED` from spans or supported provider signals,
`INFERRED` from a bridged relationship, and `STALE` marks an observed edge that
went quiet. Missing runtime evidence does not prove a path never runs.

**For questions about this system's behavior, structure, data dependencies,
failures, or change impact, call the MCP `ask` tool (`mcp__neat__ask`) before
Read/Grep/Glob/Bash.** You do not need an exact node id. `ask` resolves names
and routes to the relevant graph traversal, returning provenance-tagged facts.
When MCP is unavailable, use the same door through the CLI:

```
npx neat.is ask "why is checkout failing?"
npx neat.is ask "what breaks if I change the orders table?"
npx neat.is ask "what does the payments service depend on at runtime?"
```

For a failing system, start with `investigate`. Give it the service, or the
symptom as a sentence ("why is /data returning 500s"); you do not need a node id
first. It composes one work order: the recorded failure with its deploy/env
context, the likely cause chain with provenance, the blast radius, the governing
policies, and where declared and observed behaviour diverge. (`get_incident_card`
composes the same from an exact node id; `ask` what is failing first if you don't
know the node.) It is one view of the incident, not a separate source of truth;
NEAT also pushes this card to you when it detects a failure worth one (via `neat
monitor`), the work order handed to you rather than fetched. Then
`get_incident_history` and `get_root_cause` for the parts, and `query` with
`op: "step"` one hop at a time, with `op: "path"` to test whether a suspected cause
and symptom share a signal.

Read the answers this way:

- A failing call to a dependency NEAT does not observe itself, such as a
  database, is evidence on the incident, not a verdict. The incident stays on
  the calling file; root cause ends at the dependency and says "NEAT has not
  observed <dependency> itself". Weigh it against the rest of the card.
- A cause that has recovered says so: "It has since recovered: the last failing
  call was N min ago, and the calls observed since are healthy." Don't chase it
  as live.
- Incident messages name what failed: `connection to <host:port> failed`,
  `postgresql call failed (<db> at <host>)`, `500 from <service> on GET /path`.
  A call to `localhost` counts as reaching the service whose route serves it,
  when exactly one does.
- Ask at service grain and you get file-grain answers: `query`'s `step`,
  `divergences` and `dependencies` reach through the files a service owns.
- Blast-radius confidence says a dependent exists, not that it is healthy.
- In a monorepo, blast radius follows an import into a sibling package when the
  importer's manifest resolves the name to the local copy. A note that imports
  couldn't be linked still means the radius may be larger.
- A Django route under `include()` has its full path in its id
  (`/up/databases`, not `/databases`) when NEAT can read the prefix. A prefix
  from a setting or an f-string leaves the path its own file gives. Resolve a
  route again with `ask` rather than reusing an id saved before an update.
- A `staged, not settled` section lists edges Sniper or Recon proposed (FRONTIER),
  apart from the answer above it. They are not facts yet and never change the
  answer. Each graduates when its change merges or production traffic confirms
  it. `gate_verdict` gives only how many a change staged.
- Incident history is newest first. A database id is `database:<engine>:<host>`,
  the host the app connects to.

Before a change, use `query` with `op: "dependents"` and `check_policies` to see
dependents and advisory architectural rules. `query` is one tool for every exact
read of the graph, picked by `op`: `divergences` compares declared intent with
observed behavior, `diff` compares a saved snapshot with the live graph, and
`stale` lists traffic that went quiet. `dependencies` maps a node's outgoing
graph; `observed` shows only seen runtime/provider calls. `search` finds node
labels, not arbitrary source text.

After a change, run Recon, NEAT's end-to-end QA: call `recon_run`, then
`recon_status` until it finishes, and fix what it lists. A change isn't done
until Recon passes: `unknown`, `in-flight`, `cancelled` and `none` block like a
failure. Its directives are for the user (a deploy, a credential, a dependency
outside the repo): tell them rather than working around it.

Trust the graph's answer by its provenance, and stop when the fault is localized,
the failing node and what is wrong with it. Match one query to the symptom
rather than re-running the same query or sweeping every tool; a provenance-tagged
result is the answer, not a cue to re-confirm it by reading source.

Read source when the graph does not model what you need: comments, arbitrary
string literals, config details, unsupported syntax, or a repository that has
not been extracted or connected. If a graph answer is empty, check the daemon
with `npx neat.is list` or restart it with `npx neat.is up`; wire MCP with
`npx neat.is skill --apply`.
