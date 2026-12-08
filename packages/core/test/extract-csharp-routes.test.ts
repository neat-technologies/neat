import { describe, it, expect, beforeAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import { NodeType } from '@neat.is/types'
import type { RouteNode } from '@neat.is/types'

// ASP.NET Core route extraction (csharp-routes.ts): attribute controllers + minimal
// API, the same RouteNode shape every other router mints.

function routes(): string[] {
  const out: string[] = []
  getGraph().forEachNode((_id, a) => {
    const n = a as { type: string } & RouteNode
    if (n.type === NodeType.RouteNode) out.push(`${n.method} ${n.pathTemplate}`)
  })
  return out.sort()
}

describe('ASP.NET Core routes', () => {
  beforeAll(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-csroutes-'))
    await fs.writeFile(path.join(dir, 'app.csproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>\n')
    await fs.writeFile(
      path.join(dir, 'Orders.cs'),
      `using Microsoft.AspNetCore.Mvc;
namespace Shop
{
    [ApiController]
    [Route("api/[controller]")]
    public class OrdersController : ControllerBase
    {
        [HttpGet] public int List() { return 0; }
        [HttpGet("{id}")] public int Get(int id) { return id; }
        [HttpPost("submit")] public void Submit() {}
        [HttpDelete("/admin/orders/{id}")] public void Remove(int id) {}
        [HttpGet(RoutePaths.Items)] public void ConstRoute() {}   // non-literal template → skipped
    }
}
`,
    )
    await fs.writeFile(
      path.join(dir, 'Program.cs'),
      `using Microsoft.AspNetCore.Builder;
var app = WebApplication.Create();
app.MapGet("/health", () => "ok");
app.MapPost("/orders", (int x) => x);
app.MapGet("nostar", () => "x");          // no leading slash → skipped
var p = GetPath();
app.MapGet(p, () => "y");                  // non-literal path → skipped
app.MapControllers();                       // not a route
app.Run();
`,
    )
    resetGraph()
    await extractFromDirectory(getGraph(), dir, { announce: false })
  })

  it('mints controller routes with [controller] expansion, prefix composition, and absolute override', () => {
    const r = routes()
    expect(r).toContain('GET /api/Orders') // [HttpGet] + class [Route("api/[controller]")]
    expect(r).toContain('GET /api/Orders/{id}') // + method template
    expect(r).toContain('POST /api/Orders/submit')
    expect(r).toContain('DELETE /admin/orders/{id}') // absolute method template overrides the prefix
  })

  it('mints minimal-API routes with a literal path', () => {
    const r = routes()
    expect(r).toContain('GET /health')
    expect(r).toContain('POST /orders')
  })

  it('leaves non-literal and convention-only routes unclaimed', () => {
    const r = routes()
    // Interpolated/const attribute template, a non-literal MapGet arg, a MapGet path
    // without a leading slash, and MapControllers() all mint nothing.
    expect(r).not.toContain('GET /api/Orders/items') // the const-template action
    expect(r.some((x) => x.includes('nostar'))).toBe(false)
    expect(r.some((x) => x.includes('MapControllers'))).toBe(false)
  })

  it('mints exactly the six resolvable routes, no more', () => {
    expect(routes()).toEqual([
      'DELETE /admin/orders/{id}',
      'GET /api/Orders',
      'GET /api/Orders/{id}',
      'GET /health',
      'POST /api/Orders/submit',
      'POST /orders',
    ])
  })
})

// #1498 review: only the positional string literal is a template, and MapGroup
// prefixes compose onto the routes under them.
describe('ASP.NET Core route templates and groups', async () => {
  const Parser = (await import('tree-sitter')).default
  const { SYMBOL_GRAMMAR_BY_EXT, parseSource } = await import('../src/extract/symbols.js')
  const { aspnetRoutesFromSource } = await import('../src/extract/csharp-routes.js')
  const routesOf = (src: string): string[] => {
    const parser = new Parser()
    parser.setLanguage(SYMBOL_GRAMMAR_BY_EXT['.cs']!)
    return aspnetRoutesFromSource(src, parseSource(parser, src).rootNode).map((r) => `${r.method} ${r.pathTemplate}`).sort()
  }

  it('never reads a named argument or a concatenation as the route', () => {
    const src = `using Microsoft.AspNetCore.Mvc;
[Route("api/orders")]
public class OrdersController : ControllerBase {
  const string Prefix = "x";
  [HttpGet(Name = "GetOrder")] public void Get() {}
  [HttpGet("{id}", Name = "ById")] public void ById() {}
  [HttpPost(Prefix + "/make")] public void Make() {}
  [HttpPut("a" + Prefix)] public void Put() {}
}`
    expect(routesOf(src)).toEqual(['GET /api/orders', 'GET /api/orders/{id}'])
  })

  it('composes MapGroup prefixes, through locals and fluent calls', () => {
    const src = `var app = builder.Build();
var api = app.MapGroup("/api");
api.MapGet("/orders", h);
var v1 = api.MapGroup("v1").WithTags("v1");
v1.MapPost("items", h);
app.MapGroup("/admin").MapDelete("/users/{id}", h);
app.MapGet(pattern: "/health", h);
app.MapGet("/plain", h);`
    expect(routesOf(src)).toEqual(['DELETE /admin/users/{id}', 'GET /api/orders', 'GET /health', 'GET /plain', 'POST /api/v1/items'])
  })

  it('skips a route under a group it cannot read', () => {
    const src = `var g = app.MapGroup(BasePath);
g.MapGet("/x", h);
var twice = app.MapGroup("/a");
twice = app.MapGroup("/b");
var r = app.MapGroup("/r"); var r = app.MapGroup("/s");
r.MapGet("/y", h);
var re = app.MapGroup("/one");
re = app.MapGroup("/two");
re.MapGet("/z", h);`
    expect(routesOf(src)).toEqual([])
  })

  it('reads a group parameter before a same-named local in another method', () => {
    const src = `public static class Setup {
  public static void Wire(WebApplication app) {
    var group = app.MapGroup("/admin");
    group.MapGet("/users", h);
    app.MapGroup("/todos").MapTodosApi();
  }
  public static RouteGroupBuilder MapTodosApi(this RouteGroupBuilder group) {
    group.MapGet("/{id}", h);
    return group;
  }
}`
    expect(routesOf(src)).toEqual(['GET /admin/users'])
  })

  it('leaves routes on a group handed in by a caller unclaimed', () => {
    const src = `app.MapGroup("/todos").MapTodosApi();
public static class TodoEndpoints {
  public static RouteGroupBuilder MapTodosApi(this RouteGroupBuilder group) {
    group.MapGet("/", h);
    group.MapGet("/{id}", h);
    return group;
  }
  public static void MapMore(Microsoft.AspNetCore.Routing.IEndpointRouteBuilder routes) {
    routes.MapPost("/more", h);
  }
  public static void MapApp(WebApplication web) {
    web.MapGet("/root", h);
  }
}`
    expect(routesOf(src)).toEqual(['GET /root'])
  })
})
