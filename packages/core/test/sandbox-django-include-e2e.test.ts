import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractFromDirectory } from '../src/extract.js'
import { makeGraph } from '../src/graph.js'
import { sandboxRoutesProvider } from '../src/sandbox/routes-provider.js'

// A Django view behind `include()`, read by the real extractor and called in real Docker at the path
// Django serves it (neat#2527). Opt in with NEAT_DOCKER_E2E=1; the image build needs network.
const run = process.env.NEAT_DOCKER_E2E === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0
const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

type Files = Record<string, string>
const view = (name: string, body = 'return HttpResponse("ok")'): string => `from django.http import HttpResponse\n\ndef ${name}(request):\n    ${body}\n`
const urls = (prefix: string): string =>
  `from django.urls import path, include\nfrom shop import views\n\nPREFIX = "up/"\nurlpatterns = [\n    path("orders/", views.orders),\n    path(${prefix}, include("up.urls")),\n]\n`
const SHOP: Files = {
  'requirements.txt': 'django==5.1.4\n',
  '.neat/qa.json': JSON.stringify({ app: { start: 'python manage.py runserver 0.0.0.0:8000 --noreload', port: 8000 } }),
  'manage.py':
    'import os\nimport sys\nfrom django.core.management import execute_from_command_line\n\nos.environ.setdefault("DJANGO_SETTINGS_MODULE", "shop.settings")\nexecute_from_command_line(sys.argv)\n',
  'shop/__init__.py': '',
  'shop/settings.py': 'SECRET_KEY = "x"\nDEBUG = False\nALLOWED_HOSTS = ["*"]\nROOT_URLCONF = "shop.urls"\nMIDDLEWARE = ["django.middleware.common.CommonMiddleware"]\nINSTALLED_APPS = []\n',
  'shop/urls.py': urls('"up/"'),
  'shop/views.py': view('orders'),
  'up/__init__.py': '',
  'up/urls.py': 'from django.urls import path\nfrom up import views\n\nurlpatterns = [path("databases", views.databases)]\n',
  'up/views.py': view('databases'),
}

async function side(files: Files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-django-e2e-'))
  dirs.push(dir)
  for (const [rel, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), body)
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.test', ...args], { stdio: 'ignore' })
  git('init', '-q')
  git('add', '-A', '-f')
  git('commit', '-qm', 'files')
  const graph = makeGraph()
  await extractFromDirectory(graph, dir)
  return { dir, graph }
}

async function routes(change: Files) {
  const base = await side(SHOP)
  const head = await side({ ...SHOP, ...change })
  const r = await sandboxRoutesProvider().run({ baseDir: base.dir, headDir: head.dir, baseGraph: base.graph, headGraph: head.graph, changedPaths: Object.keys(change) })
  console.log(`  ${r.status}${r.reason ? ` (${r.reason})` : ''}: ${r.detail}`)
  return r
}

describe.runIf(run)('a Django view behind include()', () => {
  it('passes a change that does nothing, having called it', async () => {
    expect(await routes({ 'up/views.py': `${view('databases')}# nothing\n` })).toMatchObject({ status: 'pass', evidence: { called: 2, errored: [], skipped: [] } })
  }, 900_000)

  it('fails when it breaks, by the path Django serves it at', async () => {
    const r = await routes({ 'up/views.py': view('databases', 'raise ValueError("up")') })
    expect(r).toMatchObject({ status: 'fail', evidence: { errored: [{ pathTemplate: '/up/databases', status: 500, baseStatus: 200 }] } })
    expect(r.detail).toContain('/up/databases')
  }, 900_000)

  it("passes and is named when its prefix can't be read, and is called where base's code had it", async () => {
    const r = await routes({ 'shop/urls.py': urls('PREFIX') })
    expect(r).toMatchObject({ status: 'pass', evidence: { called: 2, errored: [], uncertain: [{ pathTemplate: '/databases', status: 404 }] } })
    expect(r.detail).toContain("1 not checked for certain, because NEAT can't read the prefix it is served under (/databases")
  }, 900_000)
})
