---
name: connector-config
description: How a built connector turns on. Since ADR-273 connectors are project-scoped: <repo>/.neat/connectors.json (gitignored, atomic, 0600) holds the project's entries as credential references only; the machine-level ~/.neat/connectors.json is read once to migrate, and an entry there that names no project applies to no project. Each entry is — provider, optional project, credential, options. A credential is an env-var reference by default ("$SUPABASE_KEY"), resolved to a value only at daemon-read time so no secret sits at rest in the file; plaintext is an explicit opt-in fallback. A data-driven provider dispatch table (connectors/registry.ts) maps provider name to its factory, validator, and required-field schema. neat connector add/list/remove/test/assign is a new top-level command family, not an eleventh query verb; every verb is project-scoped (resolves the project at or above the cwd), add validates the credential against the provider's auth path by default (--skip-validate to skip), and assign migrates a machine-level entry into the current project. The daemon reads connectors.json at slot bootstrap, resolves env-refs, and populates opts.connectors — the already-built startConnectorPollLoop does the rest.
governs:
  - "packages/core/src/connectors-config.ts"
  - "packages/core/src/connectors/registry.ts"
  - "packages/core/src/cli.ts"
  - "packages/core/src/daemon.ts"
adr: [ADR-130, ADR-124, ADR-048, ADR-131, ADR-073, ADR-165, ADR-166, ADR-175, ADR-185, ADR-230, ADR-273]
enforcement: [review]
---

# Connector configuration contract

Sibling to [`project-registry.md`](./project-registry.md) and [`connectors.md`](./connectors.md). Where `connectors.md` specifies the provider interface (`ObservedConnector`, `poll()`, the shared pull/map/fuse pipeline) and `project-registry.md` specifies how a project gets registered, this contract is the third piece: how a built connector actually gets turned on for a registered project, with real credentials, by a user sitting at a terminal.

The connectors plane already has everything downstream of a credential. `startConnectorPollLoop` (`connectors/index.ts`, wired into the daemon slot at `daemon.ts:553`) drives `poll()` on a cadence, one loop per `opts.connectors` entry; the shared junction layer (`connectors.md`, ADR-131) gives every outbound call its timeout/retry/rate-limit discipline; each provider's `poll()` and signal mapping is built and tested. This contract governs the one path that reaches all of it: `connectors.json` → the daemon reads it → a dispatch table resolves the provider → `opts.connectors` is populated → the loop that already exists mints the edges.

On main, the poll loops start from `startProjectConnectorsPlane` (packages/core/src/daemon-project-plane.ts:48), called from `bootstrapProject` (packages/core/src/daemon.ts:565), which reads the file through `startConnectorPolling` (packages/core/src/connectors/registry.ts:968).

## 0. Connectors are project-scoped (ADR-273)

A connector belongs to one project. Its entry lives in that project's `<repo>/.neat/connectors.json`, which `neat init`'s `.neat/.gitignore` keeps out of commits ([`project-identity.md`](./project-identity.md) §2). Gitignored is **provisional**: whether connector references are committed or kept per machine is open for Deniz (ADR-273, open points); project scope itself is settled. The file's shape is §1's, without the `project` field: the file's location is the project. Credentials are references only, never raw secrets: an env reference (`"$RAILWAY_TOKEN"`, §2) or a keychain reference (`"keychain:neat/<provider>/<projectId>"`). The plaintext opt-in of §2 is not available in the per-project file, because it sits in a repo checkout. A hosted-bound project's connectors come from the control plane (INFRA-ADR-011), not from this file.

**Migration.** The machine-level `~/.neat/connectors.json` below is read once. An entry whose `project` names a registered project moves to that project's file. An entry with **no** `project` used to bind to whichever daemon was bootstrapping, so it applied to every project (#4). It now applies to **none**: `neat connector list` reports it as unassigned, with the command to assign it. An entry whose `project` names a project this machine has **not** registered is treated the same way, unassigned, and the listing shows the tag it carries so the user can tell what it was meant for. A daemon never reads the machine-level file after migration.

On main, nothing moves an entry automatically: `neat connector list` shows every machine-level entry as unassigned with its `project` tag, and `neat connector assign <id>` copies one into the current project's file, leaving the machine-level file in place (packages/core/src/connector-cli.ts:534, :677).

