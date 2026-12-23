import type { N8nStep } from '@neat.is/types'
import { canonicalizeTemplate } from '../../identity/route.js'

// Where an n8n step calls out, and where a webhook trigger listens (static-extraction.md,
// "n8n workflow extraction", ADR-293). Pure: the producer turns these into edges.

const GOOGLE_TOKEN = 'oauth2.googleapis.com'

/**
 * The curated vendor-host table: an n8n node type to the API hosts it calls. Closed: a type
 * not listed has no host, and no host is ever derived from a type name. Each entry is read
 * from the node's source in n8n-nodes-base and @n8n/n8n-nodes-langchain 3.4.4, the packages in
 * n8nio/n8n:3.4.4: every host its execution requests, across its versions and operations, plus
 * the token host its OAuth2 credential refreshes at (Google's is oauth2.googleapis.com, from
 * GoogleOAuth2Api and the service-account exchange). A type whose host comes from a credential
 * field, a parameter, an expression or the instance's environment is left out
 * (static-extraction.md, "What goes in the vendor-host table"). A `<type>Tool` entry is the
 * node n8n makes for an AI agent from that type, and calls what it calls.
 */
export const N8N_VENDOR_HOSTS: Readonly<Record<string, readonly string[]>> = {
  // Google: request bases in each node's GenericFunctions or transport.
  'n8n-nodes-base.googleSheets': ['sheets.googleapis.com', 'www.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.gmail': ['www.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.gmailTool': ['www.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googleDrive': ['www.googleapis.com', 'docs.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googleDocs': ['docs.googleapis.com', 'www.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googleDocsTool': ['docs.googleapis.com', 'www.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googleCalendar': ['www.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googleCalendarTool': ['www.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googleAnalytics': ['analyticsdata.googleapis.com', 'analyticsreporting.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googleAnalyticsTool': ['analyticsdata.googleapis.com', 'analyticsreporting.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.youTube': ['www.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googleCloudNaturalLanguage': ['language.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googleCloudStorage': ['storage.googleapis.com', GOOGLE_TOKEN],
  'n8n-nodes-base.googlePerspective': ['commentanalyzer.googleapis.com', GOOGLE_TOKEN],
  // Other vendor apps. A second host is the OAuth2 token host where it differs.
  'n8n-nodes-base.airtable': ['api.airtable.com', 'airtable.com'],
  'n8n-nodes-base.airtableTool': ['api.airtable.com', 'airtable.com'],
  'n8n-nodes-base.notion': ['api.notion.com'],
  'n8n-nodes-base.notionTool': ['api.notion.com'],
  'n8n-nodes-base.slack': ['slack.com'],
  'n8n-nodes-base.whatsApp': ['graph.facebook.com'],
  'n8n-nodes-base.twilio': ['api.twilio.com'],
  'n8n-nodes-base.stripe': ['api.stripe.com'],
  // Its form submission (in V1 and V2) posts to api.hsforms.com.
  'n8n-nodes-base.hubspot': ['api.hubapi.com', 'api.hsforms.com'],
  'n8n-nodes-base.clickUp': ['api.clickup.com'],
  'n8n-nodes-base.spotify': ['api.spotify.com', 'accounts.spotify.com'],
  // Version 1 calls api.twitter.com and upload.twitter.com, version 2 api.x.com.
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
  // AI nodes with a fixed API: the Mistral SDK's one server, a credential URL n8n hides
  // (OpenRouter, DeepSeek), and LangChain's Wikipedia tool's default.
  '@n8n/n8n-nodes-langchain.lmChatMistralCloud': ['api.mistral.ai'],
  '@n8n/n8n-nodes-langchain.embeddingsMistralCloud': ['api.mistral.ai'],
  '@n8n/n8n-nodes-langchain.lmChatOpenRouter': ['openrouter.ai'],
  '@n8n/n8n-nodes-langchain.lmChatDeepSeek': ['api.deepseek.com'],
  '@n8n/n8n-nodes-langchain.toolWikipedia': ['en.wikipedia.org'],
}

const HTTP_REQUEST = 'n8n-nodes-base.httpRequest'
const WEBHOOK = 'n8n-nodes-base.webhook'
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/

export type StepHosts = { hosts: string[] } | { unknown: 'expression' | 'no-url' } | null

/**
 * The host of a URL parameter, when it is literal up to the host. n8n marks an expression
 * with a leading `=`; text before the first `{{` counts as literal, and only a scheme and a
 * whole host there give a host (host grain, nothing finer). Anything else is unknown.
 */
export function literalHost(url: string): string | 'expression' {
  const raw = url.startsWith('=') ? url.slice(1) : url
  const cut = raw.indexOf('{{')
  const literal = cut === -1 ? raw : raw.slice(0, cut)
  const m = /^https?:\/\/([^/:?#\s]+)([/:?#]|$)/i.exec(literal.trim())
  if (!m) return 'expression'
  // A host that runs into the expression (`https://api.{{ $env.x }}`) isn't whole.
  if (m[2] === '' && cut !== -1) return 'expression'
  const host = m[1]!.toLowerCase()
  return HOSTNAME.test(host) ? host : 'expression'
}

/** The hosts a step calls: an HTTP Request's literal host, or the vendor table's. Null when the step doesn't call out. */
export function stepHosts(step: N8nStep): StepHosts {
  // An own key only: a step typed `constructor` or `toString` must not read the prototype.
  const vendor = Object.hasOwn(N8N_VENDOR_HOSTS, step.type) ? N8N_VENDOR_HOSTS[step.type] : undefined
  if (vendor) return { hosts: [...vendor] }
  if (step.type !== HTTP_REQUEST) return null
  const url = step.parameters?.url
  if (url === undefined || url === '') return { unknown: 'no-url' }
  const host = literalHost(url)
  return host === 'expression' ? { unknown: 'expression' } : { hosts: [host] }
}

// An id-shaped path segment: a UUID, 16+ hex, or 20+ base64url characters mixing letters and
// digits. n8n's default webhook path is a random UUID and is the endpoint's only guard, so it
// never enters a route template (static-extraction.md, n8n): it becomes `:token`.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function isTokenSegment(seg: string): boolean {
  if (UUID.test(seg) || /^[0-9a-f]{16,}$/i.test(seg)) return true
  return /^[A-Za-z0-9_-]{20,}$/.test(seg) && /[0-9]/.test(seg) && /[A-Za-z]/.test(seg)
}

/** A webhook trigger's route: its method (GET by default) and `/webhook/<path>`, when the path is literal, with id-shaped segments as `:token`. */
export function webhookRoute(step: N8nStep): { method: string; template: string } | null {
  if (step.type !== WEBHOOK) return null
  const p = step.parameters?.path
  if (p === undefined || p === '' || p.startsWith('=') || p.includes('{{')) return null
  const method = (step.parameters?.httpMethod ?? 'GET').toUpperCase()
  if (!/^[A-Z]+$/.test(method)) return null
  const segments = p.replace(/^\/+/, '').split('/').map((seg) => (isTokenSegment(seg) ? ':token' : seg))
  return { method, template: canonicalizeTemplate(`/webhook/${segments.join('/')}`) }
}
