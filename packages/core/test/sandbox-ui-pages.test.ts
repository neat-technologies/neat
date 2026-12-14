import { describe, expect, it } from 'vitest'
import { planUiPages, servesPage } from '../src/sandbox/ui-pages.js'

// Which pages a Recon UI run visits (recon-ui.md section 3, neat-infra#508).

const html = (template: string, status = 200) => ({ template, status, contentType: 'text/html; charset=utf-8' })
const name = (id: string, n: number, k: number, route: string) => `flow:${id} ${n}/${k} GET ${route}`
const step = (id: string, n: number, k: number, route: string, path = route) => ({ name: name(id, n, k, route), request: { path } })
const A = 'aaaaaaaaaaaa'
const B = 'bbbbbbbbbbbb'

describe('servesPage', () => {
  it('takes a 2xx HTML answer only', () => {
    expect(servesPage(html('/'))).toBe(true)
    expect(servesPage({ template: '/', status: 204, contentType: 'TEXT/HTML' })).toBe(true)
    expect(servesPage({ template: '/api', status: 200, contentType: 'application/json' })).toBe(false)
    expect(servesPage({ template: '/', status: 200 })).toBe(false)
    expect(servesPage(html('/gone', 404))).toBe(false)
    expect(servesPage(html('/moved', 301))).toBe(false)
    expect(servesPage({ template: '/', status: null, contentType: 'text/html' })).toBe(false)
  })
})

describe('planUiPages', () => {
  it('plans HTML routes sorted by template, then flows in suite order, steps by position', () => {
    const plan = planUiPages({
      routes: [html('/shop'), html('/'), { template: '/api/items', status: 200, contentType: 'application/json' }, html('/shop')],
      flowSteps: [step(B, 2, 2, '/cart'), step(B, 1, 2, '/shop'), step(A, 1, 1, '/')],
    })
    expect(plan.pages).toEqual([
      { kind: 'route', template: '/' },
      { kind: 'route', template: '/shop' },
      { kind: 'flow', flow: `flow:${B}`, step: name(B, 1, 2, '/shop') },
      { kind: 'flow', flow: `flow:${B}`, step: name(B, 2, 2, '/cart') },
      { kind: 'flow', flow: `flow:${A}`, step: name(A, 1, 1, '/') },
    ])
    expect(plan.total).toBe(5)
  })

  it('never plans a destructive-GET route, core list or the suite deny words', () => {
    const plan = planUiPages({ routes: [html('/logout'), html('/archive'), html('/home')], flowSteps: [], denyWords: ['archive'] })
    expect(plan.pages).toEqual([{ kind: 'route', template: '/home' }])
    expect(plan.total).toBe(1)
  })

  it('ignores a step not named after a flow', () => {
    expect(planUiPages({ routes: [], flowSteps: [{ name: 'checkout works', request: { path: '/checkout' } }] })).toEqual({ pages: [], total: 0, denied: [] })
  })

  it('caps at 25 by default, counting the rest in total', () => {
    const routes = Array.from({ length: 30 }, (_, i) => html(`/p${String(i).padStart(2, '0')}`))
    const plan = planUiPages({ routes, flowSteps: [] })
    expect(plan.pages).toHaveLength(25)
    expect(plan.pages[24]).toEqual({ kind: 'route', template: '/p24' })
    expect(plan.total).toBe(30)
  })

  it('takes a flow whole or not at all, and lets a shorter later flow fit', () => {
    const plan = planUiPages({
      routes: [html('/a'), html('/b')],
      flowSteps: [step(A, 1, 2, '/x'), step(A, 2, 2, '/y'), step(B, 1, 1, '/z')],
      cap: 3,
    })
    expect(plan.pages).toEqual([
      { kind: 'route', template: '/a' },
      { kind: 'route', template: '/b' },
      { kind: 'flow', flow: `flow:${B}`, step: name(B, 1, 1, '/z') },
    ])
    expect(plan.total).toBe(5)
  })

  it("skips a flow whole when base's deny words match one of its steps, matching the path, and counts it", () => {
    const plan = planUiPages({
      routes: [html('/')],
      flowSteps: [
        step(A, 1, 2, '/orders'),
        step(A, 2, 2, '/orders/:id/archive', '/orders/1/archive'),
        step(B, 1, 1, '/cart'),
      ],
      denyWords: ['archive'],
    })
    expect(plan.pages).toEqual([
      { kind: 'route', template: '/' },
      { kind: 'flow', flow: `flow:${B}`, step: name(B, 1, 1, '/cart') },
    ])
    expect(plan.denied).toEqual([{ flow: `flow:${A}`, reason: 'destructive-get' }])
    expect(plan.total).toBe(4)
  })

  it("applies core's words on the path even when the name was cut", () => {
    const long = '/' + 'x'.repeat(120)
    const cut = { name: name(A, 1, 1, long).slice(0, 100), request: { path: `${long}/logout` } }
    const plan = planUiPages({ routes: [], flowSteps: [cut, step(B, 1, 1, '/cart')] })
    expect(plan.denied).toEqual([{ flow: `flow:${A}`, reason: 'destructive-get' }])
    expect(plan.pages).toEqual([{ kind: 'flow', flow: `flow:${B}`, step: name(B, 1, 1, '/cart') }])
  })
})