The sections below describe the entry shape, credential references and the dispatch table, which are unchanged; read "`connectors.json`" as the project's file.

### 0.1. Keychain references resolve from the OS store; `--token-stdin` writes them

A keychain reference `keychain:<service>/<account>` resolves, wherever a credential is resolved (daemon bootstrap, `add`'s validation, `test`), to the secret stored under that service and account in the OS store: on macOS the login keychain via `security` (or the keychain file named by `NEAT_KEYCHAIN`), on Linux libsecret via `secret-tool`. A reference with nothing stored under it, or on a platform with no store, is a resolution failure with its reason ("… is not in the keychain — store it with `neat connector add <provider> --token-stdin`"). That surfaces as the connector's skip ([`connectors.md`](./connectors.md) §8). The reference string is never passed on as if it were the secret.

`neat connector add <provider> --token-stdin` is how a secret gets there without passing through argv, the project file, or an agent's transcript: it reads the token from a pipe (or a no-echo prompt on a terminal), validates it against the provider (§4), and only once the provider accepts it stores it under service `neat`, account `<provider>/<projectId>`, writing `keychain:neat/<provider>/<projectId>` as the credential. A rejected token is stored nowhere. It takes one secret, so a multi-field credential stays per-field `$VAR` references; it needs the project's id, so a project without `.neat/project.json` runs `neat init` first. The secret never goes on a child process's command line: `security -i` and `secret-tool store` read it from stdin.

## 1. `~/.neat/connectors.json` — machine-level, atomic, `0600` (pre-ADR-273; read only to migrate)

Same file family as `~/.neat/projects.json`: per-user, machine-local, never version-controlled, atomic tmp+fsync+rename writes, flock during writes (5s timeout, matching the project registry). One property `projects.json` never needed: **this file references real secrets**, so every write sets file mode `0600` (owner read/write only) explicitly, not inherited from the umask.

```ts
{
  version: 1,
  connectors: Array<{
    id: string,               // addressable handle, auto-slugged from provider
                              // (disambiguated by project when a provider repeats),
                              // used by `remove <id>` / `test <id>`
    provider: string,         // 'supabase' | 'railway' | 'firebase' | 'cloudflare' | 'neon' | 'cloud-run' | 'gcp-lb' | 'render' | 'planetscale' | 'vercel' | 'eas'
    project?: string,         // matches a projects.json `name` — whose graph the edges
                              // attach to; omitted binds to the project the daemon is
                              // bootstrapping (one daemon per project, ADR-096)
    credential: CredentialRef,          // env-ref by default (see §2)
    options?: Record<string, unknown>,  // provider-shaped non-secret config
                                        // (project ref, service-id mappings, poll cadence)
  }>
}
```

`~/.neat/connectors.json` is never read into the graph or the snapshot: `connectors.md` §6 ("credentials never reach the snapshot") and the `.env`-contents rule (`contracts.md` Rule 13) both hold unchanged. This file is where the config/broker state those clauses already assume actually lives, and even here the default form holds a *pointer*, not the secret itself.

On main, the daemon never reads this file; `vercel` is a push provider in `PUSH_PROVIDER_DISPATCH` (packages/core/src/connectors/registry.ts:596).

## 2. Credential-at-rest is an env-var reference by default

A `credential` is, by default, an **env-var reference**: a string whose leading `$` marks it as the name of an environment variable (`"$SUPABASE_KEY"`), resolved to a value only when the daemon builds a connector's registration (§6). The secret never sits at rest in the file; `connectors.json` holds the pointer, the environment holds the value.

- **Single-field providers** carry one ref: `"credential": "$RAILWAY_TOKEN"`.
- **Multi-field providers** carry an object mapping each credential field to its own ref: `"credential": { "connectionString": "$SUPABASE_DB_URL", "serviceKey": "$SUPABASE_SERVICE_KEY" }`. Resolution walks the object and substitutes each `$`-prefixed value.
- **Plaintext is the explicit opt-in fallback**: a string (or field value) without a leading `$` is a literal secret, stored as-is. It is documented, guarded by the `0600` mode, and the only form that puts a secret at rest. Env-ref is the default precisely so a user opts *in* to at-rest storage rather than getting it by omission.

  On main, a project's file refuses a plaintext credential (packages/core/src/connector-cli.ts:426).

**One shape serves both profiles** (`connectors.md` §3). Local: the developer's own environment holds the secret, `connectors.json` holds only the ref. Hosted: the control plane injects the referenced environment variable exactly as it already brokers `NEAT_AUTH_TOKEN` (`one-command-cli.md`, ADR-073), so a tenant's `connectors.json` ships identical and the secret never sits at rest in their config. The env-ref indirection is itself the local↔hosted seam; §8 replaces the earlier hosted-brokering boundary with it.

## 3. `neat connector` is a new top-level command family, not an eleventh query verb

`cli-surface.md` locks a ten-verb query set mirroring the read-only MCP tool allowlist: "an eleventh verb requires a successor ADR." `neat connector` is mutation/config, the same category `init`/`sync`/`deploy` already occupy outside that locked set. It does not touch the ten-verb list.

```
neat connector add <provider> [--<field> <value> ...] [--skip-validate]
neat connector list
neat connector remove <id>
neat connector test <id>
neat connector assign <id>
```

Every verb is project-scoped (§0): it resolves its project the same way every verb does ([`project-identity.md`](./project-identity.md) §3): `--project <name>` by name or id, else the nearest project at or above the cwd. A verb run where there is no project is an error, never a silent machine-level write; a verb run against a hosted-bound project directs the user to the control plane rather than touching a local file.

`add` takes both **interactive prompts and flags**: run bare, it prompts for the provider's required fields (named by the provider's dispatch-table entry, §5); given flags, it skips the prompts for scripting and CI. The credential must be a reference (§0): an env-ref or a `keychain:…` ref; a plaintext literal is refused before any write. `list` and `remove` manage entries; `list` also surfaces the unassigned machine-level entries (§0) with the command to move each in. `test` re-runs the validation round-trip (§4) against an already-written entry. `assign <id>` is the migration verb: it copies a machine-level entry into the current project's file, leaving the machine-level file in place.

