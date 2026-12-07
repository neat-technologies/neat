import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { goAttachMessage, goInstaller, neatCommand } from '../src/installers/go.js'
import { wrapGoSource } from '../src/installers/go-source-edit.js'
import { isLoopbackEndpoint, parseEnvNeat, runGoAttach } from '../src/installers/go-attach.js'
import { GoAttachUnavailableError, ensureGoAuto } from '../src/installers/go-ebpf.js'

// ADR-290: Go attaches by eBPF by default, editing no source, and `--source-edit`
// instruments in source (otelhttp, otelsql, a generated neat_otel.go per binary).

const execFileAsync = promisify(execFile)
let dir: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-go-attach-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

const GO_MOD = 'module github.com/acme/shop\n\ngo 1.23\n'
const MAIN = 'package main\n\nimport "net/http"\n\nfunc main() { _ = http.ListenAndServe(":8080", nil) }\n'

describe('the default Go plan: attach by eBPF, no source edit', () => {
  it('writes only .env.neat, naming the service and the project endpoint', async () => {
    await fs.writeFile(path.join(dir, 'go.mod'), GO_MOD)
    await fs.writeFile(path.join(dir, 'main.go'), MAIN)
    const plan = await goInstaller.plan(dir, { project: 'proj' })
    expect(plan.attach).toBe('go-ebpf')
    expect(plan.dependencyEdits).toEqual([])
    expect(plan.entrypointEdits).toEqual([])
    expect(plan.generatedFiles?.map((f) => path.basename(f.file))).toEqual(['.env.neat'])

    const result = await goInstaller.apply(plan)
    expect(result.outcome).toBe('go-attach')
    const env = parseEnvNeat(await fs.readFile(path.join(dir, '.env.neat'), 'utf8'))
    expect(env).toEqual({
      OTEL_SERVICE_NAME: 'shop',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:4318/projects/proj/v1/traces',
    })
    // Nothing else in the service changed.
    expect(await fs.readFile(path.join(dir, 'go.mod'), 'utf8')).toBe(GO_MOD)
    expect(await fs.readFile(path.join(dir, 'main.go'), 'utf8')).toBe(MAIN)
    expect((await fs.readdir(dir)).sort()).toEqual(['.env.neat', 'go.mod', 'main.go'])
  })

  it('keeps reporting the attach on a re-run, and leaves an existing .env.neat alone', async () => {
    await fs.writeFile(path.join(dir, 'go.mod'), GO_MOD)
    await fs.writeFile(path.join(dir, '.env.neat'), 'OTEL_SERVICE_NAME=mine\n')
    const plan = await goInstaller.plan(dir, { project: 'proj' })
    expect(plan.attach).toBe('go-ebpf')
    expect(plan.generatedFiles).toEqual([])
    expect((await goInstaller.apply(plan)).outcome).toBe('go-attach')
    expect(await fs.readFile(path.join(dir, '.env.neat'), 'utf8')).toBe('OTEL_SERVICE_NAME=mine\n')
  })
})

