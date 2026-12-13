---
name: recon-ui
description: Recon's UI drivers (Recon J4, neat-infra#508). Recon opens the app's pages in a real browser on the client platforms the code shows (`web`, `mobile-web`, `electron`), from Playwright inside a pinned sandbox driver image and never in any NEAT package's dependencies. Two conditions come from it, `ui` (a page that loaded on base breaks on head) and `visual` (a page's screenshot changed past the threshold). `visual` warns unless `.neat/recon.yml` says `checks: { visual: block }`. Screenshots are private artifacts, and a verdict carries names, counts and ratios only.
governs:
  - "packages/types/src/recon-ui.ts"
  - "packages/core/src/sandbox/ui-*.ts"
  - "packages/core/test/sandbox-ui*.test.ts"
adr: [ADR-286, ADR-294]
enforcement: [review]
---

# Recon UI contract

Scoped on neat-infra#508 and ruled by the orchestrator on 2026-12-13 (decisions 1a to 5a). Deniz's ruling on the issue stands above them: a visual difference warns unless the repo opts in with `checks: { visual: block }`.

## 1. Platforms

- **The name set is closed:** `web`, `mobile-web` and `electron`, as `ReconPlatformSchema` (`packages/types/src/recon-ui.ts`). These are the names `recon.yml` `platforms` takes ([`recon-suite.md`](./recon-suite.md) §3).
  - `android`, `ios` and `desktop-native` are reserved. Naming one parses, and the run's `ui` and `visual` conditions are `unknown` with the reason `platform-not-built`, never skipped.
  - Any other name is one the run doesn't know, so the run's plan is `unknown`, as recon-suite.md §3 already rules. It's never skipped.
- **Recon's platforms are client platforms.** They're computed per run and live in the run's plan. They're never stored on a node. `ServiceNode.platform` already means the hosting platform (ADR-133), and nothing here writes it.
- **How they're picked.** `planUiPlatforms(graph, suite)` in core is pure and deterministic. For each ServiceNode it reads the framework label (`detectJsFramework`, [`static-extraction.md`](./static-extraction.md), which now knows `expo`, `react-native` and `electron`, #2070) and the manifest's `dependencies`. Lockfile DependencyNodes are a second source, never the only one: an app with no lockfile still has a manifest.
  - **`electron`** when `electron` is present. Only `electron`: the renderer isn't served as a website.
  - **`mobile-web`** when `expo`, `react-native`, `@capacitor/core` or a package under `@ionic/` is present, plus **`web`** when `react-native-web` is present too.
  - **`web`** otherwise, when the framework label is a web meta-framework (`next`, `remix`, `sveltekit`, `nuxt`, `astro`) or the manifest has `react-dom`, `vue`, `svelte`, `@angular/core` or `vite`.
  - A service with none of these picks nothing.
  - The project's platforms are the union over its services, plus the suite's `platforms`. The suite can add a platform and never removes one (recon-suite.md §5).
  - Each pick records the marker that chose it (`next`, `electron`), for the run's evidence.
- **When nothing is picked** and the suite names no platform, `ui` and `visual` aren't added to the run, the way `n8n-workflows` isn't added without a workflow ([`sandbox-qa.md`](./sandbox-qa.md) §5).

## 2. The driver image, and where Playwright lives

- **Playwright is new, and it lives in one place.** Nothing on main can drive a browser or compare images. Playwright drives all three engines, emulates devices and launches Electron, all from one library. It goes only inside the UI driver image, never in core's runtime dependencies or any NEAT package's `package.json`.
- **The image** is `mcr.microsoft.com/playwright`, pinned by version and digest the way ADR-294 pins `n8nio/n8n`. The `playwright` npm package at the matching version is installed in that image's build, which is the only step with network (sandbox-qa.md §1). Fonts are baked into the image, so a screenshot doesn't depend on the host.
- **Core writes and reads, nothing more.** It writes the driver script and the run's page plan into the build context and reads one JSON result back. The script is a fixed file in core. Nothing from the repo, the suite or a caller becomes code in it, only data in the plan.
- **The container rules hold unchanged** (sandbox-qa.md §1): the driver joins the run's `--internal` network beside the booted app (sandbox-qa.md §7) and the stub (§8). Nothing is mounted or published, and everything is removed afterwards.

## 3. Which pages

- **Web and mobile-web.** The pages are of two kinds:
  - **Routes:** each GET route the run's `routes` check called that answered 2xx with a `text/html` content type, in the same call with the same stand-in values (sandbox-qa.md §5). A route on the destructive-GET deny list is never visited.
  - **Flows:** each accepted flow the run selected, walked step by step in a page context. On a PR that's D4's selection ([`recon-flows.md`](./recon-flows.md) §5). On a merge, publish or deploy it's every accepted flow.
- **Order and cap.** Routes come first, sorted by template, then flows in suite order. At most 25 pages per platform and engine. Pages past the cap aren't visited and are counted in the coverage note (§6).
- **Electron.** The app is launched with Playwright's Electron support, and each window it opens within the load bound is one page. Flows and routes don't apply to Electron.
- **A page is identified** by its route template, or by its flow step's name (`flow:<12hex> n/k METHOD template`). A concrete path never appears in a verdict, an artifact name or a log line (sandbox-qa.md §2).

