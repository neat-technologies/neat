// The readers through neat.json (ADR-333): a repository without neat.json reads exactly as before, and one
// whose neat.json was converted from its old files reads the same settings from it. A broken neat.json
// doesn't block: the old files are read, and neatJsonState names where it is broken.

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { convertToNeatJson } from '../src/sandbox/neat-json-convert.js'
import { brokenNeatJsonNote, brokenSettingsDetail, keepsNeatJson, NEAT_JSON_MAX_BYTES, neatJsonState, settingsSourceNotes, unknownSettingsNote } from '../src/sandbox/neat-json-read.js'
import { sayAlways } from '../src/gate-cli.js'
import type { GateConditionProvider, GateContext, GateProviderResult } from '../src/gate-providers.js'
import { readQaConfig } from '../src/sandbox/qa-config.js'
import { ensureReconSuiteStarter, readReconSuite, resolveReconSuite } from '../src/sandbox/recon-suite.js'
import { readStubFixtures } from '../src/sandbox/stubs.js'

const qaJson = JSON.stringify({
  app: { start: 'npm start', port: 3000, ready: { path: '/health' }, env: { NODE_ENV: 'test' } },
  routes: { methods: ['GET', 'HEAD', 'POST'] },
  steps: [{ name: 'sign up', request: { method: 'POST', path: '/users', body: '{"email":"a@example.test"}' }, expect: { status: 201 } }],
  cases: [{ name: 'vendor down', request: { method: 'GET', path: '/items' }, faults: [{ host: 'api.vendor.test', method: 'GET', path: '/v1/items', fault: '500' }] }],
})
const stubsJson = JSON.stringify({ fixtures: [{ host: 'api.vendor.test', method: 'GET', path: '/v1/items/{id}', status: 200, body: { id: 1 } }] })
const reconYml = [
  'budgets:',
  '  minutes: 20',
  'personas: [expert]',
  'flows:',
  '  skip: ["step:legacy probe"]',
  '  deny: [archive]',
  'checks:',
  '  replay: warn',
  '',
].join('\n')

