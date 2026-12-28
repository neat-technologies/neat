# HubSpot connector

Governed by [`../contracts/connectors.md`](../contracts/connectors.md) (ADR-124, and ADR-295 for
the write path and the record scrub) and [`../contracts/connector-config.md`](../contracts/connector-config.md)
(ADR-130). The rulings it builds on are Deniz's, recorded in ADR-295 and on #1913 and #1944.

HubSpot is a CRM. The connector reads a portal's CRM at column grain, keeps a small scrubbed
sample of record values, lists the portal's workflows when it may, and can propose a record
update through the gated write path. Code lives in `packages/core/src/connectors/hubspot/`.

## What it reads

Every CRM object type the token can see (Deniz: "All CRM objects", ADR-295 decision 7):

- the standard types in `HUBSPOT_STANDARD_OBJECT_TYPES` (contacts, companies, deals, tickets,
  products, line items, quotes, leads, the engagement types, and the commerce types), or the
  `objectTypes` option when it is set;
- every custom object type `GET /crm-object-schemas/v3/schemas` returns, archived ones left out.

For each type it calls `GET /crm/v3/properties/{objectType}` and then
`GET /crm/v3/objects/{objectType}?limit=<recordSample>&properties=<names>&archived=false`. A
type that answers 403 or 404 (its scope wasn't granted, or the portal's tier doesn't have it) is
listed as unreadable on the portal node, and the rest of the read still lands. A 403 is also the
poll's warning (`connectors.md` §8), so the connector's status names what HubSpot refused, unless
the granted scopes are known and leave that type out (products without `e-commerce`, say): that is
the grant, not a refusal. A portal that refuses and shows nothing at all fails the poll; it is read
again at the usual interval, and the polls in between report the same failure, unless the token
changed (a reconnect or a renewal), which is read at the next poll.

Workflows come from `GET /automation/v4/flows`, only when a workflow read scope is granted:
`workflows.all.read`, or `automation` on a grant made before HubSpot retired that name (its
granular-scopes migration maps `automation` to `workflows.all.*`). The scope is optional, so its absence is handled: with the granted scopes known (hosted
delivers them), the call is skipped; otherwise a 403 or a 404 from the flows endpoint is read
the same way, and the object types still land. A 403 there is a refusal too, so it joins the warning. The portal node then says
`workflowsRead: false` rather than showing an empty list.

Every call is a GET through the junction (`connectors.md` §2: the poll path stays read-only).
The junction's HubSpot bucket is a 50-request burst with one token every 400ms: at most 75
requests in any 10 seconds and 25 per 10 seconds sustained, under HubSpot's lowest published
burst limit (100 requests per 10 seconds for a Free or Starter portal's private app; 110 per
10 seconds per account for a public OAuth app). A full read costs
about two calls per object type, so the connector reads at most every `readEveryMs` (15 minutes
by default) and a poll in between returns nothing.

## What lands in the graph

| Node | Id | What it carries |
|---|---|---|
| Portal | `infra:hubspot-portal:<portalId>` | `observedSpec`: object types read, unreadable ones, `workflowsRead` and the workflow count |
| Workflow | `workflow:hubspot:<portalId>/<flowId>` | a `WorkflowNode` (ADR-301): `name`, `active`, `keyKind: 'platform-id'`, no `service` or `file`; `observedSpec` holds the flow type, object type and `revisionId` |
| Object type | `infra:hubspot-object:<portalId>/<objectType>` | `columns`: one OBSERVED column per property; `observedSpec`: each property's label, type, field type, group, options and flags, plus the scrubbed record sample |

The name carries the portal so two connected portals never share a node. Column drift never
fires on a `hubspot-object` node, because it carries only the observed side.

Each workflow is owned by its portal through an OBSERVED `portal CONTAINS workflow`, renewed on
every read, and depends on the object type it enrolls through an OBSERVED
`workflow DEPENDS_ON hubspot-object`. So the blast radius of an object type reaches the workflows
that enroll its records, and a workflow's reaches its portal. A workflow a full read no longer
returns is dropped; a read without a workflow read scope drops nothing. A platform-sourced
workflow's edges never raise `missing-extracted` (ADR-301, `divergence-query.md` section 5d). The
flows list carries no actions, so there are no step nodes yet, and no runtime is read, so no
incident lands on a HubSpot workflow yet. The edges from n8n steps to HubSpot objects are #1944
step 3.

## The scrub on every stored string

Deniz ruled the connector may store "Scrubbed record values" (ADR-295 decision 6). Every string
the mapping layer stores, record values, labels, descriptions, option labels and workflow names
alike, passes the full scrub in the ruled order: `redactSecretValues`, then `redactEmails`, then
`redactPhoneNumbers` (`connectors/hubspot/scrub.ts`). Three additions sit on top:

- the credential step also redacts HubSpot's own private-app token format (`pat-<region>-<uuid>`),
  which the shared value scrub doesn't know;
- a property HubSpot types as a phone number has its value replaced whole with `[phone]`, since
  the value scrub misses an unseparated number;
- a property whose name says it holds a credential (`password`, `token`, `api_key` and the like)
  has its value replaced whole with `[REDACTED]`.

Record values are a bounded sample: `recordSample` records per type (5 by default; 0 reads none),
asking for at most `maxSampledProperties` properties by name (100 by default).

## Writes

One operation, `update-record`: set properties on one record of contacts, companies, deals or
tickets, the only HubSpot write scopes (Deniz, ADR-295 decision 11). `hubspotRecordUpdate` builds
the request (target `hubspot:<portalId>:<objectType>:<recordId>`, a summary that names the
property names and never a value), and `runHubspotWrite` sends it through `runGatedConnectorWrite`
with the HubSpot gate and the HubSpot writer, and returns the write's record. The module never
touches the graph.

The HubSpot gate (`connectors/hubspot/gate.ts`) is where the ruling "until that replay exists,
HubSpot writes stay refused" lives. Its `tests` condition comes only from the n8n sandbox replay
(`connectors/hubspot/replay.ts`, ADR-303): the n8n workflows in the scan that read the changed
object are run against a stub, once with the record's current values and once with the proposed
ones, and `tests` passes only when no covered workflow regressed. With no replay handed in, or a
replay that couldn't run, `tests` is `unknown`. Blast radius, no new divergence and security are
`unknown` unless a check is supplied, because what they mean for a CRM write isn't ruled yet, so
every HubSpot write is still refused before any request reaches HubSpot. A fifth condition,
`write-scope`, fails a write outside the four types.

The caller hands that record to `markConnectorWrite` (`connectors/index.ts`, over the ingest
primitive `markNeatWrite`). When the write came back `written`, each node the request named (by
default the object type's node) gets `neatWrite: { writeId, at, provider, operation }` (ADR-295
decision 9). No payload and no credential reach the node or the write log.

## Credential

- **Hosted:** the control plane delivers a freshly minted OAuth access token (about 30 minutes)
  and the scopes the portal granted; the connection's `projectRef` is the portal id
  (`GET /internal/projects/:projectId/connections`, neat-infra#356).
- **Local:** a HubSpot private-app token as `token`, with the portal id as the `portalId` option.

```jsonc
"credential": "$HUBSPOT_TOKEN",
"options": {
  "portalId": "123456",
  "recordSample": 5,            // optional
  "objectTypes": ["contacts"],  // optional; custom objects are always added
  "readEveryMs": 900000         // optional
}
```

## Not yet

- The fixtures in `packages/core/test/fixtures/hubspot/` follow HubSpot's documented response
  shapes and are not a capture from a live portal. A recorded capture from the staging test
  account replaces them.
- HubSpot workflow actions (step nodes) and runtime (executions, so incidents) aren't read.
- An object type that disappears keeps its node and its last spec.
- No writer changes workflows, so the connector never needs the `automation` write.
