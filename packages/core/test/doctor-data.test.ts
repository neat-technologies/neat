import { describe, it, expect } from 'vitest'
import { runDoctorChecks } from '../src/doctor-cli.js'

// #2645: neat doctor reads the same coverage the API serves, and fails a `data` check when a running service's
// traffic never reaches a data store its code uses, instead of saying "all good".

const resolve = () => ({ project: { name: 'shop', detail: 'shop' }, endpoint: 'http://localhost:8081', daemonProject: 'shop', via: 'local' })

function fetchWith(coverage: unknown) {
  return ((url: string) => {
    const u = String(url)
    if (u.endsWith('/health')) return Promise.resolve(new Response(JSON.stringify({ ok: true, projects: [{ name: 'shop', nodeCount: 5, edgeCount: 3 }] })))
    if (u.endsWith('/projects/shop/graph/coverage')) return Promise.resolve(new Response(JSON.stringify(coverage)))
    return Promise.resolve(new Response('{}', { status: 404 }))
  }) as unknown as typeof fetch
}

const entry = (data: unknown, observed = true, firstObserved?: string) => ({ id: 'service:web', name: 'web', observed, callerSideOnly: false, ...(firstObserved ? { firstObserved } : {}), data })

describe('neat doctor data check (#2645)', () => {
  it('warns, never fails, naming the store and the likely cause, when routes are seen and the database is not', async () => {
    const checks = await runDoctorChecks({
      nodeVersion: '20.11.0',
      env: {},
      resolve,
      fetchImpl: fetchWith({
        static: null, count: 1, total: 1,
        services: [entry({ declared: [{ id: 'client:postgres', name: 'postgres', engine: 'postgresql', via: 'postgres', why: 'not-reached' }], observed: [], state: 'unseen' })],
      }),
    } as never)
    const data = checks.find((c) => c.name === 'data')
    expect(data).toMatchObject({ ok: true, warning: true })
    expect(data?.detail).toBe('web: requests are seen but none reached postgres (postgresql): a bundled driver, a missing loader hook, or a code path not run yet')
    expect(data?.fix).toMatch(/re-run `neat init --apply`/)
  })

  it('passes when the stores are reached, and adds no check when no running service declares one', async () => {
    const seen = await runDoctorChecks({
      nodeVersion: '20.11.0', env: {}, resolve,
      fetchImpl: fetchWith({ static: null, count: 1, total: 1, services: [entry({ declared: [{ id: 'database:postgresql:db', name: 'db', engine: 'postgresql' }], observed: ['database:postgresql:db'], state: 'seen' })] }),
    } as never)
    expect(seen.find((c) => c.name === 'data')).toMatchObject({ ok: true })
    const quiet = await runDoctorChecks({
      nodeVersion: '20.11.0', env: {}, resolve,
      fetchImpl: fetchWith({ static: null, count: 1, total: 1, services: [entry({ declared: [{ id: 'client:pg', name: 'pg', engine: 'postgresql', via: 'pg' }], observed: [], state: 'unseen' }, false)] }),
    } as never)
    expect(quiet.find((c) => c.name === 'data')).toBeUndefined()
  })

  it('says nothing about a store NEAT cannot tell about: no line, no warning (#2645)', async () => {
    const neon = { id: 'client:@neondatabase/serverless', name: '@neondatabase/serverless', engine: 'postgresql', via: '@neondatabase/serverless', cannotTell: true }
    const alone = await runDoctorChecks({
      nodeVersion: '20.11.0', env: {}, resolve,
      fetchImpl: fetchWith({ static: null, count: 1, total: 1, services: [entry({ declared: [neon], observed: [], state: 'cannot-tell' })] }),
    } as never)
    expect(alone.find((c) => c.name === 'data')).toBeUndefined()
    const beside = await runDoctorChecks({
      nodeVersion: '20.11.0', env: {}, resolve,
      fetchImpl: fetchWith({ static: null, count: 1, total: 1, services: [entry({ declared: [neon, { id: 'database:mysql:db', name: 'db', engine: 'mysql' }], observed: ['database:mysql:db'], state: 'seen' })] }),
    } as never)
    const data = beside.find((c) => c.name === 'data')
    expect(data).toMatchObject({ ok: true })
    expect(data?.warning).toBeFalsy()
    expect(JSON.stringify(data)).not.toContain('neondatabase')
  })

  it('passes with "watching" while a service is too new to say why', async () => {
    const checks = await runDoctorChecks({
      nodeVersion: '20.11.0', env: {}, resolve,
      now: () => Date.parse('2026-12-30T12:07:00.000Z'),
      fetchImpl: fetchWith({ static: null, count: 1, total: 1, services: [entry({ declared: [{ id: 'client:pg', name: 'pg', engine: 'postgresql', via: 'pg' }], observed: [], state: 'unseen' }, true, '2026-12-30T12:00:00.000Z')] }),
    } as never)
    expect(checks.find((c) => c.name === 'data')).toEqual({ name: 'data', ok: true, detail: 'watching web for 7 min; no data store reached yet' })
  })
})
