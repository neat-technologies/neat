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
    expect(warnings[0]).toContain("Prisma's tracing failed (parentTracer.getSpanLimits is not a function)")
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
