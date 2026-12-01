import { describe, it, expect, beforeEach } from 'vitest'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Parser from 'tree-sitter'
import Go from 'tree-sitter-go'
import type { GraphEdge, ServiceNode } from '@neat.is/types'
import { EdgeType, Provenance, fileId, infraId, routeId, serviceId } from '@neat.is/types'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { callsFromSource } from '../src/extract/calls/http.js'
import { goClientCallSitesFromSource } from '../src/extract/calls/go-http.js'
import { goSqlEndpointsFromFile } from '../src/extract/calls/go.js'
import { goRedisEndpointsFromFile } from '../src/extract/calls/redis.js'
import { mongoGoEndpointsFromFile } from '../src/extract/calls/mongo-go.js'
import { gorillaRoutesFromSource } from '../src/extract/routes.js'

// Go extraction breadth (#1828): outbound HTTP read from a real Go tree, the pgx, go-redis and
// MongoDB driver call sites, and gorilla/mux routes. The fixture is two Go services, a gateway
// that calls a users service, so each new edge is asserted on a graph and not only on a
// recognizer's return value.

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = path.join(here, 'fixtures', 'go-breadth')

const goParser = new Parser()
goParser.setLanguage(Go)

const HOSTS = new Set(['users'])
const sites = (src: string) => goClientCallSitesFromSource(src, goParser, HOSTS)
const HTTP = 'package main\nimport "net/http"\n'

describe('the go-breadth fixture, extracted', () => {
  beforeEach(() => resetGraph())

  const edge = (source: string, target: string): GraphEdge | undefined => {
    const graph = getGraph()
    const id = `CALLS:${source}->${target}`
    return graph.hasEdge(id) ? (graph.getEdgeAttributes(id) as GraphEdge) : undefined
  }
  const client = fileId('gateway', 'client.go')
  const store = fileId('gateway', 'store.go')

  it('reads the gorilla/mux routes of the users service, one per method', async () => {
    const graph = getGraph()
    const result = await extractFromDirectory(graph, fixture)
    expect(result.extractionErrors).toBe(0)
    expect((graph.getNodeAttributes(serviceId('users')) as ServiceNode).framework).toBe('gorilla/mux')
    const routes: string[] = []
    graph.forEachNode((id, attrs) => {
      if ((attrs as { service?: string }).service === 'users' && id.startsWith('route:')) routes.push((attrs as { name: string }).name)
    })
    expect(routes.sort()).toEqual([
      'ALL /health',
      // http.HandleFunc on the default ServeMux, read by the net/http reader.
      'ALL /metrics',
      'DELETE /users/{id}',
      'GET /admin/audit/{day}',
      'GET /admin/stats',
      'GET /users',
      'GET /users/{id}',
      'POST /users',
      'PUT /users/{id}/name',
    ])
  })

  it('joins each Go client call to the route it names', async () => {
    await extractFromDirectory(getGraph(), fixture)
    const list = edge(client, routeId('users', 'GET', '/users'))
    expect(list).toMatchObject({ type: EdgeType.CALLS, provenance: Provenance.EXTRACTED })
    expect(list!.evidence).toMatchObject({ file: 'client.go', line: 20, method: 'GET' })
    // usersBase + "/users/" + id: the constant resolves, the id is a path parameter.
    expect(edge(client, routeId('users', 'GET', '/users/{id}'))).toBeDefined()
    // NewRequestWithContext(…, http.MethodPut, fmt.Sprintf(…)) that reaches Do.
    expect(edge(client, routeId('users', 'PUT', '/users/{id}/name'))?.evidence).toMatchObject({ method: 'PUT', line: 30 })
    // resty.New().R()…Delete(…).
    expect(edge(client, routeId('users', 'DELETE', '/users/{id}'))).toBeDefined()
    // The host-grain edge from the same literals, read from a Go tree.
    expect(edge(client, serviceId('users'))).toBeDefined()
  })

  it('claims nothing from a request that is never sent, a runtime host, or a file with no client import', async () => {
    const graph = getGraph()
    await extractFromDirectory(graph, fixture)
    const targets: string[] = []
    graph.forEachEdge((_id, attrs) => {
      const e = attrs as GraphEdge
      if (e.type === EdgeType.CALLS && e.source.startsWith('file:gateway:')) targets.push(`${e.source} -> ${e.target}`)
    })
    expect(targets.filter((t) => t.includes('internal/cache.go') && t.includes('route:'))).toEqual([])
    expect(targets.filter((t) => t.includes('never-sent'))).toEqual([])
    expect(targets.filter((t) => t.includes('/users/health'))).toEqual([])
  })

  it('reads the pgx, go-redis and MongoDB driver call sites', async () => {
    await extractFromDirectory(getGraph(), fixture)
    expect(edge(store, infraId('sql-table', 'orders'))?.evidence).toMatchObject({ file: 'store.go', line: 21 })
    expect(edge(store, infraId('sql-table', 'audit_log'))).toBeDefined()
    expect(edge(store, infraId('redis', 'session-cache'))?.evidence).toMatchObject({ line: 13 })
    expect(edge(store, infraId('redis', 'shard-a'))).toBeDefined()
    expect(edge(store, infraId('redis', 'shard-b'))).toBeDefined()
    expect(edge(store, infraId('mongodb-collection', 'events'))?.evidence).toMatchObject({ line: 33 })
  })
})

