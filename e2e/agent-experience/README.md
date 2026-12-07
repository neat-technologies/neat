# e2e/agent-experience

This checks what a coding agent actually gets from NEAT, start to finish, on a real machine (#1919 item 4).

It sets up a small two-service repo, starts NEAT on it the way a user would (`neat .`), sends it one failing request as OpenTelemetry spans, and then:

1. Installs NEAT for Claude Code (`neat skill --apply --block-ship`) and for Codex (`neat codex --apply`), and checks every file those write.
2. Starts the MCP server the way each agent does, from the config it was given, and talks to it with plain JSON-RPC over stdio. Every tool family an agent uses gets asked a question: navigation, investigation, policy, security and the gate. Each answer is checked against what the fixture really holds, not just for being non-empty.
3. Runs the ship-gate hook the way the agent runs it, with the payload Claude Code (and then Codex) sends before `git push`. A change that adds a vulnerable dependency gets blocked. A clean change gets pushed to a real bare remote.

Nothing touches your real home directory. `HOME`, `USERPROFILE` and `NEAT_HOME` all point into a temp folder, and the repo, its remote and all the agent config live in there too. No agent account or login is used.

## Running it

From the repo root, after a build:

```bash
npx turbo build --filter=@neat.is/core... --filter=@neat.is/mcp...
node e2e/agent-experience/run.mjs
```

It needs `git`, `npm` and network access (npm installs the fixture's packages, and the gate's security check asks api.osv.dev about them). It takes a few minutes, most of it the npm install and the gate runs. It exits 0 when every check passes. Set `KEEP_TMP=1` to keep the temp folder for a look afterwards.

## The fixture

The two Express services from `demo/`. service-a calls service-b over HTTP. service-b reads PostgreSQL 15 through pg 7.4.0, which predates scram-sha-256 and can't log in to that engine. service-b also pins lodash 4.17.15, which has several known advisories. A `policy.json` says every service must name an owner, and neither does.

## Reading the output

Each check prints `PASS` or `FAIL`. A few print `KNOWN` instead: those are gaps this run found that are waiting on a decision (they're listed in the PR that added this script, #1919). A `KNOWN` line doesn't fail the run. If one starts printing `PASS (was a known gap)`, the gap got fixed and that check should become a normal one.

## Things worth knowing

- **The gate needs a test result.** `neat gate` only passes when it knows the tests passed: from `--tests pass` (what CI attests) or from `--sandbox`, which runs them in Docker. The hook passes neither, so a hook-run gate always says `tests: not run`. That's ADR-282 working as designed. The script shows that first. Then, for the pass path, it points the hook at a small stand-in CLI that adds `--tests pass`, so every other condition still gets computed for real.
- **Codex gets no ship-gate hook from NEAT.** `neat codex --apply` writes the MCP server and the AGENTS.md guidance, nothing else. Codex does read `PreToolUse` hooks from `~/.codex/hooks.json` in the same shape Claude Code uses, so the script wires NEAT's hook in there by hand and sends it the payload Codex sends.
- **`policy.json` is removed before the gate runs.** If the head has one, the gate asks Lean to prove the change adds no violation, and this script doesn't install Lean.
- **The MCP server is the built one from this checkout.** Both agents' configs say `npx -y @neat.is/mcp`, which would pull the published package. The script runs `packages/mcp/dist/index.cjs` instead, with the env and working directory from the config.
