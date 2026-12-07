import { describe, it, expect } from 'vitest'
import { deepestApplicationFrame } from '../src/stacktrace.js'

// Stacktrace code-locus recovery (ADR-216). The parser recovers the deepest
// APPLICATION frame — the frame nearest the throw site that is not runtime /
// vendor code — across the common frame shapes, keying only on generic frame
// syntax and generic vendor-prefix markers (never a language name).

describe('deepestApplicationFrame', () => {
  it('recovers the deepest application frame from a Python traceback, skipping site-packages', () => {
    const trace = [
      'Traceback (most recent call last):',
      '  File "/usr/local/lib/python3.12/site-packages/opentelemetry/trace/__init__.py", line 589, in use_span',
      '    yield span',
      '  File "/usr/local/lib/python3.12/site-packages/opentelemetry/sdk/trace/__init__.py", line 1105, in start_as_current_span',
      '    yield span',
      '  File "/usr/src/app/recommendation_server.py", line 96, in get_product_list',
      '    product_ids = [x.id for x in cat_response.products_list]',
      "AttributeError: 'ListProductsResponse' object has no attribute 'products_list'",
    ].join('\n')

    const frame = deepestApplicationFrame(trace)
    expect(frame).not.toBeNull()
    expect(frame!.file).toBe('/usr/src/app/recommendation_server.py')
    expect(frame!.line).toBe(96)
    expect(frame!.fn).toBe('get_product_list')
  })

  it('recovers the throw-site frame from a Node/V8 stack (most recent first), skipping node_modules and node: internals', () => {
    const trace = [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      '    at getProductList (/usr/src/app/server.js:96:32)',
      '    at /usr/src/app/node_modules/@grpc/grpc-js/build/src/server-call.js:180:20',
      '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
    ].join('\n')

    const frame = deepestApplicationFrame(trace)
    expect(frame).not.toBeNull()
    expect(frame!.file).toBe('/usr/src/app/server.js')
    expect(frame!.line).toBe(96)
    expect(frame!.fn).toBe('getProductList')
  })

  it('recovers a bare (anonymous) Node frame with no function name', () => {
    const trace = [
      'Error: boom',
      '    at /usr/src/app/worker.js:12:9',
      '    at /usr/src/app/node_modules/bullmq/dist/worker.js:400:10',
    ].join('\n')

    const frame = deepestApplicationFrame(trace)
    expect(frame).not.toBeNull()
    expect(frame!.file).toBe('/usr/src/app/worker.js')
    expect(frame!.line).toBe(12)
    expect(frame!.fn).toBeUndefined()
  })

  it('recovers the throw-site frame from a JVM-style stack (most recent first)', () => {
    const trace = [
      'java.lang.NullPointerException: Cannot invoke "..." because "products" is null',
      '\tat com.example.rec.RecommendationServer.getProductList(RecommendationServer.java:96)',
      '\tat io.grpc.internal.ServerCallImpl.internalClose(ServerCallImpl.java:342)',
      '\tat java.base/java.lang.Thread.run(Thread.java:840)',
    ].join('\n')

    const frame = deepestApplicationFrame(trace)
    expect(frame).not.toBeNull()
    expect(frame!.file).toBe('RecommendationServer.java')
    expect(frame!.line).toBe(96)
    expect(frame!.fn).toBe('com.example.rec.RecommendationServer.getProductList')
  })

  it('recovers nothing from an all-vendor stacktrace — never fabricates a locus', () => {
    const trace = [
      'Traceback (most recent call last):',
      '  File "/usr/local/lib/python3.12/site-packages/grpc/_server.py", line 552, in _call_behavior',
      '    response = behavior(...)',
      '  File "/usr/local/lib/python3.12/site-packages/opentelemetry/instrumentation/grpc/_server.py", line 300, in telemetry_interceptor',
      '    raise error',
      'RuntimeError: interceptor failed',
    ].join('\n')

    expect(deepestApplicationFrame(trace)).toBeNull()
  })

  it('recovers nothing from a stacktrace with no frames at all, or none provided', () => {
    expect(deepestApplicationFrame(undefined)).toBeNull()
    expect(deepestApplicationFrame('')).toBeNull()
    expect(deepestApplicationFrame('AttributeError: nope, no frames here')).toBeNull()
  })

  it('picks the last (deepest) application frame when several are present in a Python trace', () => {
    const trace = [
      'Traceback (most recent call last):',
      '  File "/usr/src/app/main.py", line 10, in main',
      '    handle()',
      '  File "/usr/src/app/handlers.py", line 44, in handle',
      '    do_work()',
      '  File "/usr/src/app/work.py", line 88, in do_work',
      '    raise ValueError("x")',
      'ValueError: x',
    ].join('\n')

    const frame = deepestApplicationFrame(trace)
    expect(frame!.file).toBe('/usr/src/app/work.py')
    expect(frame!.line).toBe(88)
    expect(frame!.fn).toBe('do_work')
  })

  it('recovers the throw-site frame from a two-line goroutine trace, skipping the toolchain and the module cache', () => {
    const trace = [
      'goroutine 34 [running]:',
      'runtime/debug.Stack()',
      '\t/usr/local/go/src/runtime/debug/stack.go:26 +0x5e',
      'github.com/gorilla/mux.(*Router).ServeHTTP(0xc000128000, {0x7a1e40, 0xc00012e000}, 0xc000146000)',
      '\t/go/pkg/mod/github.com/gorilla/mux@v1.8.1/mux.go:212 +0x1e2',
      'main.(*gateway).getUser(0xc00011e000, {0xc000014090, 0x2})',
      '\t/srv/gateway/client.go:25 +0x1d',
      'main.main()',
      '\t/srv/gateway/main.go:12 +0x85',
      'net/http.HandlerFunc.ServeHTTP(...)',
      '\t/usr/local/go/src/net/http/server.go:2166',
    ].join('\n')

    const frame = deepestApplicationFrame(trace)
    expect(frame).toEqual({ file: '/srv/gateway/client.go', line: 25, fn: 'main.(*gateway).getUser' })
  })

  it('reads a goroutine trace built with trimmed paths, and a workspace under a go/src root', () => {
    const trimmed = ['panic({0x1040a0, 0x14000})', '\truntime/panic.go:770 +0x124', 'example.com/gateway.handler()', '\texample.com/gateway/handler.go:9 +0x2c'].join('\n')
    expect(deepestApplicationFrame(trimmed)).toMatchObject({ file: 'example.com/gateway/handler.go', line: 9 })
    const workspace = ['main.run()', '\t/go/src/github.com/acme/api/run.go:40 +0x18'].join('\n')
    expect(deepestApplicationFrame(workspace)).toMatchObject({ file: '/go/src/github.com/acme/api/run.go', line: 40 })
  })

  it('keeps application code under a go/src root that has no host segment', () => {
    const trace = [
      'net/http.(*conn).serve(0xc0001a2000, {0x7a2b68, 0xc00018e000})',
      '\t/usr/local/go/src/net/http/server.go:2092 +0x5e',
      'main.handle(0xc000128000)',
      '\t/go/src/app/main.go:31 +0x1d',
    ].join('\n')
    expect(deepestApplicationFrame(trace)).toMatchObject({ file: '/go/src/app/main.go', line: 31, fn: 'main.handle' })
  })

  it('skips every standard-library frame of a trimmed build, not only the runtime ones', () => {
    const trace = [
      'net/http.HandlerFunc.ServeHTTP(...)',
      '\tnet/http/server.go:2166',
      'encoding/json.(*Decoder).Decode(0xc00011c000, {0x6b1e20, 0xc000012018})',
      '\tencoding/json/stream.go:73 +0x18c',
      'app/internal/api.decode(0xc000146000)',
      '\tapp/internal/api/decode.go:18 +0x74',
    ].join('\n')
    expect(deepestApplicationFrame(trace)).toMatchObject({ file: 'app/internal/api/decode.go', line: 18 })
    const onlyStdlib = ['sync.(*Mutex).Lock(...)', '\tsync/mutex.go:90', 'time.Sleep(0x3b9aca00)', '\truntime/time.go:285 +0x12c'].join('\n')
    expect(deepestApplicationFrame(onlyStdlib)).toBeNull()
  })

  it('recovers nothing from a goroutine trace with only toolchain and module-cache frames', () => {
    const trace = [
      'runtime.gopark(0x0, 0x0, 0x0, 0x0, 0x0)',
      '\t/opt/homebrew/Cellar/go/1.23.2/libexec/src/runtime/proc.go:424 +0xc8',
      'github.com/jackc/pgx/v5.(*Conn).Query(...)',
      '\t/Users/dev/go/pkg/mod/github.com/jackc/pgx/v5@v5.7.1/conn.go:735 +0x40',
    ].join('\n')
    expect(deepestApplicationFrame(trace)).toBeNull()
  })

  it('reads a trimmed frame under a standard-library directory name as toolchain code, even for a module of that name', () => {
    // With trimmed paths a module named `net` and the standard library's `net` print the
    // same path. Nothing in the frame tells them apart, so it is not attributed: the
    // caller keeps its service-level attribution and no code node is claimed.
    const trace = ['net.handle(0xc000128000)', '\tnet/handler.go:12 +0x1d'].join('\n')
    expect(deepestApplicationFrame(trace)).toBeNull()
  })
})
