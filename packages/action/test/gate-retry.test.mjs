import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// An engine older than 0.14.2 refuses the gate's checkout form without both ceilings (exit 2 and its
// usage line). With no ceiling set, the Action runs it once more with 50 and 10, so it behaves as it
// always did (ADR-325). These run runGate against stand-in engines that answer like that one.

const dir = mkdtempSync(path.join(tmpdir(), 'neat-action-retry-'))
const log = path.join(dir, 'calls.log')
const USAGE = 'neat gate: with checkout directories, pass --base and --head as directories and both ceilings, without --json'
const verdict = { passed: false, conditions: [{ name: 'blast-radius', status: 'fail', detail: '63 file(s), 1 service(s) (ceiling 50/10)' }], findings: [] }

// MODE picks how the stand-in answers; every call is logged so the test sees each run's arguments.
const engine = path.join(dir, 'engine.cjs')
writeFileSync(
  engine,
  `const fs = require('fs')
const a = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n')
const mode = process.env.STAND_IN_MODE
const ceilings = a.includes('--max-files') && a.includes('--max-services')
if (mode === 'old' && !ceilings) { process.stderr.write(${JSON.stringify(USAGE)} + '\\n'); process.exit(2) }
if (mode === 'old-then-other' && !ceilings) { process.stderr.write(${JSON.stringify(USAGE)} + '\\n'); process.exit(2) }
if (mode === 'old-then-other') { process.stderr.write('neat gate: something else went wrong\\n'); process.exit(2) }
if (mode === 'other-usage') { process.stderr.write('usage: neat gate [--base <ref>]\\n'); process.exit(2) }
process.stdout.write(${JSON.stringify(JSON.stringify(verdict))})
process.exit(1)
`,
)
process.env.INPUT_ENGINE = engine

let runGate
before(async () => {
  ;({ runGate } = await import('../src/gate-step.mjs'))
})
after(() => rmSync(dir, { recursive: true, force: true }))

const git = (_cmd, args) => {
  if (args[0] === 'worktree' && args[1] === 'add') mkdirSync(args[3], { recursive: true })
  return ''
}
const calls = () => {
  try {
    return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}
const fresh = (mode) => {
  rmSync(log, { force: true })
  process.env.STAND_IN_MODE = mode
}
const captureLogs = (fn) => {
  const lines = []
  const orig = console.log
  console.log = (...a) => lines.push(a.join(' '))
  try {
    return { result: fn(), lines }
  } finally {
    console.log = orig
  }
}

test('an engine that refuses the missing ceilings is run once more with 50 and 10, and its verdict counts', () => {
  fresh('old')
  const { result, lines } = captureLogs(() => runGate('HEAD', { git }))
  assert.deepEqual(result, verdict)
  const c = calls()
  assert.equal(c.length, 2)
  assert.ok(!c[0].includes('--max-files'))
  assert.deepEqual(c[1].slice(-4), ['--max-files', '50', '--max-services', '10'])
  assert.ok(lines.some((l) => l.includes('older than 0.14.2')))
})

test('when the second run fails too, that failure is the one reported, and there is no verdict', () => {
  fresh('old-then-other')
  const { result, lines } = captureLogs(() => runGate('HEAD', { git }))
  assert.equal(result, null)
  assert.equal(calls().length, 2)
  assert.ok(lines.some((l) => l.includes('exit 2') && l.includes('something else went wrong')))
  assert.ok(!lines.some((l) => l.includes('engine failed') && l.includes('both ceilings')))
})

test('any other exit 2 is not retried', () => {
  fresh('other-usage')
  assert.equal(runGate('HEAD', { git }), null)
  assert.equal(calls().length, 1)
})

test('a real verdict on the first run is never retried', () => {
  fresh('new')
  assert.deepEqual(runGate('HEAD', { git }), verdict)
  assert.equal(calls().length, 1)
})
