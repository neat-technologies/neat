# @neat.is/otel-node

Attaches NEAT's OpenTelemetry instrumentation to a Node app at process start, with no edit to the app's source (ADR-232).

It starts the OTel Node SDK with the standard auto-instrumentations and adds NEAT's call-site span processor, so each span carries `code.file.path`, `code.line.number` and `code.function.name`. NEAT uses those to fuse an `OBSERVED` span onto the exact symbol the static graph declares.

`neat init --apply` and the bare `npx neat.is` run add this package and write the preload into `.env.neat`. To attach it by hand:

```bash
# CommonJS app
NODE_OPTIONS="--require @neat.is/otel-node/register" node app.js

# ESM app — also installs the import-in-the-middle loader hook
NODE_OPTIONS="--import @neat.is/otel-node/register" node app.mjs
```

`NODE_OPTIONS` is read once at process start, so set it in the shell, the process manager, or the platform's environment before launching the app. Forked workers inherit it.

Exporter settings follow the standard `OTEL_*` variables. When no endpoint is set, the preload walks up from the working directory to the project's `neat-out/daemon.json` and sends spans to that daemon's OTLP port, scoped to its project, so each local project's app reaches its own daemon. Without a record it falls back to `http://localhost:4318/projects/$NEAT_PROJECT/v1/traces`. `NEAT_OTEL_TOKEN` becomes an `Authorization: Bearer` header, and the protocol defaults to `http/json`. An explicit `OTEL_EXPORTER_OTLP_*` setting always wins.