describe('--source-edit', () => {
  it('names each binary of a multi-binary module after its cmd directory (ADR-255)', async () => {
    await fs.writeFile(path.join(dir, 'go.mod'), GO_MOD)
    for (const bin of ['api', 'worker']) {
      await fs.mkdir(path.join(dir, 'cmd', bin), { recursive: true })
      await fs.writeFile(path.join(dir, 'cmd', bin, 'main.go'), 'package main\n\nfunc main() {}\n')
    }
    const plan = await goInstaller.plan(dir, { project: 'proj', sourceEdit: true })
    expect(plan.attach).toBeUndefined()
    const generated = (plan.generatedFiles ?? []).map((f) => path.relative(dir, f.file)).sort()
    expect(generated).toEqual([
      path.join('cmd', 'api', '.env.neat'),
      path.join('cmd', 'api', 'neat_otel.go'),
      path.join('cmd', 'worker', '.env.neat'),
      path.join('cmd', 'worker', 'neat_otel.go'),
    ])
    const contents = (rel: string) => plan.generatedFiles!.find((f) => f.file === path.join(dir, rel))!.contents
    expect(contents(path.join('cmd', 'api', 'neat_otel.go'))).toContain('"api"')
    expect(contents(path.join('cmd', 'worker', 'neat_otel.go'))).toContain('"worker"')
    expect(contents(path.join('cmd', 'api', 'neat_otel.go'))).toContain('"http://localhost:4318/projects/proj/v1/traces"')
    expect(contents(path.join('cmd', 'api', 'neat_otel.go'))).toContain('trace.SpanKindServer')
    expect(parseEnvNeat(contents(path.join('cmd', 'worker', '.env.neat'))).OTEL_SERVICE_NAME).toBe('worker')

    // The default path writes the same per-binary .env.neat files, and names each directory to attach.
    const attach = await goInstaller.plan(dir, { project: 'proj' })
    expect(attach.attachDirs).toEqual([path.join(dir, 'cmd', 'api'), path.join(dir, 'cmd', 'worker')])
    expect(attach.generatedFiles?.map((f) => path.relative(dir, f.file))).toEqual([path.join('cmd', 'api', '.env.neat'), path.join('cmd', 'worker', '.env.neat')])
  })

  it('lists each handler and database wrap in the plan, applies them, and is a no-op on a re-run', async () => {
    await fs.writeFile(path.join(dir, 'go.mod'), GO_MOD)
    await fs.writeFile(path.join(dir, 'main.go'), MAIN)
    await fs.writeFile(
      path.join(dir, 'db.go'),
      'package main\n\nimport "database/sql"\n\nfunc open() (*sql.DB, error) { return sql.Open("postgres", "dsn") }\n',
    )
    const plan = await goInstaller.plan(dir, { sourceEdit: true })
    expect(plan.entrypointEdits.map((e) => [path.basename(e.file), e.before, e.after])).toEqual([
      ['db.go', 'line 5: sql.Open("postgres", "dsn")', 'line 5: otelsql.Open("postgres", "dsn")'],
      ['db.go', 'line 4: (no import)', 'line 4: import "github.com/XSAM/otelsql"'],
      ['main.go', 'line 5: http.ListenAndServe(":8080", nil)', 'line 5: http.ListenAndServe(":8080", otelhttp.NewHandler(http.DefaultServeMux, "http.server"))'],
      ['main.go', 'line 4: (no import)', 'line 4: import "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"'],
    ])
    expect(plan.dependencyEdits.map((e) => e.name)).toEqual(
      expect.arrayContaining(['go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp', 'github.com/XSAM/otelsql']),
    )
    const first = await goInstaller.apply(plan)
    expect(first.outcome).toBe('instrumented')
    expect(first.followUpInstall).toBe('go mod tidy')
    expect(await fs.readFile(path.join(dir, 'db.go'), 'utf8')).toContain('otelsql.Open("postgres", "dsn")')

    const again = await goInstaller.plan(dir, { sourceEdit: true })
    expect(again.entrypointEdits).toEqual([])
    expect(again.dependencyEdits).toEqual([])
    expect((await goInstaller.apply(again)).outcome).toBe('already-instrumented')
  })

  it('restores every file it touched when an apply fails part way', async () => {
    await fs.writeFile(path.join(dir, 'go.mod'), GO_MOD)
    await fs.writeFile(path.join(dir, 'main.go'), MAIN)
    const plan = await goInstaller.plan(dir, { sourceEdit: true })
    // A generated file whose directory vanished makes the write fail after go.mod's original was read.
    plan.generatedFiles = [...(plan.generatedFiles ?? []), { file: path.join(dir, 'gone', 'x.go'), contents: 'x' }]
    await expect(goInstaller.apply(plan)).rejects.toThrow()
    expect(await fs.readFile(path.join(dir, 'go.mod'), 'utf8')).toBe(GO_MOD)
    expect(await fs.readFile(path.join(dir, 'main.go'), 'utf8')).toBe(MAIN)
    await expect(fs.stat(path.join(dir, 'neat_otel.go'))).rejects.toThrow()
    expect(await fs.readFile(path.join(dir, 'neat-rollback.patch'), 'utf8')).toContain('removed neat_otel.go')
  })
})

