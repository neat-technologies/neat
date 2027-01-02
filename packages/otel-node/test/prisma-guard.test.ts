import { describe, expect, it } from 'vitest'
import { guardPrismaInstrumentation } from '../src/prisma-guard.js'

// #2752: an error thrown by Prisma's tracing inside the query engine's callback stops the app. NEAT's guard turns
// Prisma's tracing off instead, says so once, and the query goes on.

// A stand-in for @prisma/instrumentation: enable() sets the helper the client reads, as 5.x does.
function fakeInstrumentation(scope: Record<string, unknown>, helper: Record<string, unknown>, key = 'PRISMA_INSTRUMENTATION') {
  return {
    enabled: false,
    enable() {
      this.enabled = true
      scope[key] = { helper }
    },
  }
}

const failing = (message: string) => () => {
  throw new TypeError(message)
}

describe("Prisma's tracing never stops the app (#2752)", () => {
  it('turns tracing off when an engine span fails, says so once, and lets the query go on', () => {
    const scope: Record<string, unknown> = {}
    const warnings: string[] = []
    const inst = fakeInstrumentation(scope, {
      isEnabled: () => true,
      getTraceParent: () => '00-abc-def-01',
      createEngineSpan: failing('parentTracer.getSpanLimits is not a function'),
    })
    guardPrismaInstrumentation(inst, (m) => warnings.push(m), scope)
    inst.enable()
    const helper = (scope.PRISMA_INSTRUMENTATION as { helper: Record<string, (...a: unknown[]) => unknown> }).helper
    expect(helper.isEnabled!()).toBe(true)
    expect(() => helper.createEngineSpan!({ span: true })).not.toThrow()
    expect(() => helper.createEngineSpan!({ span: true })).not.toThrow()
    expect(helper.isEnabled!()).toBe(false)
    expect(helper.getTraceParent!()).toBe('00-10-10-00')
    expect(warnings).toHaveLength(1)
    // The class only: an error's text can carry a query's values.
    expect(warnings[0]).toContain("Prisma's tracing failed (TypeError)")
    expect(warnings[0]).not.toContain('getSpanLimits')
    expect(warnings[0]).toContain("the app runs on, and its Prisma queries won't be traced")
  })

  it("runs the app's query when tracing fails before it, and passes the app's own error through untouched", async () => {
    const scope: Record<string, unknown> = {}
    const warnings: string[] = []
    const inst = fakeInstrumentation(scope, {
      isEnabled: () => true,
      runInChildSpan: failing('span setup failed'),
    })
    guardPrismaInstrumentation(inst, (m) => warnings.push(m), scope)
    inst.enable()
    const helper = (scope.PRISMA_INSTRUMENTATION as { helper: { runInChildSpan: (o: unknown, cb: () => unknown) => unknown } }).helper
    expect(helper.runInChildSpan({ name: 'query' }, () => 'rows')).toBe('rows')
    expect(warnings).toHaveLength(1)

    const scope2: Record<string, unknown> = {}
    const inst2 = fakeInstrumentation(scope2, { isEnabled: () => true, runInChildSpan: (_o: unknown, cb: () => unknown) => cb() })
    const warnings2: string[] = []
    guardPrismaInstrumentation(inst2, (m) => warnings2.push(m), scope2)
    inst2.enable()
    const helper2 = (scope2.PRISMA_INSTRUMENTATION as { helper: { runInChildSpan: (o: unknown, cb: () => unknown) => unknown } }).helper
    expect(() =>
      helper2.runInChildSpan({ name: 'query' }, () => {
        throw new Error('Unique constraint failed')
      }),
    ).toThrow('Unique constraint failed')
    expect(warnings2).toEqual([])
  })

  describe('the query never runs twice when tracing fails around it', () => {
    function guarded(runInChildSpan: (o: unknown, cb: () => unknown) => unknown) {
      const scope: Record<string, unknown> = {}
      const warnings: string[] = []
      const inst = fakeInstrumentation(scope, { isEnabled: () => true, runInChildSpan })
      guardPrismaInstrumentation(inst, (m) => warnings.push(m), scope)
      inst.enable()
      const helper = (scope.PRISMA_INSTRUMENTATION as { helper: { runInChildSpan: (o: unknown, cb: () => unknown) => unknown } }).helper
      return { helper, warnings }
    }

    it('tracing throws after the query ran: the query ran once and its result reaches the app', () => {
      let runs = 0
      const { helper, warnings } = guarded((_o, cb) => {
        cb()
        throw new TypeError('span end failed')
      })
      expect(helper.runInChildSpan({}, () => ++runs)).toBe(1)
      expect(runs).toBe(1)
      expect(warnings).toHaveLength(1)
    })

    it("tracing throws after the query failed: the query's own error reaches the app, once", () => {
      let runs = 0
      const { helper } = guarded((_o, cb) => {
        try {
          cb()
        } catch {
          // tracing swallows it and fails on its own
        }
        throw new TypeError('span end failed')
      })
      expect(() =>
        helper.runInChildSpan({}, () => {
          runs++
          throw new Error('Unique constraint failed')
        }),
      ).toThrow('Unique constraint failed')
      expect(runs).toBe(1)
    })

    it("an async query whose tracing rejects afterwards: the app gets the query's value, and it ran once", async () => {
      let runs = 0
      const { helper, warnings } = guarded(async (_o, cb) => {
        await cb()
        throw new TypeError('span end failed')
      })
      await expect(helper.runInChildSpan({}, async () => ++runs)).resolves.toBe(1)
      expect(runs).toBe(1)
      expect(warnings).toHaveLength(1)
    })

    it("an async query that fails: the app gets the query's own error, and it ran once", async () => {
      let runs = 0
      const { helper, warnings } = guarded(async (_o, cb) => {
        try {
          await cb()
        } finally {
          // tracing ends the span; nothing of its own fails here
        }
      })
      await expect(
        helper.runInChildSpan({}, async () => {
          runs++
          throw new Error('Unique constraint failed')
        }),
      ).rejects.toThrow('Unique constraint failed')
      expect(runs).toBe(1)
      expect(warnings).toEqual([])
    })
  })

  describe('a failed query leaves an error on its operation span (#2753)', () => {
    function recordingSpan() {
      const span = {
        status: undefined as { code: number; message?: string } | undefined,
        attrs: {} as Record<string, unknown>,
        events: [] as Array<{ name: string; attributes?: Record<string, unknown> }>,
        setStatus(st: { code: number; message?: string }) { this.status = st },
        setAttribute(k: string, v: unknown) { this.attrs[k] = v },
        addEvent(name: string, attributes?: Record<string, unknown>) { this.events.push({ name, attributes }) },
        isRecording: () => true,
      }
      return span
    }
    function helperWith(span: ReturnType<typeof recordingSpan>) {
      const scope: Record<string, unknown> = {}
      const inst = fakeInstrumentation(scope, {
        isEnabled: () => true,
        // As Prisma's helper does: the callback gets the span, and the span ends once the result settles.
        runInChildSpan: (_o: unknown, cb: (s: unknown) => unknown) => {
          const r = cb(span)
          return r && typeof (r as Promise<unknown>).then === 'function' ? (r as Promise<unknown>).finally(() => {}) : r
        },
      })
      guardPrismaInstrumentation(inst, () => {}, scope)
      inst.enable()
      return (scope.PRISMA_INSTRUMENTATION as { helper: { runInChildSpan: (o: unknown, cb: (s: unknown) => unknown) => unknown } }).helper
    }
    class PrismaClientKnownRequestError extends Error {
      code: string
      constructor(message: string, code: string) { super(message); this.name = 'PrismaClientKnownRequestError'; this.code = code }
    }

    it('marks the operation span with the error class and code, never the message', async () => {
      const span = recordingSpan()
      const helper = helperWith(span)
      const failure = new PrismaClientKnownRequestError("Raw query failed. Code: `1`. Message: `no such table: secret_customers`", 'P2010')
      await expect(helper.runInChildSpan({ name: 'operation' }, async () => { throw failure })).rejects.toBe(failure)
      expect(span.status).toEqual({ code: 2, message: 'PrismaClientKnownRequestError P2010' })
      expect(span.attrs['error.type']).toBe('P2010')
      expect(span.events).toEqual([{ name: 'exception', attributes: { 'exception.type': 'PrismaClientKnownRequestError', 'exception.message': 'PrismaClientKnownRequestError P2010' } }])
      expect(JSON.stringify(span)).not.toContain('secret_customers')
    })

    it('leaves a successful query and a failing inner step unmarked', async () => {
      const ok = recordingSpan()
      await expect(helperWith(ok).runInChildSpan({ name: 'operation' }, async () => 'rows')).resolves.toBe('rows')
      expect(ok.status).toBeUndefined()
      const inner = recordingSpan()
      await expect(helperWith(inner).runInChildSpan({ name: 'serialize' }, async () => { throw new Error('x') })).rejects.toThrow('x')
      expect(inner.status).toBeUndefined()
    })
  })

  describe('hardening (#2770 review)', () => {
    function guardedWith(helperImpl: Record<string, unknown>) {
      const scope: Record<string, unknown> = {}
      const warnings: string[] = []
      const inst = fakeInstrumentation(scope, { isEnabled: () => true, ...helperImpl })
      guardPrismaInstrumentation(inst, (m) => warnings.push(m), scope)
      inst.enable()
      return { helper: (scope.PRISMA_INSTRUMENTATION as { helper: Record<string, (...a: unknown[]) => unknown> }).helper, warnings }
    }

    it('runs the query once even when the helper calls it twice', async () => {
      let runs = 0
      const { helper } = guardedWith({ runInChildSpan: async (_o: unknown, cb: () => Promise<unknown>) => { await cb(); return cb() } })
      await expect(helper.runInChildSpan!({}, async () => ++runs)).resolves.toBe(1)
      expect(runs).toBe(1)
    })

    it('a rejected promise from an engine-span call goes nowhere but the switch-off', async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (e: unknown) => unhandled.push(e)
      process.on('unhandledRejection', onUnhandled)
      try {
        const { helper, warnings } = guardedWith({
          createEngineSpan: () => Promise.reject(new TypeError('engine')),
          dispatchEngineSpans: () => Promise.reject(new TypeError('engine')),
        })
        expect(() => helper.createEngineSpan!({})).not.toThrow()
        expect(() => helper.dispatchEngineSpans!([])).not.toThrow()
        await new Promise((r) => setTimeout(r, 20))
        expect(unhandled).toEqual([])
        expect(warnings).toHaveLength(1)
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })

    it('a helper promise that rejects before the query ran: the query runs once, untraced', async () => {
      let runs = 0
      const { helper, warnings } = guardedWith({ runInChildSpan: () => Promise.reject(new TypeError('setup')) })
      await expect(helper.runInChildSpan!({}, async () => ++runs)).resolves.toBe(1)
      expect(runs).toBe(1)
      expect(warnings).toHaveLength(1)
    })
  })

  it('guards the versioned key later releases use, and passes through what it does not know', () => {
    const scope: Record<string, unknown> = {}
    const extra = () => 'kept'
    const inst = fakeInstrumentation(scope, { isEnabled: () => true, dispatchEngineSpans: failing('boom'), somethingNew: extra }, 'V6_PRISMA_INSTRUMENTATION')
    const warnings: string[] = []
    guardPrismaInstrumentation(inst, (m) => warnings.push(m), scope)
    inst.enable()
    const helper = (scope.V6_PRISMA_INSTRUMENTATION as { helper: Record<string, (...a: unknown[]) => unknown> }).helper
    expect(() => helper.dispatchEngineSpans!([])).not.toThrow()
    expect(helper.somethingNew!()).toBe('kept')
    expect(warnings).toHaveLength(1)
  })

  it('changes nothing while tracing works', () => {
    const scope: Record<string, unknown> = {}
    const spans: unknown[] = []
    const inst = fakeInstrumentation(scope, {
      isEnabled: () => true,
      getTraceParent: () => '00-abc-def-01',
      createEngineSpan: (s: unknown) => spans.push(s),
      runInChildSpan: (_o: unknown, cb: () => unknown) => cb(),
    })
    const warnings: string[] = []
    guardPrismaInstrumentation(inst, (m) => warnings.push(m), scope)
    inst.enable()
    const helper = (scope.PRISMA_INSTRUMENTATION as { helper: Record<string, (...a: unknown[]) => unknown> }).helper
    helper.createEngineSpan!({ span: 1 })
    expect(spans).toEqual([{ span: 1 }])
    expect(helper.getTraceParent!()).toBe('00-abc-def-01')
    expect(helper.runInChildSpan!({}, () => 3)).toBe(3)
    expect(warnings).toEqual([])
  })
})
