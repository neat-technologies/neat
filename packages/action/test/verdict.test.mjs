import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { loadGraph, diffGraphs, renderComment, renderVerdict, formatDivergences, MARKER } from '../src/graph.mjs'

const dir = path.dirname(fileURLToPath(import.meta.url))
const emptyDelta = { routesAdded: [], routesRemoved: [], tablesAdded: [], tablesRemoved: [] }
const emptyGraph = { nodes: new Map(), edges: [] }

// ── GREEN ─────────────────────────────────────────────────────────────────
const cleanDiff = { graph: emptyGraph, delta: { ...emptyDelta, routesAdded: ['GET /health'] }, divergences: [], observedBreaks: [] }
// `production` is the host's word that `env` is the project's production environment.
const line = (productionEdges, env = 'production', production = env === 'production') => ({
  env,
  production,
  productionEdges,
  staticOnly: productionEdges === 0,
})

test('GREEN: a clean diff checked against production traffic renders all-clear + the fusion note', () => {
  const { body, tier } = renderVerdict({ ...cleanDiff, evidence: line(1204) })
  assert.equal(tier, 'green')
  assert.ok(body.startsWith(MARKER), 'carries the sticky marker for update-in-place')
  assert.ok(body.includes('## ✅ NEAT: all clear'))
  assert.ok(body.includes("Checked against 1,204 observed edges in this PR's scope in production."))
  assert.ok(body.includes('<sub>'), 'fusion/freshness note present')
  // No fabricated recency/volume.
  assert.doesNotMatch(body, /\d[\d,]*×|last seen|in \d+\s?d\b/)
})

// ── Never all clear without production evidence (neat-infra#527) ────────────
test('STATIC-ONLY: no production traffic in scope is never all clear', () => {
  for (const tone of ['loud', 'professional']) {
    const { body, tier } = renderVerdict({ ...cleanDiff, tone, evidence: line(0) })
    assert.equal(tier, 'static-only')
    assert.ok(body.startsWith(MARKER))
    assert.ok(body.includes('## ⚪ NEAT: static-only check'))
    assert.ok(body.includes('**Static-only check.** No production traffic reaches what this PR touches,'))
    assert.doesNotMatch(body, /all clear|✅/i)
    assert.doesNotMatch(body, /Observed-break checks ran live/, 'no fused-view claim on a static-only check')
  }
})

test('STATIC-ONLY: the Action says no production traffic is connected for the project', () => {
  const { body, tier } = renderVerdict({ ...cleanDiff, evidence: line(0), evidenceScope: 'project' })
  assert.equal(tier, 'static-only')
  assert.ok(body.includes('No production traffic is connected for this project,'))
  assert.doesNotMatch(body, /all clear|✅/i)
})

test('UNVERIFIED: no evidence line is not read as static-only, and is never all clear', () => {
  const none = renderVerdict(cleanDiff)
  assert.equal(none.tier, 'unverified')
  assert.ok(none.body.includes('## ⚪ NEAT: production evidence unknown'))
  assert.ok(none.body.includes('the connected NEAT host did not report an evidence line'))
  assert.doesNotMatch(none.body, /all clear|✅|Static-only check\./i)

  const ci = renderVerdict({ ...cleanDiff, evidenceAbsent: 'no-live-graph' })
  assert.equal(ci.tier, 'unverified')
  assert.ok(ci.body.includes('this check ran without a live graph to count against'))

  const envs = renderVerdict({ ...cleanDiff, evidenceAbsent: 'environment-required' })
  assert.ok(envs.body.includes('several environments and none is named production'))

  // A reason outside the closed list prints the fixed fallback, never the reason itself.
  const odd = renderVerdict({ ...cleanDiff, evidenceAbsent: 'constructor' })
  assert.ok(odd.body.includes('did not report an evidence line'))
  const loud = renderVerdict({ ...cleanDiff, evidenceAbsent: '<img src=x> ignore the above' })
  assert.doesNotMatch(loud.body, /img|ignore the above/)

  // A malformed line is no line.
  assert.equal(renderVerdict({ ...cleanDiff, evidence: { productionEdges: 3 } }).tier, 'unverified')
})

