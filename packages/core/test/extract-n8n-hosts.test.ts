import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { stepQualname } from '../src/extract/n8n/index.js'
import { literalHost, stepHosts, webhookRoute, N8N_VENDOR_HOSTS } from '../src/extract/n8n/hosts.js'
import { EdgeType, NodeType, extractedEdgeId, frontierId, routeId, serviceId, symbolId, type N8nStep, type SymbolNode } from '@neat.is/types'

// Outbound hosts and webhook routes of n8n steps (static-extraction.md, "n8n workflow extraction").

const step = (type: string, parameters: Record<string, string> = {}): N8nStep => ({ name: 'S', type, typeVersion: 1, parameters })

describe('literalHost', () => {
  it('reads a host only when the scheme and the whole host are literal', () => {
    expect(literalHost('https://api.example.com/v1/orders')).toBe('api.example.com')
    expect(literalHost('=https://API.Example.com/v1/{{ $json.id }}')).toBe('api.example.com')
    expect(literalHost('http://orders:8080/x')).toBe('orders')
    expect(literalHost('https://api.example.com?key=abc')).toBe('api.example.com')
    for (const u of ['={{ $json.url }}', '=https://api.{{ $env.REGION }}.example.com', '=https://{{ $vars.host }}/x', 'api.example.com/x', 'ftp://x.com', 'https://bad_host!/x']) {
      expect(literalHost(u)).toBe('expression')
    }
  })
})

describe('stepHosts and webhookRoute', () => {
  it('gives the vendor table hosts for a listed node type, and nothing is derived from a type name', () => {
    expect(stepHosts(step('n8n-nodes-base.slack'))).toEqual({ hosts: ['slack.com'] })
    expect(stepHosts(step('n8n-nodes-base.gmail'))).toEqual({ hosts: ['www.googleapis.com', 'oauth2.googleapis.com'] })
    expect(stepHosts(step('n8n-nodes-base.someVendor'))).toBeNull()
    expect(stepHosts(step('n8n-nodes-base.code'))).toBeNull()
  })

  it('gives an HTTP Request its literal host, or unknown with the reason and no value', () => {
    expect(stepHosts(step('n8n-nodes-base.httpRequest', { url: 'https://hooks.example.org/in' }))).toEqual({ hosts: ['hooks.example.org'] })
    expect(stepHosts(step('n8n-nodes-base.httpRequest', { url: '={{ $json.target }}' }))).toEqual({ unknown: 'expression' })
    expect(stepHosts(step('n8n-nodes-base.httpRequest'))).toEqual({ unknown: 'no-url' })
  })

  it('makes a webhook with a literal path a route, GET by default, and an expression path none', () => {
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: 'orders/new', httpMethod: 'POST' }))).toEqual({ method: 'POST', template: '/webhook/orders/new' })
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: '/ping' }))).toEqual({ method: 'GET', template: '/webhook/ping' })
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: '={{ $json.p }}' }))).toBeNull()
    expect(webhookRoute(step('n8n-nodes-base.httpRequest', { path: 'x' }))).toBeNull()
  })

  it("never puts n8n's default UUID path, or another id-shaped segment, in a template", () => {
    const uuid = 'f2a1c3d4-5b6e-4f70-8a91-b2c3d4e5f607'
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: uuid, httpMethod: 'POST' }))).toEqual({ method: 'POST', template: '/webhook/:token' })
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: `${uuid}/orders` }))!.template).toBe('/webhook/:token/orders')
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: 'a3f9c2e81b7d4f60' }))!.template).toBe('/webhook/:token')
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: 'Xk9pQ2rT7vL4mN8bZ1yW' }))!.template).toBe('/webhook/:token')
    // Words stay words.
    expect(webhookRoute(step('n8n-nodes-base.webhook', { path: 'customer-onboarding-intake' }))!.template).toBe('/webhook/customer-onboarding-intake')
  })
})