describe('wrapGoSource', () => {
  it('wraps a ListenAndServe handler and a Server literal, under an aliased import', () => {
    const src = [
      'package main',
      '',
      'import (',
      '\tstdhttp "net/http"',
      ')',
      '',
      'func main() {',
      '\tmux := stdhttp.NewServeMux()',
      '\tsrv := &stdhttp.Server{Addr: ":1", Handler: mux}',
      '\t_ = srv',
      '\t_ = stdhttp.ListenAndServeTLS(":2", "c", "k", mux)',
      '}',
      '',
    ].join('\n')
    const r = wrapGoSource(src)
    expect(r.source).toContain('Handler: otelhttp.NewHandler(mux, "http.server")')
    expect(r.source).toContain('stdhttp.ListenAndServeTLS(":2", "c", "k", otelhttp.NewHandler(mux, "http.server"))')
    expect(r.source).toContain('import "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"')
    expect(wrapGoSource(r.source!).source).toBeNull()
  })

  it('keeps database/sql when the file still uses it, and drops it when Open was its only use', () => {
    const used = 'package db\n\nimport "database/sql"\n\nfunc Open() (*sql.DB, error) { return sql.Open("pgx", "") }\n'
    expect(wrapGoSource(used).source).toContain('import "database/sql"')
    const only = 'package db\n\nimport (\n\t"database/sql"\n\t"fmt"\n)\n\nfunc Open() { db, _ := sql.Open("pgx", ""); fmt.Println(db) }\n'
    const out = wrapGoSource(only).source!
    expect(out).not.toContain('"database/sql"')
    expect(out).toContain('otelsql.Open("pgx", "")')
    expect(out).toContain('"fmt"')
  })

  it('leaves comments, strings, other packages and blank imports alone', () => {
    const src = [
      'package main',
      '',
      'import (',
      '\t_ "database/sql"',
      '\t"net/http"',
      ')',
      '',
      '// http.ListenAndServe(":1", nil)',
      'var s = "http.ListenAndServe(x, nil)"',
      'func f(other interface{ ListenAndServe(string, any) error }) { _ = other.ListenAndServe(":1", nil); _ = http.StatusOK }',
      '',
    ].join('\n')
    expect(wrapGoSource(src).source).toBeNull()
  })

  it('splices by byte offset past non-ASCII text', () => {
    const src = 'package main\n\nimport "net/http"\n\n// café ☕ ünïcode 日本\nfunc main() { _ = http.ListenAndServe(":8080", nil) }\n'
    expect(wrapGoSource(src).source).toContain('func main() { _ = http.ListenAndServe(":8080", otelhttp.NewHandler(http.DefaultServeMux, "http.server")) }')
  })
})