## 4. Engines per scope

| Scope | `web` | `mobile-web` | `electron` |
|---|---|---|---|
| `blast-radius` (a PR) | Chromium | Chromium, one phone device | Electron's own Chromium |
| `full` (merge, publish, deploy) | Chromium, WebKit, Firefox | Chromium and WebKit, one phone device each | Electron's own Chromium |

The device descriptors are Playwright's, named in the code PR, and fixed: one Android-class phone for Chromium and one iOS-class phone for WebKit. A UI run fits inside the run's 30 minutes (neat#1932 ruling 3). If what's left can't fit an engine, it isn't started, and its pages are `unknown` with the reason `budget`.

## 5. Screenshots and the diff

- **Settings that make a screenshot repeatable:**
  - a fixed viewport, 1280 by 720 for `web` and the device's own for `mobile-web`;
  - full-page capture;
  - animations disabled;
  - the caret hidden;
  - reduced motion;
  - timezone `UTC`;
  - locale `en-US`.

  A page is captured after its `load` event and a bounded wait for the network to go idle.
- **The comparison** is Playwright's own, in the same image, so there's no second image library. The same page on the same platform and engine is compared, base against head. A page differs when more than 0.1% of its pixels changed (`maxDiffPixelRatio: 0.001`) at Playwright's default per-pixel threshold of 0.2.
- **The threshold is provisional.** The determinism experiment (§9) builds the same commit twice and compares. It must give no page over the threshold before `visual` can block anywhere. Until it passes, `checks: { visual: block }` is accepted, and `visual` stays `unknown` with the reason `visual-unproven` instead of failing.

## 6. The conditions

| Condition | Passes | Fails | Unknown |
|---|---|---|---|
| `ui` | no page that loaded on base breaks on head | a page that loaded on base breaks on head | no Docker, the image didn't build, the app didn't boot, the browser didn't launch, a reserved platform is named, the run ran out of budget, or a file is malformed |
| `visual` | every page compared is within the threshold | a page's screenshot differs past the threshold | a page couldn't be captured on base or head, the determinism experiment hasn't passed, or any reason `ui` gives |

- **A page breaks** when navigation fails, the response is 5xx or never comes, or the page throws an uncaught error. Console errors are counted and never fail the page on their own. A page that breaks on both base and head is counted and doesn't fail the check, as `routes` does.
- **`ui` blocks by default** like every Recon condition, and an owner can move it to `warn` (recon-suite.md §3).
- **`visual` warns by default** (Deniz, neat-infra#508). `checks: { visual: block }` in the base checkout's `recon.yml` makes it required. A change that adds `block` tightens its own suite and applies at once. One that removes it loosens the suite and applies only once merged (recon-suite.md §5).
- **Base is always booted** when `visual` is in the run, because a diff needs both sides. When only `ui` is in the run, base is booted only if a head page broke, and only those pages are visited on base, as `routes` does.
- **Coverage** (`GateCoverageNoteSchema`) is `{ note: 'pages visited', covered, total }`. `total` is the pages planned before the cap, and `covered` is the pages visited on every engine the scope names.
- **Flakes** follow D5 (sandbox-qa.md §5): a `fail` is re-run once against the same image when it fits the budget, and a flip is `unknown` with the reason `quarantined`.
- **The reasons** `platform-not-built` and `visual-unproven` join `GateUnknownReasonSchema` and `GATE_UNKNOWN_REASON_SIDE` as NEAT's side, in the first code PR.

## 7. Artifacts and privacy

- **Screenshots and diff images never appear in a verdict, a check run, a PR comment or a log.** A hosted run stores them privately through K5 (neat-infra#501), and the verdict carries their artifact ids only.
- **A local run** writes them into the run's temporary directory and removes them with it. Keeping them locally is not decided here (§8).
- **What a verdict may carry:**
  - the platform, engine and device names;
  - the page's route template or flow step name;
  - whether it loaded or broke, and its status class;
  - the console error count;
  - the diff ratio;
  - artifact ids.

  It never carries a concrete URL or path, page text, a console message's text, a DOM fragment, or an image (sandbox-qa.md §2).

## 8. Not built, and not decided here

- `android`, `ios` and `desktop-native`: reserved names, `unknown` until built.
- Personas driving a UI run beyond visiting pages: S2, neat-infra#503.
- A per-repo threshold in `recon.yml`. Today it would be an unknown key, so the file would be malformed.
- Keeping screenshots from a local run.
- On recon-wip: nothing in this contract is built. The pure pieces come first (the platform names, `planUiPlatforms`, the page plan, the result shape, the verdict mapping). The driver image and the runs wait for Docker.

## 9. Evidence

- **Experiment 1** (extraction only, recon-wip at 87965d7, posted on neat-infra#508):
  - electron/electron-quick-start's markers pick `electron`;
  - vercel/next-learn's six services with dependencies pick `web`;
  - expo/examples `blank` gave no service at all, because it has no name, and that's fixed by #2070 (#2071).
  - It's also the reason the picker reads the manifest and not only lockfiles: Expo blank has no lockfile.
- **Pending Docker:**
  - the determinism experiment, which gates `visual` blocking (§5);
  - the image's size and boot time;
  - memory for three engines beside a compose app inside the 8 GB runner (K3, neat-infra#499).
