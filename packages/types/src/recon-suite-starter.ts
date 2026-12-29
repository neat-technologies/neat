import { z } from 'zod'

// The `.neat/recon.yml` a repository starts with (recon-suite.md section 10). Every key is
// commented out, so the file resolves to exactly the default preset (section 4) and its resolved
// suite has the preset's hash: writing it changes no run. The comments are the configuration
// guide a person, or their agent through `recon_suite_configure`, edits from. One copy, read by
// `neat init` and by the hosted console when a repository has no file yet.

export const RECON_YML_STARTER = `# NEAT Recon suite: what Recon runs on every pull request, and what blocks a merge.
# Every key is optional. A key left out (or commented out, as all of these are) takes
# Recon's default, which is what this file gives as it stands. Edit it by hand, or ask
# your coding agent (NEAT's recon_suite_configure tool) or NEAT's chat in the console.
# A pull request can only tighten its own suite; loosening takes effect once merged.
version: 1

# budgets:
#   minutes: 30          # a run's wall clock; can only be lowered (30 is the maximum)
#   fixAttempts: 1       # fix attempts per failure; can only be lowered below the maximum

# personas: []           # default: the personas Recon's planner picks for the app
# platforms: [web]       # web, mobile-web, electron. Default: what the code shows

# flows:
#   add: []              # mined flows to walk, flow:<id>, accepted with recon_suite_propose
#   skip: []             # flows or qa.json steps to leave out: flow:<id> or step:<name>
#   deny: []             # more words that make a GET destructive, so Recon never sends it

# checks:                # every check blocks by default; visual only warns
#   replay: warn         # move a flaky check to warn (tests can never be warned)
#   visual: block

# testData:              # names in NEAT's vault, never values
#   accounts: []
#   seeds: []
#   database: seeded     # branch, seeded or staging; never production
#   seed: db/seed.sql    # with database: seeded, a .sql file in this repository
#   seedHook: qa/accounts.mjs   # a script that makes each recorded UI flow's accounts

# autoMerge:
#   classes: [advisory-bump]   # off until listed: merge a green advisory fix on its own
`

/** One key a person sets in recon.yml, or removes when `value` is absent (`recon_suite_configure`). */
export const ReconSuiteEditSchema = z
  .object({
    path: z.string().min(1).max(120).describe('A dotted key path, e.g. budgets.minutes or checks.replay.'),
    value: z.unknown().optional().describe("The new value. Omit to remove the key, which returns it to Recon's default."),
  })
  .strict()
