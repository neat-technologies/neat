import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFromDirectory } from '../src/extract.js'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { sandboxUiProviders } from '../src/sandbox/ui-run.js'

// A "not found" page sent with a 200, on a real Next.js App Router app (neat#2771): built, booted and opened in
// Chromium through the real providers. Opt in with NEAT_DOCKER_E2E=1; it needs network for the builds.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

const LATE = "import { notFound } from 'next/navigation'\nexport const dynamic = 'force-dynamic'\nexport default async function P() { await new Promise((r) => setTimeout(r, 300)); notFound() }\n"
const LOADING = 'export default function L() { return <p>One moment</p> }\n'
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'web', private: true, scripts: { build: 'next build', start: 'next start -p 3000' }, dependencies: { next: '15.5.9', react: '19.1.2', 'react-dom': '19.1.2' } }),
  '.neat/qa.json': JSON.stringify({ app: { port: 3000, ready: { path: '/api/ping', timeoutSeconds: 120 } } }),
  'app/api/ping/route.js': 'export async function GET() { return Response.json({ ok: true }) }\n',
  'app/layout.js': 'export default function L({ children }) { return <html><body><nav>Our shop</nav>{children}</body></html> }\n',
  // The app's own design, with no "404" in it.
  'app/not-found.js': 'export default function N() { return <main><h1>Nothing lives here</h1><p>Try the home page.</p></main> }\n',
  'app/page.js': 'export default function P() { return <h1>home</h1> }\n',
  // Streamed: the loading file is sent first, with a 200, and then the page isn't there.
  'app/streamed/loading.js': LOADING,
  'app/streamed/page.js': LATE,
  // The same with no loading file, which can still answer 404.
  'app/plain/page.js': LATE,
  // Looks up a record that doesn't exist and shows the app's design itself, with a 200.
  'app/record/page.js': "import NotFound from '../not-found'\nexport const dynamic = 'force-dynamic'\nexport default async function P() { const row = [].find((r) => r.id === 'x'); return row ? <h1>{row.name}</h1> : <NotFound /> }\n",
  // A folder with a design of its own.
  'app/orders/not-found.js': 'export default function N() { return <h2>No such order</h2> }\n',
  'app/orders/latest/loading.js': LOADING,
  'app/orders/latest/page.js': LATE,
  // A good page that says the words.
  'app/search/page.js': "export const dynamic = 'force-dynamic'\nexport default function P() { return <main><h1>Search</h1><p>404 results? No: not found. Nothing matches your search.</p></main> }\n",
}

async function write(root: string, side: string): Promise<string> {
  const dir = path.join(root, side)
  for (const [rel, text] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), text)
  }
  const lock = spawnSync('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'pipe', timeout: 300_000 })
  expect(lock.status, String(lock.stdout) + String(lock.stderr)).toBe(0)
  return dir
}

describe.skipIf(!run)('a "not found" page sent with a 200, in real Docker (neat#2771)', () => {
  // Measurement, to be taken out before review: what each address answers, and what Next.js marks it with.
  it('measures what the app answers', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-not-found-probe-'))
    dirs.push(root)
    const dir = await write(root, 'probe')
    const ask = `for (const p of ['/', '/streamed', '/plain', '/record', '/orders/latest', '/search', '/nobody', '/orders/nobody']) { const r = await fetch('http://127.0.0.1:3000' + p); const t = await r.text(); console.log('PROBE', p, r.status, JSON.stringify({ noindex: /name="robots" content="noindex"/.test(t), nextError: /next-error/.test(t), digest: (t.match(/NEXT_HTTP_ERROR_FALLBACK;\\d+/g) ?? []).length, template: /<template[^>]*data-dgst="NEXT_HTTP_ERROR/.test(t) })) }`
    await fs.writeFile(path.join(dir, 'probe.mjs'), ask)
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:20-slim\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\nCMD sh -c "npm start & sleep 8; node probe.mjs"\n')
    const tag = `neat-not-found-probe-${process.pid}`
    const built = spawnSync('docker', ['build', '--tag', tag, dir], { encoding: 'utf8', timeout: 600_000, maxBuffer: 1e8 })
    console.log(built.stderr.slice(-1500))
    expect(built.status).toBe(0)
    const out = spawnSync('docker', ['run', '--rm', '--name', tag, tag], { encoding: 'utf8', timeout: 60_000 })
    console.log(out.stdout)
    spawnSync('docker', ['rm', '--force', tag])
    spawnSync('docker', ['rmi', '--force', tag])
    expect(out.stdout).toContain('PROBE /search')
  }, 900_000)

  it('opens only the pages that are there', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-not-found-'))
    dirs.push(root)
    const [baseDir, headDir] = [await write(root, 'base'), await write(root, 'head')]
    const [baseGraph, headGraph] = [makeGraph(), makeGraph()]
    await extractFromDirectory(baseGraph, baseDir, { source: 'e2e', announce: false })
    await extractFromDirectory(headGraph, headDir, { source: 'e2e', announce: false })
    const ctx = { baseDir, headDir, baseGraph, headGraph, changedPaths: [] } as unknown as GateContext
    const { evaluated } = await evaluateGateProviders(sandboxUiProviders({ checks: {} }), ctx)
    const ui = evaluated.find((e) => e.condition.name === 'ui')!.condition
    console.log('UI', JSON.stringify(ui))
    // Home and the search page that says the words are there; the other four aren't.
    expect(ui).toMatchObject({ status: 'pass', coverage: { covered: 2, total: 6 } })
    expect(ui.detail).toBe("6 pages found: 2 opened, 3 show the same page as an address that doesn't exist, 1 answered 4xx")
  }, 1_800_000)
})
