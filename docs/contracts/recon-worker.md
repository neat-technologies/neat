---
name: recon-worker
description: "`neat recon worker`, the process inside a hosted Recon runner VM (neat-infra#583 R1). It reads the control plane's dispatch, clones base and head, runs `neat gate --sandbox` on them within the run's deadline, uploads scrubbed request evidence, and reports the gate's conditions with the run's own credential. It never asserts a verdict, and every way it falls short ends in a terminal callback with a reason. The run's credential and any test-data value never reach a log, a file, the gate's environment or code under test."
governs:
  - "packages/types/src/recon-worker.ts"
  - "packages/core/src/recon-worker.ts"
  - "packages/core/test/recon-worker.test.ts"
adr: [ADR-282, ADR-313]
enforcement: [review]
---

# Recon worker contract

The worker is core's half of hosted Recon's runner. The control plane's half is neat-infra's `recon-runner`, `recon-runs`, `recon-artifacts` and `recon-test-data` contracts; this contract only says what the process on the VM does with what they hand it. The runner image's entrypoint (neat-infra `infra/recon-runner/worker-entry.sh`) calls `neat recon worker --dispatch <file> --token-file <file>`, both files in the VM's memory-only directory.

## Rules

1. **The dispatch is read, not trusted.** The worker reads neat-infra's `ReconDispatch` fields it needs (run id, attempt, repository, head and base commits, subject digest, scope, deadline, `secrets`, `testData.url`, the callback URL, and `revision` when the control plane sends it) and ignores the rest. A dispatch that doesn't parse exits 64 without a callback: the reconciler ends the run as `worker-lost`. The file is never echoed, since it may hold the credential.
2. **Base and head, nothing else.** The worker fetches the two commits into a fresh directory with a git that never prompts and never reads a credential helper or the user's config. The clone URL is the control plane's (`POST <callbackUrl>/clone` with the run's credential answers `{ cloneUrl }`), else the repository's public URL. Its inline token goes to that one fetch as an `http.extraHeader` in the environment, never on a command line or in the repository's config, and `.git/FETCH_HEAD` is removed before the gate reads the checkout. The base is the dispatch's `baseCommit`, else head's parent. A clone that fails ends the run `unknown` with `sandbox-unavailable` (`budget` when the deadline was the cause).
3. **One subject.** The checkout's commit and digest (`recon-subject.ts`) must equal the dispatch's. When they differ, the worker reports one `oracle` condition, `subject`, as `unknown`, so the run is `unknown` and never a pass.
4. **Test data.** Only when the dispatch says `secrets: true` and base's `.neat/recon.yml` names accounts or seeds, or a `branch` or `staging` database, the worker asks `testData.url` for exactly those names with the run's credential. A `422` is the control plane ending the run itself as `unknown` with `test-data-unavailable`: the worker sends nothing more and exits 0. Any other refusal, or an unreachable route, ends the run `unknown` with `sandbox-unavailable`. The values are read and dropped: the sandbox has no route out and no input for them yet (sandbox-qa.md section 1), so nothing hands them to code under test. Wiring them into the sandbox is its own change, under this rule.
5. **The gate decides the conditions.** The worker runs `neat gate --sandbox --base <base> --head <head> --json` in the checkout as a child process with fixed arguments, no shell, and an environment carrying no credential of the run. The child gets the time left to the deadline less a reserve kept for the terminal callback, and is killed at it; then the run ends with `budget`. A gate that prints no parseable run record ends it with `sandbox-unavailable`.
6. **Required is `oracle`, non-required is `agent`.** Each of the gate's conditions becomes a callback condition `{ name, status, source }`. A condition the gate ran as a non-required provider (the run record's `advisory`, no-regression-gate.md section 5) is `agent`; every other is `oracle`. So the control plane's rule 7 reads the gate's own split. A condition the control plane can't take (a name outside its `ident()`, or one past its 200) is never silently left out: the worker keeps 199 and adds `worker:conditions-dropped` as an `unknown` `oracle` condition, so what remains can't derive `passed`. The directives go with their code and the nodes the control plane's `name()` takes; one left with no node is dropped, since a directive never decides the verdict.
7. **The worker never asserts a verdict.** Its callbacks carry a phase (`plan`, `exercise`, `judge`) or `completed: true`, conditions, directives and at most a reason from the worker set (`budget`, `sandbox-unavailable`, `teardown-failed`). Each callback names the revision it was written against: the dispatch's, then each answer's. A 409 that names the current revision is retried once with it.
8. **Evidence is scrubbed and capped.** The gate run's sandbox section is uploaded once as `request-evidence` after core's credential scrub (`scrubRecord`), and only when it is within the control plane's 25 MB cap. An upload that fails changes no condition.
9. **Exit code.** 0 when the terminal callback was taken, 1 when it wasn't (the reconciler then ends the run), 2 for a usage error and 64 for an unreadable dispatch or a missing credential. The VM powers off when the process exits.

## Why

The control plane can only be as honest as what reaches it. A worker that reports the gate's own conditions, split the way the gate split them, cannot produce a verdict the gate wouldn't have; a worker that ends every short path with a named reason cannot leave a run reading as a pass. Keeping the credential out of the gate's environment means code under test, which runs below the gate, never sees it.
