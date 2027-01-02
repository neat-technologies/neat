---
name: recon-ui
description: Recon's UI drivers (Recon J4, neat-infra#508). Recon opens the app's pages in a real browser on the client platforms the code shows (`web`, `mobile-web`, `electron`), from Playwright inside a pinned sandbox driver image and never in any NEAT package's dependencies. Two conditions come from it, `ui` (a page that loaded on base breaks on head) and `visual` (a page's screenshot changed past the threshold). `visual` warns unless `.neat/recon.yml` says `checks: { visual: block }`. Screenshots are private artifacts, and a verdict carries names, counts and ratios only.
governs:
  - "packages/types/src/recon-ui.ts"
  - "packages/core/test/audits/playwright-confinement.test.ts"
  - "packages/core/src/sandbox/ui-*.ts"
  - "packages/core/test/sandbox-ui*.test.ts"
adr: [ADR-286, ADR-294]
enforcement: [lint, review]
---

# Recon UI contract

Scoped on neat-infra#508 and ruled by the orchestrator on 2026-12-13 (decisions 1a to 5a). Deniz's ruling on the issue stands above them: a visual difference warns unless the repo opts in with `checks: { visual: block }`.

## 1. Platforms

- **The name set is closed:** `web`, `mobile-web` and `electron`, as `ReconPlatformSchema` (`packages/types/src/recon-ui.ts`). These are the names `recon.yml` `platforms` takes ([`recon-suite.md`](./recon-suite.md) §3).
  - `android`, `ios` and `desktop-native` are reserved. Naming one parses. `ui` and `visual` are judged on the platforms that are built, and each reserved one is named in their coverage note as not built yet (§6). When every platform the run has is reserved, `ui` and `visual` are left out of the run, the way `routes` boots nothing with no route to call. The run's plan names the platforms as not built yet. Not running a check never reads as passing it, and a gap on NEAT's side never blocks a repo forever (ruled by the orchestrator, 2026-12-13).
  - Any other name is one the run doesn't know, so the run's plan is `unknown`, as recon-suite.md §3 already rules. It's never skipped.
- **Recon's platforms are client platforms.** They're computed per run and live in the run's plan. They're never stored on a node. `ServiceNode.platform` already means the hosting platform (ADR-133), and nothing here writes it.
- **How they're picked.** `planUiPlatforms(graph, suite)` in core is pure and deterministic. For each ServiceNode it reads the framework label (`detectJsFramework`, [`static-extraction.md`](./static-extraction.md), which now knows `expo`, `react-native` and `electron`, #2070) and the manifest's `dependencies`. Lockfile DependencyNodes are a second source, never the only one: an app with no lockfile still has a manifest.
  - **`electron`** when `electron` is present. Only `electron`: the renderer isn't served as a website.
  - **`mobile-web`** when `expo`, `react-native`, `@capacitor/core` or a package under `@ionic/` is present, plus **`web`** when `react-native-web` is present too.
  - **`web`** otherwise, when the framework label is a web meta-framework (`next`, `remix`, `sveltekit`, `nuxt`, `astro`) or the manifest has `react-dom`, `vue`, `svelte`, `@angular/core` or `vite`.
  - A service with none of these picks nothing.
  - The project's platforms are the union over its services in base and head together, plus the suite's `platforms`, so a change can't drop a platform base had by removing its marker ([`no-regression-gate.md`](./no-regression-gate.md) §5, `applies`). The suite can add a platform and never removes one (recon-suite.md §5).
  - Each pick records the marker that chose it (`next`, `electron`), for the run's evidence.
- **When nothing is picked** and the suite names no platform, `ui` and `visual` aren't added to the run, the way `n8n-workflows` isn't added without a workflow ([`sandbox-qa.md`](./sandbox-qa.md) §5).

## 2. The driver image, and where Playwright lives

