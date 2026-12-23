// Experiment for neat#2338: replay recorded UI flows on one iOS simulator, from a clean state.
//
//   node driver.mjs --udid <sim> --app <Foo.app> --xctestrun <file> --recording <json>... --work <dir>
//
// Erases and boots the simulator, installs the app, runs the XCUITest replayer once and prints one line of
// `{ replays: [{ name, result }] }` (UiDriverReplayOutputSchema). Timings and driver detail go to
// <work>/debug.json. Anything that stops the replay from running is `not-run`, never a pass.
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

function run(cmd, args, { env = {}, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { env: { ...process.env, ...env }, timeout: timeoutMs, maxBuffer: 64e6 },
      (err, stdout, stderr) =>
        resolve({ ok: !err, killed: Boolean(err?.killed), out: stdout + stderr }),
    )
  })
}

export async function replayOnSimulator({
  udid,
  app,
  xctestrun,
  recordings,
  work,
  stepTimeoutMs = 10_000,
}) {
  mkdirSync(work, { recursive: true })
  const planFile = path.resolve(work, 'plan.json')
  const outFile = path.resolve(work, 'out.json')
  rmSync(outFile, { force: true })
  const times = {}
  const timed = async (name, fn) => {
    const t = Date.now()
    const r = await fn()
    times[name] = Date.now() - t
    return r
  }
  const notRun = (reason) => ({
    replays: recordings.map((r) => ({ name: r.name, result: { status: 'not-run', reason } })),
    times,
    debug: [],
  })

  const bundleId = (
    await run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(app, 'Info.plist')])
  ).out.trim()
  writeFileSync(planFile, JSON.stringify({ bundleId, stepTimeoutMs, flows: recordings }))

  const total = Date.now()
  await run('xcrun', ['simctl', 'shutdown', udid]) // fails when it's already off, which is fine
  const erased = await timed('erase', () => run('xcrun', ['simctl', 'erase', udid]))
  if (!erased.ok) return notRun('sandbox-unavailable')
  const booted = await timed('boot', () => run('xcrun', ['simctl', 'bootstatus', udid, '-b']))
  if (!booted.ok) return notRun('sandbox-unavailable')
  // iOS analyses the photo library on a fresh simulator and takes many cores doing it. Off, in this simulator only.
  await run('xcrun', [
    'simctl',
    'spawn',
    udid,
    'launchctl',
    'bootout',
    'user/foreground/com.apple.mediaanalysisd',
  ])
  // The first keyboard on a fresh simulator is covered by a slide-to-type tutorial.
  await run('xcrun', [
    'simctl',
    'spawn',
    udid,
    'defaults',
    'write',
    'com.apple.keyboard.preferences',
    'DidShowContinuousPathIntroduction',
    '-bool',
    'true',
  ])
  const installed = await timed('install', () => run('xcrun', ['simctl', 'install', udid, app]))
  if (!installed.ok) {
    await run('xcrun', ['simctl', 'shutdown', udid])
    return notRun('build-failed')
  }
  const ran = await timed('replay', () =>
    run(
      'xcodebuild',
      [
        'test-without-building',
        '-xctestrun',
        xctestrun,
        '-destination',
        `id=${udid}`,
        '-derivedDataPath',
        path.resolve(work, 'dd'),
        '-collect-test-diagnostics',
        'never',
      ],
      {
        env: {
          TEST_RUNNER_NEAT_PLAN: planFile,
          TEST_RUNNER_NEAT_OUT: outFile,
          TEST_RUNNER_NEAT_TREE: process.env.NEAT_TREE ?? '0',
        },
        timeoutMs: 180_000,
      },
    ),
  )
  times.total = Date.now() - total
  await run('xcrun', ['simctl', 'shutdown', udid])
  writeFileSync(path.join(work, 'xcodebuild.log'), ran.out)
  if (!existsSync(outFile)) return notRun(ran.killed ? 'repo-timeout' : 'sandbox-unavailable')
  const { replays, debug } = JSON.parse(readFileSync(outFile, 'utf8'))
  return { replays, times, debug }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values: v } = parseArgs({
    options: {
      udid: { type: 'string' },
      app: { type: 'string' },
      xctestrun: { type: 'string' },
      work: { type: 'string' },
      recording: { type: 'string', multiple: true },
    },
  })
  const recordings = v.recording.map((f) => JSON.parse(readFileSync(f, 'utf8')))
  const { replays, times, debug } = await replayOnSimulator({ ...v, recordings })
  writeFileSync(path.join(v.work, 'debug.json'), JSON.stringify({ times, debug }, null, 2))
  console.log(JSON.stringify({ replays }))
}
