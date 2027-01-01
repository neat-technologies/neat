---
name: recon-ui-flows
description: Recorded UI flows. A UI step's result carries a closed candidate list of what the running app shows plus fixed operations, so a model on the customer's side can only pick from it. A passing flow is recorded in the repo as its choices and its anchors (final-screen elements that must be present or absent). The `ui-replay` condition replays each recording on base and head with no model and fails only when a flow passes on base and fails on head. A changed anchor is a changed expectation, unknown until a person overrides it. Every unknown carries a reason and a side.
governs:
  - "packages/types/src/recon-ui-flows.ts"
  - "packages/core/src/sandbox/ui-flows.ts"
  - "packages/core/src/sandbox/ui-replay-run.ts"
  - "packages/core/src/sandbox/ui-replay-select.ts"
  - "packages/core/test/sandbox-ui-flows*.test.ts"
adr: [ADR-323, ADR-320, ADR-315, ADR-286]
enforcement: [lint, review]
---

# Recon UI flows contract

ADR-320, neat#2269. It brings in an external mobile QA experiment (a small model picks from a closed menu, a separate model judges) and #2244's explorer proposal under Recon's rules:
- only a deterministic pass unblocks;
- NEAT calls no model and holds no key (`llm-policy.md`, neat-infra `recon-agents.md` rules 2 and 3);
- every unknown carries a reason and a side (ADR-315).

## 1. The candidate list

A UI step's result carries the closed list of what the explorer may do next. It is built by `uiCandidates(nodes, options)` in `packages/core/src/sandbox/ui-flows.ts`, which is pure: accessibility nodes in, candidates out.

- **Elements.** Each node with a role and a non-empty label, in the order the tree lists them. Left out of the list:
  - nodes marked hidden or covered (a tap there would be refused);
  - keyboard keys while a keyboard is up;
  - a label on the destructive list, unless the flow allows that class (§1a).
  - A node whose role is a text field gets one `fill` candidate per declared input, never free text. Every other node gets one `press`.
- **Fixed operations,** always present: `back`, `scroll-down`, `scroll-up`, `wait`. Also:
  - `enter`, right after a `fill`;
  - with a keyboard up, `hide-keyboard` and one `type` into the focused field per declared input.
- **Ids are stable within a screen.** An element's id is `el:<n>`, `n` counting the elements kept. A field's `fill` ids are `el:<n>:<input>`, one per declared input. An operation's id is `op:<name>`, or `op:type:<input>`. The list also carries `screen`, the first 12 hex digits of the sha256 of its sorted `role|label` lines, so two reads of one screen give the same key.
- **Only what the running app shows.** Roles, labels, the input names a flow declares, and ids. Never an input's value, a screenshot or a URL beyond the route template.
- **Who picks.** The explorer answers with one id. A model that picks is the customer's, run on the customer's side. NEAT builds the list and acts on the id, and calls no model.

### 1a. The destructive list

These words in a label, matched case-insensitively at a word boundary, leave the element out, unless the label is one of the not-destructive shapes below:
- `delete`, `remove`;
- `cancel`, `withdraw`;
- `pay`, `buy`, `purchase`, `checkout`, `place order`, `confirm booking`, `refund`, and undoing, reversing or cancelling a payment;
- `send`, `submit payment`;
- `sign out`, `log out`.

