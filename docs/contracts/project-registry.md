---
name: project-registry
description: Single file ~/.neat/registry.json, per-user, machine-local, keyed by projectId (ADR-273) and rebuildable from the .neat/project.json files at known paths. Atomic writes via tmp+rename. flock during writes. Path-normalized. Names may repeat; projectId is the key. The pre-273 ~/.neat/projects.json is read once to migrate and never written again.
governs:
  - "packages/core/src/registry.ts"
  - "packages/core/src/registry-index.ts"
  - "packages/core/src/cli.ts"
  - "packages/core/src/daemon.ts"
adr: [ADR-048, ADR-046, ADR-049, ADR-130, ADR-231, ADR-273]
enforcement: [lint, review]
---

# Machine-level project registry contract

The third of four v0.2.5 distribution-layer contracts. Sibling contracts: [`init.md`](./init.md), [`sdk-install.md`](./sdk-install.md), [`daemon.md`](./daemon.md).

The registry is what makes the daemon possible. Without a machine-level "what projects has the user registered," the daemon has nothing to watch.

## Single source of truth — an index, not the identity

`~/.neat/registry.json`: per-user, machine-local. Not synced. Not version-controlled. Since [ADR-273](../decisions.md#adr-273--a-projects-identity-is-committed-in-the-repo-and-its-locality-is-a-per-project-binding) the registry is an **index**: a project's identity lives in its own committed `<repo>/.neat/project.json` ([`project-identity.md`](./project-identity.md)), and the registry records where this machine has seen each one. Losing the file costs nothing that can't be rebuilt: `neat list --rebuild` (and the daemon on boot) re-reads `.neat/project.json` at every known path.

On main, there is no `--rebuild` flag. Every `neat list` / `neat ps` rebuilds the index (packages/core/src/registry-index.ts:218, packages/core/src/cli.ts:1468); the daemon does not rebuild it on boot.

## Shape

```ts
{
  version: 2,
  projects: Array<{
    projectId: string,             // prj_<ULID>, from <path>/.neat/project.json — the key
    name: string,                  // display; may repeat across rows
    path: string,                  // resolved absolute
    binding: 'local' | 'hosted',   // from <path>/.neat/binding.json, 'local' when absent
    org?: string,                  // when hosted
    daemon?: { pid: number, port: number, startedAt: ISO8601 } | null,
    registeredAt: ISO8601,
    lastSeenAt?: ISO8601,
    languages: string[],
    status: 'active' | 'paused' | 'broken',
  }>
}
```

`version: z.literal(2)`. One row per `projectId` per path; two checkouts of the same repo on one machine are two rows with the same `projectId` and different paths, and `neat list` shows both.

On main, `projectId` is optional and a legacy row carries `legacy: true` (packages/types/src/registry.ts:52).

## Migrating from `~/.neat/projects.json`

The pre-273 file (`version: 1`, keyed by unique `name`) is read once, on the first registry read that finds no `registry.json`. Each row whose path still holds a `.neat/project.json` is imported under that file's `projectId`. A row whose path has none is imported as a **legacy** row (`projectId` absent, `legacy: true`): it still resolves by name, with a notice, until `neat init` gives it an identity (project-identity.md §3 level 4). `projects.json` is left untouched on disk and never written again, so a rollback (`NEAT_LEGACY_ROUTING=1`) still finds it.

On main, `projects.json` is re-read on every index rebuild as a source of known paths (packages/core/src/registry-index.ts:163), and it is still written by `neat init`, `setStatus`, `touchLastSeen`, `pruneRegistry` and `removeProject` (packages/core/src/cli.ts:750, packages/core/src/registry.ts:860).

## Atomicity

Writes go through `writeAtomically(path, contents)`: tmp + fsync + rename. No torn writes if daemon and `init` race.

## Lock file

Writes acquire exclusive flock on `~/.neat/projects.json.lock`. 5s timeout; failure is loud.

On main, the lock is a lock file created exclusively with `fs.open(lockPath, 'wx')` and unlinked on release, not flock (packages/core/src/registry.ts:536). The index write holds the same lock (packages/core/src/registry-index.ts:192).

## Status semantics

| Status | Meaning |
|--------|---------|
| `active` | daemon watching; OTel ingest accepting spans |
| `paused` | set by an operator with `neat pause <name>`, never as a side effect of another project's run (ADR-231). The legacy registry daemon routes no spans to it; a per-project daemon (ADR-096) does not read it |
| `broken` | last operation failed (e.g. path missing) |

On main, against a project with a per-project daemon, `neat pause` stops that daemon instead of writing the status (packages/core/src/cli.ts:1487).

## Removal

`neat uninstall <name>` removes the entry. **Does not** delete `neat-out/`, `policy.json`, or user files. Reverses SDK-install patch via `neat-rollback.patch` if user opts in.

On main, `neat uninstall` also stops the project's daemon and clears its discovery file (packages/core/src/cli.ts:1553).

## Pruning dead-path entries

Ephemeral tmp-dir projects leave entries whose `path` no longer exists on disk. The registry keeps itself clean rather than carrying those entries forever.

Pruning is removal of user-facing state, so it is conservative on two axes:

- **Definite ENOENT only.** An entry is a prune candidate only when stat on its `path` returns `ENOENT`: the directory is genuinely gone. A transient stat failure (`EACCES`, `EBUSY`, an unmounted drive) leaves the entry untouched. An `active` project whose path still exists is never a candidate.
- **Staleness gate on auto-prune.** The daemon prunes on boot and on `SIGHUP` reload. There it drops a gone-path entry only once its `lastSeenAt` (falling back to `registeredAt`) is older than `NEAT_REGISTRY_PRUNE_TTL_MS` (default 7 days). A recently-active project whose path is briefly unavailable survives; the TTL is the safety margin before removal. Below the TTL, a gone-path entry is still marked `broken` as before.

`neat prune` is an explicit one-shot cleanup. As deliberate user intent it drops every gone-path entry immediately, regardless of TTL, and prints what it removed (`--json` emits the removed list). Entries whose paths still exist are kept.

Both paths go through the same lock + atomic tmp+rename write as every other mutation: pruning is never a raw rewrite, so the atomicity invariant holds. Authority lives in `pruneRegistry()` in `registry.ts`.

## Path normalization

Stored as resolved absolute path. Two `init` calls from different relative paths to the same dir don't create two entries.

## Orphans and duplicates

`neat list` reconciles the registry with the filesystem and running processes. A `neat-out/` directory with no `.neat/project.json` beside it is an **orphan** and is flagged, never treated as an active project. A name that several rows share is shown with each `projectId` and path; it is no longer an error, because the name is not the key.

What `neat list` reports (#1513):

- **Rows by binding**: one table for local projects (with the daemon's state, ports and pid from discovery when one is recorded for the path) and one for hosted (with the org).
- **Orphans**: a known path holding `neat-out/` with no `.neat/project.json`.
- **Stale rows**: a path that's gone (the row keeps its `projectId`, marked `broken`), or a recorded daemon whose pid is dead.
- **Shared names**: each name several rows share, with every `projectId` and path.
- **MCP servers with no client**: `@neat.is/mcp` processes reparented to init (ppid 1) because the client that started them exited. Listing never stops them; `neat list --reap` sends each one SIGTERM and says which it stopped.
- `--json` prints the same inventory as one object.

**Known paths, and the transition.** The index is refreshed on every read from three sources: its own rows, the daemon discovery directory, and `projects.json`, which is read only and never written. Until registration itself moves to the index in the resolution rewrite (WO-0.2), `neat init` still registers into `projects.json`, so the index picks a new project up from there on the next read.

## Multi-machine sync deferred

Per-machine for MVP.

## Authority

`packages/core/src/registry.ts` owns the legacy file, the lock and daemon discovery. `packages/core/src/registry-index.ts` owns `registry.json` v2: the migration, the rebuild and the `neat list` inventory, reading each project's files through `project-identity.ts` (never re-implementing that read). CLI commands and the daemon call into them. Daemon reads on boot and on `SIGHUP`.

## Enforcement

`it.todo` for v0.2.5 #119. Regression test: registry path is `~/.neat/registry.json`, `projects.json` is only ever read (for migration), and no other module reads/writes either.

On main, `packages/core/test/registry-index.test.ts` covers the read-only migration, the rebuild and the `neat list` inventory.

Full rationale: [ADR-048](../decisions.md#adr-048--machine-level-project-registry-contract).
