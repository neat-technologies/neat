import { describe, it, expect, beforeAll } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { resetGraph, getGraph } from '../src/graph.js'
import { extractFromDirectory } from '../src/extract.js'
import type { GraphEdge } from '@neat.is/types'
import { EdgeType, Provenance } from '@neat.is/types'

// C# symbol→symbol CALLS (ADR-158 §3, the C# rung): same-file (tier 1), typed
// receiver (tier 2), interface→single-implementor (tier 3); a CALLS edge only where
// the callee resolves to exactly one method, never a guess.

// "caller -> callee" for every C# symbol CALLS in the graph, by method simple name.
function calls(): string[] {
  const out: string[] = []
  getGraph().forEachEdge((_id, a) => {
    const e = a as GraphEdge
    if (e.type !== EdgeType.CALLS || !e.source.startsWith('symbol:') || !e.target.startsWith('symbol:')) {
      return
    }
    expect(e.provenance).toBe(Provenance.EXTRACTED)
    out.push(`${e.source.split('.').pop()} -> ${e.target.split('.').pop()}`)
  })
  return out.sort()
}

describe('C# symbol CALLS (tiers 1-3)', () => {
  beforeAll(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-cssym-'))
    await fs.writeFile(path.join(dir, 'app.csproj'), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n')
    await fs.writeFile(
      path.join(dir, 'App.cs'),
      `namespace Shop
{
    public class OrderService
    {
        private readonly IRepo _repo;                           // interface field (tiers 2/3)
        private readonly Mailer _mailer;                        // class field (tier 2)
        private readonly System.Net.Http.HttpClient _http;      // external type

        public OrderService(IRepo repo) { _repo = repo; }

        public int Place(Item item)
        {
            Validate(item);          // tier 1: unqualified -> OrderService.Validate
            this.Log("placing");     // tier 1: this. -> OrderService.Log
            _repo.Save(item);        // tier 3: _repo is IRepo, single impl SqlRepo -> SqlRepo.Save
            _mailer.Send();          // tier 2: _mailer is Mailer (class) -> Mailer.Send
            var r = Make();          // tier 1: Make() -> OrderService.Make
            r.Use();                 // var receiver -> unclaimed
            _http.Dispose();         // external type -> unclaimed
            CallsOverload();         // tier 1 -> OrderService.CallsOverload
            return Rates.Default();  // tier 1: Type. static -> Rates.Default
        }

        private void Validate(Item item) { }
        private void Log(string m) { }
        private Helper Make() { return new Helper(); }
        public int Overloaded(int x) { return x; }
        public int Overloaded(string s) { return 0; }
        public void CallsOverload() { Overloaded(1); }   // overloaded name -> unclaimed
    }

    public interface IRepo { void Save(Item item); }
    public class SqlRepo : IRepo { public void Save(Item item) { } }

    public class Mailer { public void Send() { } }
    public class Helper { public void Use() { } }
    public static class Rates { public static int Default() { return 1; } }
    public record Item(string Id);
}
`,
    )
    resetGraph()
    await extractFromDirectory(getGraph(), dir, { announce: false })
  })

  it('resolves tier 1 (unqualified / this. / Type.), tier 2 (class field), tier 3 (interface→impl)', () => {
    expect(calls()).toEqual([
      'Place -> CallsOverload', // tier 1 unqualified
      'Place -> Default', // tier 1 static Type.M
      'Place -> Log', // tier 1 this.
      'Place -> Make', // tier 1 unqualified
      'Place -> Save', // tier 3 interface → single implementor
      'Place -> Send', // tier 2 class field
      'Place -> Validate', // tier 1 unqualified
    ])
  })

  it('leaves a var receiver, an external type, and an overloaded name unclaimed', () => {
    const set = calls()
    expect(set).not.toContain('Place -> Use') // `var r`: type unknown
    expect(set).not.toContain('Place -> Dispose') // HttpClient: outside the service
    expect(set).not.toContain('CallsOverload -> Overloaded') // two overloads
  })
})

// #1472 review: a lambda or local-function parameter, a pattern or out variable, a for,
// using or catch variable that shadows a field must not resolve to the field's type.
describe('C# typed receivers respect the names that shadow a field', () => {
  // "Caller -> Type.Method" for every C# symbol CALLS.
  function typedCalls(): string[] {
    const out: string[] = []
    getGraph().forEachEdge((_id, a) => {
      const e = a as GraphEdge
      if (e.type !== EdgeType.CALLS || !e.source.startsWith('symbol:') || !e.target.startsWith('symbol:')) return
      out.push(`${e.source.split('.').pop()} -> ${e.target.split('#').pop()!.split('.').slice(-2).join('.')}`)
    })
    return out.sort()
  }

  beforeAll(async () => {
    resetGraph()
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-cssym-shadow-'))
    await fs.writeFile(path.join(dir, 'app.csproj'), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n')
    await fs.writeFile(
      path.join(dir, 'Shadow.cs'),
      `namespace Shop
{
    public class Mailer { public void Send() { } }
    public class Other { public void Send() { } }
    public class OtherError : System.Exception { public void Send() { } }

    public class Svc
    {
        private readonly Mailer m;

        public void Field() { m.Send(); }
        public void Implicit() { System.Action<Other> a = m => m.Send(); }
        public void TypedLambda() { System.Action<Other> a = (Other m) => m.Send(); }
        public void LocalFn() { void L(Other m) { m.Send(); } }
        public void Pattern(object o) { if (o is Other m) { m.Send(); } }
        public void OutTyped() { Get(out Other m); m.Send(); }
        public void OutVar() { Get(out var m); m.Send(); }
        public void ForVar() { for (Other m = null; ;) { m.Send(); } }
        public void UsingVar() { using (Other m = null) { m.Send(); } }
        public void Caught() { try { } catch (OtherError m) { m.Send(); } }
        private void Get(out Other x) { x = null; }
    }
}
`,
    )
    await extractFromDirectory(getGraph(), dir)
  })

  it('resolves each name through its own binding, and only the field through the field', () => {
    const set = typedCalls()
    expect(set).toContain('Field -> Mailer.Send')
    for (const caller of ['TypedLambda', 'LocalFn', 'Pattern', 'OutTyped', 'ForVar', 'UsingVar']) {
      expect(set, caller).toContain(`${caller} -> Other.Send`)
      expect(set, caller).not.toContain(`${caller} -> Mailer.Send`)
    }
    expect(set).toContain('Caught -> OtherError.Send')
    // Untyped bindings leave the call unclaimed rather than guessing the field.
    expect(set.filter((c) => c.endsWith('.Send') && (c.startsWith('Implicit ') || c.startsWith('OutVar ') || c.startsWith('Caught -> Mailer')))).toEqual([])
  })
})