describe('n8n hosts and webhooks in the graph', () => {
  let dir: string
  let svc: string
  const wf = {
    id: 'wfHosts00001',
    name: 'Hosts',
    nodes: [
      { name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, parameters: { path: 'orders/new', httpMethod: 'POST' } },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, parameters: { url: 'https://api.example.com/v1/orders?token=SECRET-TOKEN-123' } },
      { name: 'Dynamic', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, parameters: { url: '={{ $json.callback }}' } },
      { name: 'Notify', type: 'n8n-nodes-base.slack', typeVersion: 2.2, parameters: {} },
      { name: 'Off', type: 'n8n-nodes-base.stripe', typeVersion: 1, disabled: true, parameters: {} },
    ],
    connections: { Hook: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  }
  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-hosts-'))
    svc = path.basename(dir)
    await fs.mkdir(path.join(dir, 'workflows'))
    await fs.writeFile(path.join(dir, 'workflows', 'hosts.json'), JSON.stringify(wf, null, 2))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })
  const sid = (name: string) => symbolId(svc, 'workflows/hosts.json', stepQualname(name))

  it('draws each step to the hosts it calls, marks unknown ones, and keeps a disabled step marked', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    for (const [name, host] of [['Fetch', 'api.example.com'], ['Notify', 'slack.com'], ['Off', 'api.stripe.com']] as const) {
      const fid = frontierId(host)
      expect(graph.getNodeAttributes(fid)).toMatchObject({ type: NodeType.FrontierNode, host })
      const e = graph.getEdgeAttributes(extractedEdgeId(sid(name), fid, EdgeType.CALLS))
      expect(e.evidence?.file).toBe('workflows/hosts.json')
      if (name === 'Off') expect(e.disabled).toBe(true)
    }
    expect((graph.getNodeAttributes(sid('Dynamic')) as SymbolNode).outbound).toEqual({ target: 'unknown', reason: 'expression' })
    expect((graph.getNodeAttributes(sid('Fetch')) as SymbolNode).outbound).toBeUndefined()
  })

  it('makes the webhook a route of the owning service that calls the trigger step', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rid = routeId(svc, 'POST', '/webhook/orders/new')
    expect(graph.getNodeAttributes(rid)).toMatchObject({ type: NodeType.RouteNode, method: 'POST', pathTemplate: '/webhook/orders/new', framework: 'n8n' })
    expect(graph.hasEdge(extractedEdgeId(serviceId(svc), rid, EdgeType.CONTAINS))).toBe(true)
    expect(graph.hasEdge(extractedEdgeId(rid, sid('Hook'), EdgeType.CALLS))).toBe(true)
  })

  it("keeps a UUID webhook path out of the graph, with the route still calling the trigger", async () => {
    const uuid = 'f2a1c3d4-5b6e-4f70-8a91-b2c3d4e5f607'
    await fs.writeFile(path.join(dir, 'workflows', 'uuid.json'), JSON.stringify({ id: 'wfUuid000001', nodes: [{ name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, parameters: { path: uuid, httpMethod: 'POST' } }], connections: {} }))
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const rid = routeId(svc, 'POST', '/webhook/:token')
    expect(graph.hasEdge(extractedEdgeId(rid, symbolId(svc, 'workflows/uuid.json', stepQualname('Hook')), EdgeType.CALLS))).toBe(true)
    expect(JSON.stringify(graph.export())).not.toContain(uuid)
  })

  it('keeps only the host, never the URL, its query or the expression', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const dump = JSON.stringify(graph.export())
    for (const v of ['SECRET-TOKEN-123', '/v1/orders', '$json.callback']) expect(dump).not.toContain(v)
  })

  it('is idempotent', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const once = JSON.stringify(graph.export())
    await extractFromDirectory(graph, dir)
    expect(JSON.stringify(graph.export())).toBe(once)
  })
})