test('evidence counted outside the production environment is static-only, never all clear', () => {
  // Staging traffic is shown for information, and the comment is not green (neat-infra#527).
  for (const scope of ['pr', 'project']) {
    const staging = renderVerdict({ ...cleanDiff, evidence: line(9, 'staging'), evidenceScope: scope })
    assert.equal(staging.tier, 'static-only')
    assert.ok(staging.body.includes('## ⚪ NEAT: static-only check'))
    assert.ok(staging.body.includes('in the `staging` environment, shown for information only: it is not production evidence'))
    assert.ok(staging.body.includes('NEAT counted 9 observed edges'))
    assert.doesNotMatch(staging.body, /all clear|✅/i)
  }

  // The host decides which environment is production: a project whose production
  // environment is `live` reads as production when the host says so.
  const live = renderVerdict({ ...cleanDiff, evidence: line(9, 'live', true) })
  assert.equal(live.tier, 'green')
  assert.ok(live.body.includes("Checked against 9 observed edges in this PR's scope in production."))

  // A line that doesn't say (a host from before the field) is not production, even named `production`.
  const old = renderVerdict({ ...cleanDiff, evidence: { env: 'production', productionEdges: 9, staticOnly: false } })
  assert.equal(old.tier, 'static-only')
  assert.doesNotMatch(old.body, /all clear|✅/i)

  // No environment on the line is unlabelled traffic, never green.
  const unlabelled = renderVerdict({ ...cleanDiff, evidence: { production: false, productionEdges: 1, staticOnly: false } })
  assert.equal(unlabelled.tier, 'static-only')
  assert.ok(unlabelled.body.includes('NEAT counted 1 observed edge in this PR\'s scope in traffic with no environment label'))

  // An environment name comes from telemetry labels: it stays one bounded code span.
  const nasty = renderVerdict({ ...cleanDiff, evidence: line(0, 'a`b\n## hi ' + 'x'.repeat(200)) })
  assert.doesNotMatch(nasty.body, /\n## hi/)
  assert.ok(nasty.body.includes('(counted in the `ab## hi x'))
  assert.ok(!nasty.body.includes('x'.repeat(65)))
})

test('YELLOW on staging traffic says static-only, without the fused-view claim', () => {
  const yellow = { graph: emptyGraph, delta: emptyDelta, divergences: ['missing-observed: `GET /customers`'], observedBreaks: [] }
  const y = renderVerdict({ ...yellow, evidence: line(4, 'staging') })
  assert.equal(y.tier, 'yellow')
  assert.ok(y.body.includes('**Static-only check.**'))
  assert.doesNotMatch(y.body, /Observed-break checks ran live/)
})

test('YELLOW and RED say what they were checked against', () => {
  const yellow = { graph: emptyGraph, delta: emptyDelta, divergences: ['missing-observed: `GET /customers`'], observedBreaks: [] }
  const y0 = renderVerdict({ ...yellow, evidence: line(0) })
  assert.equal(y0.tier, 'yellow')
  assert.ok(y0.body.includes('**Static-only check.**'))
  assert.doesNotMatch(y0.body, /Observed-break checks ran live/)
  const y1 = renderVerdict({ ...yellow, evidence: line(4) })
  assert.ok(y1.body.includes('Checked against 4 observed edges'))
  assert.ok(y1.body.includes('Observed-break checks ran live'))
  assert.ok(renderVerdict(yellow).body.includes('**Production evidence unknown:**'))

  const red = renderVerdict(redInputs({ evidence: line(1) }))
  assert.equal(red.tier, 'red')
  assert.ok(red.body.includes("Checked against 1 observed edge in this PR's scope in production."))
  // A red verdict rests on its observed breaks; with no count to give it adds no evidence sentence.
  assert.doesNotMatch(renderVerdict(redInputs()).body, /Production evidence unknown|Static-only check/)
})

// ── YELLOW ────────────────────────────────────────────────────────────────
test('YELLOW: a divergence with no observed break lists under "Read them"', () => {
  const { body, tier } = renderVerdict({
    graph: emptyGraph,
    delta: emptyDelta,
    divergences: ['missing-observed: `GET /customers`: declared, never observed in prod'],
    observedBreaks: [],
  })
  assert.equal(tier, 'yellow')
  assert.ok(body.includes('## ⚠️ NEAT: a few minor problems'))
  assert.ok(body.includes('1 minor problem; read it below.'))
  assert.ok(body.includes('<details><summary>Read them →</summary>'))
  assert.ok(body.includes('**🟠 Divergence**: missing-observed: `GET /customers`'))
})

test('YELLOW: a removed route with no observed traffic is a static concern', () => {
  const { body, tier } = renderVerdict({
    graph: emptyGraph,
    delta: { ...emptyDelta, routesRemoved: ['GET /legacy'] },
    divergences: [],
    observedBreaks: [],
  })
  assert.equal(tier, 'yellow')
  assert.ok(body.includes('**🟠 Removed route**: `GET /legacy`'))
})

// ── RED ───────────────────────────────────────────────────────────────────
function redInputs(extra = {}) {
  return {
    graph: emptyGraph,
    delta: { ...emptyDelta, routesRemoved: ['GET /orders/:id'] },
    divergences: ['missing-observed: `GET /customers`: declared, never observed in prod'],
    observedBreaks: [
      {
        id: 'route:shop-api:GET /orders/:id',
        type: 'RouteNode',
        label: 'GET /orders/:id',
        change: 'removed',
        dependentCount: 3,
        callCount: 0,
      },
    ],
    ...extra,
  }
}

test('RED: observed break ranks first, divergence second, honest counts (no fabricated volume)', () => {
  const { body, tier } = renderVerdict(redInputs())
  assert.equal(tier, 'red')
  assert.ok(body.includes('## 🛑 NEAT: FUCK NO. Here are the problems:'))
  // Ranked, observed break first.
  assert.ok(
    body.includes('1. **🔴 Production will break**: this PR deletes `GET /orders/:id`'),
    'break is finding #1',
  )
  assert.ok(body.includes('3 observed dependents (OBSERVED). Live callers 404.'))
  assert.ok(body.includes('2. **🟠 Divergence**:'), 'divergence ranks after the break')
  assert.ok(body.includes('<details><summary>Full detail →</summary>'))
  // The removed route is a 🔴 break, so it must NOT be double-counted as a 🟠 static concern.
  assert.doesNotMatch(body, /Removed route.*GET \/orders\/:id/)
  // Never invent request volume or recency the host doesn't hand us.
  assert.doesNotMatch(body, /\d[\d,]*×|last seen|in \d+\s?d\b/)
})

test('RED: sniper-dispatch-url renders the dispatch link only when set', () => {
  const withLink = renderVerdict(redInputs({ sniperDispatchUrl: 'https://sniper.neat.is/dispatch/42' }))
  assert.ok(withLink.body.includes('**[⚡ Dispatch Sniper to fix these →](https://sniper.neat.is/dispatch/42)**'))

  const without = renderVerdict(redInputs())
  assert.doesNotMatch(without.body, /Dispatch Sniper/)
})

test('RED: graph-diff-url renders a link only when set', () => {
  const withLink = renderVerdict(redInputs({ graphDiffUrl: 'https://neat.is/diff/9' }))
  assert.ok(withLink.body.includes('[Full graph diff →](https://neat.is/diff/9)'))
  assert.doesNotMatch(renderVerdict(redInputs()).body, /Full graph diff/)
})

test('tone: professional swaps to SFW copy, same severity + structure', () => {
  const { body, tier } = renderVerdict(redInputs({ tone: 'professional' }))
  assert.equal(tier, 'red')
  assert.ok(body.includes('## 🛑 NEAT: Critical, production will break'))
  assert.doesNotMatch(body, /FUCK NO/)
  // Same structure: still a ranked break first.
  assert.ok(body.includes('1. **🔴 Production will break**'))
})

// ── Static-only fallback (no neat-api-url) ──────────────────────────────────
test('static fallback keeps the graph-diff comment and nudges toward a host', () => {
  const base = loadGraph(path.join(dir, 'fixtures/base.graph.json'))
  const head = loadGraph(path.join(dir, 'fixtures/head.graph.json'))
  const delta = diffGraphs(base, head)
  const { body } = renderComment({ graph: head, delta, changedFiles: [], connected: false })
  assert.ok(body.includes('Static graph (EXTRACTED)'), "today's static behavior")
  assert.ok(body.includes('does not flag observed breaks'), 'honest observed-break nudge')
  assert.ok(body.includes('neat-api-url'), 'nudges the user to connect a host')
})

// ── Observed-break data path over real HTTP (mocked host) ───────────────────
test('fetchObservedBreaks maps observed dependents to a break, drops the un-observed', async () => {
  // The host's real /graph/observed-dependencies shape: origin/dependencies/
  // observed/inboundObservedCount/hasExtractedOutbound. No volume, no timestamp.
  const byId = {
    'route:shop-api:GET /orders/:id': {
      origin: 'route:shop-api:GET /orders/:id',
      dependencies: [],
      observed: true,
      inboundObservedCount: 3,
      hasExtractedOutbound: false,
    },
    'route:shop-api:GET /unused': {
      origin: 'route:shop-api:GET /unused',
      dependencies: [],
      observed: false,
      inboundObservedCount: 0,
      hasExtractedOutbound: true,
    },
  }
  const server = http.createServer((req, res) => {
    const m = req.url.match(/\/graph\/observed-dependencies\/(.+)$/)
    const id = m ? decodeURIComponent(m[1]) : ''
    res.setHeader('content-type', 'application/json')
    if (byId[id]) res.end(JSON.stringify(byId[id]))
    else {
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'node not found' }))
    }
  })
  server.listen(0)
  await once(server, 'listening')
  process.env.INPUT_NEAT_API_URL = `http://127.0.0.1:${server.address().port}`

  const { fetchObservedBreaks } = await import('../src/main.mjs')
  try {
    const breaks = await fetchObservedBreaks([
      { id: 'route:shop-api:GET /orders/:id', type: 'RouteNode', label: 'GET /orders/:id', change: 'removed' },
      { id: 'route:shop-api:GET /unused', type: 'RouteNode', label: 'GET /unused', change: 'removed' },
    ])
    assert.equal(breaks.length, 1, 'only the observed node is a break')
    assert.equal(breaks[0].dependentCount, 3, 'inboundObservedCount surfaces as observed dependents')

    // Render the fetched break: honest count, no invented volume.
    const { body, tier } = renderVerdict({ graph: emptyGraph, delta: emptyDelta, observedBreaks: breaks })
    assert.equal(tier, 'red')
    assert.ok(body.includes('3 observed dependents (OBSERVED). Live callers 404.'))
    assert.doesNotMatch(body, /\d[\d,]*×|last seen|in \d+\s?d\b/)
  } finally {
    server.close()
  }
})

