---
name: production-comparison
description: How a Recon run compares a change with what production uses (neat#2626, ADR-349). The project's daemon answers a short list of the routes and pages production used in the last 30 days, the run carries it in with `neat gate --production <file>`, and `recon-observed-breaks` fails a change that removes or breaks one of them. Says what the list may hold, which environment counts as production, what happens with no data and when NEAT can't read it, and the shape and words of the result.
governs:
  - "packages/types/src/production-comparison.ts"
  - "packages/core/src/production-routes.ts"
  - "packages/core/src/sandbox/production-breaks.ts"
  - "packages/core/test/production-routes.test.ts"
  - "packages/core/test/route-use.test.ts"
  - "packages/types/src/redact/check-agent.ts"
  - "packages/core/test/production-breaks.test.ts"
adr: [ADR-349, ADR-348, ADR-280, ADR-277]
enforcement: [review]
---

# Production comparison contract

A hosted Recon run never had the project's production evidence, so "compared with production" had not run for anyone. This contract gives a run that evidence, and says what it decides with it.

**Off until it is switched on.** Without `--production`, `neat gate` behaves exactly as before, and `neat recon worker` passes it only when the dispatch carries `production`.

## What already exists

- **The observed routes.** A request a service served is an OBSERVED CONTAINS edge to its `RouteNode`, with `lastObserved` and `callCount` ([`otel-ingest.md`](./otel-ingest.md)). It goes STALE after 24 hours and stays in the graph.
- **The production environment.** `readProductionEnv` ([`env-dimension.md`](./env-dimension.md) section 7).
- **Calling what a change removed.** `routes` calls base's removed routes and pages on head's app ([`sandbox-qa.md`](./sandbox-qa.md) section 5, ADR-348). Nothing here calls a route a second time.
- **The way in.** An agent pass's findings already reach the gate by address, file and flag ([`recon-worker.md`](./recon-worker.md) rule 12). The list takes the same way.

## 1. The list

`GET /graph/production-routes` on the project's daemon answers a `ProductionRoutes` (`@neat.is/types`), computed by one pure function, `productionRoutes` (`packages/core/src/production-routes.ts`). It reads the live graph and writes nothing. It takes neither `?env=` nor `?ref=` (400).

- **Which routes.** Every `RouteNode`, pages included, with an OBSERVED or STALE CONTAINS edge in the production environment whose `lastUse` is in the 30 days before the read. STALE counts: a route used two days ago is in use. INFERRED, FRONTIER and EXTRACTED never count.
- **What is use.** A request from anyone or anything but a checker. Ingest keeps it apart from every other request on the edge: `lastUse` is the newest use, `useCount` how many there were, and `useSince` when NEAT began telling the two apart there. `lastObserved` and `callCount` count checks too, and are never read here.
  - **A check is** a request whose user agent is a load balancer's, an orchestrator's or an uptime monitor's health check, or NEAT's own (`isCheckRequest`, `@neat.is/types/redact`). NEAT's Node preload takes the user agent off a span, so it leaves `neat.check: true` in its place ([`sdk-install.md`](./sdk-install.md)).
  - **A route named for health checks** (`/health`, `/healthz`, `/livez`, `/readyz`, `/ping` and their like, as the last part of the path) is never in the list. A page is never read that way, and neither is `/status` or `/live`, which people open.
  - **An edge from before these fields** has no known use, and isn't in the list until it is used again.
- **Which environment.** Only the one the project names as production: `NEAT_PRODUCTION_ENV`, else `productionEnv`, else an environment called `production`. An only environment that is unnamed or called something else is never taken for production. This is stricter than `resolveEnvironment`, which falls back to it.
- **What an entry holds.** `{ service, method, pathTemplate, page?, seenOnly?, calls, lastSeenAt }`. `seenOnly` marks a route no code of the project declares, so its service name comes from the traces alone. `calls` orders the list and is never shown or reported.
- **What it never holds.** A host, a concrete path, a query, a header, a body, an error's text, a setting, a person's data, or an edge or node id.
- **With it.** `environment`, `readAt`, `watchedSince` (the earliest `useSince` of any route in that environment) and `lastSeenAt` (the newest use of any route in it).
- **At most 2,000 routes,** the most called first. `leftOut` counts the rest.
- **No routes is an answer.** `state: 'none'` with a `reason`:
  - `no-production-environment`: the graph has runtime evidence, and none of it in the production environment;
  - `quiet`: production used a route once, and none in the last 30 days;
  - `never-seen`: NEAT has seen no route used in production at all.

## 2. Into the run

- **`neat gate --sandbox --production <file>`** reads the list from a JSON file. A usage error without `--sandbox`, or when the file can't be read or doesn't parse as one of the answers above or `{ "state": "unreadable" }`.
- **The worker** ([`recon-worker.md`](./recon-worker.md) rule 13) fetches it as the run starts, writes it outside the checkout, readable by the worker only, and removes it with the run. Code under test never sees it.
- **`--private-repository`** says the repository is private, and the check then answers in full. Without it the repository counts as public (section 6). A usage error without `--production`.
- **The run's other checks don't read it.** It reaches `recon-observed-breaks` and nothing else.

## 3. What it decides

With `--production`, `recon-observed-breaks` answers from the list and from what `routes` heard, in place of its comparison of run graphs ([`recon-oracles.md`](./recon-oracles.md) section 3), so one removal has one answer. It needs no traffic of its own. `routes` never decides a removal.

**Matching.** An entry is a route base's code declares when the service, the method and the template agree, the template through `normalizePathTemplate`. A handler for every method covers each of them, and a page covers a GET. A HEAD counts as a GET. When an entry is `seenOnly` and its service name is none of the code's, the method and template decide, and only when one service declares them. Any other entry belongs to the service it names, which may be in another of the project's repositories: that one's `/health` is never taken for this one's. An entry base doesn't declare is counted in `notMatched`, never named and never judged.

| For a route production used | Result |
|---|---|
| head's code doesn't declare it, and its app doesn't serve it: a 404, a 405, or for a page the answer it gives any unknown address ([`sandbox-qa.md`](./sandbox-qa.md) section 5 decides) | `removed`: a break |
| head's code doesn't declare it, nothing head declares could answer there (a catch-all, a parameter), and NEAT doesn't call it (a write, a destructive GET) | `removed`: a break, from the code alone |
| head's code doesn't declare it, and its app answers anything else | a move. Judged by its answer, like any route |
| it errors on head, twice, and didn't on base | `breaks`: a break. `routes` fails on it too, and this says production uses it |
| it answers | `works` |
| it was not called, or its answer says nothing | `not-checked`, with a `why` |

- **The `why`s are closed:** `changes-data` (a write), `deletes-data` (a destructive GET), `needs-sign-in` (401 or 403), `page` (the `ui` check opens it), `no-record` (a 404 where NEAT had to make up an id), `fails-already` (it errors on base too), `not-certain` (it errored once, base couldn't be asked, or nothing NEAT heard settles it).
- **A removed route NEAT didn't call** carries `notCalled: true`, and the sentence says NEAT found it in the code and didn't call it. A used one blocks like any other: the ruling makes no exception for a route that changes data.
- **A break is `fail`.** An owner or admin can let it through as they can any failed check, and a repository can set the check to `warn` ([`recon-suite.md`](./recon-suite.md)).
- **A removed route nobody used is never a break.** It is an item with `used: false`, and the sentence gives the time NEAT really watched: 30 days only when it watched for all 30, whole days rounded down when it is less, and no time when `watchedSince` is absent.
- **A used removal fails even when the change removes every route,** and when head's app then no longer starts.
- **When head's app didn't start,** and head still declares a route, there is no comparison: the check is `unknown` with the reason `routes` gave, and no evidence. The run says once why it couldn't start.
- **Nothing checked is never a pass that reads as one.** With no used route checked and no break, the check passes with `empty: 'nothing-to-check'`.

**No production data is not a failure and not a result.** With `state: 'none'` the check isn't in the run, and a run note says it wasn't compared with production.

**NEAT couldn't read it.** With `state: 'unreadable'` the check isn't in the run either, and nothing is blocked. The run says it was NEAT's problem.

## 4. The result

`ProductionComparison` (`@neat.is/types`), one of:

- `{ state: 'compared', environment, readAt, watchedSince?, lastSeenAt, old?, used, checked, working, broken, removed, removedUnused, notMatched, items, itemsLeftOut }`
- `{ state: 'no-data', reason }`, the reason as in section 1
- `{ state: 'unreadable' }`

- **The counts.** `used` is the routes production used that base declares. `checked` is `working + broken + removed`. `removedUnused` is beside them, since no use was lost.
- **`old: true`** when the newest use is more than 7 days before `readAt`.
- **`items`** are `{ method, pathTemplate, page?, used, lastSeenAt?, result, notCalled?, why? }`, at most 50: used removals, breaks, unused removals, what wasn't checked, what works, each group by how much production calls it. **No call count leaves the gate.**
- It is `recon-observed-breaks`' evidence in the gate run. The worker sends it as `productionComparison`, and absent when there was no comparison to make.

## 5. The words

Approved 2027-01-02. They are NEAT's only words for this: on the hosted page, behind sign-in, and in the gate's detail for a private repository. What a public one shows is section 6. The first two are never mixed up: one says there is nothing to compare with, the other that NEAT failed.

| When | What it says |
|---|---|
| no production data | It wasn't compared with production. |
| NEAT couldn't read it | NEAT couldn't read your production data this time, so it didn't compare this change with production. That's ours to fix. |
| the data is old | The newest production data NEAT has is 12 days old, so this comparison can miss recent use. |
| some routes weren't checked | NEAT checked 8 of the 11 routes used in production. Not checked: 2 that would change data, 1 behind a sign-in. |
| none of them is in this code | NEAT couldn't match the routes used in production to this code, so it couldn't compare them. |
| removed and used | This change removes `GET /orders`. It was last used in production 2 hours ago. An owner or admin can let it through. |
| a removed page | This change removes the page `/orders`. (and as above) |
| removed, and not called | This change removes `POST /orders`. NEAT found this in the code and didn't call it. It was last used in production 2 hours ago. An owner or admin can let it through. |
| breaks, and is used | This change breaks `GET /orders`. It was last used in production 2 hours ago. |
| removed and unused | This change also removes `GET /old-export`. NEAT saw no one use it in production in the last 30 days. |
| removed and unused, watched for less | This change also removes `GET /old-export`. NEAT saw no one use it in production in the last 3 days, which is as long as it has watched. |

## 6. What a public repository shows

What production uses is private to the customer, and a public repository's pull requests can be read by anyone. **Nothing NEAT posts to GitHub there says that production uses a route, when it was last used, or how many used routes were checked:** not a comment, a check's text or an annotation. Nor does it say that nobody uses one, or how old the data is.

| What the check found | On a public repository |
|---|---|
| a used route is removed | This change removes a route your app needs. An owner or admin can let it through. See NEAT for details. |
| removed, and NEAT called none of them | This change removes a route your app needs. NEAT found this in the code and didn't call it. An owner or admin can let it through. See NEAT for details. |
| a used route breaks | This change breaks a route your app needs. See NEAT for details. |
| no break, whatever it checked | NEAT found nothing here that blocks this change. See NEAT for details. |

- **Private only when NEAT knows it is.** A public repository, and one whose visibility NEAT can't tell, both get these words.
- **No route is named and nothing is counted,** so several read like one.
- **Every pass reads the same.** Its coverage note is "See NEAT for details", with `empty: 'nothing-to-check'` even when something was checked: telling the two apart would say whether any used route was. It claims less than NEAT did, never more.
- **The two sentences for no data and for data NEAT couldn't read** say nothing about a route, and are the same everywhere.
- **The full answer is the result of section 4.** It goes to NEAT alone, and the signed-in page writes section 5 from it. Whoever draws it on GitHub follows this section. `neat gate --json` prints the result to whoever ran it, so its output doesn't belong in a public log.
- **What the block itself gives away.** A failed check beside a pull request that removes one route lets a reader work out that the route matters. Nothing short of not blocking would hide that.

## Not in this step

- **Production's calls to databases and other services.** They need the two run graphs, and come after this.
- **Who called.** NEAT can't tell a customer from a crawler, so a crawler counts as use. A check it can't recognise counts as use too: an unnamed probe on an ordinary route, sent through a preload from before `neat.check`.

## Evidence

- `packages/core/test/production-routes.test.ts`: a STALE route inside 30 days and one outside; staging alone; an unnamed environment alone; each `reason`; the cap; no id, host or concrete path in the answer.
- `packages/core/test/route-use.test.ts`, from a span to the list: a check after a use, checks alone, a span that arrives late. `packages/otel-node/test/check-mark.test.ts`: the mark, and no user agent.
- `packages/core/test/production-breaks.test.ts`: each row of section 3's table, the service-name fallback, every route removed, an app that doesn't start, no data, unreadable.
- The same file, for section 6: private, public and not known, each with a used removal, a break, an unused removal and nothing checked. `packages/core/test/recon-worker.test.ts`: what the worker passes on for each.
- The practice app, with made-up production data: a change that removes a used route is caught, and the same change to an unused one is only mentioned.