describe('goClientCallSitesFromSource', () => {
  it('reads the net/http helpers with their methods', () => {
    const got = sites(`${HTTP}
func f() {
	http.Get("http://users/a")
	http.Head("http://users/b")
	http.Post("http://users/c", "application/json", nil)
	http.PostForm("http://users/d", nil)
	http.DefaultClient.Get("http://users/e")
}`)
    expect(got.map((s) => `${s.method} ${s.pathTemplate}`)).toEqual(['GET /a', 'HEAD /b', 'POST /c', 'POST /d', 'GET /e'])
    expect(got.every((s) => !s.approximate)).toBe(true)
  })

  it('follows an import alias, and reads nothing under the default name once it is aliased', () => {
    const src = `package main
import nethttp "net/http"
func f() {
	nethttp.Get("http://users/a")
	http.Get("http://users/b")
}`
    expect(sites(src).map((s) => s.pathTemplate)).toEqual(['/a'])
  })

  it('reads a method on a receiver only when the file shows it is an http.Client', () => {
    const src = `${HTTP}
type svc struct{ api *http.Client }
func f(c *http.Client, other *cache) {
	local := &http.Client{}
	var declared http.Client
	c.Get("http://users/param")
	local.Get("http://users/literal")
	declared.Get("http://users/var")
	s.api.Get("http://users/field")
	other.Get("http://users/not-a-client")
}`
    expect(sites(src).map((s) => s.pathTemplate)).toEqual(['/param', '/literal', '/var', '/field'])
  })

  it('reads NewRequest only when the request reaches Do, with a literal or constant method', () => {
    const src = `${HTTP}
func f(ctx context.Context) {
	a, _ := http.NewRequest("patch", "http://users/a", nil)
	http.DefaultClient.Do(a)
	b, _ := http.NewRequestWithContext(ctx, http.MethodDelete, "http://users/b", nil)
	client.Do(b)
	c, _ := http.NewRequest(method, "http://users/c", nil)
	client.Do(c)
	d, _ := http.NewRequest("GET", "http://users/d", nil)
	_ = d
}`
    expect(sites(src).map((s) => `${s.method} ${s.pathTemplate}`)).toEqual(['PATCH /a', 'DELETE /b', 'undefined /c'])
  })

  it('reads resty request chains, gated on the resty import', () => {
    const src = `package main
import "github.com/go-resty/resty/v2"
func f(client *resty.Client) {
	client.R().Get("http://users/a")
	client.R().SetBody(body).SetHeader("X", "y").Post("http://users/b")
	client.R().Execute("PUT", "http://users/c")
	client.Get("http://users/not-a-request")
}`
    expect(sites(src).map((s) => `${s.method} ${s.pathTemplate}`)).toEqual(['GET /a', 'POST /b', 'PUT /c'])
    expect(sites(src.replace('github.com/go-resty/resty/v2', 'example.com/other'))).toEqual([])
  })

  it('does not take a local or a parameter named like the package for the package', () => {
    const local = `${HTTP}
func f() {
	http := newFakeClient()
	http.Get("http://users/local")
}
func g() {
	http.Get("http://users/package")
}`
    expect(sites(local).map((s) => s.pathTemplate)).toEqual(['/package'])
    const param = `${HTTP}
func f(http *fakeClient) {
	http.Get("http://users/param")
	req, _ := http.NewRequest("GET", "http://users/param-request", nil)
	client.Do(req)
}`
    expect(sites(param)).toEqual([])
  })

  it('resolves a name only in the function that binds it, or from package level', () => {
    const src = `${HTTP}
const shared = "http://users/shared"
func a() {
	url := "http://users/from-a"
	http.Get(url)
	http.Get(shared)
}
func b(url string) {
	http.Get(url)
}
func c() {
	http.Get(url)
	shared := os.Getenv("X")
	http.Get(shared)
}`
    expect(sites(src).map((s) => s.pathTemplate)).toEqual(['/from-a', '/shared'])
  })

  it('drops a binding that is assigned again or declared twice', () => {
    const src = `${HTTP}
var endpoint = "http://users/package-var"
func a() {
	url := "http://users/first"
	if debug {
		url = os.Getenv("URL")
	}
	http.Get(url)
}
func b() {
	target := "http://users/one"
	if x {
		target := "http://users/two"
		_ = target
	}
	http.Get(target)
}
func c() {
	endpoint = lookup()
}
func d() {
	http.Get(endpoint)
}`
    expect(sites(src)).toEqual([])
  })

  it('treats a select receive and a type-switch alias as declarations of a runtime value', () => {
    const src = `${HTTP}
const u = "http://users/package-level"
func a(ch chan string) {
	select {
	case u := <-ch:
		http.Get(u)
	}
}
func b(v any) {
	switch u := v.(type) {
	case string:
		http.Get(u)
	}
}
func c() {
	http.Get(u)
}`
    expect(sites(src).map((s) => s.pathTemplate)).toEqual(['/package-level'])
  })

  it('keeps a client and a sent request to the function that shows them', () => {
    const src = `${HTTP}
func a() {
	c := &http.Client{}
	c.Get("http://users/own-client")
	req, _ := http.NewRequest("GET", "http://users/not-sent-here", nil)
	_ = req
}
func b(c *cache, req *other) {
	c.Get("http://users/someone-elses-c")
	client.Do(req)
}`
    expect(sites(src).map((s) => s.pathTemplate)).toEqual(['/own-client'])
  })

  it('resolves a bound base URL, and marks a runtime path part approximate', () => {
    const src = `${HTTP}
import "fmt"
const base = "http://users"
func f(id string) {
	http.Get(base + "/users")
	http.Get(base + "/users/" + id)
	http.Get(fmt.Sprintf("http://users/users/%s/orders/%d", id, n))
	http.Get(fmt.Sprintf("%s/users", host))
	http.Get(url)
	http.Get(build(id))
}`
    const got = sites(src)
    expect(got.map((s) => [s.host, s.pathTemplate, s.approximate])).toEqual([
      ['users', '/users', false],
      ['users', '/users/:param', true],
      ['users', '/users/:param/orders/:param', true],
      // A host that only exists at runtime: recorded with no target, never matched.
      [null, '', true],
    ])
  })

  it('reads nothing from a file that imports neither client, or from a host that is not a service', () => {
    expect(sites('package main\nfunc f() { http.Get("http://users/a") }')).toEqual([])
    expect(sites(`${HTTP}\nfunc f() { http.Get("https://api.stripe.com/v1/charges") }`)).toEqual([])
  })
})

