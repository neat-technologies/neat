// Experiment for neat#2338: judge <work>/runs.jsonl with core's real `uiReplayVerdict`.
//   npx tsx verdict.ts <work>
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { UiDriverReplayOutputSchema, type UiFlowSideResult } from '@neat.is/types'
import {
  parseUiFlowRecording,
  planUiReplays,
  uiReplayVerdict,
} from '../../packages/core/src/sandbox/ui-flows.js'

const parsed = parseUiFlowRecording(
  readFileSync(new URL('./recordings/rename-account.json', import.meta.url), 'utf8'),
)
if (!parsed.ok) throw new Error(`recording refused: ${parsed.issues.join('; ')}`)
console.log(`recording ${parsed.recording.name} accepted: ${parsed.recording.steps.length} steps`)
const plan = planUiReplays([parsed.recording], [parsed.recording])[0]!

const runs = readFileSync(path.join(process.argv[2]!, 'runs.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l))
const result = (name: string, round: number): UiFlowSideResult => {
  const run = runs.find((r) => r.case === name && r.round === round)
  if (!run) return { status: 'not-run', reason: 'sandbox-unavailable' }
  return UiDriverReplayOutputSchema.parse({ replays: run.replays }).replays[0]!.result
}
const rounds = Math.max(...runs.map((r) => r.round))
for (const head of ['unchanged', 'regression', 'renamed'])
  for (let i = 1; i <= rounds; i++) {
    const v = uiReplayVerdict([{ plan, base: result('base', i), head: result(head, i) }])
    console.log(`${head} ${i}: ${v.status}${v.reason ? ` (${v.reason})` : ''} | ${v.detail}`)
  }
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
for (const name of ['base', 'unchanged', 'regression', 'renamed']) {
  const mine = runs.filter((r) => r.case === name)
  const outcomes = new Map<string, number>()
  for (const r of mine) {
    const { status, step, anchors } = r.replays[0].result
    const key = [status, step, ...(anchors ?? []).map((a: any) => `${a.kind} ${a.index}`)]
      .filter((x) => x !== undefined)
      .join(' ')
    outcomes.set(key, (outcomes.get(key) ?? 0) + 1)
  }
  console.log(name, mine.length, 'runs', Object.fromEntries(outcomes))
}
for (const [key, of] of [
  ['boot', (r: any) => r.times.boot],
  ['install', (r: any) => r.times.install],
  ['replay incl. XCTest start', (r: any) => r.times.replay],
  ['flow itself', (r: any) => r.debug[0]?.ms ?? 0],
  ['total', (r: any) => r.times.total],
] as const) {
  const xs = runs.map(of)
  console.log(
    `${key}: median ${(median(xs) / 1000).toFixed(1)}s, range ${(Math.min(...xs) / 1000).toFixed(1)}-${(Math.max(...xs) / 1000).toFixed(1)}s`,
  )
}
console.log(
  'least CPU idle before a run',
  Math.min(...runs.map((r) => r.idleBefore)),
  '%; other-process crash notes',
  runs.reduce((n, r) => n + (r.debug[0]?.noise.length ?? 0), 0),
)