describe('wrapGoSource, review fixes', () => {
  it('never rewrites a call on a local that shadows the import (#1798)', () => {
    const src = [
      'package db',
      '',
      'import "database/sql"',
      '',
      'type fakeOpener struct{}',
      'func (fakeOpener) Open(a, b string) (*sql.DB, error) { return nil, nil }',
      '',
      'func f(sql fakeOpener) { _, _ = sql.Open("x", "y") }',
      'func g() { sql := fakeOpener{}; _, _ = sql.Open("x", "y") }',
      '',
    ].join('\n')
    expect(wrapGoSource(src).source).toBeNull()
  })

  it('uses an existing alias for otelhttp or otelsql', () => {
    const src = [
      'package main',
      '',
      'import (',
      '\t"net/http"',
      '\toh "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"',
      ')',
      '',
      'var _ = oh.NewHandler',
      'func main() { _ = http.ListenAndServe(":1", nil) }',
      '',
    ].join('\n')
    const out = wrapGoSource(src).source!
    expect(out).toContain('oh.NewHandler(http.DefaultServeMux, "http.server")')
    expect(out).not.toContain('otelhttp.NewHandler')
    expect(out.match(/otelhttp"/g)).toHaveLength(1)
  })

  it('keeps CRLF line endings when it adds an import', () => {
    const src = 'package main\r\n\r\nimport "net/http"\r\n\r\nfunc main() { _ = http.ListenAndServe(":1", nil) }\r\n'
    const out = wrapGoSource(src).source!
    expect(out).toContain('import "net/http"\r\nimport "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"')
    expect(out.replace(/\r\n/g, '')).not.toContain('\n')
  })
})

describe('--source-edit rollback, review fixes', () => {
  it('restores a stale generated neat_otel.go when the apply fails', async () => {
    await fs.writeFile(path.join(dir, 'go.mod'), GO_MOD)
    await fs.writeFile(path.join(dir, 'main.go'), MAIN)
    const stale = '// neat-otel-init v1: generated by NEAT.\npackage main\n'
    await fs.writeFile(path.join(dir, 'neat_otel.go'), stale)
    const plan = await goInstaller.plan(dir, { sourceEdit: true })
    plan.generatedFiles = [...(plan.generatedFiles ?? []), { file: path.join(dir, 'gone', 'x.go'), contents: 'x' }]
    await expect(goInstaller.apply(plan)).rejects.toThrow()
    expect(await fs.readFile(path.join(dir, 'neat_otel.go'), 'utf8')).toBe(stale)
  })
})

describe('neat attach go', () => {
  const quiet = { out: () => undefined }
  async function withEnvNeat(): Promise<void> {
    await fs.writeFile(path.join(dir, '.env.neat'), 'OTEL_SERVICE_NAME=shop\nOTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:4318/projects/p/v1/traces\n')
  }

  it('exits 2 without exactly one of --exe and --pid, or with a bad pid', async () => {
    for (const argv of [[], ['--exe', 'a', '--pid', '1'], ['--pid', 'x'], ['--pid', '0'], ['--nope', 'x']]) {
      expect(await runGoAttach(argv, { ...quiet, err: () => undefined, cwd: dir })).toBe(2)
    }
  })

  it('exits 2 and names the bare run when the service has no .env.neat', async () => {
    const err: string[] = []
    expect(await runGoAttach(['--exe', './app'], { ...quiet, err: (s) => err.push(s), cwd: dir, platform: 'linux', arch: 'x64' })).toBe(2)
    expect(err.join('')).toContain('Run `neat`')
  })

  it('exits 4 off Linux, naming --source-edit', async () => {
    await withEnvNeat()
    const err: string[] = []
    expect(await runGoAttach(['--exe', './app'], { ...quiet, err: (s) => err.push(s), cwd: dir, platform: 'darwin', arch: 'arm64' })).toBe(4)
    expect(err.join('')).toContain('--source-edit')
  })

  it('exits 4 without root and prints the sudo form, fetching nothing', async () => {
    await withEnvNeat()
    const err: string[] = []
    let fetched = false
    const code = await runGoAttach(['--exe', './app', '--service', '.'], {
      ...quiet,
      err: (s) => err.push(s),
      cwd: dir,
      platform: 'linux',
      arch: 'x64',
      isRoot: () => false,
      argv0: 'neat',
      ensure: async () => {
        fetched = true
        return '/x'
      },
    })
    expect(code).toBe(4)
    expect(fetched).toBe(false)
    expect(err.join('')).toContain('sudo neat attach go --exe ./app --service .')
  })

  it('runs the instrumenter as root against the binary, with the service name and endpoint', async () => {
    await withEnvNeat()
    const fakeBinary = path.join(dir, 'fetched-instrumenter')
    await fs.writeFile(fakeBinary, 'binary')
    const calls: Array<{ binary: string; args: string[]; env: NodeJS.ProcessEnv }> = []
    const code = await runGoAttach(['--exe', 'bin/app'], {
      ...quiet,
      err: () => undefined,
      cwd: dir,
      platform: 'linux',
      arch: 'arm64',
      isRoot: () => true,
      ensure: async () => fakeBinary,
      verify: false,
      run: async (binary, args, env) => {
        calls.push({ binary, args, env })
        return 0
      },
    })
    expect(code).toBe(0)
    expect(calls).toHaveLength(1)
    // It runs a private copy, not the file in NEAT_HOME, and removes it afterwards.
    expect(calls[0]!.binary).not.toBe(fakeBinary)
    expect(path.basename(calls[0]!.binary)).toBe('otel-go-instrumentation')
    await expect(fs.stat(calls[0]!.binary)).rejects.toThrow()
    expect(calls[0]!.args).toEqual(['-target-exe', path.join(dir, 'bin', 'app')])
    expect(calls[0]!.env).toMatchObject({
      OTEL_SERVICE_NAME: 'shop',
      OTEL_TRACES_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:4318/projects/p/v1/traces',
    })
  })
})

describe('neat attach go, review fixes', () => {
  async function envNeat(endpoint: string): Promise<void> {
    await fs.writeFile(path.join(dir, '.env.neat'), `OTEL_SERVICE_NAME=shop\nOTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${endpoint}\n`)
  }

  it('quotes paths in the printed sudo command', async () => {
    await envNeat('http://localhost:4318/projects/p/v1/traces')
    const err: string[] = []
    await runGoAttach(['--exe', "./my app's bin", '--service', '.'], {
      out: () => undefined, err: (s) => err.push(s), cwd: dir, platform: 'linux', arch: 'x64', isRoot: () => false, argv0: 'neat',
    })
    expect(err.join('')).toContain(`--exe './my app'\\''s bin' --service .`)
  })

  it('names an endpoint off this machine before attaching, and not a loopback one', async () => {
    const attach = async () => {
      const err: string[] = []
      const fake = path.join(dir, 'bin')
      await fs.writeFile(fake, 'x')
      await runGoAttach(['--pid', '42'], {
        out: () => undefined, err: (s) => err.push(s), cwd: dir, platform: 'linux', arch: 'x64', isRoot: () => true,
        ensure: async () => fake, verify: false, run: async () => 0,
      })
      return err.join('')
    }
    await envNeat('https://collector.example.com/v1/traces')
    expect(await attach()).toContain('spans will be sent to https://collector.example.com/v1/traces')
    await envNeat('http://127.0.0.1:4318/projects/p/v1/traces')
    expect(await attach()).not.toContain('spans will be sent to')
  })

  it('refuses to run a fetched binary whose bytes do not match the pinned checksum', async () => {
    await envNeat('http://localhost:4318/projects/p/v1/traces')
    const fake = path.join(dir, 'swapped')
    await fs.writeFile(fake, 'not the instrumenter')
    let ran = false
    const err: string[] = []
    const code = await runGoAttach(['--pid', '42'], {
      out: () => undefined, err: (s) => err.push(s), cwd: dir, platform: 'linux', arch: 'x64', isRoot: () => true,
      ensure: async () => fake,
      run: async () => {
        ran = true
        return 0
      },
    })
    expect(code).toBe(1)
    expect(ran).toBe(false)
    expect(err.join('')).toContain('does not match its pinned checksum')
  })
})

describe('the pinned instrumenter', () => {
  it('refuses off Linux and on an unpinned architecture', async () => {
    await expect(ensureGoAuto({ platform: 'darwin', arch: 'arm64', neatHome: dir })).rejects.toBeInstanceOf(GoAttachUnavailableError)
    await expect(ensureGoAuto({ platform: 'linux', arch: 'ia32', neatHome: dir })).rejects.toBeInstanceOf(GoAttachUnavailableError)
  })

  it('refuses a layer whose digest does not match, leaving nothing behind', async () => {
    const fakeFetch = (async (url: string) =>
      url.includes('/token')
        ? new Response(JSON.stringify({ token: 't' }))
        : new Response(Buffer.from('not the layer'))) as unknown as typeof fetch
    await expect(
      ensureGoAuto({ platform: 'linux', arch: 'x64', neatHome: dir, fetch: fakeFetch, notice: () => undefined }),
    ).rejects.toThrow(/checksum mismatch/)
    const left = await fs.readdir(path.join(dir, 'go-auto'), { recursive: true }).catch(() => [])
    expect(left.filter((f) => String(f).endsWith('otel-go-instrumentation'))).toEqual([])
  })
})

// The --source-edit output must build. Runs where a Go toolchain is given (CI sets NEAT_GO_BIN).
describe.runIf(Boolean(process.env.NEAT_GO_BIN))('a --source-edit service builds', () => {
  it('compiles a net/http + database/sql service after the wraps and go mod tidy', async () => {
    await fs.writeFile(path.join(dir, 'go.mod'), 'module example.com/shop\n\ngo 1.23\n\nrequire github.com/lib/pq v1.10.9\n')
    await fs.writeFile(
      path.join(dir, 'main.go'),
      [
        'package main',
        '',
        'import (',
        '\t"database/sql"',
        '\t"net/http"',
        '',
        '\t_ "github.com/lib/pq"',
        ')',
        '',
        'func main() {',
        '\tdb, err := sql.Open("postgres", "postgres://localhost/shop?sslmode=disable")',
        '\tif err != nil { panic(err) }',
        '\thttp.HandleFunc("/orders", func(w http.ResponseWriter, r *http.Request) { _ = db.PingContext(r.Context()) })',
        '\t_ = http.ListenAndServe(":8080", nil)',
        '}',
        '',
      ].join('\n'),
    )
    const result = await goInstaller.apply(await goInstaller.plan(dir, { sourceEdit: true }))
    expect(result.outcome).toBe('instrumented')
    const go = process.env.NEAT_GO_BIN!
    const env = { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: '-mod=mod' }
    await execFileAsync(go, ['mod', 'tidy'], { cwd: dir, env, timeout: 300_000 })
    await execFileAsync(go, ['build', '-o', 'shop', '.'], { cwd: dir, env, timeout: 300_000 })
    expect((await fs.stat(path.join(dir, 'shop'))).isFile()).toBe(true)
  }, 600_000)
})

describe('the attach message', () => {
  it('names one quoted command per binary on Linux, and why not elsewhere', () => {
    const linux = goAttachMessage('/srv/shop', ['/srv/shop/cmd/api', "/srv/my shop/cmd/worker"], 'linux', 'neat')
    expect(linux).toContain('sudo neat attach go --exe <the binary it runs as> --service /srv/shop/cmd/api')
    expect(linux).toContain("--service '/srv/my shop/cmd/worker'")
    const mac = goAttachMessage('/srv/shop', ['/srv/shop'], 'darwin')
    expect(mac).toContain('needs Linux')
    expect(mac).toContain('--source-edit')
    expect(mac).not.toContain('sudo')
  })
})

describe('attach follow-up fixes', () => {
  it('counts only localhost, [::1] and 127.0.0.0/8 IPv4 literals as this machine', () => {
    for (const u of ['http://localhost:4318/x', 'http://127.0.0.1:4318/x', 'http://127.9.8.7/x', 'http://[::1]:4318/x']) {
      expect(isLoopbackEndpoint(u), u).toBe(true)
    }
    for (const u of ['http://127.evil.example/x', 'http://127.0.0.1.nip.io/x', 'http://127.0.0.256/x', 'http://localhost.evil.example/x', 'https://collector.example.com/x', 'not a url']) {
      expect(isLoopbackEndpoint(u), u).toBe(false)
    }
  })

  it('leaves a file with a blank or dot otelhttp import alone', () => {
    for (const name of ['_', '.']) {
      const src = `package main\n\nimport (\n\t"net/http"\n\t${name} "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"\n)\n\nfunc main() { _ = http.ListenAndServe(":1", nil) }\n`
      expect(wrapGoSource(src).source, name).toBeNull()
    }
  })

  it('prints the sudo line with the running CLI by absolute path', () => {
    expect(neatCommand('/usr/local/bin/node', '/home/me/.npm/_npx/abc/node_modules/neat.is/dist/cli.cjs')).toBe(
      '/usr/local/bin/node /home/me/.npm/_npx/abc/node_modules/neat.is/dist/cli.cjs',
    )
    expect(neatCommand('/opt/my node/bin/node', '/x/cli.cjs')).toBe("'/opt/my node/bin/node' /x/cli.cjs")
    expect(goAttachMessage('/srv/a', ['/srv/a'], 'linux', '/n /c')).toContain('sudo /n /c attach go')
  })
})