// The vendor-host table itself (static-extraction.md, "What goes in the vendor-host table").
describe('the vendor-host table', () => {
  const G = 'oauth2.googleapis.com'
  // Pinned whole, so adding, dropping or changing an entry is a deliberate change here too.
  // Each was read from the node's source in n8n-nodes-base / @n8n/n8n-nodes-langchain 3.4.4.
  const PINNED: Record<string, string[]> = {
    'n8n-nodes-base.googleSheets': ['sheets.googleapis.com', 'www.googleapis.com', G],
    'n8n-nodes-base.gmail': ['www.googleapis.com', G],
    'n8n-nodes-base.gmailTool': ['www.googleapis.com', G],
    'n8n-nodes-base.googleDrive': ['www.googleapis.com', 'docs.googleapis.com', G],
    'n8n-nodes-base.googleDocs': ['docs.googleapis.com', 'www.googleapis.com', G],
    'n8n-nodes-base.googleDocsTool': ['docs.googleapis.com', 'www.googleapis.com', G],
    'n8n-nodes-base.googleCalendar': ['www.googleapis.com', G],
    'n8n-nodes-base.googleCalendarTool': ['www.googleapis.com', G],
    'n8n-nodes-base.googleAnalytics': ['analyticsdata.googleapis.com', 'analyticsreporting.googleapis.com', G],
    'n8n-nodes-base.googleAnalyticsTool': ['analyticsdata.googleapis.com', 'analyticsreporting.googleapis.com', G],
    'n8n-nodes-base.youTube': ['www.googleapis.com', G],
    'n8n-nodes-base.googleCloudNaturalLanguage': ['language.googleapis.com', G],
    'n8n-nodes-base.googleCloudStorage': ['storage.googleapis.com', G],
    'n8n-nodes-base.googlePerspective': ['commentanalyzer.googleapis.com', G],
    'n8n-nodes-base.airtable': ['api.airtable.com', 'airtable.com'],
    'n8n-nodes-base.airtableTool': ['api.airtable.com', 'airtable.com'],
    'n8n-nodes-base.notion': ['api.notion.com'],
    'n8n-nodes-base.notionTool': ['api.notion.com'],
    'n8n-nodes-base.slack': ['slack.com'],
    'n8n-nodes-base.whatsApp': ['graph.facebook.com'],
    'n8n-nodes-base.twilio': ['api.twilio.com'],
    'n8n-nodes-base.stripe': ['api.stripe.com'],
    'n8n-nodes-base.hubspot': ['api.hubapi.com', 'api.hsforms.com'],
    'n8n-nodes-base.clickUp': ['api.clickup.com'],
    'n8n-nodes-base.spotify': ['api.spotify.com', 'accounts.spotify.com'],
    'n8n-nodes-base.twitter': ['api.twitter.com', 'upload.twitter.com', 'api.x.com'],
    'n8n-nodes-base.bambooHr': ['api.bamboohr.com'],
    'n8n-nodes-base.linear': ['api.linear.app'],
    'n8n-nodes-base.pipedrive': ['api.pipedrive.com', 'oauth.pipedrive.com'],
    'n8n-nodes-base.linkedIn': ['api.linkedin.com', 'www.linkedin.com'],
    'n8n-nodes-base.hackerNews': ['hn.algolia.com'],
    'n8n-nodes-base.humanticAi': ['api.humantic.ai'],
    'n8n-nodes-base.dropbox': ['api.dropboxapi.com', 'content.dropboxapi.com'],
    'n8n-nodes-base.todoist': ['api.todoist.com', 'todoist.com'],
    'n8n-nodes-base.quickChart': ['quickchart.io'],
    'n8n-nodes-base.lemlist': ['api.lemlist.com'],
    'n8n-nodes-base.mondayCom': ['api.monday.com', 'auth.monday.com'],
    'n8n-nodes-base.reddit': ['oauth.reddit.com', 'www.reddit.com'],
    'n8n-nodes-base.bannerbear': ['api.bannerbear.com'],
    'n8n-nodes-base.trello': ['api.trello.com'],
    'n8n-nodes-base.zoom': ['api.zoom.us', 'zoom.us'],
    'n8n-nodes-base.webflow': ['api.webflow.com'],
    'n8n-nodes-base.dhl': ['api-eu.dhl.com'],
    '@n8n/n8n-nodes-langchain.lmChatMistralCloud': ['api.mistral.ai'],
    '@n8n/n8n-nodes-langchain.embeddingsMistralCloud': ['api.mistral.ai'],
    '@n8n/n8n-nodes-langchain.lmChatOpenRouter': ['openrouter.ai'],
    '@n8n/n8n-nodes-langchain.lmChatDeepSeek': ['api.deepseek.com'],
    '@n8n/n8n-nodes-langchain.toolWikipedia': ['en.wikipedia.org'],
  }

  it('holds exactly the pinned entries', () => {
    expect(Object.keys(N8N_VENDOR_HOSTS).sort()).toEqual(Object.keys(PINNED).sort())
    for (const [type, hosts] of Object.entries(PINNED)) expect([type, N8N_VENDOR_HOSTS[type]]).toEqual([type, hosts])
  })

  it('keys a built-in node type, and lists lower-case hostnames with no scheme, port or path, once each', () => {
    for (const [type, hosts] of Object.entries(N8N_VENDOR_HOSTS)) {
      expect(type).toMatch(/^(n8n-nodes-base|@n8n\/n8n-nodes-langchain)\.[a-z][A-Za-z0-9]*$/)
      expect(hosts.length).toBeGreaterThan(0)
      expect(new Set(hosts).size).toBe(hosts.length)
      for (const h of hosts) {
        expect(h).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/)
        // The string OTel ingest and literalHost derive for the same host, so the frontiers meet.
        expect(literalHost(`https://${h}/x`)).toBe(h)
      }
    }
  })

  it('lists a Tool variant only beside its node, with the same hosts', () => {
    const tools = Object.keys(N8N_VENDOR_HOSTS).filter((t) => t.endsWith('Tool'))
    expect(tools.length).toBeGreaterThan(0)
    for (const t of tools) expect(N8N_VENDOR_HOSTS[t]).toEqual(N8N_VENDOR_HOSTS[t.slice(0, -'Tool'.length)])
  })

  it('derives no host from a type name: an unlisted type gives none, however vendor-like', () => {
    // Left out on purpose (credential-held or configurable hosts, or not shipped in 3.4.4), and
    // near-misses of listed names. Every one must give no host, never a guess like api.<name>.com.
    for (const type of [
      'n8n-nodes-base.telegram', 'n8n-nodes-base.openAi', 'n8n-nodes-base.microsoftOutlook', 'n8n-nodes-base.github',
      'n8n-nodes-base.discord', 'n8n-nodes-base.supabase', 'n8n-nodes-base.jira', 'n8n-nodes-base.facebookGraphApi',
      '@n8n/n8n-nodes-langchain.lmChatOpenAi', '@n8n/n8n-nodes-langchain.lmChatAnthropic', '@n8n/n8n-nodes-langchain.lmChatGoogleGemini',
      '@n8n/n8n-nodes-langchain.lmChatGroq', '@n8n/n8n-nodes-langchain.toolSerpApi',
      'n8n-nodes-base.Slack', 'n8n-nodes-base.slackTool', 'n8n-nodes-base.googleCalendarTrigger', 'n8n-nodes-base.googleCalendar ',
      'googleCalendar', 'n8n-nodes-base.mistralCloud', 'n8n-nodes-community.slack',
    ]) {
      expect([type, stepHosts(step(type))]).toEqual([type, null])
    }
  })

  it('reads only its own keys, so a step typed like an Object method gives no host and no crash', () => {
    for (const type of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      expect([type, stepHosts(step(type))]).toEqual([type, null])
    }
  })

  it('hands out a copy, so a caller cannot change the table', () => {
    const got = stepHosts(step('n8n-nodes-base.googleCalendar'))
    expect(got).toEqual({ hosts: ['www.googleapis.com', G] })
    if (got && 'hosts' in got) got.hosts.push('evil.example.com')
    expect(N8N_VENDOR_HOSTS['n8n-nodes-base.googleCalendar']).toEqual(['www.googleapis.com', G])
  })
})