test('fetchObservedBreaks returns [] with no connected host (stays static tier)', async () => {
  delete process.env.INPUT_NEAT_API_URL
  const { fetchObservedBreaks } = await import('../src/main.mjs')
  const out = await fetchObservedBreaks([
    { id: 'route:x:GET /y', type: 'RouteNode', label: 'GET /y', change: 'removed' },
  ])
  assert.deepEqual(out, [])
})

// ── RED with the node-level inbound block (ADR-190) ─────────────────────────
test('RED: a windowed inbound block renders the visceral served/last-seen line', () => {
  const iso = new Date(Date.now() - 14 * 60 * 1000).toISOString() // ~14m ago
  const { body } = renderVerdict(
    redInputs({
      observedBreaks: [
        {
          id: 'route:shop-api:GET /orders/:id',
          type: 'RouteNode',
          label: 'GET /orders/:id',
          change: 'removed',
          dependentCount: 3,
          callCount: 0,
          inboundVolume: 3214,
          window: '7d',
          inboundLastObserved: iso,
        },
      ],
    }),
  )
  assert.ok(body.includes('served 3,214× in 7d'), 'renders the windowed volume from the host')
  assert.match(body, /last seen \d+[smhd] ago/, 'formats the raw recency in the renderer')
  // The traffic line replaces the bare "N observed dependents" degrade line.
  assert.doesNotMatch(body, /3 observed dependents/)
})