Not destructive though they name one of those words, matched as the **whole** label so a real action that merely mentions one stays out: "Undo" alone or "Undo delete" (or deletion, remove, removal, archive), "Remove filter" / "Clear all filters", "Purchase history" (or order, payment, search, view history), "Send verification code" / "Resend link" / "Send OTP", and "Pay as you go" (neat-c7's reviews of #2275 and #2279). A flow's `allow` (§2) names the classes it may press: `delete`, `cancel`, `pay`, `send`, `logout`. The list is core's and fixed, like the destructive-GET words (`recon-flows.md` §5).

## 2. A recording

A passing flow is recorded in the repo at `.neat/recon/ui-flows/<name>.json` and reviewed like any code. `UiFlowRecordingSchema` (`@neat.is/types`, `recon-ui-flows.ts`) holds:
- `version: 1`, `name` (lowercase, digits and hyphens, at most 64), `platform` (a `recon-ui.md` §1 name, or `android`/`ios`), and `start` (a route template to open, or `app` for a native app's launch screen);
- `inputs`: name → literal value. Never a secret: a value that `redactSecretValues` (`credential-scrub.ts`) would change is refused. Accounts come from the run (neat#2269 piece 4);
- `allow`: destructive classes the flow may press (§1a);
- `steps`: in order, each one of:
  - `{ op: 'press', role, label }`;
  - `{ op: 'fill', role, label, input }`;
  - `{ op: 'type', input }`;
  - `{ op: 'back' | 'scroll-down' | 'scroll-up' | 'wait' | 'enter' | 'hide-keyboard' }`.

  Elements are keyed by role and label, never a run-local ref. At most 60 steps.
- `anchors`: `present` and `absent`, each a list of `{ role, label }`, at least one anchor in all, at most 20. They are the flow's expectation, as elements of its final screen.

`parseUiFlowRecording(text)` answers the recording or the schema's issues, never a partial recording.

## 3. The replay

A side replays a recording with no model. It opens `start`, then for each step:
- `press`/`fill` finds the first element with exactly that role and label;
- `fill`/`type` enters the input's value;
- an operation does what it names.

At the end, every `present` anchor must be found and every `absent` one must not be. A side's result per flow is one of:
- `passed`;
- `step-missing` at step n, when the element wasn't on screen within the wait bound;
- `anchor-failed`, naming which anchors and whether each was missing or present;
- `not-run`, when the side couldn't boot, or the platform isn't built.

## 4. The condition `ui-replay`

In the `sandbox` section, required like every Recon condition, and `recon.yml` can set it to `warn` (`recon-suite.md` §3). It's in every `neat gate --sandbox` run where base or head holds a recording, and which of the recordings it replays is §4b's. `uiReplayVerdict(input)` in `ui-flows.ts` is pure.

**Which recordings run:**
- every recording base holds, read from base, so a change can't drop a flow by deleting its file (`recon-suite.md` §5);
- every recording head adds;
- a flow both hold runs base's recording on base and head's on head when only the steps differ. A label that moved is a repair, not a change of expectation.

**Per flow, comparing sides:**
- **regressed:** `passed` on base and not on head. Fails the condition.
- **expectation changed:** head's `anchors` differ from base's for the same flow. Unknown, reason `expectation-changed`, the repo's side. Only a person clears it: an owner's or admin's Recon override, signed in (neat-infra recon-triggers rule 9). An agent can't, so a test can't quietly be made to agree with a bug.
- **stale:** `step-missing` on base and not `passed` on head. Unknown, reason `recording-stale`, the repo's side: the recording needs a repair. When head's recording passes on head, the flow is fixed.
- **failing on base:** `anchor-failed` on base and not `passed` on head. Unknown, reason `failing-on-base`, the repo's side, as for tests.
- **not run:** `not-run` on either side because the platform isn't built (`android` until its runner image exists, `ios` until macOS runners or a customer-side runner exist). Unknown, reason `platform-unavailable`, NEAT's side. A side that couldn't boot keeps the boot's own reason (`no-regression-gate.md` §5).
- **fixed** (failed on base, passed on head) and **held** (passed on both) are fine.
- A flow head adds runs head's recording on both sides.

**The condition:**
- **fails** when any flow regressed;
- otherwise **unknown** with the first reason in this order: `expectation-changed`, `platform-unavailable`, then a boot's reason, `recording-stale`, `failing-on-base`;
- otherwise **passes**. A run that had recordings and replayed none, because none reaches the change, passes too, and says so as its stated reason (§4b): never a bare pass.

The detail lists flows by name, with the step number or anchor index, and why each replayed flow was picked (§4b). Never a value.

## 4a. Running it

`runUiReplay` in `packages/core/src/sandbox/ui-replay-run.ts`:
- **Reading.** Each side's recordings are read from `.neat/recon/ui-flows/*.json`. A file that doesn't parse, or whose `name` isn't its file name, makes the condition unknown with `recording-stale` (the repo's side), and is never skipped.
- **Booting.** Each side boots once, as the other sandbox checks do. A failed boot gives every flow on that side `not-run` with the boot's own reason (`bootFailureReason`).
- **Driving.** One driver run per platform, against the booted app on its internal network: Chromium for `web`, and the phone device for `mobile-web`. Each flow gets its own browser context.
- **Not booted at all.** A flow whose platform isn't built, or whose expectation changed, never boots.

The driver's `replay` mode (`ui-driver/driver.mjs`, `recon-ui.md` §2's image) finds elements with Playwright's `getByRole(role, { name, exact: true })`. A step whose element doesn't show, or can't be acted on, within 10 seconds is `step-missing` at its number. A start page that doesn't load on a booted app is `not-run` with `repo-timeout`, the repo's side. The driver answers `{ replays: [{ name, result }] }`, checked against `UiDriverReplayOutputSchema`.

## 4b. Which flows a change runs, and drafts for new routes (ADR-323)

- **`reach`.** A recording may list the routes it reaches beyond its start, as `{ method, path }` with a route template, at most 40. It's written when the flow is recorded or repaired, and reviewed like the rest of the recording.
- **Selection is D4's** (`recon-selection.md` §2), with UI flows as more flows:
  - `uiSelectionFlows` gives each recording the ref `ui:<name>`;
  - its steps are its start route (as a `GET`) plus its `reach`;
  - `selectFlows` picks it exactly as it picks an HTTP flow: a route handler or service in the change radius, an orphan file's service, or the full suite for a non-source change.
  - **A flow with no footprint always runs:** a native flow starting at `app` with no `reach`, or one whose routes aren't in the graph.
  - Merge, publish and deploy run every flow.
- **The scope decides** (neat#2335). `NEAT_GATE_SCOPE` (sandbox-qa.md §5) is `blast-radius` for a pull request's run, and `full` otherwise. A `full` run (merge, publish, deploy, or a local gate that sets no scope) replays every flow and consults no selection. A `blast-radius` run replays the flows `selectFlows` picks, plus the flows the change itself edits.
- **A flow the change edits always runs:** one whose recording head adds, removes or changes in any field (steps, inputs, `reach`, anchors). Removing the file runs base's recording (§4), and changed anchors are judged as a changed expectation, so either way a person sees it. A recording's own file, `.neat/recon/ui-flows/<name>.json`, is therefore left out of the changed paths `selectFlows` reads: it names the one flow it affects, and isn't a reason to run them all. Any other path under `.neat/` still runs every flow (recon-selection.md §2).
- **When the pick can't be trusted, every flow runs:** selection's own fallbacks (recon-selection.md §2), a changed-file list cut at its cap, or a selection that errored. The verdict gives the reason.
- **What the verdict shows.** Each picked flow with why: `route handler in the change radius`, `route service in the change radius`, `changed file has no inbound edge in the graph`, `no footprint in the graph`, `recording edited by this change`, `anchors edited by this change`, or `full suite` with the reason the whole suite ran. Each flow not selected is named, and never counted as passing.
  - The detail lists at most 10 of each and counts the rest; the evidence (`UiReplayEvidence`, sandbox-qa.md §6) keeps each judged flow and the ones skipped by name.
  - The condition's `coverage` gives the count replayed on both sides out of the flows recorded, so a picked flow that never ran isn't covered, and names the picked flows and why as far as one 200-character line holds, since the hosted worker sends the coverage note and not the detail (recon-worker.md rule 6).
- **When no recorded flow reaches the change**, nothing boots, and `ui-replay` is a `pass` whose detail and coverage note both say "no recorded flow reaches this change", with `covered: 0` of the flows recorded. It is a pass and not an unknown because there was nothing to judge and a re-run would find the same (no-regression-gate.md §5, coverage notes).
- **Static evidence is said to be static.** `neat gate` has no live graph, so its radius is the extracted graph's (recon-selection.md §1): a service one reaches only at runtime, such as through a URL in an environment variable, isn't in it. A selection made that way says "from static code only" beside its result.
- **Drafts.** `draftUiFlows(baseGraph, headGraph, headRecordings)` lists each `GET` route head has and base doesn't, which no recording starts at or reaches, as `{ method, path, service, reason: 'new-route-without-flow' }`, sorted. They appear in the detail, at most five named, by route template.
  - A draft is a prompt for the customer's side to record a flow. It never changes the verdict, and NEAT never writes a recording itself.

## 5. What may appear in a verdict

- Flow names, step numbers, anchor indexes, roles, labels and reason codes.
- Never an input's value, a screenshot, a page's text beyond the labels a recording names, or a concrete URL.
- What a run keeps per flow for a reader and the console, `UiReplayEvidence`, is in [`sandbox-qa.md`](./sandbox-qa.md) section 6 (neat-infra#701). It holds only the above, plus each flow's route templates and why it ran.

## 6. Not built, and not decided here

- **The driver's replay is built (§4a).** Still not built:
- **Piece 1 at an explore session's UI action.** The candidate list's place in `recon-explore.md` §3, as a UI action's result.
- **Recording on the customer's side.** A customer-side runner that drives the app, asks its model for ids and writes a recording.
- **Selection from the live graph.** The gate's selection reads the extracted graph alone (§4b) until a run is handed the project's production edges.
- **The rest of #2269.** Per-run accounts (`shared-account`), and the Android runner image and iOS path, which are neat-infra#665's.
