import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MultiDirectedGraph } from 'graphology'
import type { GraphEdge, GraphNode } from '@neat.is/types'
import { askGraph } from '../src/ask.js'
import { buildApi } from '../src/api.js'
import { extractFromDirectory } from '../src/extract.js'
import type { NeatGraph } from '../src/graph.js'
import { handleSpan, readErrorEvents, resetParentSpanCache } from '../src/ingest.js'
import { parseOtlpRequest } from '../src/otel.js'
import { expandNode, relate } from '../src/traverse.js'

// ask, expand, relate, root cause and the incident card answer for one environment, and recorded failures follow it
// (env-dimension.md §7, #2759). One service, `shop`: production is the real healthy capture (otel-node-named-calls),
// staging the real failing Postgres capture (db-error-canary) with its service named shop and its database host
// only staging uses. So everything about `staging-db.internal`, and every recorded failure, is staging's.

const F = path.join(__dirname, 'fixtures')
const STAGING_DB = 'database:postgresql:staging-db.internal'

describe('an answer for one environment', () => {
  let root: string
  let graph: NeatGraph
  let trace = 0
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'neat-env-answer-')))
    await fs.cp(path.join(F, 'otel-node-named-calls', 'shop'), path.join(root, 'shop'), { recursive: true })
    graph = new MultiDirectedGraph<GraphNode, GraphEdge>({ allowSelfLoops: false }) as NeatGraph
    resetParentSpanCache()
    await extractFromDirectory(graph, root)
  })
  afterEach(() => fs.rm(root, { recursive: true, force: true }))

  const errorsPath = () => path.join(root, 'errors.ndjson')
  /** A capture again, labelled `env` (or nothing), as the one service `shop`. */
  async function send(capture: 'healthy' | 'failing', env: string | undefined): Promise<void> {
    trace++
    const file = capture === 'healthy' ? path.join(F, 'otel-node-named-calls', 'healthy.otlp.ndjson') : path.join(F, 'db-error-canary', 'node.otlp.ndjson')
    let text = await fs.readFile(file, 'utf8')
    text = capture === 'healthy'
      ? text.replaceAll('__SHOP__', path.join(root, 'shop'))
      : text.replaceAll('"node-shop"', '"shop"').replaceAll('127.0.0.1', 'staging-db.internal')
    for (const line of text.trim().split('\n')) {
      const body = JSON.parse(line)
      for (const rs of body.resourceSpans) {
        if (env) rs.resource.attributes.push({ key: 'deployment.environment.name', value: { stringValue: env } })
        for (const ss of rs.scopeSpans) for (const s of ss.spans) s.traceId = `${trace.toString(16).padStart(8, '0')}${String(s.traceId).slice(8)}`
      }
      for (const span of parseOtlpRequest(body)) await handleSpan({ graph, errorsPath: errorsPath(), scanPath: root }, span)
    }
  }
  async function get(url: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const api = await buildApi({ graph, scanPath: root, errorsPath: errorsPath() })
    try {
      const res = await api.inject({ method: 'GET', url })
      return { status: res.statusCode, body: res.json() }
    } finally {
      await api.close()
    }
  }
  const ask = (q: string) => get(`/graph/ask?q=${encodeURIComponent(q)}`)
  const text = (body: unknown) => JSON.stringify(body)

  it('leaves out what only staging has, in ask, expand, relate, root cause and the card, and says so', async () => {
    await send('healthy', 'production')
    await send('failing', 'staging')
    const answers = {
      ask: await ask('why is shop failing?'),
      depends: await ask('what does shop depend on?'),
      expand: await get('/graph/expand/service:shop?direction=down'),
      relate: await get(`/graph/relate?a=service:shop&b=${encodeURIComponent(STAGING_DB)}`),
      rootCause: await get('/graph/root-cause/service:shop'),
      card: await get('/graph/incident-card/service:shop'),
    }
    for (const [name, { body }] of Object.entries(answers)) {
      const { notCounted, ...rest } = body
      // relate names the database it was asked about; that it finds no path to it is the answer.
      if (name !== 'relate') expect({ name, staging: text(rest).includes('staging-db') }).toEqual({ name, staging: false })
      expect({ name, env: body.env }).toEqual({ name, env: 'production' })
      expect({ name, says: String(notCounted) }).toEqual({ name, says: expect.stringMatching(/staging/) })
    }
    expect((answers.relate.body as { related?: boolean }).related).toBe(false)
    expect(answers.depends.body.notCounted).toMatch(/^\d+ parts were only seen in staging and aren't in this answer, which is for production\./)
    expect(answers.depends.body.notCounted).toContain('name it in ask: "what does shop depend on in staging?"')
  })

  it('says no failure was recorded in production, how many staging has, and how to ask, when only staging fails', async () => {
    await send('healthy', 'production')
    await send('failing', 'staging')
    const inStaging = (await readErrorEvents(errorsPath())).length
    expect(inStaging).toBeGreaterThan(0)
    const { body } = await ask('why is shop failing?')
    expect(body.notCounted).toContain(`No failure was recorded in production for this; staging has ${inStaging} recorded failures.`)
    expect(body.notCounted).toContain('name it in ask: "why is shop failing in staging?"')
  })

  it("answers for staging when the question names it exactly, with staging's cause", async () => {
    await send('healthy', 'production')
    await send('failing', 'staging')
    const { body } = await ask('why is shop failing in staging?')
    expect(body.env).toBe('staging')
    expect(body.notCounted).toMatch(/^This answer is for staging, named in the question\./)
    expect(text(body.sections)).toContain(STAGING_DB)
    // A word that only looks like one is no environment: the default stands.
    expect((await ask('why is shop failing in stage?')).body.env).toBe('production')
    // An environment word the graph has seen nothing in is said, never a silent fallback.
    const preview = (await ask('why is shop failing in preview?')).body
    expect(preview.env).toBe('production')
    expect(preview.notCounted).toMatch(/^NEAT has seen no traffic labelled "preview", so this answer is for production\./)
  })

  it("gives a staging incident's card staging's cause, whatever the default", async () => {
    await send('healthy', 'production')
    await send('failing', 'staging')
    const incident = (await readErrorEvents(errorsPath())).find((e) => e.env === 'staging')!
    const node = incident.affectedNode
    const { status, body } = await get(`/graph/incident-card/${encodeURIComponent(node)}?errorId=${encodeURIComponent(incident.id)}`)
    expect(status).toBe(200)
    expect(body.env).toBe('staging')
    expect(text(body)).toContain(STAGING_DB)
    // Named, `env` still wins.
    expect((await get(`/graph/incident-card/${encodeURIComponent(node)}?errorId=${encodeURIComponent(incident.id)}&env=production`)).body.env).toBe('production')
  })

  it('keeps failures that name no environment, and says they may be from another one', async () => {
    await send('healthy', 'production')
    await send('failing', undefined)
    const unlabelled = (await readErrorEvents(errorsPath())).length
    const { body } = await get('/graph/root-cause/service:shop')
    expect(text(body)).toContain('incident')
    expect(body.notCounted).toContain(`${unlabelled} recorded failures in this answer name no environment NEAT knows, so they may be from another one.`)
  })

  it('answers exactly as before in a project that labels nothing', async () => {
    await send('healthy', undefined)
    await send('failing', undefined)
    const incidents = await readErrorEvents(errorsPath())
    const before = {
      ask: await askGraph(graph, 'why is shop failing?', { incidents, project: 'default' }),
      expand: expandNode(graph, 'service:shop', 'down', incidents),
      relate: relate(graph, 'service:shop', STAGING_DB),
    }
    const after = {
      ask: (await ask('why is shop failing?')).body,
      expand: (await get('/graph/expand/service:shop?direction=down')).body,
      relate: (await get(`/graph/relate?a=service:shop&b=${encodeURIComponent(STAGING_DB)}`)).body,
    }
    const strip = (b: unknown) => JSON.parse(JSON.stringify(b, (k, v) => (k === 'generatedAt' || k === 'now' || k === 'lastObservedAgeMs' ? undefined : v)))
    for (const k of ['ask', 'expand', 'relate'] as const) {
      expect({ k, same: strip(after[k]) }).toEqual({ k, same: strip(before[k]) })
    }
  })

  it("answers from the code alone, and names the environments, where there are several and none is production", async () => {
    await send('healthy', 'dev')
    await send('failing', 'staging')
    const answers = [await ask('what does shop depend on?'), await get('/graph/expand/service:shop?direction=down'), await get(`/graph/relate?a=service:shop&b=${encodeURIComponent(STAGING_DB)}`)]
    for (const { status, body } of answers) {
      expect(status).toBe(200)
      expect(body.codeOnly).toBe(true)
      expect(body.env).toBeUndefined()
      expect(body.notCounted).toContain('This answer is from the code alone: the project has runtime evidence in dev or staging and none of them is its production environment.')
    }
    // Root cause keeps the refusal the contract gives it.
    expect((await get('/graph/root-cause/service:shop')).status).toBe(409)
  })
})
