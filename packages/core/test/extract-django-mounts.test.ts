import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NodeType, type RouteNode } from '@neat.is/types'
import { extractFromDirectory } from '../src/extract.js'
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
    ['re_path', 're_path(r"^up/", include("up.urls"))', 'the include sits in re_path(...)'],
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
})
