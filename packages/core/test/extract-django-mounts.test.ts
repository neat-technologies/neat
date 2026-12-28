import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EdgeType, NodeType, Provenance, routeId, type RouteNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
import { djangoMounts } from '../src/extract/django-mounts.js'
import { getGraph, resetGraph } from '../src/graph.js'

let dir: string
beforeEach(async () => {
  resetGraph()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-django-'))
})
afterEach(async () => fs.rm(dir, { recursive: true, force: true }))

const VIEW = '\nfrom . import views\n'
const urls = (...entries: string[]) => `from django.urls import include, path, re_path${VIEW}\nurlpatterns = [\n${entries.map((e) => `    ${e},\n`).join('')}]\n`

/** Extract a Django project; each route as its path, with `?` when its prefix is unknown. */
async function project(files: Record<string, string>) {
  const all: Record<string, string> = { 'requirements.txt': 'Django==5.1.4\n', 'manage.py': 'import django\n', ...files }
  for (const [file, text] of Object.entries(all)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), text)
  }
  const graph = getGraph()
  const result = await extractFromDirectory(graph, dir)
  const routes: string[] = []
  graph.forEachNode((_id, a) => {
    if (a.type === NodeType.RouteNode) routes.push(`${(a as RouteNode).pathTemplate}${(a as RouteNode).prefixUnresolved ? '?' : ''}`)
  })
  return { routes: routes.sort(), gaps: result.unresolvedRoutePrefixes }
}

const SETTINGS = { 'config/settings.py': 'ROOT_URLCONF = "config.urls"\n' }
const UP = { 'up/urls.py': urls('path("", views.index)', 'path("databases", views.databases)') }

