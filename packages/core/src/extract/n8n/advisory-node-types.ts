// Which n8n node types an n8n security advisory is about (security-card.md §2f, ADR-293
// decision 10). ADR-293 names this file `.json`; it is a module for the reason hosts.ts
// is: it ships in the bundle with no asset to copy, and the entries can be typed.
//
// Closed and curated by reading each advisory. An id is here only when the advisory's own
// summary or details puts the flaw in what a node it names does. `says` quotes the words
// that do, so an entry can be checked without opening OSV. An id that isn't here leaves
// its card as it was. Read from the 175 records OSV's npm export held on
// 2026-12-22 for n8n, n8n-nodes-base, n8n-workflow, @n8n/n8n-nodes-langchain and
// @n8n/task-runner, with every node name resolved to its type in the published packages
// (n8n-nodes-base 3.4.4 and 1.121.68, @n8n/n8n-nodes-langchain 3.4.4 and 1.122.73).
//
// Close calls left out, because the advisory puts the flaw in the platform:
//   GHSA-v364-rw7m-3263, GHSA-gfvg-qv54-r4pc: a node is named only in the workaround.
//   GHSA-49mx-fj45-q3p6, GHSA-jjpj-p2wh-qf23, GHSA-xvh5-5qg4-x9qp, GHSA-9cmh-xcqm-5hqr:
//     the JavaScript task runner, not what a Code step does with it.
//   GHSA-q5f4-99jv-pgg5: the webhook handler's XML parser. The Git node is only chained to.
//   GHSA-cj9h-qx8g-pq2g: the credential check. Execute Sub-workflow carries the payload.
//   GHSA-q5xf-xhwf-cwqf: the OAuth consent flow in front of the MCP Server Trigger.
//   GHSA-35jj-42hp-8gmq: the /chat route, which resumes any waiting node.
//   GHSA-qpq4-pw7f-pp8w, GHSA-p3rg-hrf9-w9gj: what the editor renders.
//   GHSA-7hgx-277f-7vmg: a workflow attached to an Agent, naming no node type.
//   GHSA-64xh-79j6-r5v8: "Several AI/LLM nodes", naming none.
// Withdrawn duplicates are left out too: their range has no fixed version, so they match
// releases that hold the fix, and the advisory they duplicate is here in its own right.

export interface N8nAdvisoryNodes {
  // Node type strings, as an export's `type` spells them.
  types: readonly string[]
  // The only typeVersions affected, for a type the advisory limits to some. A type not
  // named here is affected at every typeVersion.
  typeVersions?: Readonly<Record<string, readonly number[]>>
  // The mode, operation or option the advisory is about, where it names one. NEAT doesn't
  // read it from the step, and the card says so.
  needs?: string
  // The advisory's own words, verbatim.
  says: string
  // What the advisory also names that no type here covers.
  notCovered?: string
}

// A node marked `usableAsTool` also exists as `<type>Tool`, which n8n generates from the
// same class, so both are listed (n8n-workflow names `httpRequestTool` and `dataTableTool`
// among them). Version 1 of MySQL and Postgres isn't marked, so it has no Tool type.
const CHAT_TRIGGER = ['@n8n/n8n-nodes-langchain.chatTrigger'] as const
const CODE = ['n8n-nodes-base.code'] as const
const FORM_TRIGGER = ['n8n-nodes-base.formTrigger'] as const
const FORMS = ['n8n-nodes-base.form', 'n8n-nodes-base.formTrigger'] as const
const GIT = ['n8n-nodes-base.git', 'n8n-nodes-base.gitTool'] as const
const GITHUB_TRIGGER = ['n8n-nodes-base.githubTrigger'] as const
const HTTP_REQUEST = ['n8n-nodes-base.httpRequest', 'n8n-nodes-base.httpRequestTool'] as const
const MERGE = ['n8n-nodes-base.merge'] as const
const RESPOND_TO_WEBHOOK = ['n8n-nodes-base.respondToWebhook'] as const
const SNOWFLAKE = ['n8n-nodes-base.snowflake', 'n8n-nodes-base.snowflakeTool'] as const
const XML = ['n8n-nodes-base.xml'] as const

const PYTHON = "the Code node's Python language"
const MERGE_SQL = "the Merge node's SQL Query mode"

