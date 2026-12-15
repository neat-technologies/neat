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

## Query strings are stripped by default

The preload removes the query string (and any fragment) from `url.full`, `http.url` and `http.target`, and drops `url.query`, on every span before it is exported. That covers outbound `http`/`https`, `fetch` and undici calls, and inbound server spans. A PostgREST call such as Supabase's `GET /rest/v1/users?email=eq.someone@example.com` is exported as `/rest/v1/users`, so filter values, search terms and signed-URL tokens never leave the process.

It is on by default because NEAT doesn't need the query. Route fusion reads `http.route`, or the request path with the query dropped, and peer resolution reads only the host. The incident credential scrub catches credential-shaped parameters but not personal data like an email address in a filter. The strip runs when each span starts, so it applies to every exporter on the provider, Sentry's included when it shares the provider (below). To keep query strings, for example while debugging against a local daemon, set:

```bash
NEAT_OTEL_STRIP_QUERY=0
```

On server spans it also drops who sent the request: the end user's address (`http.client_ip`, `client.address`, `net.peer.ip`, `network.peer.address`, `net.sock.peer.addr`) and their user agent (`http.user_agent`, `user_agent.original`). An IP address is personal data and NEAT's ingest reads none of these. Client spans keep their peer address, which is the service being called. To keep them, set `NEAT_OTEL_STRIP_CLIENT=0`.

Neither strip touches the path. A route that puts personal data in the path itself, such as `/users/someone@example.com`, still exports it; on server spans prefer a templated `http.route`. Exception messages recorded on a failed span are exported as they are, so don't put personal data in error messages.

## Adding your own redaction

The built-in strips don't know an app's own secrets, such as a capability token in a route path or a job payload in a Redis command. Add a span processor for those with `addSpanProcessorFirst`, which puts it ahead of the exporter. Order matters: the batch exporter can serialise a span inside its own `onEnd`, so a processor added after it with `addSpanProcessor` would miss anything set after the span started, including recorded exceptions.

```js
import { addSpanProcessorFirst } from '@neat.is/otel-node'

const scrub = (span) => {
  /* change or delete span.attributes and span.events here */
}
if (!addSpanProcessorFirst({ onStart: scrub, onEnd: scrub, forceFlush: async () => {}, shutdown: async () => {} })) {
  // Tracing isn't running, or the processor couldn't go first. Fail closed if that matters.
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

`@sentry/opentelemetry` ships with `@sentry/node`, but add it to the app's own dependencies so the import resolves. `addSpanProcessor` adds a processor to the provider the preload started. Without it you would need SDK internals that change between OpenTelemetry versions.

In this setup **one sampler decides for both**. Sentry's `tracesSampleRate` is ignored, as Sentry warns at startup in debug mode, because its sampler can't replace the one inside an already-started SDK. Set the rate with `OTEL_TRACES_SAMPLER=parentbased_traceidratio` and `OTEL_TRACES_SAMPLER_ARG`. We confirmed that a ratio of 0 sends neither NEAT nor Sentry any traces, while errors still reach Sentry. Sentry also logs, in debug mode, that its context manager and propagator aren't installed. In our test its `sentry-trace` and `baggage` headers still went out on outbound calls, and errors and transactions arrived.

## Dependency weight

On its own, `@neat.is/otel-node` adds 167 packages to a fresh lockfile. 88 of them come from `@opentelemetry/auto-instrumentations-node`: 39 library instrumentations, 5 cloud resource detectors (the GCP one alone brings `gcp-metadata`, `gaxios` and about a dozen more), and type packages. The OTel SDK and exporters account for the other 79. Next to `@sentry/node` v10 and Fastify, it takes the lockfile from 69 to 234 entries, partly because Sentry v10 uses OpenTelemetry SDK 2.x and this package uses 1.x, so the two don't share copies.

NEAT's ingest reads semantic attributes, not instrumentation names. It needs the instrumentations for the libraries an app actually uses: HTTP clients and servers, frameworks, datastores, messaging, RPC. It ignores `dns`/`net` connection spans (they're INTERNAL and gated out), and nothing reads `fs`, `cucumber`, `lru-memoizer`, `generic-pool`, the log-correlation instrumentations or the cloud resource detectors. Trimming is feasible:

- A fixed list of the roughly 30 instrumentations that feed edges would bring the 167 down to 136.
- Choosing instrumentations per app (the installer already knows the app's libraries, as it does for `NEAT_OTEL_INSTRUMENTATIONS`) would bring a Fastify app down to about 89.
- Moving to OpenTelemetry SDK 2.x would let the copies dedupe with Sentry v10's.

None of this has shipped yet. It changes which libraries are traced, so it needs its own change and tests.
