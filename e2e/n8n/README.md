# e2e/n8n, a repo of workflows and the n8n that runs them

This is #1910 step 11 and #1911 steps 7 and 8. It starts a real n8n on a small repo of workflow exports, checks what NEAT holds against what n8n itself recorded, asks the same questions an agent would over MCP, and then has the gate judge three changes.

```bash
npx turbo build --filter=@neat.is/core... --filter=@neat.is/mcp...
node e2e/n8n/run.mjs              # exit code = number of failed checks
node e2e/n8n/run.mjs live         # n8n, the connector and MCP: about a minute
node e2e/n8n/run.mjs gate         # the three gate runs: about two minutes each
```

Needs Docker and port 15678 free (`N8N_PORT` moves it). Use a current Docker Engine: Debian 12's own `docker.io` package (20.10) can't pull `n8nio/n8n:3.4.4` and fails with `failed to register layer: ... archive/tar: invalid tar header`, while Docker CE 29.10 from Docker's own apt repository runs both halves (#2307's staging run). The gate builds images, so it needs Docker Hub and Debian's apt mirror. `KEEP=1` keeps the temp folder. The n8n image is the one the gate uses, read from `packages/core/src/sandbox/n8n-plan.ts`.

## The system

A temp git repo, `shop-automation`, with four exports:

| Workflow | Shape | Live | In the gate |
|---|---|---|---|
| Order intake | webhook, HTTP request, Set | yes | a `cases` entry in `.neat/qa.json` |
| Nightly report | schedule, HTTP request, Code, Execute Workflow | yes, every 5 seconds | `n8n-workflows` |
| Send receipt | sub-workflow trigger, HTTP request | yes, called by the report | through its caller |
| Weekly digest | schedule, Slack | never published | `n8n-workflows` |

The workflows call `orders.shop.example`, a small HTTP server on the same Docker network. An order with no quantity gets a 500 whose message repeats the customer's email and a token, so there's something in n8n's error that NEAT must not keep. In the gate, `.neat/stubs.json` answers for that host and for Slack.

The live n8n gets its owner account and API key through the same endpoints its setup page uses. The key can only read workflows and executions.

## What it checks

- Every workflow and step in the exports is in the graph, and nothing is OBSERVED before the connector is added.
- `neat connector add n8n` authenticates, and the daemon polls.
- After five good orders and two bad ones, NEAT's OBSERVED run and error counts for each step of "Order intake" equal a tally made here from n8n's execution API. The other two workflows keep running on the schedule, so for them it checks that every step is OBSERVED.
- Each connection in a published workflow is both EXTRACTED and OBSERVED. The unpublished one is EXTRACTED only.
- The two failures are incidents on "Save order", at its line in the export.
- The email, the token and the API key are in none of NEAT's files and in nothing it serves, while n8n's own API still returns the first two.
- `get_incident_history`, `get_incident_card`, `get_root_cause`, `get_observed_dependencies`, `get_blast_radius` and `get_divergences` answer over MCP from the built stdio server.
- The gate: a comment added to the report code passes `n8n-workflows` and the webhook case. Reading the wrong field in that code fails `n8n-workflows` and names the step. Moving the webhook to another path fails the case.

Gaps that need a ruling or a fix elsewhere print as `KNOWN` and don't fail the run:

- **The incident card doesn't give the API's reason.** n8n's message for the failed step is "The service was not able to process your request". The API's own words are in `n8n.error.description` on the incident, scrubbed, and the card doesn't show them.
- **Nothing says a workflow has never run.** The weekly digest has no executions, and `get_divergences` doesn't compare n8n steps.

## Cleanup

On exit, including Ctrl-C and failures, the script removes its containers and network, lists anything left with the run's name (it should be empty), stops the daemon and deletes the temp folder. The gate removes its own containers. The base images are kept, the way any Docker run keeps them.