export const N8N_ADVISORY_NODE_TYPES: Readonly<Record<string, N8nAdvisoryNodes>> = {
  // ── Git ──
  'GHSA-xgp7-7qjq-vg47': {
    types: GIT,
    needs: "the Git node's Commit operation on a cloned repository",
    says: 'the subsequent use of the Commit operation in the Git Node can inadvertently trigger the hook’s execution',
  },
  'GHSA-wpqc-h9wp-chmq': {
    types: GIT,
    needs: "the Git node's Add Config operation",
    says: 'The n8n Git node allows workflows to set arbitrary Git configuration values through the _Add Config_ operation.',
  },
  'GHSA-9g95-qf3f-ggrw': {
    types: GIT,
    says: 'Vulnerabilities in the Git node allowed authenticated users with permission to create or modify workflows to execute arbitrary system commands',
  },
  'GHSA-57g9-58c2-xjg3': {
    types: GIT,
    needs: "the Git node's Push operation",
    says: "inject CLI flags on the Git node's Push operation",
  },
  'GHSA-5xp3-2w67-427v': {
    types: GIT,
    needs: "the Git node's Clone and Push operations",
    says: "supply a local filesystem path as the source repository in the Git node's Clone operation, or as the target repository in the Push operation",
  },
  'GHSA-g3r5-9h93-4j2c': {
    types: GIT,
    needs: "the Git node's Clone operation",
    says: "A TOCTOU race condition in the Git node's `clone` operation",
  },
  'GHSA-gf29-4f56-r2jf': {
    types: GIT,
    needs: "the Git node's Fetch, Pull and Push Tags operations",
    says: "could use the Git node's fetch, pull, or push-tags operations to bypass the repository-path containment checks",
  },
  'GHSA-rcv6-pvrj-4xcg': {
    types: GIT,
    says: 'Using the Git node, under the default `git` security settings, by staging a crafted local repository, an attacker could cause `git` to run hooks',
  },
  'GHSA-j535-v25q-vx3q': {
    types: GIT,
    needs: "the Git node's Clone operation",
    says: "The Git node's clone operation matched the destination path against the default `N8N_BLOCK_FILE_PATTERNS` expression",
  },
  'GHSA-qgpw-8g46-w95v': {
    types: GIT,
    needs: "the Git node's Fetch and Pull operations after an upstream is set",
    says: 'The Git node validated the repository that a fetch or pull targeted, but `setUpstream` wrote a `branch.<name>.remote` value into the repository\'s own configuration without validating it.',
  },

  // ── Code. Only advisories about the Python sandbox a Python Code step runs in, or the legacy JavaScript mode. ──
  'GHSA-62r4-hw23-cc8v': {
    types: CODE,
    needs: PYTHON,
    says: 'A sandbox bypass vulnerability exists in the Python Code Node that uses Pyodide.',
  },
  'GHSA-j4p8-h8mh-rh8q': {
    types: CODE,
    needs: "the Code node's JavaScript language, on an instance that runs it without task runners",
    says: 'authenticated users with workflow editing access can invoke internal helper functions from within the Code node',
  },
  'GHSA-8398-gmmx-564h': {
    types: CODE,
    needs: PYTHON,
    says: 'A vulnerability in the Python Code node allows authenticated users to break out of the Python sandbox environment',
  },
  'GHSA-mmgg-m5j7-f83h': {
    types: CODE,
    needs: PYTHON,
    says: 'could use the Python Code node to escape the sandbox',
  },
  'GHSA-44v6-jhgm-p3m4': {
    types: CODE,
    needs: PYTHON,
    says: 'permission to create or modify workflows containing a Python Code Node could escape the sandbox',
  },
  'GHSA-9pq8-m8gp-4p53': {
    types: CODE,
    needs: PYTHON,
    says: 'permission to create or modify workflows containing a Python Code Node could escape the sandbox',
  },
  'GHSA-jwm3-qcfw-c5pp': {
    types: CODE,
    needs: PYTHON,
    says: 'workflows containing a Python Code node could bypass the AST security validator',
  },

  // ── Merge ──
  'GHSA-hv53-3329-vmrm': {
    types: MERGE,
    needs: MERGE_SQL,
    says: "A vulnerability in the Merge node's SQL Query mode",
  },
  'GHSA-wxx7-mcgf-j869': {
    types: MERGE,
    needs: MERGE_SQL,
    says: "could leverage the Merge node's SQL query mode to execute arbitrary code",
  },
  'GHSA-58qr-rcgv-642v': {
    types: MERGE,
    needs: MERGE_SQL,
    says: 'could use the Merge node\'s "Combine by SQL" mode to read local files on the n8n host',
  },
  'GHSA-9c38-2mcm-q7f7': {
    types: MERGE,
    needs: MERGE_SQL,
    says: "could pollute the sandbox used by the Merge node's SQL Query mode",
  },

  // ── HTTP and files ──
  'GHSA-2xcx-75h9-vr9h': {
    types: HTTP_REQUEST,
    needs: 'an HTTP Request credential whose allowed domains use a wildcard',
    says: "A vulnerability in the HTTP Request node's credential domain validation",
  },
  'GHSA-c8xv-5998-g76h': {
    types: HTTP_REQUEST,
    needs: "the HTTP Request node's pagination",
    says: 'could achieve global prototype pollution via an unvalidated pagination parameter in the HTTP Request node',
  },
  'GHSA-q3j5-8vrg-4p9q': {
    types: HTTP_REQUEST,
    needs: "the HTTP Request node's pagination expression with a shared credential, on an instance that uses the vm expression engine",
    says: "could read credential-populated headers exposed via the `$request` object inside an HTTP Request node's pagination expression",
  },
  'GHSA-6qc9-mqvw-jg7x': {
    types: HTTP_REQUEST,
    needs: 'an HTTP Request node whose credential type is set by an expression',
    says: 'Credential Authorization Bypass via Expression in HTTP Request Node `genericAuthType`',
  },
  'GHSA-gq66-9cw5-j5jm': {
    types: ['n8n-nodes-base.graphql', 'n8n-nodes-base.graphqlTool'],
    needs: 'a GraphQL credential restricted to some domains',
    says: 'The GraphQL node did not enforce the "Allowed HTTP Request Domains" restriction on HTTP-based credentials',
  },
  'GHSA-rm2v-h48j-895m': {
    types: ['n8n-nodes-base.securityScorecard', 'n8n-nodes-base.securityScorecardTool'],
    needs: "the SecurityScorecard node's report download operation",
    says: "could configure the SecurityScorecard node's report download operation to target an attacker-controlled URL",
  },
  'GHSA-ggjm-f3g4-rwmm': {
    types: ['n8n-nodes-base.readWriteFile'],
    says: 'A symlink traversal vulnerability was discovered in the `Read/Write File` node in n8n.',
  },
  'GHSA-x2mw-7j39-93xq': {
    types: ['n8n-nodes-base.readWriteFile'],
    needs: 'writing a file with the Read/Write Files from Disk node and then running a git operation',
    says: 'could chain the Read/Write Files from Disk node with git operations to achieve remote code execution',
    notCovered: 'the "git operations" it is chained with, which name no node',
  },
  'GHSA-jqpw-qww5-cj4c': {
    types: ['n8n-nodes-base.compression', 'n8n-nodes-base.compressionTool'],
    needs: "the Compression node's Decompress operation",
    says: "The Compression node's Decompress operation expanded attacker-controlled archives into memory",
  },
  'GHSA-xmc9-4f2h-jf9c': {
    types: ['n8n-nodes-base.editImage'],
    says: 'The n8n Edit Image node passed its output format to the underlying image library without validation',
  },
  'GHSA-m82q-59gv-mcr9': {
    types: ['n8n-nodes-base.ssh'],
    needs: "the SSH node's file upload",
    says: 'transfer them to remote servers via the SSH node without validating their metadata',
  },
  'GHSA-365g-vjw2-grx8': {
    types: ['n8n-nodes-base.executeCommand', 'n8n-nodes-base.executeCommandTool'],
    says: 'The `Execute Command` node in n8n allows execution of arbitrary commands on the host system where n8n runs.',
  },
  'GHSA-2vx9-7wpg-88jq': {
    types: ['n8n-nodes-base.executeWorkflow'],
    needs: "the Execute Workflow node's local file source",
    says: "The `ExecuteWorkflow` node's `localFile` source option read workflow files from disk without applying checks enforced by other file-reading nodes.",
  },
  'GHSA-vhf8-cg2h-cg3p': {
    types: ['@n8n/n8n-nodes-langchain.mcpClient'],
    says: 'the MCP Client node sent requests to a user-supplied endpoint without routing them through that protection',
    notCovered: 'the MCP Client Tool, a separate node (mcpClientTool) the advisory does not name',
  },
  'GHSA-2x35-3fw4-9jr4': {
    types: ['n8n-nodes-base.emailSend', 'n8n-nodes-base.emailSendTool'],
    needs: 'a Send Email body that maps untrusted input',
    says: 'The n8n Send Email node did not enforce that its message fields were strings',
  },

  // ── Data transforms ──
  'GHSA-mxrg-77hm-89hv': {
    types: [...XML, 'n8n-nodes-base.gSuiteAdmin', 'n8n-nodes-base.gSuiteAdminTool'],
    says: 'Prototype Pollution in XML and GSuiteAdmin node parameters lead to RCE',
  },
  'GHSA-hqr4-h3xv-9m3r': {
    types: XML,
    says: 'could achieve global prototype pollution via the XML Node',
  },
  'GHSA-wrwr-h859-xh2r': {
    types: XML,
    says: 'could bypass the patch for GHSA-hqr4-h3xv-9m3r in the XML node',
  },
  'GHSA-xwx6-jjhv-84p8': {
    types: ['n8n-nodes-base.set'],
    needs: 'an Edit Fields (Set) node whose field names use dot notation',
    says: 'The Edit Fields (Set) node assigned output fields through a dot-notation path setter without restricting the field name',
  },

  // ── Databases and directories ──
  'GHSA-f3f2-mcxc-pwjx': {
    types: [
      'n8n-nodes-base.mySql',
      'n8n-nodes-base.mySqlTool',
      'n8n-nodes-base.postgres',
      'n8n-nodes-base.postgresTool',
      'n8n-nodes-base.microsoftSql',
      'n8n-nodes-base.microsoftSqlTool',
    ],
    needs: 'a table or column name taken from input',
    says: 'the MySQL, PostgreSQL, and Microsoft SQL nodes did not escape identifier values when constructing queries',
  },
  'GHSA-hp3c-vfpm-q4f7': {
    types: [...SNOWFLAKE, 'n8n-nodes-base.mySql'],
    typeVersions: { 'n8n-nodes-base.mySql': [1] },
    needs: 'a table name, column name or update key taken from input',
    says: 'did not cover the Snowflake node or the legacy MySQL v1 node',
  },
  'GHSA-hwmj-qg4v-cvg9': {
    types: ['n8n-nodes-base.mySql'],
    typeVersions: { 'n8n-nodes-base.mySql': [1] },
    needs: "the MySQL v1 node's Execute Query operation with an expression in the query",
    says: "The legacy MySQL v1 node's `executeQuery` operation substitutes evaluated `{{ ... }}` expression values directly into the raw SQL string",
  },
  'GHSA-c37g-w77q-m4vp': {
    types: ['n8n-nodes-base.postgres', 'n8n-nodes-base.timescaleDb', 'n8n-nodes-base.timescaleDbTool'],
    typeVersions: { 'n8n-nodes-base.postgres': [1] },
    says: "could supply a crafted parameters to the TimescaleDB and/or legacy Postgres v1 node's",
  },
  'GHSA-x6p3-m6h9-fx7r': {
    types: ['n8n-nodes-base.microsoftSql', 'n8n-nodes-base.microsoftSqlTool'],
    needs: "the Microsoft SQL node's table parameter",
    says: 'could achieve global prototype pollution via the Microsoft SQL node by supplying a crafted value as the table parameter',
  },
  'GHSA-652q-gvq3-74qv': {
    types: SNOWFLAKE,
    needs: "the Snowflake node's Execute Query operation with an expression in the query",
    says: "The n8n Snowflake node's Execute Query operation interpolated expression values directly into the SQL string",
  },
  'GHSA-r6jc-mpqw-m755': {
    types: ['n8n-nodes-base.oracleDatabase', 'n8n-nodes-base.oracleDatabaseTool'],
    needs: "the Oracle Database node's select operation with a Limit taken from input",
    says: "A flaw in the Oracle Database node's select operation allowed user-controlled input passed into the `Limit` field",
  },
  'GHSA-mp4j-h6gh-f6mp': {
    types: ['n8n-nodes-base.seaTable', 'n8n-nodes-base.seaTableTool'],
    needs: "the SeaTable node's row search and row get operations with input from an expression",
    says: "A flaw in the SeaTable node's `row:search` and `row:get` operations",
  },
  'GHSA-jpq7-226w-6cxx': {
    types: ['n8n-nodes-base.mongoDb', 'n8n-nodes-base.mongoDbTool'],
    needs: "the MongoDB node's Find And Replace operation",
    says: "could supply a malicious filter value in the MongoDB node's Find And Replace operation",
  },
  'GHSA-98c2-4cr3-4jc3': {
    types: ['n8n-nodes-base.dataTable', 'n8n-nodes-base.dataTableTool'],
    needs: "the Data Table node's Get operation ordered by an expression",
    says: 'could exploit a SQL injection vulnerability in the Data Table Get node',
  },
  'GHSA-jqwr-vx3p-r266': {
    types: ['n8n-nodes-base.postgresTrigger'],
    says: 'The Postgres Trigger node interpolated user-supplied identifier parameters (channel, function, and trigger names) into SQL statements without proper escaping',
  },
  'GHSA-f2cp-m7mv-8jpv': {
    types: [
      'n8n-nodes-base.elasticsearch',
      'n8n-nodes-base.elasticsearchTool',
      'n8n-nodes-base.elasticSecurity',
      'n8n-nodes-base.elasticSecurityTool',
    ],
    says: 'The Elasticsearch and ElasticSecurity nodes built REST endpoints by interpolating user-provided identifiers straight into the request path.',
  },
  'GHSA-w83q-mcmx-mh42': {
    types: ['n8n-nodes-base.ldap', 'n8n-nodes-base.ldapTool'],
    needs: "the LDAP node's search parameters with input from an expression",
    says: "A flaw in the LDAP node's filter escape logic",
  },

  // ── Webhooks, forms and chat ──
  'GHSA-w96v-gf22-crwp': {
    types: ['n8n-nodes-base.webhook'],
    needs: "the Webhook node's IP whitelist option",
    says: 'The Webhook node’s IP whitelist validation performed partial string matching instead of exact IP comparison.',
  },
  'GHSA-58jc-rcg5-95f3': {
    types: RESPOND_TO_WEBHOOK,
    needs: 'a Respond to Webhook node that returns HTML',
    says: 'A stored Cross-Site Scripting (XSS) vulnerability may occur in n8n when using the “Respond to Webhook” node.',
  },
  'GHSA-v733-mwr6-fgcm': {
    types: RESPOND_TO_WEBHOOK,
    needs: 'a Respond to Webhook node that returns binary content',
    says: 'could configure a `Respond to Webhook` node to serve binary content with an attacker-controlled `Content-Type`',
  },
  'GHSA-2p9h-rqjw-gm92': {
    types: [
      ...FORM_TRIGGER,
      ...CHAT_TRIGGER,
      'n8n-nodes-base.webhook',
      '@n8n/n8n-nodes-langchain.chat',
      '@n8n/n8n-nodes-langchain.chatTool',
    ],
    says: 'various nodes (Form Trigger node, Chat Trigger node, Send & Wait node, Webhook Node, and Chat Node)',
    notCovered: '"Send & Wait node", which is an operation many app nodes offer and not a node type',
  },
  'GHSA-hfmv-hhh3-43f2': {
    types: FORM_TRIGGER,
    needs: "the Form Trigger node's HTML element",
    says: "specifically in the **Form Trigger** node's **HTML form element**",
  },
  'GHSA-q4fm-pjq6-m63g': {
    types: FORM_TRIGGER,
    needs: "the Form Trigger node's custom CSS",
    says: "could exploit a flaw in the Form Trigger node's CSS sanitization to store a cross-site scripting (XSS) payload",
  },
  'GHSA-75g8-rv7v-32f7': {
    types: FORMS,
    needs: 'a form field that starts with = and shows a value an earlier submission gave',
    says: "A second-order expression injection vulnerability existed in n8n's Form nodes",
  },
  'GHSA-w673-8fjw-457c': {
    types: FORMS,
    says: 'could configure a Form Node with an unsanitized HTML description field',
  },
  'GHSA-v2x8-97xq-8xrr': {
    types: CHAT_TRIGGER,
    says: 'An arbitrary file upload vulnerability in the Chat Trigger component of N8N',
  },
  'GHSA-mvh4-2cm2-6hpg': {
    types: CHAT_TRIGGER,
    needs: "the Chat Trigger node's initial messages with public access on",
    says: 'was identified in the `@n8n/n8n-nodes-langchain.chatTrigger` node in n8n',
  },
  'GHSA-jh8h-6c9q-7gmw': {
    types: CHAT_TRIGGER,
    needs: "the Chat Trigger node's n8n User Auth authentication",
    says: 'When the Chat Trigger node is configured with n8n User Auth authentication, the authentication check could be circumvented.',
  },
  'GHSA-3c7f-5hgj-h279': {
    types: CHAT_TRIGGER,
    needs: "the Chat Trigger node's custom CSS",
    says: 'could inject malicious JavaScript into the Custom CSS field of the Chat Trigger node',
  },
  'GHSA-f77h-j2v7-g6mw': {
    types: CHAT_TRIGGER,
    needs: "the Chat Trigger node's hosted chat with authentication set to None",
    says: "The `/chat` WebSocket endpoint used by the Chat Trigger node's Hosted Chat feature did not verify that an incoming connection was authorized",
  },
  'GHSA-42h7-m79w-wvg5': {
    types: CHAT_TRIGGER,
    says: "could inject arbitrary JavaScript into the Chat Trigger's generated page by setting a malicious `webhookId`",
  },

  // ── App triggers that didn't check who called ──
  'GHSA-jf52-3f2h-h9j5': {
    types: ['n8n-nodes-base.stripeTrigger'],
    says: 'An authentication bypass in the Stripe Trigger node allows unauthenticated parties to trigger workflows by sending forged Stripe webhook events.',
  },
  'GHSA-mqpr-49jj-32rc': {
    types: GITHUB_TRIGGER,
    says: 'An attacker who knows the webhook URL of a workflow using the GitHub Webhook Trigger node could send unsigned POST requests',
  },
  'GHSA-5m98-cgcr-xx3q': {
    types: GITHUB_TRIGGER,
    needs: 'a GitHub Trigger that took over a webhook GitHub already had',
    says: 'the node adopted the remote hook but kept only its id and events, discarding the secret it had generated',
  },
  'GHSA-38c7-23hj-2wgq': {
    types: ['n8n-nodes-base.zendeskTrigger'],
    says: 'An attacker who knows the webhook URL of a workflow using the ZendeskTrigger node could send unsigned POST requests',
  },
  'GHSA-jvc7-762p-3743': {
    types: ['@n8n/n8n-nodes-langchain.microsoftAgent365Trigger', 'n8n-nodes-base.stripeTrigger'],
    says: 'The `MicrosoftAgent365Trigger` and `StripeTrigger` node did not validate that inbound requests.',
  },
  'GHSA-h86q-fx34-gfjr': {
    types: [
      'n8n-nodes-base.facebookTrigger',
      'n8n-nodes-base.facebookLeadAdsTrigger',
      'n8n-nodes-base.whatsAppTrigger',
      'n8n-nodes-base.microsoftTeamsTrigger',
    ],
    says: 'An endpoint in the Meta and Microsoft Teams trigger nodes reflects a query parameter into the HTTP response without sanitization',
  },

  // ── AI ──
  'GHSA-fvfv-ppw4-7h2w': {
    types: ['@n8n/n8n-nodes-langchain.guardrails'],
    says: 'An end user interacting with a workflow that uses the Guardrail node could craft an input that bypasses the default guardrail instructions.',
  },
  'GHSA-34ff-336r-5q23': {
    types: ['@n8n/n8n-nodes-langchain.lmChatOpenAi'],
    needs: 'an OpenAI credential restricted to some domains',
    says: "The OpenAI Chat Model node checked a custom base URL against the credential's allowed-domains configuration before sending a request, but the model-search dropdown did not.",
  },
  'GHSA-89gh-3pgc-v5h2': {
    types: [
      '@n8n/n8n-nodes-langchain.lmChatOpenAi',
      '@n8n/n8n-nodes-langchain.lmChatAnthropic',
      '@n8n/n8n-nodes-langchain.lmChatLemonade',
      '@n8n/n8n-nodes-langchain.lmLemonade',
    ],
    needs: 'a model credential with custom headers',
    says: 'Custom HTTP headers configured in credentials for certain LLM sub-nodes (including OpenAI, Anthropic, and Lemonade)',
    notCovered: 'the other "certain LLM sub-nodes", which it does not name',
  },
}

/** What the map holds for an advisory, looked up by its id and every alias folded into it. */
export function n8nAdvisoryNodes(ids: readonly string[]): N8nAdvisoryNodes[] {
  return [...new Set(ids)].sort().flatMap((id) => (Object.hasOwn(N8N_ADVISORY_NODE_TYPES, id) ? [N8N_ADVISORY_NODE_TYPES[id]!] : []))
}

/** Whether an entry covers a step of this type and typeVersion. */
export function coversStep(entry: N8nAdvisoryNodes, stepType: string | undefined, typeVersion: number | undefined): boolean {
  if (stepType === undefined || !entry.types.includes(stepType)) return false
  const only = entry.typeVersions?.[stepType]
  return !only || (typeVersion !== undefined && only.includes(typeVersion))
}
