---
name: connector-config
description: How a built connector turns on. Since ADR-273 connectors are project-scoped. <repo>/.neat/connectors.json (gitignored, atomic, 0600) holds the project's entries as credential references only (a "$VAR" env reference or a keychain reference), resolved to a value only when the daemon builds the connector, so no secret sits at rest in the file. The machine-level ~/.neat/connectors.json is read only to migrate, through neat connector assign; an entry there applies to no project. A data-driven provider dispatch table (connectors/registry.ts) maps a provider name to its factory, validator and required-field schema. neat connector add/list/remove/test/assign is a top-level command family, not a query verb; every verb is project-scoped, and add validates the credential against the provider before writing (--skip-validate to skip). At slot bootstrap the daemon reads the project's file, resolves the references, and starts a poll loop per entry.
governs:
  - "packages/core/src/connectors-config.ts"
  - "packages/core/src/connectors/registry.ts"
  - "packages/core/src/connector-cli.ts"
  - "packages/core/src/daemon-project-plane.ts"
  - "packages/core/src/cli.ts"
  - "packages/core/src/daemon.ts"
adr: [ADR-130, ADR-124, ADR-048, ADR-131, ADR-073, ADR-165, ADR-166, ADR-175, ADR-185, ADR-230, ADR-273]
enforcement: [review]
---

# Connector configuration contract

Sibling to [`project-registry.md`](./project-registry.md) and [`connectors.md`](./connectors.md). `connectors.md` specifies the provider interface (`ObservedConnector`, `poll()`, the shared pull/map/fuse pipeline) and `project-registry.md` specifies how a project gets registered. This contract is the third piece: how a built connector gets turned on for a project, with real credentials, by a user at a terminal.

Everything downstream of a credential exists. `startConnectorPollLoop` (`connectors/index.ts`) drives `poll()` on a cadence, one loop per registration. The shared junction layer (`connectors.md`, ADR-131) gives every outbound call its timeout, retry and rate-limit discipline. Each provider's `poll()` and signal mapping is built and tested. This contract governs the one path that reaches all of it: the project's `connectors.json`, read by the daemon, resolved through the dispatch table into registrations, handed to the poll loop that mints the edges.

## 0. Connectors are project-scoped (ADR-273)

A connector belongs to one project. Its entry lives in that project's `<repo>/.neat/connectors.json` (`projectConnectorsPath`), which the `.neat/.gitignore` that `neat init` writes keeps out of commits ([`project-identity.md`](./project-identity.md) §2). Gitignored is **provisional**: whether connector references are committed or kept per machine is open for Deniz (ADR-273, open points); project scope itself is settled. The file's shape is §1's, without the `project` field: the file's location is the project. Credentials are references only, never raw secrets: an env reference (`"$RAILWAY_TOKEN"`, §2) or a keychain reference (`"keychain:neat/<provider>/<projectId>"`). The plaintext opt-in of §2 is not available in the per-project file, because it sits in a repo checkout: a write with a plaintext credential is refused (`PlaintextCredentialError`). A hosted-bound project's connectors come from the control plane (INFRA-ADR-011), not from this file.

**Migration.** The machine-level `~/.neat/connectors.json` below is read once. An entry whose `project` names a registered project moves to that project's file. An entry with **no** `project` used to bind to whichever daemon was bootstrapping, so it applied to every project (#4). It now applies to **none**: `neat connector list` reports it as unassigned, with the command to assign it. An entry whose `project` names a project this machine has **not** registered is treated the same way, unassigned, and the listing shows the tag it carries so the user can tell what it was meant for. A daemon never reads the machine-level file after migration.

On main, nothing moves an entry automatically: `neat connector list` shows every machine-level entry as unassigned with its `project` tag (or `none`), and `neat connector assign <id>` copies one into the current project's file, leaving the machine-level file in place (`packages/core/src/connector-cli.ts:534`, `:677`). A daemon never reads the machine-level file. A machine-level entry holding a plaintext credential can't be assigned; it has to be re-added with a reference.

The sections below describe the entry shape, credential references and the dispatch table. Read "`connectors.json`" as the project's file.