- **Playwright is new, and it lives in one place.** Nothing on main can drive a browser or compare images. Playwright drives all three engines, emulates devices and launches Electron, all from one library. It goes only inside the UI driver image, never in core's runtime dependencies or any NEAT package's `package.json`.
- **The image** is `mcr.microsoft.com/playwright`, pinned by version and digest the way ADR-294 pins `n8nio/n8n`. The `playwright` npm package at the matching version is installed in that image's build, which is the only step with network (sandbox-qa.md §1). Fonts are baked into the image, so a screenshot doesn't depend on the host.
- **Core writes and reads, nothing more.** It writes the driver script and the run's page plan into the build context and reads one JSON result back. The script is a static `.mjs` asset shipped with core and copied out as text. It's never compiled, bundled or type-checked against Playwright, so no Playwright types or devDependency reach a NEAT package. Nothing from the repo, the suite or a caller becomes code in it, only data in the plan.
- **Enforced.** An audit test (`packages/core/test/audits/playwright-confinement.test.ts`) fails when any workspace `package.json` lists `playwright` or an `@playwright/` package in any dependency field.
- **The container rules hold unchanged** (sandbox-qa.md §1): the driver joins the run's `--internal` network beside the booted app (sandbox-qa.md §7) and the stub (§8). Nothing is mounted or published, and everything is removed afterwards.

## 3. Which pages

