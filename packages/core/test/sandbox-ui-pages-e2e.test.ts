import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFromDirectory } from '../src/extract.js'
import { evaluateGateProviders, type GateContext } from '../src/gate-providers.js'
import { makeGraph } from '../src/graph.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'
import { sandboxUiProviders } from '../src/sandbox/ui-run.js'

// The ui check on a real Next.js App Router app in a pnpm workspace (neat#2452): built, booted and
// opened in Chromium through the real providers. Two pages break on head, one on the server and one
// only in the browser, and the run still passes and names them. Opt in with NEAT_DOCKER_E2E=1; it
// needs network for the builds.

process.env.DOCKER_CONFIG ??= path.join(os.userInfo().homedir, '.docker')
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const run = process.env.NEAT_DOCKER_E2E === '1' && dockerUp
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

const heading = (text: string) => `export default function P() { return <h1>${text}</h1> }\n`
const inBrowser = (effect: string, more = '') => `'use client'\nimport { useEffect } from 'react'\n${more}export default function P() { ${effect} return <h1>page</h1> }\n`
const PAGES: Record<string, string> = {
  'layout.js': 'export default function L({ children }) { return <html><body>{children}</body></html> }\n',
  'page.js': heading('home'),
  'about/page.js': heading('about'),
  'orders/[id]/page.js': heading('order'),
  'account/page.js': "import { redirect } from 'next/navigation'\nexport const dynamic = 'force-dynamic'\nexport default function P() { redirect('/login') }\n",
  // Goes to sign-in, which sends it straight back: at its own address when NEAT looks, and never let in.
  'members/page.js': inBrowser("useEffect(() => { if (!sessionStorage.asked) { sessionStorage.asked = '1'; location.replace('/login?back=/members') } }, []);"),
  'login/page.js': inBrowser("useEffect(() => { const back = new URLSearchParams(location.search).get('back'); if (back) location.replace(back) }, []);"),
  'logout/page.js': heading('bye'),
  'settings/page.js': inBrowser("const r = useRouter(); useEffect(() => { r.replace('/login') }, [r]);", "import { useRouter } from 'next/navigation'\n"),
  '(marketing)/pricing/page.js': heading('pricing'),
}
const BROKEN: Record<string, string> = {
  'about/page.js': "export const dynamic = 'force-dynamic'\nexport default function P() { throw new Error('about broke') }\n",
  '(marketing)/pricing/page.js': inBrowser("useEffect(() => { setTimeout(() => { throw new Error('pricing broke') }, 0) }, []);"),
}

async function workspace(root: string, side: string, app: Record<string, string>): Promise<string> {
  const dir = path.join(root, side, 'mono')
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'mono', private: true, packageManager: 'pnpm@9.15.9', scripts: { build: 'pnpm --filter web build', start: 'pnpm --filter web start' } }),
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
    '.neat/qa.json': JSON.stringify({ app: { port: 3000, ready: { path: '/api/ping', timeoutSeconds: 120 } } }),
    'apps/web/package.json': JSON.stringify({ name: 'web', private: true, scripts: { build: 'next build', start: 'next start -p 3000' }, dependencies: { next: '15.5.9', react: '19.1.2', 'react-dom': '19.1.2' } }),
    'apps/web/app/api/ping/route.js': 'export async function GET() { return Response.json({ ok: true }) }\n',
    ...Object.fromEntries(Object.entries(app).map(([rel, text]) => [`apps/web/app/${rel}`, text])),
  }
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), text)
  }
  const lock = spawnSync('pnpm', ['install', '--lockfile-only'], { cwd: dir, stdio: 'pipe', timeout: 300_000 })
  expect(lock.status, String(lock.stdout) + String(lock.stderr)).toBe(0)
  return dir
}

async function judge(base: Record<string, string>, head: Record<string, string>, changedPaths: string[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-ui-pages-'))
  dirs.push(root)
  const baseDir = await workspace(root, 'base', base)
  const headDir = await workspace(root, 'head', head)
  const baseGraph = makeGraph()
  const headGraph = makeGraph()
  await extractFromDirectory(baseGraph, baseDir, { source: 'e2e', announce: false })
  await extractFromDirectory(headGraph, headDir, { source: 'e2e', announce: false })
  const ctx = { baseDir, headDir, baseGraph, headGraph, changedPaths } as GateContext
  const { evaluated } = await evaluateGateProviders([sandboxRoutesProvider(), ...sandboxUiProviders({ checks: {} })], ctx)
  return Object.fromEntries(evaluated.map((e) => [e.condition.name, e.condition]))
}

describe.skipIf(!run)('declared Next.js pages in the ui check, in real Docker (neat#2452)', () => {
  it('opens the pages it can, names the ones it could not, and reports the broken ones without failing', async () => {
    const r = await judge(PAGES, { ...PAGES, ...BROKEN }, ['apps/web/app/about/page.js', 'apps/web/app/(marketing)/pricing/page.js'])
    expect(r.ui, JSON.stringify(r.ui)).toMatchObject({ status: 'pass', coverage: { covered: 2, total: 9 } })
    expect(r.ui!.detail).toBe(
      '9 pages found: 2 opened, 2 broke on head, opened on base (reported, not blocking): /about, /pricing, 1 needs a value for :id, 3 redirect to sign-in, 1 left out as a destructive GET',
    )
    expect(r.routes, JSON.stringify(r.routes)).toMatchObject({ status: 'pass', detail: 'called 1 route in the sandbox, none errored; 9 pages left to the ui check' })
  }, 1_800_000)

  it('says there is nothing to visit for an app with no pages', async () => {
    const r = await judge({}, {}, [])
    expect(r.ui, JSON.stringify(r.ui)).toMatchObject({ status: 'pass', detail: 'no pages to visit', coverage: { covered: 0, total: 0 } })
  }, 1_800_000)
})