## 4. `add` validates against the provider by default; `test` re-runs it

`add` runs a cheap round-trip through the connector's own auth path, via the dispatch-table validator (§5), through the shared junction (ADR-131), **before** writing the entry, so a wrong credential fails fast and honestly at add-time instead of surfacing quietly at the first poll. `--skip-validate` writes without the round-trip, for the offline or env-not-yet-populated case. `test <id>` runs the identical round-trip against an existing entry on demand.

**An unset env-ref is a resolution error, not a validation failure.** If a credential references `$SUPABASE_KEY` and that variable is unset in the environment at add-time (or test-time), the command fails with `"$SUPABASE_KEY is unset"`: a distinct exit path from a validation failure, which means the credential resolved to a value and the provider rejected it. Conflating the two would tell a user their token is wrong when they only forgot to `export` it. `--skip-validate` also covers the deliberately-set-later case (add now, populate the env before the daemon runs).

## 5. The provider dispatch table is data-driven and the one place a provider registers

`packages/core/src/connectors/registry.ts` maps a `provider` string to its dispatch-table entry: the connector **factory** (`createSupabaseConnector`, `createRailwayConnector`, `createFirebaseConnector`, `createCloudflareConnector`, and future entries), a **validator** (the cheap auth round-trip §4 calls), and the **required-field schema** (which credential/config keys `add` prompts for). Both the CLI and the daemon dispatch through this one table: neither hand-rolls a per-provider `switch`. This is the same principle `compat.json` holds for driver logic (`CLAUDE.md` § Don't do: "don't hardcode driver-specific logic outside `compat.json`; `compat.ts` reads from data"): provider-specific behavior lives in data the table reads, not in scattered branches.

The table is also the normalization seam for the providers' differing factory shapes (some take a graph and a config object, some pair a connector factory with a separate `resolveTarget` factory): the entry adapts each into the uniform registration the daemon builds in §6. A fifth provider (Vercel's deferred Drains connector, or provider six) adds one entry here; CLI and daemon code do not change.