### 0.1. Keychain references resolve from the OS store; `--token-stdin` writes them

A keychain reference `keychain:<service>/<account>` resolves, wherever a credential is resolved (daemon bootstrap, `add`'s validation, `test`), to the secret stored under that service and account in the OS store (`keychain.ts`): on macOS the login keychain via `security` (or the keychain file named by `NEAT_KEYCHAIN`), on Linux libsecret via `secret-tool`. A reference with nothing stored under it, or on a platform with no store, is a resolution failure whose reason says the reference is not in the keychain and names `neat connector add <provider> --token-stdin` as the fix. That surfaces as the connector's skip ([`connectors.md`](./connectors.md) §8). The reference string is never passed on as if it were the secret.

`neat connector add <provider> --token-stdin` is how a secret gets there without passing through argv, the project file, or an agent's transcript. It reads the token from a pipe (or a no-echo prompt on a terminal), validates it against the provider (§4), and only once the provider accepts it stores it under service `neat`, account `<provider>/<projectId>`, writing `keychain:neat/<provider>/<projectId>` as the credential. A rejected token is stored nowhere. It takes one secret, so a multi-field credential stays per-field `$VAR` references. It needs the project's id, so a project without `.neat/project.json` runs `neat init` first. The secret never goes on a child process's command line: `security -i` and `secret-tool store` read it from stdin.

## 1. `~/.neat/connectors.json` — machine-level, atomic, `0600` (pre-ADR-273; read only to migrate)

Same file family as the machine registry: per-user, machine-local, never version-controlled. Every write (to this file before ADR-273, and to a project's file now) is atomic (tmp + fsync + rename) under an exclusive lock with a 5-second timeout, matching the project registry. One property the registry never needed: **this file references real secrets**, so every write sets file mode `0600` (owner read/write only) explicitly, not inherited from the umask.

```ts
{
  version: 1,                 // a file with no version reads as 1
  connectors: Array<{
    id: string,               // addressable handle, auto-slugged from provider
                              // (disambiguated when a provider repeats),
                              // used by `remove <id>` / `test <id>` / `assign <id>`
    provider: string,         // pull: 'supabase' | 'railway' | 'firebase' | 'cloudflare' | 'neon' | 'cloud-run' |
                              //   'gcp-lb' | 'render' | 'planetscale' | 'eas'; push: 'vercel' (connectors.md §9)
    project?: string,         // machine-level file only: the project the entry was meant for;
                              // absent in a project's own file
    credential: CredentialRef,          // a reference by default (see §2)
    options?: Record<string, unknown>,  // provider-shaped non-secret config
                                        // (project ref, service-id mappings, poll cadence)
  }>
}
```

`connectors.json` is never read into the graph or the snapshot. `connectors.md` §6 ("credentials never reach the snapshot") and the `.env`-contents rule (`contracts.md` rule 13) both hold. This file is where the config state those clauses assume lives, and even here the default form holds a *pointer*, not the secret.

## 2. Credential-at-rest is an env-var reference by default

A `credential` is, by default, an **env-var reference**: a string whose leading `$` marks it as the name of an environment variable (`"$SUPABASE_KEY"`), resolved to a value only when the daemon builds a connector's registration (§6). The secret never sits at rest in the file; `connectors.json` holds the pointer, the environment holds the value. A `keychain:` reference (§0.1) is the other reference form.

- **Single-field providers** carry one ref: `"credential": "$RAILWAY_TOKEN"`.
- **Multi-field providers** carry an object mapping each credential field to its own ref: `"credential": { "connectionString": "$SUPABASE_DB_URL", "serviceKey": "$SUPABASE_SERVICE_KEY" }`. Resolution walks the object and substitutes each reference.
- **Plaintext is the explicit opt-in fallback, in the machine-level file only.** A string (or field value) that is not a reference is a literal secret, stored as-is. It is guarded by the `0600` mode and is the only form that puts a secret at rest. Env-ref is the default so a user opts *in* to at-rest storage rather than getting it by omission. A project's file refuses it (§0).

**One shape serves both profiles** (`connectors.md` §3). Local: the developer's own environment holds the secret, `connectors.json` holds only the ref. Hosted: the control plane injects the referenced environment variable exactly as it brokers `NEAT_AUTH_TOKEN` (`one-command-cli.md`, ADR-073), so a tenant's `connectors.json` ships identical and the secret never sits at rest in their config. The env-ref indirection is itself the local↔hosted seam (§8).

## 3. `neat connector` is a new top-level command family, not an eleventh query verb

`cli-surface.md` locks the query verb set that mirrors the read-only MCP tool allowlist; growing it requires a successor ADR. `neat connector` is mutation and config, the same category `init` / `sync` / `deploy` occupy outside that locked set. It does not touch the query verb list. The family lives in `connector-cli.ts`.

```
neat connector add <provider> [--<field> <value> ...] [--token-stdin] [--skip-validate]
neat connector list [--json]
neat connector remove <id>
neat connector test <id>
neat connector assign <id>
```

Every verb is project-scoped (§0): it resolves its project the same way every verb does ([`project-identity.md`](./project-identity.md) §3), `--project <name>` by name or id, else the nearest project at or above the cwd. A verb run where there is no project is an error, never a silent machine-level write. A verb run against a hosted-bound project points the user at the control plane (`neat connect <provider>`) rather than touching a local file; `list` reports that the project's connectors are managed there.

`add` takes both **interactive prompts and flags**. Run on a terminal, it prompts for the provider's missing required fields (named by the provider's dispatch-table entry, §5); given flags, it skips the prompts for scripting and CI, and a non-interactive run needs every field as a flag. The credential must be a reference (§0); a plaintext literal is refused before any write. `list` and `remove` manage entries; `list` also shows the unassigned machine-level entries (§0) with the command to move each in, and `--json` keeps credentials redacted. `test` re-runs the validation round-trip (§4) against an entry already written. `assign <id>` is the migration verb (§0).

## 4. `add` validates against the provider by default; `test` re-runs it

`add` runs a cheap round-trip through the connector's own auth path (the dispatch-table validator, §5, through the shared junction, ADR-131) **before** writing the entry, so a wrong credential fails at add time instead of surfacing quietly at the first poll. `--skip-validate` writes without the round-trip, for the offline or env-not-yet-populated case. `test <id>` runs the same round-trip against an existing entry on demand (`validateConnectorEntry`).

**An unset env-ref is a resolution error, not a validation failure.** If a credential references `$SUPABASE_KEY` and that variable is unset at add time (or test time), the command fails with `"$SUPABASE_KEY is unset"` (`EnvRefUnsetError`, outcome `unset-env`). That is a different outcome from `rejected`, which means the credential resolved to a value and the provider turned it down. Conflating the two would tell a user their token is wrong when they only forgot to `export` it. `--skip-validate` also covers the set-it-later case (add now, populate the env before the daemon runs).

## 5. The provider dispatch table is data-driven and the one place a provider registers

`packages/core/src/connectors/registry.ts` maps a `provider` string to its entry in `PROVIDER_DISPATCH`: a **build** function that returns the connector and its `resolveTarget` (wrapping the provider's factory, such as `createSupabaseConnector` or `createEasConnector`), a **validator** (the cheap auth round-trip §4 calls), and the **required-field schema** (`primaryCredentialKey`, `requiredCredentialFields`, `requiredOptionFields`: which credential and option keys `add` prompts for). Push providers register in `PUSH_PROVIDER_DISPATCH` with the same field schema plus a provision lifecycle (`connectors.md` §9). Both the CLI and the daemon dispatch through these tables; neither hand-rolls a per-provider `switch`. This is the same principle `compat.json` holds for driver logic (`CLAUDE.md` § Don't do: "don't hardcode driver-specific logic outside `compat.json`; `compat.ts` reads from data"): provider-specific behavior lives in data the table reads, not in scattered branches.

The table is also the normalization seam for the providers' differing factory shapes (some take a graph and a config object, some pair a connector factory with a separate `resolveTarget` factory). The entry adapts each into the uniform registration the daemon builds in §6. A new provider adds one entry here; CLI and daemon code do not change.

## 6. The daemon reads `connectors.json` at slot bootstrap

The daemon read is the load-bearing middle: the CLI only writes the file, and this is what turns the file into running poll loops. At **slot bootstrap** (`bootstrapProject` in `daemon.ts`, through `startProjectConnectorsPlane` in `daemon-project-plane.ts` and `startConnectorPolling` in `registry.ts`; `neat watch` uses the same `startConnectorPolling`), the daemon reads the project's own `<root>/.neat/connectors.json` (ADR-273). The file is the project's scope, so there is no project filter. For every entry, `buildRegistration`:

1. resolves the provider through the dispatch table (§5),
2. resolves the entry's credential references (§2, §0.1),
3. builds a `ConnectorRegistration` (`connectors/index.ts`: `{ id, connector, credentials, resolveTarget, intervalMs?, refreshCredentials? }`) with the resolved credential, and
4. hands it to `startConnectorPollLoop`.

The resolved secret exists only in memory, inside the `ConnectorContext` that flows to `poll()`. It is never written back to disk and never reaches the snapshot. A project with no connectors file polls nothing. A **hosted-bound** project's connectors come from the control plane (§0, INFRA-ADR-011), so its local file is never read: the bootstrap skips the file read for a hosted binding and the hosted path brokers its connectors instead. An entry that can't be built (unknown provider, unset env-ref, missing field, unreadable file) is skipped with a logged reason and recorded in the status tracker (`recordConnectorSkip`, `connectors.md` §8), never polled with an empty credential and never fatal to the daemon: the same graceful-skip discipline `project-registry.md` applies to a paused project. A push provider's entry is an expected skip with nothing to poll.

## 7. Least-privilege scoping stays a per-provider concern

This contract specifies where a credential lives and how it reaches a connector, not what shape the value takes. Each provider's own `docs/connectors/<provider>.md` (where one exists) specifies its credential shape (a bearer token, a connection string, an OAuth-scoped token) and its least-privilege grant (`connectors.md` §3, mandatory for the hosted profile). `connectors.json`'s `credential` field references whatever that provider calls for.

### 7.1. The `eas` config block (ADR-185)

The EAS build-failure connector (`connectors.md` §10) is the first incident-emitting provider, and its config follows the same env-ref-by-default rule:

- **`credential`**: a single env-ref to a **robot-user** `EXPO_TOKEN` (`"$EXPO_TOKEN"`), mapped to the `token` field. A robot user, not a personal account token, is the least-privilege grant (`connectors.md` §3) for a server-side connector: it authorizes the read-only `builds` query and nothing tied to a human's session. The token flows into `Authorization: Bearer` and nowhere else; it never reaches the graph or the snapshot (§1, `connectors.md` §6).
- **`options.appId`** (required): the Expo app's `projectId` (a UUID), the id the GraphQL `app.byId(appId:)` query keys on. It is not a secret (it names the app, like a GCP project id), so it rides in `options`, not `credential`.
- **`options.serviceName`**: the NEAT manifest service the app's repo maps to, so a build incident fuses onto that service's extracted nodes rather than a connector-minted twin (`connectors.md` §10, the fused-node lookup). Omitted, the connector anchors incidents to the app id and stays coarse.
- **`options.intervalMs`**: poll cadence, optional; defaults to the shared connector interval. A build failure is a low-frequency event, so a slower cadence than a request-log connector is fine.

`neat connector add eas --project <name>` prompts for the token and app id (the dispatch-table required-field schema, §5), validates by running the connector's real `builds` query at limit 1 (§4) before writing, and stores the entry like every other provider.

### 7.2. Kubernetes is a deployment substrate, not a connector (#1124, ADR-224)

Kubernetes is deliberately **not** in this file's `provider` set and has no `neat connector` entry. It is ubiquitous deployment infrastructure with a *declared* side (the repo's manifests) and an *observed* side (live cluster state), whose divergence is the value. It is not a SaaS vendor NEAT pulls from, and listing it beside Supabase and Vercel would be a category error. Its observed cluster-state reader is enabled off a **separate** config surface, `~/.neat/k8s.json`, read by the daemon at slot bootstrap (the machine plane, `daemon-machine-plane.ts`) and run through the reused connector poll and incident plumbing. The reader, its credential shape (a token or a `{ kubeconfig }`), and the enable path are specified in [`docs/connectors/kubernetes.md`](../connectors/kubernetes.md) and ADR-224. The same env-ref-by-default, `0600`, no-secret-at-rest discipline applies to `~/.neat/k8s.json`. Each entry's `namespace` field matters beyond the poller: OTel ingest is scoped to a project's declared namespaces (the `namespace` of every `k8s.json` entry bound to that project), so a span whose resource names a `k8s.namespace.name` outside that set (a neighbour app's span on a collector shared by several apps) is dropped rather than fused into the wrong project's graph (`otel-ingest.md` §Namespace scoping, #1485). The set is read once at daemon start. A project with no `k8s.json` entry is unscoped.

## 8. Hosted-profile brokering reuses the env-ref indirection

The env-ref default (§2) is the hosted seam, not a local-only convenience. NEAT-operated infrastructure brokering a customer's scoped token injects the referenced environment variable exactly as the control plane injects `NEAT_AUTH_TOKEN`, so a tenant's `connectors.json` is byte-identical to a local one and holds no secret at rest. The broker's own credential store (how the control plane obtains and rotates the value it injects) is separate infrastructure with its own contract; this file format needs no hosted-specific shape.

## 9. A credential that mints a short-lived token refreshes itself (ADR-230)

Some provider credentials are durable secrets that mint a *short-lived* token: the GCP connectors (cloud-run, gcp-lb, firebase) read a Google access token that lasts about an hour, not a long-lived key. A `credential` resolved **once** at slot bootstrap (§2) is correct for a static secret like `$SUPABASE_KEY`, but wrong for one of these: a daemon polling past the hour would hold a dead token and every poll would fail until a restart.

So a GCP connector may carry its credential as a **service-account key**, `credential: { serviceAccountKey: "$GCP_SA_KEY" }`, an env-ref like every other credential, so the durable secret still never sits at rest in the file (§2, §6). When it does, `buildRegistration` resolves it not to a fixed value but to a per-tick **token source** (`connectors/gcp-auth.ts`): the source mints a fresh access token from the key via the OAuth2 JWT-bearer flow, caches it, and re-mints only when the cached one nears expiry. This uses the poll loop's `refreshCredentials` option (`connectors/index.ts`, INFRA-ADR-011), the same per-tick renewal the hosted profile uses, rather than a second mechanism. The connector's `poll()` is unchanged: it still receives an already-minted `{ projectId, accessToken }` record and performs no auth handshake of its own (connectors.md §3). `neat connector add` and `test` validate a service-account-key credential by minting one real token: minting *is* the auth probe (§4).

## Authority

`packages/core/src/connectors-config.ts` owns reading and writing `connectors.json` (the project's file and the machine-level one) and resolving credential references. `packages/core/src/connectors/registry.ts` owns the provider dispatch tables (build, validator, schema) and `buildRegistration` / `startConnectorPolling`. `packages/core/src/connector-cli.ts` owns the `neat connector` verb family, which `cli.ts` dispatches to. `daemon.ts` and `daemon-project-plane.ts` own reading the project's config at slot bootstrap and starting its poll loops.

## Enforcement

`enforcement: [review]`. Review is the active pillar. `packages/core/test/connectors-config.test.ts` covers reading, the `0600` write and reference resolution. The `contracts.test.ts` assertions to add before the tag moves to `[lint, review]`: the `0600` permission on every write, the atomic-write and lock behavior matching `project-registry.md`'s test pattern, that references resolve at daemon-read time and never appear resolved on disk, and that the CLI and daemon both dispatch through `registry.ts` rather than a hand-rolled switch. That is the same path `connectors.md` took once its scaffold shipped.

Full rationale: [ADR-130](../decisions.md#adr-130--connector-credentials-live-in-a-machine-level-connectorsjson-enabled-via-neat-connector).
