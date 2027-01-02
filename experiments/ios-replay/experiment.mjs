// Experiment for neat#2338: every case, N rounds, one replay at a time on one simulator.
//   node experiment.mjs --work <dir from prepare.sh> [--rounds 5]
// Appends one line per run to <work>/runs.jsonl and picks up where it stopped.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { replayOnSimulator } from './driver.mjs'

const { values: v } = parseArgs({
  options: { work: { type: 'string' }, rounds: { type: 'string', default: '5' } },
})
const here = import.meta.dirname
const recording = JSON.parse(
  readFileSync(path.join(here, 'recordings', 'rename-account.json'), 'utf8'),
)
const file = path.join(v.work, 'runs.jsonl')
const done = new Set(
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .map((r) => `${r.case}-${r.round}`)
    : [],
)
const udid = /neat-2338 \(([0-9A-F-]{36})\)/.exec(
  execFileSync('xcrun', ['simctl', 'list', 'devices'], { encoding: 'utf8' }),
)[1]
const products = path.join(v.work, 'dd-replayer/Build/Products')
const xctestrun = path.join(
  products,
  readdirSync(products).find((f) => f.endsWith('.xctestrun')),
)

// CPU idle now, not the load average, which lags by minutes.
const idle = () =>
  Number(
    /([\d.]+)% idle/.exec(
      execFileSync('top', ['-l', '2', '-n', '0', '-s', '2'], { encoding: 'utf8' })
        .split('CPU usage')
        .pop(),
    )[1],
  )

for (let round = 1; round <= Number(v.rounds); round++) {
  for (const name of ['base', 'unchanged', 'regression', 'renamed']) {
    if (done.has(`${name}-${round}`)) continue
    let before = idle()
    for (let i = 0; i < 12 && before < 70; i++) before = idle()
    const app = path.join(v.work, `dd-${name}/Build/Products/Debug-iphonesimulator/NetNewsWire.app`)
    const { replays, times, debug } = await replayOnSimulator({
      udid,
      app,
      xctestrun,
      recordings: [recording],
      work: path.join(v.work, 'runs', `${name}-${round}`),
    })
    appendFileSync(
      file,
      JSON.stringify({ case: name, round, idleBefore: before, replays, times, debug }) + '\n',
    )
    console.log(name, round, JSON.stringify(replays[0].result), `${times.total}ms`)
  }
}
