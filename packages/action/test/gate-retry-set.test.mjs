import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// With a ceiling the repo set, the Action never retries: the engine got what the repo asked for, and
// an older engine's refusal of a lone ceiling is reported as it is (ADR-325).

const dir = mkdtempSync(path.join(tmpdir(), 'neat-action-retry-set-'))
const log = path.join(dir, 'calls.log')
const engine = path.join(dir, 'engine.cjs')
writeFileSync(
  engine,
  `require('fs').appendFileSync(${JSON.stringify(log)}, 'x\\n')
process.stderr.write('neat gate: with checkout directories, pass --base and --head as directories and both ceilings, without --json\\n')
process.exit(2)
`,
)
process.env.INPUT_ENGINE = engine
process.env.INPUT_GATE_MAX_FILES = '80'
const { runGate } = await import('../src/gate-step.mjs')
after(() => rmSync(dir, { recursive: true, force: true }))

test('a refusal with a ceiling set is not retried', () => {
  const git = (_cmd, args) => (args[1] === 'add' ? mkdirSync(args[3], { recursive: true }) : undefined, '')
  assert.equal(runGate('HEAD', { git }), null)
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1)
})