- **Web and mobile-web.** The pages are of two kinds:
  - **Routes:** each GET route the run's `routes` check called that answered 2xx with a `text/html` content type, in the same call with the same stand-in values (sandbox-qa.md §5), except a handler that serves every method: it is never called or opened here, because if NEAT's GET takes the app down, no page after it can be judged (sandbox-qa.md §5). Base's answers count too, the way `applies` reads base and head together ([`no-regression-gate.md`](./no-regression-gate.md) §5), so a change can never remove a page from `ui` by breaking it. A GET template that answered 2xx HTML on base, and on head answered 5xx or nothing, is planned and counts as broke on head without being visited there; base visits it, so `ui` fails with "loaded on base, broke on head". When head answered it with a 3xx, its `Location` is followed within the same origin only, up to 10 hops: a URL visited twice, reaching the bound, or a final 4xx, 5xx or no answer is broke the same way, while a final 2xx HTML is planned as a normal page, since a redirect to a working page isn't a regression. A `Location` on another origin stops the walk and is never followed; the page is planned as it stands. A hop whose path (without its query) is a destructive GET under base's deny list (core's words plus `flows.deny`, [`recon-flows.md`](./recon-flows.md) §5) is never sent either: it stops the walk the same way, so following a redirect never sends a request the routes check wouldn't. Base's answers come from the call its boot already makes, with no extra boot (ruled by the orchestrator, 2026-12-13). A route on the destructive-GET deny list is never visited. The `routes` check never calls it, so it never reaches the plan and isn't counted in the coverage `total`.
  - **Flows:** each accepted flow the run selected, walked step by step in a page context. On a PR that's D4's selection ([`recon-flows.md`](./recon-flows.md) §5). On a merge, publish or deploy it's every accepted flow. A selected flow with a step whose `request.path` is a destructive GET under base's deny list at run time is skipped whole, through the `steps` check's own test (`isDeniedStep`, [`recon-flows.md`](./recon-flows.md) §5). It's listed in the plan's `denied` with the reason `destructive-get`, and its steps still count in `total`, so the coverage note shows they weren't visited.
  - **Declared pages:** each page the head graph declares (a `RouteNode` with `page`, [`static-extraction.md`](./static-extraction.md), "Next.js pages", neat#2452). They are **reported and never judged**: nothing about them changes `ui`'s or `visual`'s status, because whether a broken page blocks a pull request is not decided (§8). They are opened after the judged pages, in their own browser run, so a failure there can't reach a judged page.
    - **Which:** a page whose URL needs no parameter, and a page whose only parameter is an optional catch-all, opened without it. Pages whose own file the change touches come first, then by template, in what the judged pages leave of the 25. The list is made once, on head. Base is asked for the pages head opened, broke on or was refused, the refused ones last. A page on the destructive-GET deny list is never requested.
    - **How:** each is asked for once over HTTP first. A redirect is read and never followed, so a browser is never sent through a destructive GET; the one exception is a page the app sends to itself with or without a trailing slash, which is asked for once more there. Only a page that answers 2xx HTML is opened, in Chromium, on the first of `web` and `mobile-web` the run has, whatever the scope, with no screenshot. While it is open, every request its browser makes to a path on the deny list is answered 204 and never sent, a redirect's next hop, a beacon, a prefetch and an image included, and that answer alone never makes the page count as broken. Only the path is read: a page's own `POST` to a path that isn't on the list goes through.
    - **Not opened is said, with the reason:** needs a value for `:name`, redirects to sign-in, redirects to another page, answered 4xx, isn't HTML, a destructive GET, past the 25, or out of time. A page that ends on another path in the browser (a client-side or streamed redirect) counts as a redirect too, never as opened. Sign-in is a path, or another origin's host or path, with a sign-in word (`login`, `signin`, `sign-in`, `auth`, `oauth`, `sso` and the like) as a whole word. A page with a parameter that a walked flow step reaches is visited and counted there instead.
    - **Time:** no page is asked for past two minutes a side, and none is started in the browser past two more. When the run has a deadline ([`recon-worker.md`](./recon-worker.md)), each of those is at most a quarter of what is left after ten minutes kept for the rest of the run, so pages are the first thing a short run gives up. A page not reached is out of time.
- **Order and cap.** Pages broke on head but served on base come first, then routes sorted by template, then flows in suite order. At most 25 pages per platform and engine, the broke-on-head ones counted inside it. Pages past the cap aren't visited and are counted in the coverage note (§6). A flow is planned whole or not at all, so a walk is never cut mid-flow: one that doesn't fit in what's left of the cap is skipped, and a later, shorter one can still fit.
- **Electron.** The app is launched with Playwright's Electron support, and each window it opens within the load bound is one page. Each side runs in its own image, built per run and removed with it: the app's dependencies install in a first stage on the pinned builder image (sandbox-qa.md §1), where install scripts run as they do for any app, Electron's binary download among them, and the app is copied into a second stage on the UI driver image, never mounted. The run has `--network none` and the same limits as any driver run (section 2, sandbox-qa.md §1), an X server from `xvfb-run`, and Electron's own Chromium sandbox off (`--no-sandbox`), as Playwright's Chromium has it in a container: the container is the sandbox. Windows are collected from Playwright's `window` event for the whole load bound, so a window that opens late still counts (measured on 2026-12-13: a window opened 1.5 s after launch was seen only through the event). Each window is watched for errors from the moment it appears, and a window already open when watching begins (the app's first, which opens while Electron starts) is reloaded under watch, the same way on base and head; an error that only its very first load throws (a race with the main process's startup, or first-run state such as a migration or a one-time IPC) is therefore not seen, on either side. The driver container starts with `--init`: as PID 1, `xvfb-run` never sees the X server's ready signal and the run hangs (measured on a neat-is-stg VM on 2026-12-16, neat#2181, as was the catch of an error thrown on load in the first window and in a late one; the first-load-only gap is reasoned from the reload, not measured). Flows and routes don't apply to Electron. A window is named by the order it opened in, `window:1`, `window:2` and so on, never by its title (page text) or its URL (a `file://` path on the runner).
- **A page is identified** by its route template, its flow step's name (`flow:<12hex> n/k METHOD template`), or an Electron window's `window:N`. A concrete path never appears in a verdict, an artifact name or a log line (sandbox-qa.md §2).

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
- **The threshold is provisional.** The determinism experiment (§9) builds the same commit twice and compares. It must give no page over the threshold before `visual` can block anywhere. Until it passes, `checks: { visual: block }` is accepted and recorded, but `visual` stays non-required: it reports `unknown` with the reason `visual-unproven` and never affects `passed`. A reason never changes `passed`, so a required `unknown` would fail every PR with a re-run that can't help ([`no-regression-gate.md`](./no-regression-gate.md) §5). Once the experiment passes, a recorded `block` makes `visual` required. Determinism is proven per engine (ruled by the orchestrator, 2026-12-13). **Chromium is proven for static server-rendered pages**: on the pinned image, the same pages captured 5 times within one boot ([neat-infra#508](https://github.com/NEAT-Technologies/neat-infra/issues/508#issuecomment-7673849377)), and across 3 separate boots ([neat-infra#508](https://github.com/NEAT-Technologies/neat-infra/issues/508#issuecomment-7673924375)), gave no changed pixel (16 and 8 comparisons, every ratio 0), and a real change was caught on exactly the page that changed. Not measured: pages with time, random or async-loaded content, web fonts fetched at runtime, or animation the settings above don't stop. Base and head are separate boots, so `block` on such a page fails on that noise, and a repo with them should leave `visual` at `warn`. WebKit, Firefox, the mobile-web devices and Electron stay unproven until a run on neat-is-stg or K3's runner measures them; Electron renders with Chromium, but its windows have not been measured. A `visual` that compares any unproven engine is `unknown` with `visual-unproven` for those pages, and is required, with `block`, only when every engine in the run is proven: `visual` returns that in its run result's `required` ([`no-regression-gate.md`](./no-regression-gate.md) §5).

## 6. The conditions

| Condition | Passes | Fails | Unknown |
|---|---|---|---|
| `ui` | no page that loaded on base breaks on head | a page that loaded on base breaks on head | no Docker, the image didn't build, the app didn't boot, the browser didn't launch, the run ran out of budget, or a file is malformed |
| `visual` | every page compared is within the threshold | a page's screenshot differs past the threshold | a page couldn't be captured on base or head, the determinism experiment hasn't passed, or any reason `ui` gives |

- **A page breaks** when navigation fails, the response is 5xx or never comes, or the page throws an uncaught error. Console errors are counted and never fail the page on their own. A page that breaks on both base and head is counted and doesn't fail the check, as `routes` does.
- **`ui` blocks by default** like every Recon condition, and an owner can move it to `warn` (recon-suite.md §3).
- **`visual` warns by default** (Deniz, neat-infra#508). `checks: { visual: block }` in the base checkout's `recon.yml` makes it required, once the determinism experiment has passed (§5). Until then the `block` is recorded and `visual` stays non-required. A change that adds `block` tightens its own suite and applies at once. One that removes it loosens the suite and applies only once merged (recon-suite.md §5).
- **Base is always booted** when `visual` is in the run, because a diff needs both sides. When only `ui` is in the run, base is booted only if a head page broke, and only those pages are visited on base, as `routes` does.
- **Coverage** (`GateCoverageNoteSchema`) is `{ note: 'pages visited', covered, total }`. `total` is the pages planned before the cap, and `covered` is the pages visited on every engine the scope names. When the suite names a reserved platform beside built ones, the note says so: `'pages visited; ios not built yet'`.
- **Declared pages in the result** (neat#2452). When the head graph declares pages, `ui`'s coverage note counts them: `{ note: '5 pages found: 3 opened, 1 needs a value for :id, 1 redirects to sign-in', covered: 3, total: 5 }`, with any judged pages added to both counts. A page that breaks on head and opened on base is named there and in the detail, "broke on head, opened on base (reported, not blocking)", and `ui` still passes. One that breaks on both, or that base couldn't answer for, is counted. The note keeps to the 200 characters the control plane takes ([`recon-worker.md`](./recon-worker.md) rule 6); what doesn't fit is in the detail only.
- **A page both versions refuse wasn't checked** (neat#2764). Refused is a 4xx, a redirect to sign-in or a redirect to another page. The result says "could not be checked: both versions refuse this page", with the kind.
  - When that's every page `ui` asked for, and nothing was judged, the pass carries `coverage.empty` (no-regression-gate.md section 5), so a host shows "no pages were opened" and not a tick. It doesn't block. Pages NEAT never asks for (a needed value, a destructive GET, not HTML) don't change that.
  - When some page opened, it stays a pass and names how many couldn't be checked.
  - A page base opened and head refuses is named, "refused on head, opened on base (reported, not blocking)". Whether a page production uses may go is `recon-observed-breaks`'s to decide, not `ui`'s.
  - When base gave no answer, only head's own words are said.
- **"No pages to visit"** is only for an app with no pages. An app whose pages couldn't be opened says so. With no page to open the browser isn't started.
- **Flakes** follow D5 (sandbox-qa.md §5): a `fail` is re-run once against the same image when it fits the budget, and a flip is `unknown` with the reason `quarantined`.
- **The reason** `visual-unproven` joins `GateUnknownReasonSchema` and `GATE_UNKNOWN_REASON_SIDE` as NEAT's side (#2074), before any code uses it.

## 7. Artifacts and privacy

- **Screenshots and diff images never appear in a verdict, a check run, a PR comment or a log.** A hosted run stores them privately through K5 (neat-infra#501). Their artifact ids are on the hosted run record (neat-infra `recon-api.md` `artifacts`, read by owners and admins through `recon-artifacts`), never on the gate verdict, which can be printed in a public CI log or PR (neat-infra `recon-rendering` rule 3).
- **A local run** writes them into the run's temporary directory and removes them with it. Keeping them locally is not decided here (§8).
- **What a verdict may carry:**
  - the platform, engine and device names;
  - the page's route template, flow step name or `window:N`;
  - whether it loaded or broke, and its status class;
  - the console error count;
  - the diff ratio.

  It never carries a concrete URL or path, page text, a window title, a console message's text, a DOM fragment, an image or an artifact id (sandbox-qa.md §2).

## 8. Not built, and not decided here

- `android`, `ios` and `desktop-native`: reserved names, `unknown` until built.
- Whether a declared page that breaks on head blocks a pull request, in `ui` or in `routes`, and whether `visual` compares declared pages. Until it's decided they are reported only (§3, §6).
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
