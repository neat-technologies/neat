# Installer scope

`neat init --apply` installs OTel deterministically for the following runtimes and frameworks, by attachment (the default, [`sdk-install.md`](contracts/sdk-install.md)):

**Node.js**: Express, Fastify, Koa, Nest, raw HTTP: the preload goes on the app's start command.  
**Next.js 15 and later**: App and Pages Router, flat and `src/` layouts. NEAT writes a new `instrumentation.ts` (or `.js`) and adds `@neat.is/otel-node` to `serverExternalPackages` in `next.config` (ADR-335, Framework hooks). Next's server spans carry the route; a span's exact source file isn't known yet in a production build, because the app's code is bundled (#2632). Middleware and edge routes aren't traced. Vercel deployments aren't verified yet.  
**Next.js 13.4 to 14**: listed as unplaced, with the two `experimental` settings to add.  
**Python**: Flask, FastAPI, Django

**Remix, SvelteKit, Nuxt, Astro** own their server process, so by default they are listed as unplaced and nothing is written. `neat init --apply --source-edit` still generates their instrumentation files. Framework hooks for them follow Next.js (#2390).

## Manual setup for out-of-scope runtimes

For runtimes NEAT can't instrument deterministically, configure your OTel exporter to point at the NEAT receiver and it will pick up spans automatically.

### Bun

Install `@opentelemetry/sdk-bun` (or the standard Node SDK with `--bun` flag) and configure:

```env
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318/projects/<your-project>/v1/traces
OTEL_SERVICE_NAME=<your-service>
```

### Deno

Use `@opentelemetry/sdk-node` via npm compatibility or `npm:@opentelemetry/sdk-node`. Set:

```env
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318/projects/<your-project>/v1/traces
OTEL_SERVICE_NAME=<your-service>
```

### Cloudflare Workers

Use the Cloudflare OTel binding or `@microlabs/otel-cf-workers`. Export to:

```
http://localhost:4318/projects/<your-project>/v1/traces
```

Workers can't reach localhost in production, use NEAT's hosted receiver URL there.

### AWS Lambda (ADOT)

Use the AWS Distro for OpenTelemetry (ADOT) Lambda layer. Configure `OTEL_EXPORTER_OTLP_ENDPOINT` to point at NEAT's receiver.

### Vercel Edge Functions / React Native / Electron

Bring your own OTel SDK and export spans to NEAT's receiver as above.

## Promoting a runtime to in-scope

A runtime moves to in-scope when: (a) 10+ users requesting it or top-20 npm framework rank; (b) a stable OTel pattern across two minor versions; (c) a fixture + contract assertions + CI smoke land alongside. Open an issue to start the conversation.
