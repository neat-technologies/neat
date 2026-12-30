import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// The attachment tests run the preload from dist, so dist has to be this source. Build it once, here, before any
// test file starts. A test file that rebuilt it itself raced the others: tsup's `clean` removes dist for a moment,
// and a preload test spawning its child in that window ran with no OpenTelemetry and exported nothing (#2163).
export default function setup(): void {
  execSync('npm run build', { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'ignore' })
}
