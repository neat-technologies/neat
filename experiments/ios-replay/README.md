# iOS replay experiment (neat#2338)

An experiment, not a product path. Nothing in `packages/` uses it, and `ios` still answers `platform-unavailable`.

It replays one recording (`recordings/rename-account.json`) on NetNewsWire's iOS app in a simulator, with no model,
and judges the results with core's own `uiReplayVerdict`.

- `replayer/`: an XCUITest bundle that drives any installed app by bundle id. The app needs no change.
- `driver.mjs`: wipes and boots one simulator, installs the app, replays, shuts the simulator down, and prints
  `UiDriverReplayOutputSchema`'s shape.
- `prepare.sh`: builds the replayer and four versions of the app (base, unchanged, seeded regression, renamed button).
- `experiment.mjs`: runs every version five times, one at a time.
- `verdict.ts`: checks the recording and the results against the schemas, then prints the verdicts and timings.
- `results/`: the raw runs from 2026-12-23.

## Reproduce

Needs Xcode 27 with an iOS 26.5 simulator runtime, Node 20 and about 4 GB of disk. From the repo root, after `npm ci`
and `npm run build --workspace @neat.is/types`:

```bash
W=$(mktemp -d)
./experiments/ios-replay/prepare.sh "$W"
node experiments/ios-replay/experiment.mjs --work "$W"
npx tsx experiments/ios-replay/verdict.ts "$W"
xcrun simctl delete neat-2338
```

About 2 minutes to build and 16 to run, with the CPU busy throughout: each run sets up a new iPhone.

## Not built

`hide-keyboard` answers `not-run`. `type`, `enter`, `scroll-*` and `wait` exist but the recording doesn't use them.
