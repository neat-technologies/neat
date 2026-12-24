import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { skipPreload, tracesDestination } from '../src/gate.js'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))

describe('tracesDestination (sdk-install.md, No endpoint, no SDK)', () => {
  let empty: string
  let withRecord: string
  beforeAll(() => {
    empty = mkdtempSync(path.join(tmpdir(), 'neat-gate-empty-'))
    withRecord = mkdtempSync(path.join(tmpdir(), 'neat-gate-record-'))
    mkdirSync(path.join(withRecord, 'neat-out'))
    writeFileSync(path.join(withRecord, 'neat-out', 'daemon.json'), JSON.stringify({ project: 'shop', ports: { otlp: 4321 } }))
    mkdirSync(path.join(withRecord, 'svc'))
  })
  afterAll(() => {
    rmSync(empty, { recursive: true, force: true })
    rmSync(withRecord, { recursive: true, force: true })
  })

  it('is false with nothing configured', () => {
    expect(tracesDestination({}, empty)).toBe(false)
    expect(tracesDestination({ OTEL_TRACES_EXPORTER: ' ', OTEL_EXPORTER_OTLP_ENDPOINT: '' }, empty)).toBe(false)
  })

  it.each([
    [{ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://collector.example/v1/traces' }],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example' }],
    [{ NEAT_PROJECT: 'shop' }],
    [{ OTEL_TRACES_EXPORTER: 'otlp' }],
    [{ OTEL_TRACES_EXPORTER: 'console' }],
    [{ OTEL_TRACES_EXPORTER: 'none' }],
  ])('is true for %j', (env) => {
    expect(tracesDestination(env, empty)).toBe(true)
  })

  it('is true when a daemon record sits above the working directory', () => {
    expect(tracesDestination({}, path.join(withRecord, 'svc'))).toBe(true)
  })

  it('skipPreload is silent with no endpoint, and says why under NEAT_OTEL_DEBUG', () => {
    const lines: string[] = []
    expect(skipPreload({ env: {}, cwd: empty, argv: ['node', '/srv/app.js'], log: (l) => lines.push(l) })).toBe('no-endpoint')
    expect(lines).toEqual([])
    skipPreload({ env: { NEAT_OTEL_DEBUG: '1' }, cwd: empty, argv: ['node', '/srv/app.js'], log: (l) => lines.push(l) })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('no traces endpoint resolved')
  })

  it('skipPreload still names the off switch, and starts when an endpoint resolves', () => {
    const lines: string[] = []
    const argv = ['node', '/srv/app.js']
    expect(skipPreload({ env: { NEAT_OTEL_DISABLED: '1', NEAT_PROJECT: 'shop' }, cwd: empty, argv, log: (l) => lines.push(l) })).toBe(
      'disabled',
    )
    expect(lines[0]).toContain('switched off')
    expect(skipPreload({ env: { NEAT_PROJECT: 'shop' }, cwd: empty, argv, log: (l) => lines.push(l) })).toBeUndefined()
  })
})

// A real process: with nothing resolved, the register entries load no
// OpenTelemetry module, register no loader hook and print nothing.
describe('register entries with no endpoint', () => {
  let dir: string
  beforeAll(() => {
    if (!existsSync(path.join(PKG_ROOT, 'dist', 'gate.cjs'))) {
      execSync('npm run build', { cwd: PKG_ROOT, stdio: 'ignore' })
    }
    dir = mkdtempSync(path.join(tmpdir(), 'neat-gate-proc-'))
    // Reports whether the preload registered and whether the SDK module loaded.
    writeFileSync(
      path.join(dir, 'probe.cjs'),
      [
        "const loaded = Object.keys(require.cache).some((k) => k.includes('@opentelemetry/sdk-node'))",
        "const registered = Boolean(globalThis[Symbol.for('neat.otel.registered')])",
        "process.stdout.write('REGISTERED=' + registered + ' SDK_LOADED=' + loaded + '\\n')",
        '',
      ].join('\n'),
    )
  }, 60000)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  function run(flag: '--require' | '--import', extra: Record<string, string> = {}) {
    const env: Record<string, string | undefined> = { ...process.env }
    for (const k of Object.keys(env)) if (k.startsWith('OTEL_') || k.startsWith('NEAT_')) delete env[k]
    const register = path.join(PKG_ROOT, flag === '--require' ? 'register.cjs' : 'register.mjs')
    const res = spawnSync(process.execPath, [flag, register, path.join(dir, 'probe.cjs')], {
      encoding: 'utf8',
      cwd: dir,
      env: { ...env, ...extra },
    })
    return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
  }

  it.each(['--require', '--import'] as const)('%s: starts nothing and prints nothing', (flag) => {
    const { stdout, stderr } = run(flag)
    expect(stdout).toBe('REGISTERED=false SDK_LOADED=false\n')
    expect(stderr).toBe('')
  })

  // The sandbox shape: only the generic endpoint, with the JSON protocol.
  it.each(['--require', '--import'] as const)('%s: OTEL_EXPORTER_OTLP_ENDPOINT alone starts the SDK', (flag) => {
    const { stdout } = run(flag, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9/', OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json' })
    expect(stdout).toContain('REGISTERED=true SDK_LOADED=true')
  })

  it.each(['--require', '--import'] as const)('%s: an explicit exporter still starts the SDK', (flag) => {
    const { stdout } = run(flag, { OTEL_TRACES_EXPORTER: 'none' })
    expect(stdout).toContain('REGISTERED=true')
  })
})
