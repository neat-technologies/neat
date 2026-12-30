import { wordmark } from './style.js'
import { readPackageVersion } from './package-version.js'

export { readPackageVersion }

// readPackageVersion lives in substrate (package-version.ts) so tooling can read
// the version without importing the CLI's presentation layer (#1683). Re-exported
// here for the CLI callers that already import it from banner.

// The wordmark. Shared between the CLI's `neat init` discovery report and the
// one-command orchestrator (issue #483) so the brand lives in exactly one place.
// A compact mark rather than a six-row block: the identity reads on every run
// without a screen of glyphs each time. The version is single-sourced from the
// package (readPackageVersion), and the printed line still carries `neat.is` +
// `v<version>` so a release bump can't leave it stale.
export function printBanner(): void {
  console.log('')
  console.log(wordmark(readPackageVersion()))
  console.log('')
}

// `isNpxInvocation` / `commandPrefix` live in substrate (invocation.ts) so the
// project resolver can name a working command too (#2271). Re-exported here for
// the CLI callers that already import them from banner.
export { isNpxInvocation, commandPrefix, neatCommand } from './invocation.js'