describe('Django include() prefixes (neat#2527)', () => {
  it('gives an included urls module its prefix', async () => {
    const { routes, gaps } = await project({ ...SETTINGS, ...UP, 'config/urls.py': urls('path("home/", views.home)', 'path("up/", include("up.urls"))') })
    expect(routes).toEqual(['/home', '/up', '/up/databases'])
    expect(gaps).toEqual([])
  })

  it('joins the strings as Django does, through nested includes, inline lists and the tuple form', async () => {
    const { routes, gaps } = await project({
      ...SETTINGS,
      ...UP,
      'config/urls.py': urls('path("v1/", include([path("api-", include(("api.urls", "api"), namespace="v1"))]))'),
      'api/urls.py': urls('path("orders/<int:pk>/", views.order)', 'path("up/", include("up.urls"))'),
    })
    expect(routes).toEqual(['/v1/api-orders/<int:pk>', '/v1/api-up', '/v1/api-up/databases'])
    expect(gaps).toEqual([])
  })

  it('declares a module included twice under both prefixes', async () => {
    const { routes } = await project({ ...SETTINGS, ...UP, 'config/urls.py': urls('path("a/", include("up.urls"))', 'path("b/", include("up.urls"))') })
    expect(routes).toEqual(['/a', '/a/databases', '/b', '/b/databases'])
  })

  it('finds modules when the project sits in a folder of its own', async () => {
    const { routes } = await project({ 'src/config/settings.py': 'ROOT_URLCONF = "config.urls"\n', 'src/config/urls.py': urls('path("up/", include("up.urls"))'), 'src/up/urls.py': UP['up/urls.py'] })
    expect(routes).toEqual(['/up', '/up/databases'])
  })

  it('reads includes added to urlpatterns later, and skips third-party ones', async () => {
    const { routes, gaps } = await project({
      ...SETTINGS,
      ...UP,
      'config/urls.py': urls('path("accounts/", include("allauth.urls"))') + 'if True:\n    urlpatterns += [path("up/", include("up.urls"))]\n',
    })
    expect(routes).toEqual(['/up', '/up/databases'])
    expect(gaps).toEqual([])
  })

  it.each([
    ['a computed prefix', 'path(settings.UP_URL, include("up.urls"))', 'the prefix settings.UP_URL is not a plain string'],
    ['an f-string', 'path(f"{X}/", include("up.urls"))', 'the prefix f"{X}/" is not a plain string'],
    ['a pattern', 're_path(r"^(up|down)/", include("up.urls"))', 'the pattern r"^(up|down)/" is not plain text after a ^'],
    ['a pattern that starts anywhere', 're_path(r"up/", include("up.urls"))', 'the pattern r"up/" is not plain text after a ^'],
    ['i18n_patterns', '*i18n_patterns(path("up/", include("up.urls")))', 'the include sits in i18n_patterns(...)'],
  ])('never guesses: %s', async (_name, entry, reason) => {
    const { routes, gaps } = await project({ ...SETTINGS, ...UP, 'config/urls.py': urls('path("home/", views.home)', entry) })
    expect(routes).toEqual(['/?', '/databases?', '/home'])
    expect(gaps).toMatchObject([{ file: 'config/urls.py', reason }])
  })

  it('carries the unknown down to what an unreadable include leads to', async () => {
    const { routes } = await project({ ...SETTINGS, ...UP, 'config/urls.py': urls('path(X, include("api.urls"))'), 'api/urls.py': urls('path("up/", include("up.urls"))') })
    expect(routes).toEqual(['/?', '/databases?'])
  })

  it('marks a module nothing it can read includes, and only when the root is known', async () => {
    const files = { ...UP, 'config/urls.py': urls('path("home/", views.home)') }
    const withRoot = await project({ ...SETTINGS, ...files })
    expect(withRoot.routes).toEqual(['/?', '/databases?', '/home'])
    expect(withRoot.gaps).toMatchObject([{ file: 'up/urls.py', expression: 'urlpatterns' }])
    resetGraph()
    await fs.rm(path.join(dir, 'config/settings.py'))
    expect((await project(files)).routes).toEqual(['/', '/databases', '/home'])
  })

  it('stops on modules that include each other', async () => {
    const { routes } = await project({ ...SETTINGS, 'config/urls.py': urls('path("a/", include("a.urls"))'), 'a/urls.py': urls('path("x", views.x)', 'path("b/", include("config.urls"))') })
    expect(routes).toEqual(['/a/x'])
  })

  it('drops the mark once the prefix can be read', async () => {
    await project({ ...SETTINGS, ...UP, 'config/urls.py': urls('path(X, include("up.urls"))') })
    const { routes } = await project({ 'config/urls.py': urls('path("", include("up.urls"))') })
    expect(routes).toEqual(['/', '/databases'])
  })

  it('reads re_path when its pattern is plain text', async () => {
    const { routes, gaps } = await project({ ...SETTINGS, ...UP, 'config/urls.py': urls('re_path(r"^up/", include("up.urls"))') })
    expect(routes).toEqual(['/up', '/up/databases'])
    expect(gaps).toEqual([])
  })

  describe('where a module is looked up', () => {
    const API = { 'api/urls.py': urls('path("users/", include("users.urls"))') }
    const ROOT = { 'config/urls.py': urls('path("api/", include("api.urls"))') }

    it('from the folder the app starts in, never from a nearer folder of the same name', async () => {
      const { routes } = await project({ ...SETTINGS, ...ROOT, ...API, 'users/urls.py': urls('path("real", views.x)'), 'api/users/urls.py': urls('path("other", views.x)') })
      expect(routes).toEqual(['/api/users/real', '/other?'])
    })

    it.each([
      ['a plain string', 'sys.path.insert(0, "apps")'],
      ['BASE_DIR / "apps"', 'BASE_DIR = Path(__file__).resolve().parent.parent\nsys.path.append(str(BASE_DIR / "apps"))'],
      ['parents[1]', 'BASE_DIR = Path(__file__).resolve().parents[1]\nsys.path.append(str(BASE_DIR.joinpath("apps")))'],
      ['os.path.join', 'BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))\nsys.path.insert(0, os.path.join(BASE_DIR, "apps"))'],
    ])('in a folder the settings put on sys.path: %s', async (_name, line) => {
      const { routes, gaps } = await project({ 'config/settings.py': `${line}\nROOT_URLCONF = "config.urls"\n`, 'config/urls.py': urls('path("up/", include("up.urls"))'), 'apps/up/urls.py': UP['up/urls.py'] })
      expect(routes).toEqual(['/up', '/up/databases'])
      expect(gaps).toEqual([])
    })

    it('in a folder manage.py puts on sys.path', async () => {
      const { routes } = await project({ ...SETTINGS, 'manage.py': 'import sys\nfrom pathlib import Path\ncurrent_path = Path(__file__).parent.resolve()\nsys.path.append(str(current_path / "shop"))\n', 'config/urls.py': urls('path("up/", include("up.urls"))'), 'shop/up/urls.py': UP['up/urls.py'] })
      expect(routes).toEqual(['/up', '/up/databases'])
    })

    it('and is unknown when no import folder it can read has it, or two have', async () => {
      const files = { 'config/urls.py': urls('path("home/", views.home)', 'path("up/", include("up.urls"))'), 'apps/up/urls.py': UP['up/urls.py'] }
      const none = await project({ ...SETTINGS, ...files })
      expect(none.routes).toEqual(['/?', '/databases?', '/home'])
      expect(none.gaps).toMatchObject([{ file: 'config/urls.py', reason: 'up.urls is in no import folder NEAT can read' }])
      resetGraph()
      const two = await project({ ...files, ...UP, 'config/settings.py': 'import sys\nsys.path.append("apps")\nROOT_URLCONF = "config.urls"\n' })
      expect(two.routes).toEqual(['/?', '/databases?', '/home'])
      expect(two.gaps).toMatchObject([{ reason: 'up.urls is in more than one import folder' }])
    })

    it('keeps two projects in one service apart', async () => {
      const one = (name: string) => ({ [`${name}/manage.py`]: 'import django\n', [`${name}/${name}site/settings.py`]: `ROOT_URLCONF = "${name}site.urls"\n`, [`${name}/${name}site/urls.py`]: urls(`path("${name}/", include("users.urls"))`), [`${name}/users/urls.py`]: urls(`path("in-${name}", views.x)`) })
      await fs.rm(path.join(dir, 'manage.py'), { force: true })
      const { routes } = await project({ ...one('left'), ...one('right') })
      expect(routes).toEqual(['/left/in-left', '/right/in-right'])
    })
  })

  describe('limits', () => {
    const chain = (depth: number, each: (next: string) => string[]) =>
      Object.fromEntries(Array.from({ length: depth }, (_, i) => [`m${i}/urls.py`, i === depth - 1 ? urls('path("end", views.x)') : urls(...each(`m${i + 1}.urls`))]))

    it.each<[string, Record<string, string>]>([
      ['more places than one module may have', chain(8, (next) => [`path("a/", include("${next}"))`, `path("b/", include("${next}"))`])],
      ['more levels than it follows', chain(40, (next) => [`path("a/", include("${next}"))`])],
    ])('gives no prefix rather than part of the list: %s', async (_name, files) => {
      const { routes, gaps } = await project({ ...files, 'config/settings.py': 'ROOT_URLCONF = "m0.urls"\n' })
      expect(routes).toEqual(['/end?'])
      expect(gaps[0]).toMatchObject({ reason: 'it is included in more places than NEAT follows' })
    })

    it('and over the whole project', async () => {
      const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`n${i}/urls.py`, urls('path("end", views.x)')]))
      const root = urls(...Array.from({ length: 60 * 20 }, (_, i) => `path("p${i}/", include("n${i % 60}.urls"))`))
      const { routes } = await project({ ...many, ...SETTINGS, 'config/urls.py': root })
      expect(routes).toEqual(['/end?'])
    })

    describe('each include is followed a fixed number of times, however many roots there are', () => {
      const read = (files: Record<string, string>) => {
        const m = djangoMounts(Object.entries(files).map(([f, content]) => ({ path: `/app/${f}`, content })), '/app')
        const includes = Object.values(files).join('').split('include("').length - 1
        return { m, perInclude: m.followed / includes, known: [...m.mounts].filter(([, at]) => at.prefixes.length > 0).map(([f]) => f) }
      }
      const include = (prefix: string, module: string) => `path("${prefix}/", include("${module}.urls"))`
      const names = (n: number) => Array.from({ length: n }, (_, k) => `leaf${k}`)
      const leaves = (n: number) => Object.fromEntries(names(n).map((l) => [`${l}/urls.py`, urls('path("end", views.x)')]))
      // Each root in a project of its own, with a manage.py, or all of them in one.
      const roots = (n: number, own: boolean, body: (i: number) => string[]) =>
        Object.fromEntries(
          Array.from({ length: n }, (_, i) => [
            [`r${i}/urls.py`, urls(...body(i))],
            ...(own ? [[`r${i}/manage.py`, "import sys\nsys.path.append(str(Path(__file__).parent.parent))\n"]] : []),
          ]).flat(),
        )

      it.each([[100, false], [400, false], [100, true], [400, true]])('past the total: %i roots, a project each: %s', (n, own) => {
        const { perInclude, known } = read({ ...leaves(40), ...roots(n, own, (i) => [...names(40).map((l) => include(`${i}-${l}`, l)), include('a', `gone${i}`)]) })
        expect(perInclude).toBeLessThan(4)
        expect(known).toEqual([])
      })
      it.each([[100, false], [800, false], [100, true], [800, true]])('one module past its own limit: %i roots, a project each: %s', (n, own) => {
        const mid = { 'mid/urls.py': urls(...names(20).map((l) => include(l, l)), include('a', 'gone')), 'alone/urls.py': urls('path("end", views.x)') }
        const { m, known } = read({ ...leaves(20), ...mid, ...roots(n, own, (i) => [include(`${i}`, 'mid')]) })
        // 32 walks through the module, and once more below it for each set of import folders.
        expect(m.followed).toBeLessThan((32 + (own ? n : 1)) * 21 + 5 * n + 100)
        expect(known).toEqual(['alone/urls.py', ...Array.from({ length: n }, (_, i) => `r${i}/urls.py`)])
      })
    })
  })

  // A graph saved before the prefixes were read holds the short path; nothing else would remove it.
  describe('a route whose path changed since the graph was saved', () => {
    const FILES = { ...SETTINGS, ...UP, 'config/urls.py': urls('path("up/", include("up.urls"))') }
    const saved = async (): Promise<string> => {
      await project(FILES)
      const graph = getGraph()
      const service = graph.findNode((_id, a) => a.type === NodeType.ServiceNode)!
      const name = (graph.getNodeAttributes(service) as { name: string }).name
      const id = routeId(name, 'ALL', '/databases')
      graph.addNode(id, { id, type: NodeType.RouteNode, name: 'ALL /databases', service: name, method: 'ALL', pathTemplate: '/databases', path: 'up/urls.py', line: 6, framework: 'django', discoveredVia: 'static' })
      const edge = { id: `${service}->${id}`, source: service, target: id, type: EdgeType.CONTAINS, provenance: Provenance.EXTRACTED, confidence: 1, evidence: { file: 'up/urls.py' } }
      graph.addEdgeWithKey(edge.id, service, id, edge as never)
      return id
    }

    it('goes, and the right one stays', async () => {
      await saved()
      expect((await project(FILES)).routes).toEqual(['/up', '/up/databases'])
      expect((await project({ 'config/urls.py': urls('path("v2/", include("up.urls"))') })).routes).toEqual(['/v2', '/v2/databases'])
    })

    it('stays as observed only when production was seen calling it', async () => {
      const id = await saved()
      const graph = getGraph()
      const service = graph.source(graph.inboundEdges(id)[0]!)
      const seen = { id: 'seen', source: service, target: id, type: EdgeType.CALLS, provenance: Provenance.OBSERVED, confidence: 1, callCount: 3 }
      graph.addEdgeWithKey('seen', service, id, seen as never)
      graph.mergeNodeAttributes(id, { discoveredVia: 'merged' })
      await project(FILES)
      expect(graph.getEdgeAttributes('seen')).toMatchObject({ provenance: Provenance.OBSERVED, callCount: 3 })
      expect(graph.edges(id)).toEqual(['seen'])
      const node = graph.getNodeAttributes(id) as RouteNode
      expect(node.discoveredVia).toBe('otel')
      expect(node).not.toHaveProperty('path')
      expect(node).not.toHaveProperty('framework')
    })

    it('stays when the project really serves the short path too', async () => {
      const id = await saved()
      await project({ ...FILES, 'config/urls.py': urls('path("databases", views.x)', 'path("up/", include("up.urls"))') })
      expect((getGraph().getNodeAttributes(id) as RouteNode).framework).toBe('django')
    })
  })
})
