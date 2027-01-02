# e2e/practice, may this release go out?

A release goes out when NEAT, packed from the commit being released, **passes a good change to a real app and catches the deliberately broken ones** (ADR-346, neat#2662), and when it says it can't tell about a change nobody could see (ADR-348). The apps here are small, written for this, and belong to nobody.

```bash
npx turbo build
mkdir -p /tmp/neat-packed
npm pack --pack-destination /tmp/neat-packed -w packages/types -w packages/core -w packages/mcp -w packages/claude-skill \
  -w packages/neat.is -w packages/otel-node -w packages/instrumentation-registry
PRACTICE_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/practice node e2e/practice/run.mjs --packages /tmp/neat-packed
```

It needs Docker, `psql`, pnpm and a Postgres database named `practice`, which it empties. `--step truth`, `--step good`, `--step broken`, `--step removed` and `--step bounced` run one part each. Exit 0 means every part asked for is PASS. Logs and NEAT's own answers stay in the printed directory.

## What it asserts

| Step | PASS when | Who says so |
|---|---|---|
| truth | the app without the change, with the good one and with each broken one installs, builds, passes its own tests, and does what `practice.json` says | the running app and `psql`. NEAT isn't installed for this |
| good | `neat gate --sandbox` exits 0, the app started, its routes answered, every case ran and passed, and nothing required failed or is unknown | NEAT's verdict, against `practice.json` |
| broken, removed | the gate doesn't pass, the named case fails, NEAT says it passes without the change and says what went wrong, and nothing else required failed or is unknown | the same |
| bounced | the gate doesn't pass and nothing fails: every case passes, and `routes` is unknown and says that the changed page goes to sign-in | the same |

**FAIL** is NEAT being wrong: a false alarm, a miss, or a catch for a reason that isn't there. **NOT PROVEN** is NEAT not having answered: no verdict, a crash, a timeout, any required check `unknown`, a case that isn't in the evidence, or a package that came from npm and not from the packed build. Only PASS lets a release out. `judge.mjs` holds these rules and `judge.test.mjs` tests them.

## The apps

Each app is a folder: `app/` is the repository NEAT is given, `good.patch`, `broken.patch`, `removed.patch` and `bounced.patch` are the changes, and `practice.json` is what each really does.

| App | Shape | Good change | Broken changes | What NEAT must say |
|---|---|---|---|---|
| `toolshed` | Next.js and a database package in a pnpm monorepo, on Postgres | a new loan gets a due date | the same, written to a column the table doesn't have. It type checks, builds and passes the app's tests, and every new loan answers 500.<br>**removed:** the file of `POST /api/loans` is deleted. Nothing imports it, so it builds and passes the app's tests, and every new loan answers 404.<br>**bounced:** the page of loans sends its visitor to sign-in, which sends them back. The server still answers 200 with the loans in it, so `truth` sees no difference: only a browser does | the case "lend a tool" fails with 500, or 404 for the removed one, and passes without the change. `routes` reports the removed route and doesn't fail for it. For the bounced one, that it can't tell, because `/loans` goes to sign-in |
| a parcel tracker, not built yet | a Node API and a worker with a job queue, on Postgres, and an Expo web client | a status change also queues a message to the receiver | the API queues it under a name the worker doesn't handle. The API still answers 202 and its tests pass, and no message is ever written | the case fails with 0 rows written where the change promises 1, and every other case passes |

The two cover the two ways a change breaks an app: loudly, and without an error anywhere.

## What it doesn't cover

- The sandbox installs a fixed release of `@neat.is/otel-node` from npm (`OTEL_NODE_VERSION`, `recon-oracle-run.ts`), so this doesn't test the candidate's own copy inside the app. `e2e/start-path-images` does.
- It runs the command line. The hosted runner, the GitHub comment and the console aren't in it.
- **A repository that declares no cases, so a green gate doesn't prove NEAT would catch this break there.** `toolshed` says in `neat.json` what a loan must do, and only `cases` gets a database, so that check alone catches the broken change. With the cases taken out, NEAT at 31f0b46d passes it: the routes, pages and traces run with no database, and the missing column isn't reported from the code.