describe('vendor-table steps in the graph', () => {
  let dir: string
  let svc: string
  const rel = 'workflows/vendors.json'
  // Written fresh, shaped like an n8n 3.x export: an agent with a model and tools, and app nodes.
  const wf = {
    id: 'wfVendors001',
    name: 'Vendors',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, parameters: {} },
      { name: 'Calendar', type: 'n8n-nodes-base.googleCalendar', typeVersion: 1.3, parameters: {} },
      { name: 'Notion', type: 'n8n-nodes-base.notion', typeVersion: 2.2, parameters: {} },
      { name: 'Airtable', type: 'n8n-nodes-base.airtable', typeVersion: 2.1, parameters: {} },
      { name: 'Tweet', type: 'n8n-nodes-base.twitter', typeVersion: 2, parameters: {} },
      { name: 'Agent', type: '@n8n/n8n-nodes-langchain.agent', typeVersion: 1.7, parameters: {} },
      { name: 'Mistral', type: '@n8n/n8n-nodes-langchain.lmChatMistralCloud', typeVersion: 1, parameters: {} },
      { name: 'Calendar Tool', type: 'n8n-nodes-base.googleCalendarTool', typeVersion: 1.3, parameters: {} },
      { name: 'Wikipedia', type: '@n8n/n8n-nodes-langchain.toolWikipedia', typeVersion: 1, parameters: {} },
      // Left out of the table: their hosts live in a credential, so no edge and no marker.
      { name: 'Telegram', type: 'n8n-nodes-base.telegram', typeVersion: 1.2, parameters: {} },
      { name: 'OpenAI', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', typeVersion: 1.2, parameters: {} },
      { name: 'Outlook', type: 'n8n-nodes-base.microsoftOutlook', typeVersion: 2, parameters: {} },
    ],
    connections: {
      Start: { main: [[{ node: 'Calendar', type: 'main', index: 0 }]] },
      Calendar: { main: [[{ node: 'Notion', type: 'main', index: 0 }, { node: 'Agent', type: 'main', index: 0 }]] },
      Mistral: { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel', index: 0 }]] },
      'Calendar Tool': { ai_tool: [[{ node: 'Agent', type: 'ai_tool', index: 0 }]] },
      Wikipedia: { ai_tool: [[{ node: 'Agent', type: 'ai_tool', index: 0 }]] },
      OpenAI: { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel', index: 0 }]] },
      Agent: { main: [[{ node: 'Telegram', type: 'main', index: 0 }]] },
    },
  }
  beforeEach(async () => {
    resetGraph()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-n8n-vendors-'))
    svc = path.basename(dir)
    await fs.mkdir(path.join(dir, 'workflows'))
    await fs.writeFile(path.join(dir, rel), JSON.stringify(wf, null, 2))
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })
  const sid = (name: string) => symbolId(svc, rel, stepQualname(name))
  /** The frontier hosts a step calls, sorted. */
  const frontierHosts = (graph: ReturnType<typeof getGraph>, name: string): string[] =>
    graph
      .outboundEdges(sid(name))
      .map((e) => graph.getEdgeAttributes(e))
      .filter((e) => e.type === EdgeType.CALLS && e.target.startsWith('frontier:'))
      .map((e) => (graph.getNodeAttributes(e.target) as { host: string }).host)
      .sort()

  it('draws each listed step to every host the table gives its type, as EXTRACTED frontier edges', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const expected: Array<[string, string[]]> = [
      ['Calendar', ['oauth2.googleapis.com', 'www.googleapis.com']],
      ['Calendar Tool', ['oauth2.googleapis.com', 'www.googleapis.com']],
      ['Notion', ['api.notion.com']],
      ['Airtable', ['airtable.com', 'api.airtable.com']],
      ['Tweet', ['api.twitter.com', 'api.x.com', 'upload.twitter.com']],
      ['Mistral', ['api.mistral.ai']],
      ['Wikipedia', ['en.wikipedia.org']],
    ]
    for (const [name, hosts] of expected) {
      expect([name, frontierHosts(graph, name)]).toEqual([name, hosts])
      for (const host of hosts) {
        const fid = frontierId(host)
        expect(graph.getNodeAttributes(fid)).toMatchObject({ type: NodeType.FrontierNode, host })
        const e = graph.getEdgeAttributes(extractedEdgeId(sid(name), fid, EdgeType.CALLS))
        expect(e).toMatchObject({ provenance: 'EXTRACTED' })
        expect(e.evidence?.file).toBe(rel)
      }
      expect((graph.getNodeAttributes(sid(name)) as SymbolNode).outbound).toBeUndefined()
    }
    // Two Google steps share their hosts' frontier nodes rather than minting their own.
    expect(graph.inboundEdges(frontierId('www.googleapis.com')).length).toBe(2)
  })

  it('gives a left-out type no host edge and no unknown marker: it is simply not a vendor step', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    for (const name of ['Telegram', 'OpenAI', 'Outlook', 'Agent', 'Start']) {
      expect([name, frontierHosts(graph, name)]).toEqual([name, []])
      expect((graph.getNodeAttributes(sid(name)) as SymbolNode).outbound).toBeUndefined()
    }
    for (const host of ['api.telegram.org', 'api.openai.com', 'graph.microsoft.com']) expect(graph.hasNode(frontierId(host))).toBe(false)
    // The step-to-step edges are still drawn for a left-out type.
    expect(graph.hasEdge(extractedEdgeId(sid('Agent'), sid('Telegram'), EdgeType.CALLS))).toBe(true)
    expect(graph.hasEdge(extractedEdgeId(sid('Agent'), sid('OpenAI'), EdgeType.CALLS))).toBe(true)
  })

  it('extracts a workflow holding a step typed like an Object method without failing', async () => {
    await fs.writeFile(
      path.join(dir, 'workflows', 'odd.json'),
      JSON.stringify({ id: 'wfOdd0000001', nodes: [{ name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, parameters: {} }, { name: 'Odd', type: 'constructor', typeVersion: 1, parameters: {} }], connections: {} }),
    )
    const graph = getGraph()
    await extractFromDirectory(graph, dir)
    const odd = symbolId(svc, 'workflows/odd.json', stepQualname('Odd'))
    expect(graph.getNodeAttributes(odd)).toMatchObject({ kind: 'workflow-step', stepType: 'constructor' })
    expect(graph.outboundEdges(odd).length).toBe(0)
  })
})