It also instruments [postgres.js](https://github.com/porsager/postgres) (the `postgres` package), which has no upstream OpenTelemetry instrumentation: one CLIENT span per executed query, with the statement, the database and the call site that built the query.

Libraries the auto-instrumentations bundle doesn't cover (Prisma, Nest 11) are named in `NEAT_OTEL_INSTRUMENTATIONS` as `<package>#<export>` pairs; the installer adds each package to the app and the preload loads them from the app's own `node_modules`.

If the OTel packages are missing or the SDK fails to start, the app keeps running and logs one `[neat]` warning; instrumentation never crashes the host process. That holds once Node has found this package. If `@neat.is/otel-node` itself isn't installed, Node stops before any code runs, because it can't resolve the `--import`/`--require` target. Only set `NODE_OPTIONS` where the package is in the app's production dependencies.

To turn tracing off without removing the preload from `NODE_OPTIONS`, set either of these. The preload logs one line and starts nothing: no SDK, no exporter, no module hooks.

```bash
NEAT_OTEL_DISABLED=1
# or the standard OpenTelemetry switch
OTEL_SDK_DISABLED=true
```

## Package managers and task runners start nothing

When the preload comes through an inherited `NODE_OPTIONS`, npm, pnpm, yarn, Nx, turbo, lerna, nodemon's watcher, tsc, eslint, prettier, jest, vitest and Playwright load it too. The preload doesn't start the SDK in those, so they don't report as your app. It recognises them by their entry script, from the list in `src/tooling-processes.json`. `NODE_OPTIONS` is left as it is, so the app they launch still starts. A runner that runs your app in its own process (ts-node, tsx, and the processes Nx runs executors and `@nx/js:node` apps in) is never on the list.

```bash
NEAT_OTEL_FORCE=1   # start the SDK in a listed process anyway
NEAT_OTEL_DEBUG=1   # print one line naming the entry that was skipped
```

## Two copies in one process

If a process loads `@neat.is/otel-node` twice from different install paths (your app's own copy on its start command, and another from `NODE_OPTIONS` or an attach layer), only one SDK starts and only one ESM loader hook is registered, so the app boots and each span is exported once. The first copy starts the SDK; the first `--import` copy registers the loader hook. Node loads every `--require` before any `--import`, and `NODE_OPTIONS` preloads before the command line's, so that decides which copy is first. With `NEAT_OTEL_DEBUG=1` the copy that stepped aside prints one line with the version and path of the copy that won. A copy without this check (0.13.12 and earlier) doesn't take part: loaded with `--import` after another copy, it still registers a second hook and an ESM app fails at boot, so upgrade it or load only one.

## Query strings are stripped by default

The preload removes the query string (and any fragment) from `url.full`, `http.url` and `http.target`, and drops `url.query`, on every span before it is exported. That covers outbound `http`/`https`, `fetch` and undici calls, and inbound server spans. A PostgREST call such as Supabase's `GET /rest/v1/users?email=eq.someone@example.com` is exported as `/rest/v1/users`, so filter values, search terms and signed-URL tokens never leave the process.

It is on by default because NEAT doesn't need the query. Route fusion reads `http.route`, or the request path with the query dropped, and peer resolution reads only the host. The incident credential scrub catches credential-shaped parameters but not personal data like an email address in a filter. The strip runs when each span starts, so it applies to every exporter on the provider, Sentry's included when it shares the provider (below). To keep query strings, for example while debugging against a local daemon, set:

```bash
NEAT_OTEL_STRIP_QUERY=0
```

On server spans it also drops who sent the request: the end user's address (`http.client_ip`, `client.address`, `net.peer.ip`, `network.peer.address`, `net.sock.peer.addr`, `peer.ipv4`, `peer.ipv6`), their port, and their user agent (`http.user_agent`, `user_agent.original`). When that user agent was a health check's or an uptime monitor's, the span keeps one boolean, `neat.check: true`, so NEAT doesn't take it for a person. An IP address is personal data and NEAT's ingest reads none of these. Client spans keep their peer address, which is the service being called. To keep them, set `NEAT_OTEL_STRIP_CLIENT=0`.

## Paths and Redis arguments are reduced by default

A path can carry a secret as surely as a query can. Two cases are rewritten by default, because NEAT's ingest reads neither concrete path:

- **Server spans with a templated route.** Once the router has set `http.route`, the preload puts that template in place of the concrete path in `http.target`, `url.path`, `http.url` and `url.full`. A capability link such as `/v1/claims/<token>` is exported as `/v1/claims/:token`.
- **Client spans to push services.** A request to `fcm.googleapis.com`, `*.push.apple.com`, `*.push.services.mozilla.com` or `*.notify.windows.com` keeps its host and loses its path, which is a per-device capability URL.

To keep concrete paths, set `NEAT_OTEL_STRIP_PATH=0`.

A server span whose router sets no `http.route` keeps its path: the preload can't template what the router didn't. Express 5 is in this group today, because the bundled Express instrumentation doesn't cover it. Paths on other client spans are kept too, such as a geocoding call with coordinates in the path. Use your own redaction (below) for both.

On Redis spans (`db.system` or `db.system.name` is `redis`) the preload keeps the command name in `db.statement` and `db.query.text` and drops the arguments. The Redis instrumentations keep every argument of `EVAL`, `EVALSHA`, `GET`, `DEL` and others, so a queue job's payload would otherwise be exported whole. NEAT reads the database system and the peer from a Redis span, never the arguments. To keep them, set `NEAT_OTEL_STRIP_REDIS=0`.

Every other database statement (`db.statement`, `db.query.text`) has its literals masked: strings, numbers, hex and blob literals, and `IN (...)` / `VALUES (...)` lists of them read `?`, and comments are dropped. Table and column names, quoted identifiers and placeholders such as `$1` and `?` stay, so NEAT still reads the tables and columns. A statement that can't be read safely (an unterminated quote) is cut to its verb and tables. The quoting rules follow `db.system` (MySQL, Postgres, SQL Server, SQLite, BigQuery, ClickHouse, Snowflake, Oracle); any other database, or a span with no `db.system`, is read conservatively, so a double-quoted identifier there reads `?` too. MongoDB command documents keep their keys and lose their values, and memcached spans keep their command but lose the cache key (`db.memcached.key`). To keep statements as the instrumentation wrote them, set `NEAT_OTEL_STRIP_STATEMENTS=0`.

Exception messages recorded on a failed span are exported as they are, so don't put personal data in error messages.

## Adding your own redaction

The built-in strips don't know an app's own secrets, such as a token in a path the router didn't template or a file name in a storage URL. There are two ways to add rules for those. Both run ahead of the exporter.

**Without touching the app's code,** name a module in `NEAT_OTEL_REDACT_MODULE`: a path from the working directory, or a package the app can resolve. It exports a function that is handed each span when it starts and again when it ends, so it must be safe to run twice:

```js
// redact-rules.cjs, with NEAT_OTEL_REDACT_MODULE=./redact-rules.cjs
module.exports = function redact(span) {
  const a = span.attributes
  for (const key of ['http.target', 'url.path', 'http.url', 'url.full']) {
    if (typeof a[key] === 'string') a[key] = a[key].replace(/\/storage\/v1\/object\/.*$/, '/storage/v1/:object')
  }
}
```

It can also export a span processor (an object with `onEnd`, and optionally `onStart`). The module is loaded with `require`, so write it as CommonJS unless your Node version can `require` an ES module. If it can't be loaded, the preload prints a warning that says its redaction is not applied and the app starts without it, so check the first lines of the log after you set it. A rule that throws is ignored for that span.

**In code,** add a span processor with `addSpanProcessorFirst`. Every processor added this way, or with `addSpanProcessor`, runs after NEAT's own privacy strip and before the exporter, so it sees each span before it is serialised, including anything set after the span started, such as recorded exceptions. `addSpanProcessorFirst` puts yours ahead of the others added in code.

```js
import { addSpanProcessorFirst } from '@neat.is/otel-node'

const scrub = (span) => {
  /* change or delete span.attributes and span.events here */
}
if (!addSpanProcessorFirst({ onStart: scrub, onEnd: scrub, forceFlush: async () => {}, shutdown: async () => {} })) {
  // Tracing isn't running. Fail closed if that matters.
}
```

## Loading through your own preload file

`NODE_OPTIONS` can load an app's own file instead of `@neat.is/otel-node/register`, as long as that file imports the register entry first. This is the supported way to add a guard, your own redaction or a kill switch of your own:

```js
// otel-preload.mjs, loaded with NODE_OPTIONS="--import ./otel-preload.mjs"
try {
  await import('@neat.is/otel-node/register')
} catch (err) {
  console.warn('[app] NEAT preload not loaded: ' + (err?.message ?? err))
}
// then attach redaction with addSpanProcessorFirst
```

`neat init` never overwrites an existing `.env.neat`, so a `NODE_OPTIONS` line pointing at your own file stays as you wrote it.

## Traces only, and a line when an export fails

NEAT reads traces, so the preload sets `OTEL_LOGS_EXPORTER=none` and `OTEL_METRICS_EXPORTER=none` unless the app has set them. An app with its own logs or metrics pipeline sets them itself.

If an export fails (a rejected ingest token, an unreachable endpoint), the preload prints one `[neat]` warning with the error, then stays quiet. It never prints the token. Set `OTEL_LOG_LEVEL=error` to see every failure from the SDK's own logger instead.

## Sampling

The preload doesn't set a sampler, so the SDK reads the standard variables. By default every trace is kept. To keep a fraction of new traces while honouring an incoming caller's decision:

```bash
OTEL_TRACES_SAMPLER=parentbased_traceidratio
OTEL_TRACES_SAMPLER_ARG=0.1
```

`always_on`, `always_off`, `traceidratio` and the other `parentbased_*` values work too. A sampled-out trace sends NEAT nothing, so a low ratio means OBSERVED edges take longer to appear for rare paths.

## Running alongside Sentry (`@sentry/node` v10)

Sentry v10 is built on OpenTelemetry and tries to register its own tracer provider. The preload registers first, so Sentry's registration fails quietly (its log reads "Could not register SentryTracerProvider because another OpenTelemetry tracer provider is already registered"). We tested a Fastify app with `tracesSampleRate: 1`, NEAT's preload, and local stand-ins for both Sentry and NEAT.

| Setup | NEAT gets spans | Sentry gets errors | Sentry gets performance traces |
| --- | --- | --- | --- |
| Sentry defaults | yes, but HTTP spans arrive twice (Sentry's own instrumentation adds a second copy) | yes | **no** |
| `skipOpenTelemetrySetup: true` only | yes, duplicated as above | yes | **no** |
| `skipOpenTelemetrySetup: true` + Sentry's span processor via `addSpanProcessor` + Sentry's `http`/`fetch` spans off | yes, one span per call | yes | yes, one transaction per request |

So by default, errors keep flowing but Sentry performance tracing stops. The recommended setup has NEAT own OpenTelemetry and hands Sentry the same spans:

```js
// instrument.mjs, loaded after the NEAT preload:
// NODE_OPTIONS="--import @neat.is/otel-node/register --import ./instrument.mjs"
import * as Sentry from '@sentry/node'
import { SentrySpanProcessor } from '@sentry/opentelemetry'
import { addSpanProcessor } from '@neat.is/otel-node'

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  skipOpenTelemetrySetup: true,
  // NEAT's OpenTelemetry instrumentation already records these calls.
  integrations: [Sentry.httpIntegration({ spans: false }), Sentry.nativeNodeFetchIntegration({ spans: false })],
})
addSpanProcessor(new SentrySpanProcessor()) // false if the NEAT preload isn't active
```

`@sentry/opentelemetry` ships with `@sentry/node`, but add it to the app's own dependencies so the import resolves. `addSpanProcessor` adds a processor to the pipeline the preload started, after NEAT's own processors and before the exporter. Without it you would need SDK internals that change between OpenTelemetry versions.

In this setup **one sampler decides for both**. Sentry's `tracesSampleRate` is ignored, as Sentry warns at startup in debug mode, because its sampler can't replace the one inside an already-started SDK. Set the rate with `OTEL_TRACES_SAMPLER=parentbased_traceidratio` and `OTEL_TRACES_SAMPLER_ARG`. We confirmed that a ratio of 0 sends neither NEAT nor Sentry any traces, while errors still reach Sentry. Sentry also logs, in debug mode, that its context manager and propagator aren't installed. In our test its `sentry-trace` and `baggage` headers still went out on outbound calls, and errors and transactions arrived.

## Dependency weight

On its own, `@neat.is/otel-node` adds 167 packages to a fresh lockfile. 88 of them come from `@opentelemetry/auto-instrumentations-node`: 39 library instrumentations, 5 cloud resource detectors (the GCP one alone brings `gcp-metadata`, `gaxios` and about a dozen more), and type packages. The OTel SDK and exporters account for the other 79. Next to `@sentry/node` v10 and Fastify, it takes the lockfile from 69 to 234 entries, partly because Sentry v10 uses OpenTelemetry SDK 2.x and this package uses 1.x, so the two don't share copies.

NEAT's ingest reads semantic attributes, not instrumentation names. It needs the instrumentations for the libraries an app actually uses: HTTP clients and servers, frameworks, datastores, messaging, RPC. It ignores `dns`/`net` connection spans (they're INTERNAL and gated out), and nothing reads `fs`, `cucumber`, `lru-memoizer`, `generic-pool`, the log-correlation instrumentations or the cloud resource detectors. Trimming is feasible:

- A fixed list of the roughly 30 instrumentations that feed edges would bring the 167 down to 136.
- Choosing instrumentations per app (the installer already knows the app's libraries, as it does for `NEAT_OTEL_INSTRUMENTATIONS`) would bring a Fastify app down to about 89.
- Moving to OpenTelemetry SDK 2.x would let the copies dedupe with Sentry v10's.

None of this has shipped yet. It changes which libraries are traced, so it needs its own change and tests.