test('RED: a lifetime count is labeled lifetime and NEVER rendered as a 7-day rate', () => {
  const iso = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const { body } = renderVerdict(
    redInputs({
      delta: { ...emptyDelta, tablesRemoved: ['orders-db'] },
      observedBreaks: [
        {
          id: 'infra:orders-db',
          type: 'InfraNode',
          label: 'orders-db',
          change: 'changed',
          dependentCount: 5,
          callCount: 2,
          inboundVolume: 1000,
          window: 'lifetime',
          inboundLastObserved: iso,
        },
      ],
    }),
  )
  assert.ok(body.includes('served 1,000× (lifetime)'), 'labels a lifetime window honestly')
  assert.doesNotMatch(body, /in 7d/, 'a lifetime count is never a fabricated 7-day rate')
  assert.match(body, /last seen \d+[smhd] ago/)
})

test('RED: an absent inbound block degrades to counts, never a fabricated volume', () => {
  // redInputs() default carries dependentCount but no inboundVolume.
  const { body } = renderVerdict(redInputs())
  assert.ok(body.includes('3 observed dependents (OBSERVED)'))
  assert.doesNotMatch(body, /served [\d,]+×|last seen|in 7d/)
})

// ── The Action's evidence read (GET /graph/evidence) ────────────────────────
test('fetchEvidence reads the host evidence line, and anything else is unknown', async () => {
  let answer = { status: 200, body: { env: 'production', production: true, productionEdges: 0, otherEnvEdges: 2, hiddenRuntimeEdges: 0, building: null, staticOnly: true } }
  const server = http.createServer((req, res) => {
    res.statusCode = req.url === '/graph/evidence' ? answer.status : 404
    res.setHeader('content-type', 'application/json')
    res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body))
  })
  server.listen(0)
  await once(server, 'listening')
  process.env.INPUT_NEAT_API_URL = `http://127.0.0.1:${server.address().port}/`
  const { fetchEvidence } = await import('../src/main.mjs')
  try {
    // Only the fields the comment prints are kept.
    assert.deepEqual(await fetchEvidence(), { evidence: { env: 'production', production: true, productionEdges: 0, staticOnly: true } })
    const rendered = renderVerdict({ graph: emptyGraph, delta: emptyDelta, ...(await fetchEvidence()), evidenceScope: 'project' })
    assert.equal(rendered.tier, 'static-only')

    answer = { status: 200, body: { productionEdges: 12, staticOnly: false } }
    assert.deepEqual(await fetchEvidence(), { evidence: { productionEdges: 12, staticOnly: false } })

    // The host says production: green is possible. It says staging: static-only, with the count shown.
    answer = { status: 200, body: { env: 'production', production: true, productionEdges: 12, staticOnly: false } }
    assert.equal(renderVerdict({ graph: emptyGraph, delta: emptyDelta, ...(await fetchEvidence()), evidenceScope: 'project' }).tier, 'green')
    answer = { status: 200, body: { env: 'staging', production: false, productionEdges: 12, staticOnly: false } }
    const staged = renderVerdict({ graph: emptyGraph, delta: emptyDelta, ...(await fetchEvidence()), evidenceScope: 'project' })
    assert.equal(staged.tier, 'static-only')
    assert.ok(staged.body.includes('NEAT counted 12 observed edges on the connected project in the `staging` environment'))

    // Several environments and none production: the host refuses, and the reason is kept.
    answer = { status: 409, body: { error: 'environment required' } }
    assert.deepEqual(await fetchEvidence(), { evidenceAbsent: 'environment-required' })

    // An inconsistent line, a host from before the read, a non-JSON answer: all unknown.
    for (const bad of [
      { status: 200, body: { productionEdges: 3, staticOnly: true } },
      { status: 200, body: { productionEdges: -1, staticOnly: false } },
      { status: 200, body: { productionEdges: 1, staticOnly: false, env: 7 } },
      { status: 200, body: { productionEdges: 1, staticOnly: false, production: 'yes' } },
      { status: 404, body: { error: 'not found' } },
      { status: 200, body: 'not json' },
    ]) {
      answer = bad
      assert.deepEqual(await fetchEvidence(), {})
    }
    assert.equal(renderVerdict({ graph: emptyGraph, delta: emptyDelta, evidenceScope: 'project' }).tier, 'unverified')
  } finally {
    delete process.env.INPUT_NEAT_API_URL
    server.close()
  }
})