describe('callsFromSource on Go', () => {
  it('reads URL literals from a Go tree, and not import paths or comments', () => {
    const src = `package main
import "users/internal"
// see http://users/docs
const a = "http://users/a"
var b = ${String.fromCharCode(96)}http://users/b${String.fromCharCode(96)}
`
    expect(callsFromSource(src, goParser, HOSTS).map((s) => s.line)).toEqual([4, 5])
  })
})

describe('the Go datastore readers', () => {
  const file = (content: string) => ({ path: '/svc/store.go', content })

  it('reads pgx statements, and Queue only in a file that sends a batch', () => {
    const pgx = 'package main\nimport "github.com/jackc/pgx/v5"\n'
    const names = (content: string) => goSqlEndpointsFromFile(file(content), '/svc').map((e) => e.name)
    expect(names(`${pgx}func f() { conn.Exec(ctx, "DELETE FROM carts WHERE id = $1", id) }`)).toEqual(['carts'])
    expect(names(`${pgx}func f() { b.Queue("INSERT INTO a (x) VALUES ($1)", 1); conn.SendBatch(ctx, b) }`)).toEqual(['a'])
    expect(names(`${pgx}func f() { jobs.Queue("INSERT INTO a (x) VALUES ($1)", 1) }`)).toEqual([])
    expect(names('package main\nfunc f() { conn.Exec(ctx, "DELETE FROM carts") }')).toEqual([])
  })

  it('reads a go-redis address only from a literal in the constructor', () => {
    const redis = 'package main\nimport goredis "github.com/go-redis/redis/v8"\n'
    const names = (content: string) => goRedisEndpointsFromFile(file(content), '/svc').map((e) => e.name)
    expect(names(`${redis}var c = goredis.NewClient(&goredis.Options{Addr: "cache:6379", DB: 1})`)).toEqual(['cache'])
    expect(names(`${redis}var c = goredis.NewClient(&goredis.Options{Addr: addr})`)).toEqual([])
    expect(names(`${redis}var c = goredis.NewClient(&goredis.Options{Addr: ":6379"})`)).toEqual([])
    expect(names(`${redis}var o = other.Options{Addr: "cache:6379"}`)).toEqual([])
  })

  it('reads a MongoDB collection only by literal name, gated on the driver import', () => {
    const mongo = 'package main\nimport "go.mongodb.org/mongo-driver/v2/mongo"\n'
    const names = (content: string) => mongoGoEndpointsFromFile(file(content), '/svc').map((e) => e.name)
    expect(names(`${mongo}func f() { db.Collection("orders").FindOne(ctx, q); db.Collection(name) }`)).toEqual(['orders'])
    expect(names('package main\nfunc f() { db.Collection("orders") }')).toEqual([])
  })
})

