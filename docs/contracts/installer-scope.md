---
name: installer-scope
description: "The installer's deterministic scope is an explicit, bounded set of frameworks/runtimes. Out-of-scope shapes get an active bring-your-own-OTel escape-hatch message (never a broken hook file). Each in-scope target carries fixture + contract assertions + CI smoke. Framework promotion is demand-and-test gated."
governs:
  - "packages/core/src/installers/javascript.ts"
  - "packages/core/src/installers/python.ts"
  - "packages/core/src/installers/go.ts"
  - "packages/core/src/installers/ruby.ts"
  - "packages/core/src/installers/php.ts"
  - "packages/core/src/orchestrator.ts"
adr: [ADR-082, ADR-085, ADR-155, ADR-186]
enforcement: [lint, review]
---

# Installer scope contract

The receiver works regardless of how spans arrive; the installer's deterministic coverage is bounded explicitly. This contract names the boundary and the behavior on each side of it.

## 1. In-scope set (deterministic install)

Vanilla Node (Express, Fastify, Koa, raw HTTP), NestJS, Next.js (all Router + bundler + layout variants), Remix, SvelteKit, Nuxt, Astro, Python (Flask, FastAPI, Django), Go with a resolvable `main.go` (root or `cmd/*/main.go`), Ruby on Rails (a `Gemfile` + the Rails convention layout), and PHP/Laravel (a `composer.json`). Each in-scope target carries a baseline fixture, contract assertions, and at least one CI smoke. The `/neat extend` tools recognize each framework's instrumentation file as the modification target.

Ruby and PHP join with the instrumentation half of support whose extraction half already landed (ADR-186). Ruby reaches file grain: the generated `config/initializers/neat_otel.rb` (Rails-convention-loaded, no entry-point injection) installs a `caller_locations` call-site span processor stamping `code.file.path` on CLIENT/PRODUCER spans, the Ruby analog of the Go and Python processors. PHP lands route/table/service grain. Its auto-instrumentation is driven by the `opentelemetry` PECL extension NEAT cannot install via composer, so the installer plans that system step and surfaces it as a required user action rather than pretending composer alone instruments PHP; PHP file grain is a deferred follow-up, not shipped flaky.

NestJS uses the vanilla Node installer path (ADR-155): `src/main.ts` is a conventional resolved entry point, and the standard generated bootstrap supplies both Node auto-instrumentation and NEAT's file-grain call-site processor. Promotion adds decorator route extraction and fusion coverage, not a duplicate framework hook.

On main, a Go module is attached by eBPF by default and source-edited only under `--source-edit` (ADR-290, `installers/go-attach.ts`, `installers/go.ts`).

## 2. Out-of-scope set (bring-your-own-OTel)

Bun, Deno, Cloudflare Workers, AWS Lambda layers (ADOT is canonical), Vercel Edge Functions, React Native / Expo, Electron. For each, the README + `docs/installer-scope.md` document a manual OTel setup snippet pointing at NEAT's project-scoped URL and the `OTEL_SERVICE_NAME` to use.

## 3. Out-of-scope detection is active, not silent

On detecting an out-of-scope shape during discovery, the orchestrator emits a message naming the runtime and the manual setup path, then exits cleanly (not exit 1). Detection signals: `wrangler.toml` → Workers; `bun.lockb` → Bun; `deno.json` + `deno.lock` → Deno; `app.json` with an `expo` block → Expo/React Native; `package.json#engines.electron` → Electron.

On main, `installers/javascript.ts` checks, in order: a `react-native` or `expo` dependency, or `app.json` with an `expo` block → Expo/React Native; `wrangler.toml` → Workers; `bun.lockb` → Bun; `deno.json` **or** `deno.lock` → Deno; `package.json#engines.electron` → Electron (`javascript.ts:220-252`). The message (`orchestrator.ts:313-369`) gives the project-scoped OTLP URL (`http://localhost:4318/projects/<project>/v1/traces`), the `OTEL_SERVICE_NAME` to set, and points at `docs/installer-scope.md`.

## 4. An out-of-scope project never receives a broken hook

The installer writes zero files and modifies zero deps under an out-of-scope project. A Workers or Deno project must not get a Node OTel hook written into it. Silent skipping and broken-file writing are both forbidden: the orchestrator names the runtime and points at the manual path.

## 5. Framework promotion is demand-and-test gated

A framework moves from out-of-scope to in-scope only when all three hold: (a) demand: 10+ users requesting or top-20 npm framework rank; (b) stability: the recommended OTel pattern is stable across two minor versions; (c) coverage: a fixture, contract assertions, and a CI smoke land alongside the promotion. Speculative breadth is not added.