On main, `PROVIDER_DISPATCH` holds ten pull providers (supabase, railway, firebase, cloudflare, neon, cloud-run, gcp-lb, render, planetscale, eas) and Vercel is in `PUSH_PROVIDER_DISPATCH` (packages/core/src/connectors/registry.ts:223, :596).

## 6. The daemon reads `connectors.json` at slot bootstrap

The daemon-read is the load-bearing middle: the CLI only writes the file; this is what turns the file into running poll loops. At **slot bootstrap** (`bootstrapProject`, where the daemon already starts the poll loops from `opts.connectors`), the daemon reads the project's own `<root>/.neat/connectors.json` (ADR-273); the file is the project's scope, so there is no project filter. For every entry it:

1. resolves the provider through the dispatch table (§5),
2. resolves the entry's env-ref credential against the environment (§2), failing that project's connector slot loudly if a referenced variable is unset: never silently polling with an empty credential,
3. builds a `ConnectorRegistration` (`connectors/index.ts`: `{ connector, credentials, resolveTarget, intervalMs? }`) with the resolved credential, and
4. hands it to `startConnectorPollLoop`, which is already wired and tested.

The resolved secret exists only in memory, inside the `ConnectorContext` that flows to `poll()`: never written back to disk, never into the snapshot. A project with no connectors file polls nothing. A **hosted-bound** project's connectors come from the control plane (§0, INFRA-ADR-011), so its local file is never read: the bootstrap skips the file-connector read for a hosted binding and the hosted path brokers its connectors instead. An entry that can't be built (unknown provider, unset env-ref, missing field) is skipped with a log, not errored: the same graceful-skip discipline `project-registry.md` applies to a paused project.

On main, an unset env-ref skips that entry with a logged reason recorded in the status tracker, the same as any other entry that can't be built, rather than failing the slot (packages/core/src/connectors/registry.ts:760, :968). `ConnectorRegistration` also carries `id` and an optional `refreshCredentials` (packages/core/src/connectors/index.ts:455).

## 7. Least-privilege scoping stays a per-provider concern

This contract specifies where a credential lives and how it reaches a connector: not what shape the value takes. Each provider's own `docs/connectors/<provider>.md` specifies its credential shape (a bearer token, a connection string, an OAuth-scoped token) and its least-privilege grant (`connectors.md` §3, mandatory for the hosted profile); `connectors.json`'s `credential` field references whatever that provider calls for.

### 7.1. The `eas` config block (ADR-185)

The EAS build-failure connector (`connectors.md` §10) is the first incident-emitting provider, and its config follows the same env-ref-by-default rule the rest of this contract states:

- **`credential`**: a single env-ref to a **robot-user** `EXPO_TOKEN` (`"$EXPO_TOKEN"`). A robot user, not a personal account token, is the least-privilege grant (`connectors.md` §3) for a server-side connector: it authorizes the read-only `builds` query and nothing tied to a human's session. The token flows into `Authorization: Bearer` and nowhere else; it never reaches the graph or the snapshot (§1, `connectors.md` §6).
- **`options.appId`**: the Expo app's `projectId` (a UUID), the id the GraphQL `app.byId(appId:)` query keys on. This is not a secret (it names the app, like a GCP project id), so it rides in `options`, not `credential`.
- **`options.serviceName`**: the NEAT manifest service the app's repo maps to, so a build incident fuses onto that service's extracted nodes rather than a connector-minted twin (`connectors.md` §10, the fused-node lookup). Omitted, the connector anchors incidents to the app id honestly and stays coarse.
- **`options.intervalMs`**: poll cadence, optional; defaults to the shared connector interval. A build failure is a low-frequency event, so a slower cadence than a request-log connector is fine.

`neat connector add eas --project <name>` prompts for the token and app id (the dispatch-table required-field schema, §5), validates the token against the Expo GraphQL API (§4) before writing, and stores the entry exactly like every other provider.

### 7.2. Kubernetes is a deployment substrate, not a connector (#1124, ADR-224)