const made: string[] = []
afterEach(async () => {
  for (const dir of made.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

async function repo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neat-json-read-'))
  made.push(dir)
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await fs.writeFile(path.join(dir, rel), text, 'utf8')
  }
  return dir
}

async function readAll(dir: string) {
  const recon = await readReconSuite(dir)
  return {
    qa: await readQaConfig(dir),
    stubs: await readStubFixtures(dir, dir),
    // `text` is the old file's bytes, for a proposal's basis; the settings are what is compared.
    recon: recon.ok ? { ok: true, suite: recon.suite, present: recon.present } : recon,
  }
}

const oldFiles = { '.neat/qa.json': qaJson, '.neat/stubs.json': stubsJson, '.neat/recon.yml': reconYml }

describe('reading settings through neat.json', () => {
  it('reads the same settings from a converted neat.json as from the old files', async () => {
    const fromOld = await readAll(await repo(oldFiles))
    expect(fromOld.qa.ok && fromOld.stubs.ok && fromOld.recon.ok).toBe(true)

    const converted = convertToNeatJson({ qa: qaJson, stubs: stubsJson, recon: reconYml })
    expect(converted.problems).toEqual([])
    const fromNew = await readAll(await repo({ 'neat.json': converted.text }))
    expect(fromNew).toEqual(fromOld)
  })

  it('reads a repository without neat.json exactly as before, malformed files included', async () => {
    const dir = await repo({ '.neat/qa.json': '{', '.neat/stubs.json': stubsJson })
    expect(await neatJsonState(dir)).toEqual({ state: 'absent' })
    expect(await readQaConfig(dir)).toEqual({ ok: false, reason: '.neat/qa.json is not valid JSON' })
    expect((await readStubFixtures(dir, dir)).ok).toBe(true)
    const recon = await readReconSuite(dir)
    expect(recon).toMatchObject({ ok: true, suite: {}, present: false })
  })

  it('reads a part from neat.json when it has it, and keeps reading the old file for a part it leaves out', async () => {
    // neat.json holds only `app`: qa.json is ignored, and stubs.json and recon.yml are still read.
    const dir = await repo({ ...oldFiles, 'neat.json': JSON.stringify({ version: 1, app: { port: 4000 } }) })
    expect(await readQaConfig(dir)).toEqual({ ok: true, config: { app: { port: 4000 } } })
    const fromOld = await readAll(await repo(oldFiles))
    expect(await readStubFixtures(dir, dir)).toEqual(fromOld.stubs)
    const recon = await readReconSuite(dir)
    expect(recon.ok && recon.suite).toEqual(fromOld.recon.ok && (fromOld.recon as { suite: unknown }).suite)
    expect(await settingsSourceNotes(dir, dir, 'base')).toEqual([
      '.neat/qa.json on the base branch is ignored: neat.json holds app, routes, steps or cases',
      '.neat/stubs.json on the base branch is still read: neat.json has no stubs',
      '.neat/recon.yml on the base branch is still read: neat.json has no recon or journeys',
    ])
  })

  it('takes an explicitly empty part as the setting, and says the old file is ignored', async () => {
    const dir = await repo({ ...oldFiles, 'neat.json': JSON.stringify({ version: 1, stubs: [], steps: [], recon: {} }) })
    expect(await readStubFixtures(dir, dir)).toEqual({ ok: true, fixtures: [], from: 'base' })
    expect(await readQaConfig(dir)).toEqual({ ok: true, config: { steps: [] } })
    expect(await readReconSuite(dir)).toMatchObject({ ok: true, suite: {}, present: true })
    expect(await settingsSourceNotes(dir, dir, 'head')).toEqual([
      '.neat/qa.json in this pull request is ignored: neat.json holds app, routes, steps or cases',
      '.neat/stubs.json in this pull request is ignored: neat.json holds stubs',
      '.neat/recon.yml in this pull request is ignored: neat.json holds recon or journeys',
    ])
  })

  it('says nothing about sources when only one kind of file is there', async () => {
    expect(await settingsSourceNotes(await repo(oldFiles), '/nonexistent-root', 'base')).toEqual([])
    expect(await settingsSourceNotes(await repo({ 'neat.json': JSON.stringify({ version: 1, app: { port: 1 } }) }), '/nonexistent-root', 'base')).toEqual([])
  })

  it('falls back to the old files when neat.json is broken, and says where it is broken', async () => {
    const dir = await repo({ ...oldFiles, 'neat.json': JSON.stringify({ app: { port: 'sk_live_secret' } }) })
    const state = await neatJsonState(dir)
    expect(state).toEqual({ state: 'broken', reason: 'neat.json: app: invalid_type' })
    expect(JSON.stringify(state)).not.toContain('sk_live_secret')
    const fromBroken = await readAll(dir)
    const fromOld = await readAll(await repo(oldFiles))
    expect(fromBroken).toEqual(fromOld)
  })

  it('keeps base and head apart: a base neat.json with stubs wins over a head stubs.json', async () => {
    const base = await repo({ 'neat.json': convertToNeatJson({ stubs: stubsJson }).text })
    const head = await repo({ '.neat/stubs.json': JSON.stringify({ fixtures: [] }) })
    const read = await readStubFixtures(base, head)
    expect(read).toMatchObject({ ok: true, from: 'base' })
    expect(read.ok && read.fixtures).toHaveLength(1)
  })

  it('writes no recon.yml starter into a repository that keeps neat.json', async () => {
    const withNeatJson = await repo({ 'neat.json': '{"version":1}' })
    expect(await keepsNeatJson(withNeatJson)).toBe(true)
    expect(await ensureReconSuiteStarter(withNeatJson)).toBeNull()
    await expect(fs.access(path.join(withNeatJson, '.neat/recon.yml'))).rejects.toThrow()

    const without = await repo({})
    expect(await ensureReconSuiteStarter(without)).toBe(path.join(without, '.neat/recon.yml'))
  })

  it('says a broken neat.json on every check, on either side, and names only the key path', async () => {
    const broken = await repo({ 'neat.json': JSON.stringify({ steps: [{ name: 'x', request: { path: 'no-slash-sk_live_x' } }] }) })
    const fine = await repo({ 'neat.json': '{"version":1}' })
    const none = await repo({})
    expect(await brokenNeatJsonNote(fine, 'base')).toBeUndefined()
    expect(await brokenNeatJsonNote(none, 'head')).toBeUndefined()
    const base = await brokenNeatJsonNote(broken, 'base')
    const head = await brokenNeatJsonNote(broken, 'head')
    expect(base).toMatch(/^neat\.json on the base branch is broken \(neat\.json: steps: /)
    expect(head).toMatch(/^this pull request's neat\.json is broken .*this alone doesn't block$/)
    expect(`${base}${head}`).not.toContain('sk_live_x')

    // Every result carries it, a pass that checked nothing included, and the status is untouched.
    const empty = { name: 'routes', status: 'pass', detail: 'nothing to call', coverage: { empty: 'none-extracted' } } as unknown as GateProviderResult
    const failed = { name: 'steps', status: 'fail', detail: 'step 1 failed' } as unknown as GateProviderResult
    const provider = (r: GateProviderResult): GateConditionProvider => ({ name: r.name, required: true, run: async () => r })
    const ctx = {} as GateContext
    for (const r of [empty, failed]) {
      const told = await sayAlways(provider(r), base!).run(ctx)
      expect(told.status).toBe(r.status)
      expect(told.detail).toContain(base!)
      expect(told.coverage?.note).toContain(base!)
    }
  })

  it("can't loosen its own checks by editing neat.json: base's settings decide, as with recon.yml", async () => {
    const preset = { budgets: { minutes: 30, fixAttempts: 2 }, personas: [], platforms: [] }
    const strict = { version: 1, recon: { budgets: { minutes: 20 }, checks: { replay: 'block' } }, journeys: { deny: ['archive'] } }
    const looser = { version: 1, recon: { budgets: { minutes: 30 }, checks: { replay: 'warn', routes: 'warn' } }, journeys: { skip: ['step:sign up'] } }
    const base = await readReconSuite(await repo({ 'neat.json': JSON.stringify(strict) }))
    const head = await readReconSuite(await repo({ 'neat.json': JSON.stringify(looser) }))
    const fromNeatJson = resolveReconSuite({ preset, base, head })

    // The same two settings as recon.yml files resolve the same way.
    const yml = (o: typeof strict | typeof looser) =>
      JSON.stringify({ ...o.recon, flows: o.journeys })
    const baseYml = await readReconSuite(await repo({ '.neat/recon.yml': yml(strict) }))
    const headYml = await readReconSuite(await repo({ '.neat/recon.yml': yml(looser) }))
    const fromYml = resolveReconSuite({ preset, base: baseYml, head: headYml })

    expect(fromNeatJson.suite).toEqual(fromYml.suite)
    expect(fromNeatJson.suite.checks.replay).toBe('block')
    expect(fromNeatJson.suite.checks.routes).not.toBe('warn')
    expect(fromNeatJson.suite.budgets.minutes).toBe(20)
    expect(fromNeatJson.malformed).toEqual([])
  })

  it('names neat.json, not .neat/stubs.json, when fixtures from neat.json tie', async () => {
    const tie = { version: 1, stubs: [
      { host: 'api.vendor.test', method: 'GET', path: '/v1/items/{id}', status: 200 },
      { host: 'api.vendor.test', method: 'GET', path: '/v1/items/{slug}', status: 404 },
    ] }
    const dir = await repo({ 'neat.json': JSON.stringify(tie) })
    const read = await readStubFixtures(dir, dir)
    expect(read).toEqual({ ok: false, reason: 'neat.json has two stub fixtures that tie for one request', from: 'base' })
  })

  it("names only the top-level part of a broken neat.json, never the repo's own keys or values", async () => {
    const envKey = 'MY_PRIVATE_SETTING_NAME'
    const dir = await repo({ 'neat.json': JSON.stringify({ app: { env: { [envKey]: 42 } }, steps: [{ name: 'x', request: { path: '/a', headers: { 'X-Secret-Header-Name': 1 } } }] }) })
    const state = await neatJsonState(dir)
    expect(state.state).toBe('broken')
    const reason = (state as { reason: string }).reason
    expect(reason).toMatch(/^neat\.json: (app|steps): /)
    expect(reason).not.toContain(envKey)
    expect(reason).not.toContain('X-Secret-Header-Name')
  })

  it('reads the rest of a neat.json with a top-level key it does not know, and says the key on every run', async () => {
    const dir = await repo({ 'neat.json': JSON.stringify({ fromANewerNeat: { x: 'sk_live_x' }, app: { port: 3000 } }) })
    expect(await neatJsonState(dir)).toEqual({ state: 'ok', value: { app: { port: 3000 } }, unknownKeys: ['"fromANewerNeat"'] })
    expect(await readQaConfig(dir)).toMatchObject({ ok: true, config: { app: { port: 3000 } } })
    expect(await unknownSettingsNote(dir, 'head')).toBe(`in this pull request, neat.json has a key this version of NEAT doesn't know, left out: "fromANewerNeat"`)
    expect(await brokenNeatJsonNote(dir, 'head')).toBeUndefined()
    expect(await brokenSettingsDetail(await repo({ 'neat.json': '{"version":1}' }), dir)).toBeUndefined()
    // A name that could carry markup or a mention is not repeated.
    const odd = await repo({ 'neat.json': JSON.stringify({ '](http://x) @someone': 1, a: 1, b: 1, c: 1, d: 1, e: 1 }) })
    expect(await unknownSettingsNote(odd, 'base')).toBe(`on the base branch, neat.json has keys this version of NEAT doesn't know, left out: one whose name is not plain text, "a", "b", "c", "d" and 1 more`)
  })

  it('reports a neat.json over the size cap as broken without parsing it', async () => {
    const dir = await repo({ 'neat.json': ' '.repeat(NEAT_JSON_MAX_BYTES + 1) })
    expect(await neatJsonState(dir)).toEqual({ state: 'broken', reason: `neat.json is larger than ${NEAT_JSON_MAX_BYTES / 1024} KB` })
  })

  it('reads unknown when a pull request breaks a valid neat.json, and only then', async () => {
    const valid = await repo({ 'neat.json': JSON.stringify({ version: 1, app: { port: 3000 } }) })
    const broken = await repo({ ...oldFiles, 'neat.json': '{ not json' })
    const none = await repo(oldFiles)

    // Base valid, head broken: the run's neat-json condition says so, and the head note stands aside.
    expect(await brokenSettingsDetail(valid, broken)).toMatch(/^this pull request's neat\.json can't be read \(neat\.json is not valid JSON\), and the base branch's can/)
    expect(await brokenNeatJsonNote(broken, 'head', true)).toBeUndefined()

    // A first neat.json that is broken (base has none) keeps today's behaviour: a note that it doesn't block.
    expect(await brokenSettingsDetail(none, broken)).toBeUndefined()
    expect(await brokenNeatJsonNote(broken, 'head', false)).toMatch(/this alone doesn't block$/)

    // Both broken, or head fine: no condition.
    expect(await brokenSettingsDetail(broken, broken)).toBeUndefined()
    expect(await brokenSettingsDetail(valid, valid)).toBeUndefined()
  })
})