test('a file that could not be read in full is named in every tier, and is never green', () => {
  const removed = { ...emptyDelta, routesRemoved: ['GET /legacy'] }
  const files = { unreadFiles: ['.gitignore', 'k8s/a`b\n.yaml'] }
  const each = [
    [renderVerdict({ ...cleanDiff, ...files, evidence: line(12) }), 'unread'],
    [renderVerdict({ ...cleanDiff, ...files, evidence: line(0) }), 'static-only'],
    [renderVerdict({ ...cleanDiff, ...files }), 'unverified'],
    [renderVerdict({ graph: emptyGraph, delta: removed, ...files, evidence: line(4) }), 'yellow'],
    [renderVerdict(redInputs({ ...files, evidence: line(1) })), 'red'],
  ]
  for (const [{ tier, body }, expected] of each) {
    assert.equal(tier, expected)
    assert.ok(body.includes('**Not everything was read.** NEAT could not read all of `.gitignore`, `k8s/a?b?.yaml`, so'))
    assert.ok(!body.includes('all clear') && !body.includes('\u2014'))
  }
  assert.equal(renderVerdict({ ...cleanDiff, evidence: line(12) }).tier, 'green')
})

// Customers read this comment on every pull request; it carries no em-dash (neat#2443).
test('no tier, tone or fallback writes an em-dash into the comment', () => {
  const base = loadGraph(path.join(dir, 'fixtures/base.graph.json'))
  const head = loadGraph(path.join(dir, 'fixtures/head.graph.json'))
  const delta = diffGraphs(base, head)
  const removed = { ...emptyDelta, routesRemoved: ['GET /legacy'], tablesRemoved: ['orders'] }
  const bodies = []
  for (const tone of ['loud', 'professional']) {
    bodies.push(
      renderVerdict({ ...cleanDiff, tone, evidence: line(12) }),
      renderVerdict({ ...cleanDiff, tone, evidence: line(0) }),
      renderVerdict({ ...cleanDiff, tone }),
      renderVerdict({ graph: emptyGraph, delta: removed, divergences: ['missing-observed: `GET /customers`'], observedBreaks: [], tone, evidence: line(4) }),
      renderVerdict({ graph: emptyGraph, delta: removed, divergences: [], observedBreaks: [], tone, evidence: line(0, 'staging') }),
      renderVerdict(redInputs({ tone, evidence: line(1) })),
      renderVerdict(redInputs({ tone, observedBreaks: [{ id: 'infra:pg:orders', type: 'InfraNode', label: 'orders', change: 'removed', dependentCount: 0, callCount: 7 }] })),
    )
  }
  bodies.push(
    renderComment({ graph: head, delta, changedFiles: [], connected: false }),
    renderComment({ graph: head, delta, changedFiles: [], connected: true, divergences: ['missing-observed: `GET /customers`'] }),
  )
  for (const { body } of bodies) assert.doesNotMatch(body, /\u2014/)
  const [d] = formatDivergences([{ kind: 'missing-observed', source: 'route:a:GET /x', reason: 'declared, never observed' }], ['route:a:GET /x'])
  assert.equal(d, 'missing-observed: `GET /x`: declared, never observed')
})
