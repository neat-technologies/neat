# e2e/proofs, the gate's Lean proofs end to end

This harness runs the formal checks the way an agent meets them (ADR-281,
[formal-proofs.md](../../docs/contracts/formal-proofs.md)). It needs no Docker and
no external repo: the fixture under `fixture/` is two tiny Express services, `web`
and `billing`. `web` calls billing's `POST /charge`, and billing also has a
`POST /refund` that nothing calls yet.

## Running it

```bash
npx turbo build --filter=@neat.is/core... --filter=@neat.is/mcp...
bash e2e/proofs/run.sh
```

The first run installs Lean (about 550 MB to download, 2.8 GB on disk) into
`~/.neat/lean/elan`, or wherever `NEAT_LEAN_ELAN_HOME` points, and later runs reuse
it. Everything else lives in a throwaway `NEAT_HOME` and a throwaway git repo.

| Var | Default | What it's for |
|---|---|---|
| `NEAT_LEAN_ELAN_HOME` | `~/.neat/lean/elan` | the cached toolchain |
| `PORT`, `OTEL_PORT` | `18919`, `18920` | the daemon case 1 starts |
| `CORE`, `MCP` | this repo's packages | which build to run |

## The cases

1. **The agent states its conditions.** A daemon reads the fixture, and the
   `check_conditions` MCP tool takes two conditions: no CALLS path from
   `web/index.js` to `POST /refund`, and no new database. It writes
   `.neat/conditions.json` at the git root, and the agent commits it with a harmless
   change.
2. **The gate proves them.** `neat gate --conditions .neat/conditions.json` passes, and
   `stated-conditions` reads "proven over NEAT's graph". Case 2b runs the gate with no
   `--conditions` and checks it reads the committed file on its own. That needs #1893,
   and the case says SKIP on a build without it.
3. **A change that breaks one is refused.** `web` starts calling `POST /refund`. The
   gate exits 1 with `stated-conditions` failing. Case 3b checks the refuted condition
   carries a witness (the path, hop by hop), which also lands with #1893.
4. **No Lean means unavailable, never a pass.** An empty `NEAT_LEAN_ELAN_HOME`, no elan
   or lean on `PATH`, and network fetches refused. The gate exits 1 and
   `stated-conditions` is `unknown` with `Lean toolchain unavailable: ...`.

Each case prints PASS, FAIL or SKIP, the exit code is the number of failures, and
every command with its output goes to the log the script names at the end.