describe('gorillaRoutesFromSource', () => {
  const mux = 'package main\nimport "github.com/gorilla/mux"\n'
  const routes = (body: string) =>
    gorillaRoutesFromSource(`${mux}func main() {\nr := mux.NewRouter()\n${body}\n}`, goParser).map((r) => `${r.method} ${r.pathTemplate}`)

  it('reads Methods off the chain, one route per method, and ALL without it', () => {
    expect(routes('r.HandleFunc("/a", h).Methods("GET", "POST")')).toEqual(['GET /a', 'POST /a'])
    expect(routes('r.Handle("/b", h)')).toEqual(['ALL /b'])
    expect(routes('r.Path("/c").Methods(http.MethodPatch).HandlerFunc(h)')).toEqual(['PATCH /c'])
    expect(routes('r.HandleFunc("/d", h).Methods("GET").Name("d").Queries("k", "v")')).toEqual(['GET /d'])
  })

  it('composes subrouter prefixes, through variables and inline', () => {
    expect(routes('api := r.PathPrefix("/api").Subrouter()\nv1 := api.PathPrefix("/v1").Subrouter()\nv1.HandleFunc("/x", h).Methods("GET")')).toEqual(['GET /api/v1/x'])
    expect(routes('r.PathPrefix("/in").Subrouter().HandleFunc("/y", h)')).toEqual(['ALL /in/y'])
  })

  it('skips a subtree match, a computed path, a method it cannot read, and a file without the import', () => {
    expect(routes('r.PathPrefix("/static/").Handler(fs)')).toEqual([])
    expect(routes('r.HandleFunc(path, h).Methods("GET")')).toEqual([])
    expect(routes('r.HandleFunc("/a", h).Methods(methods...)')).toEqual([])
    expect(gorillaRoutesFromSource('package main\nfunc main() { r.HandleFunc("/a", h).Methods("GET") }', goParser)).toEqual([])
  })

  it('reads a chain only when it starts from a name the file shows is a gorilla router', () => {
    const read = (body: string) => gorillaRoutesFromSource(`${mux}import "net/http"\n${body}`, goParser).map((r) => `${r.method} ${r.pathTemplate}`)
    // The default ServeMux and an unknown receiver are not gorilla routers.
    expect(read('func main() { http.HandleFunc("/metrics", h); other.HandleFunc("/x", h) }')).toEqual([])
    // A parameter, a struct field and an inline NewRouter are.
    expect(read('func register(r *mux.Router) { r.HandleFunc("/p", h).Methods("GET") }')).toEqual(['GET /p'])
    expect(read('type server struct{ router *mux.Router }\nfunc (s *server) routes() { s.router.HandleFunc("/f", h).Methods("POST") }')).toEqual(['POST /f'])
    expect(read('func main() { mux.NewRouter().StrictSlash(true).HandleFunc("/i", h) }')).toEqual(['ALL /i'])
    expect(read('func main() { r := mux.NewRouter().StrictSlash(true); r.HandleFunc("/s", h).Methods("GET") }')).toEqual(['GET /s'])
  })
})