Kubernetes is deliberately **not** in this file's `provider` set and has no `neat connector` entry. It is ubiquitous deployment infrastructure with a *declared* side (the repo's manifests) and an *observed* side (live cluster state), whose divergence is the value: not a SaaS vendor NEAT pulls from. Listing it beside Supabase/Vercel would be a category error. Its observed cluster-state reader is enabled off a **separate** config surface, `~/.neat/k8s.json`, read by the daemon at slot bootstrap and run through the reused connector poll/incident plumbing; the reader, its credential shape (a token or a `{ kubeconfig }`), and the enable path are specified in [`docs/connectors/kubernetes.md`](../connectors/kubernetes.md) and ADR-224. The same env-ref-by-default, `0600`, no-secret-at-rest discipline this contract states applies to `~/.neat/k8s.json`. Each entry's `namespace` field is load-bearing beyond the poller: OTel ingest is scoped to a project's declared namespaces (the `namespace` of every `k8s.json` entry bound to that project), so a span whose resource names a `k8s.namespace.name` outside that set (a neighbour app's span on a collector shared by several apps) is dropped rather than fused into the wrong project's graph (`otel-ingest.md` §Namespace scoping, #1485). A project with no `k8s.json` entry is unscoped.

## 8. Hosted-profile brokering reuses the env-ref indirection

The env-ref default (§2) is the hosted seam, not a local-only convenience. NEAT-operated infrastructure brokering a customer's scoped token injects the referenced environment variable exactly as the control plane already injects `NEAT_AUTH_TOKEN`: so a tenant's `connectors.json` is byte-identical to a local one and holds no secret at rest. The broker's own credential store (how the control plane obtains and rotates the value it injects) is separate infrastructure with its own contract; this file format needs no hosted-specific shape.

## 9. A credential that mints a short-lived token refreshes itself (ADR-230)

Some provider credentials are durable secrets that mint a *short-lived* token: the GCP connectors (cloud-run, gcp-lb, firebase) read a ~1h Google access token, not a long-lived key. A `credential` resolved **once** at slot bootstrap (§2's env-ref resolution) is correct for a static secret like `$SUPABASE_KEY`, but wrong for one of these: a daemon polling past the hour would hold a dead token and every poll would fail until a restart.

So a GCP connector may carry its credential as a **service-account key**: `credential: { serviceAccountKey: "$GCP_SA_KEY" }`, an env-ref like every other credential, so the durable secret still never sits at rest in the file (§2, §6 unchanged). When it does, `buildRegistration` resolves it not to a fixed value but to a per-tick **token source** (`connectors/gcp-auth.ts`): the source mints a fresh access token from the key via the OAuth2 JWT-bearer flow, caches it, and re-mints only when the cached one nears expiry. This reuses the poll loop's existing `refreshCredentials` seam (`connectors/index.ts`, INFRA-ADR-011) (the same per-tick renewal the hosted profile already uses) rather than a second mechanism. The connector's `poll()` is unchanged: it still receives an already-minted `{ projectId, accessToken }` record and performs no auth handshake of its own (connectors.md §3). `neat connector add`/`test` validate a service-account-key credential by minting one real token: minting *is* the auth probe (§4), the refreshable analog of a provider's cheap auth round-trip.

## Authority

`packages/core/src/connectors-config.ts` owns `~/.neat/connectors.json` read/write and env-ref resolution. `packages/core/src/connectors/registry.ts` owns the provider dispatch table (factory, validator, schema). `cli.ts` owns the `neat connector` verb family. `daemon.ts` owns reading the config at slot bootstrap and populating `opts.connectors`.

On main, the `neat connector` verb family is in `packages/core/src/connector-cli.ts`, and the daemon's read runs through `packages/core/src/daemon-project-plane.ts:48`.

## Enforcement

`enforcement: [review]`: this contract lands with ADR-130, ahead of the implementation, so review is the active pillar today. Once the code lands, a `contracts.test.ts` assertion should check: the `0600` permission on every write, the atomic-write/flock behavior matching `project-registry.md`'s test pattern, that env-ref credentials resolve at daemon-read time and never appear resolved on disk, and that the CLI and daemon both dispatch through `registry.ts` rather than a hand-rolled switch. At that point the tag graduates to `[lint, review]`, the same path `connectors.md` took once its scaffold shipped.

On main, `packages/core/test/connectors-config.test.ts` covers reading, the `0600` write and reference resolution.

Full rationale: [ADR-130](../decisions.md#adr-130--connector-credentials-live-in-a-machine-level-connectorsjson-enabled-via-neat-connector).
