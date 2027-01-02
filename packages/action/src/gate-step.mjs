// The no-regression gate step (ADR-277). Off by default. When a repo opts in
// (no-regression-gate: report | fail), it runs the engine's `neat gate` verb in its checkout form
// over the PR's base and head checkouts, posts the four conditions as a sticky
// comment, and (only in `fail` mode) fails the check when the verdict does not
// pass. Runs on its own, like the security step; a shallow checkout that hides
// the base leaves the gate unevaluable, which fails closed when it blocks.

import { mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  MERGE_ON_PASS,
  GATE_MAX_FILES,
  GATE_MAX_SERVICES,
  GATE_TESTS,
  GATE_TESTS_RAW,
  NO_REGRESSION_GATE,
  SCAN_SUBPATH,
  TOKEN,
  WORKSPACE,
} from './config.mjs'
import { runEngineJson, sh } from './engine.mjs'
import { failNoRegressionGate } from './exit.mjs'
import { gateOutcome, holdForTests } from './gate.mjs'
import { createCheckRun, disableAutoMerge, enableAutoMerge, isAlreadyMergeable, mergePullRequest, postSticky } from './github.mjs'

/**
 * Run the gate verb over the PR's base and head. Returns the parsed
 * NoRegressionGateVerdict, or null when the base can't be checked out or the verb
 * can't produce one (both read as unevaluable downstream). The base is checked out
 * under a directory whose leaf name matches the head's, so a package.json with no
 * name is the same service on both sides (#1557).
 */
export function runGate(baseSha, { run = runEngineJson, git = sh } = {}) {
  const headDir = SCAN_SUBPATH ? path.join(WORKSPACE, SCAN_SUBPATH) : WORKSPACE
  const parent = mkdtempSync(path.join(tmpdir(), 'neat-gate-'))
  const baseRoot = path.join(parent, path.basename(WORKSPACE) || 'repo')
  try {
    git('git', ['worktree', 'add', '--detach', baseRoot, baseSha], { cwd: WORKSPACE })
    const baseDir = SCAN_SUBPATH ? path.join(baseRoot, SCAN_SUBPATH) : baseRoot
    if (!existsSync(baseDir)) return null
    const ceilings = ceilingArgs(GATE_MAX_FILES, GATE_MAX_SERVICES)
    const args = ['gate', '--base', baseDir, '--head', headDir, ...ceilings]
    if (GATE_TESTS) args.push('--tests', GATE_TESTS)
    // Exit 1 carries a verdict that did not pass (no-regression-gate.md).
    let failure = null
    const verdict = run(args, headDir, { resultOnExit1: true, onFail: (f) => void (failure = f) })
    if (verdict !== null || ceilings.length > 0 || !isOldEngineCeilingRefusal(failure)) return verdict
    // An engine older than 0.14.2 refuses the checkout form without both ceilings. Ask it once more
    // with the defaults it always used, so it behaves as it did: over them blocks (ADR-325). Only the
    // second run's verdict counts; if it fails too, that failure is the one reported.
    console.log('no-regression gate: this engine needs both ceilings (older than 0.14.2); running it with its defaults, 50 files and 10 services')
    let retryFailure = null
    const retried = run([...args, '--max-files', String(OLD_ENGINE_DEFAULTS.maxFiles), '--max-services', String(OLD_ENGINE_DEFAULTS.maxServices)], headDir, {
      resultOnExit1: true,
      onFail: (f) => void (retryFailure = f),
    })
    if (retried === null && retryFailure) console.log(`no-regression gate: the engine failed (exit ${retryFailure.status ?? 'none'}): ${retryFailure.stderr.trim().slice(0, 500)}`)
    return retried
  } catch (e) {
    console.log('no-regression gate skipped:', e.message)
    return null
  } finally {
    try {
      git('git', ['worktree', 'remove', '--force', baseRoot], { cwd: WORKSPACE })
    } catch {
      /* best-effort */
    }
    try {
      rmSync(parent, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}

// What an engine older than 0.14.2 always used, and what it prints when the checkout form lacks a
// ceiling: exit 2 with this usage line (gate-cli.ts before ADR-325). Nothing else is retried.
const OLD_ENGINE_DEFAULTS = { maxFiles: 50, maxServices: 10 }
const OLD_ENGINE_CEILING_USAGE = 'neat gate: with checkout directories, pass --base and --head as directories and both ceilings, without --json'
export function isOldEngineCeilingRefusal(failure) {
  return failure?.status === 2 && typeof failure.stderr === 'string' && failure.stderr.includes(OLD_ENGINE_CEILING_USAGE)
}

// Only the limits the repo set go to the engine: an unset one is measured at the gate's default and
// only warns (ADR-325).
export function ceilingArgs(maxFiles, maxServices) {
  return [
    ...(maxFiles !== undefined ? ['--max-files', String(maxFiles)] : []),
    ...(maxServices !== undefined ? ['--max-services', String(maxServices)] : []),
  ]
}

export async function noRegressionGateStep(owner, repo, pr, baseSha, { gate = runGate, api, testsResult = GATE_TESTS_RAW } = {}) {
  if (NO_REGRESSION_GATE === 'off') return
  const github = api ?? { postSticky, createCheckRun, enableAutoMerge, disableAutoMerge, mergePullRequest }

  const verdict = holdForTests(gate(baseSha), testsResult)
  const outcome = gateOutcome(verdict, NO_REGRESSION_GATE, MERGE_ON_PASS)
  const { rendered } = outcome

  if (TOKEN) {
    try {
      await github.postSticky(owner, repo, pr.number, rendered.marker, rendered.body)
      console.log(`Posted NEAT no-regression gate comment on PR #${pr.number}`)
    } catch (e) {
      console.log('no-regression gate comment not posted:', e.message)
    }
    // The named check. Needs `checks: write`; without it the job's own result still
    // carries the gate in `fail` mode.
    try {
      await github.createCheckRun(owner, repo, pr.head?.sha, {
        conclusion: outcome.conclusion,
        title: outcome.title,
        summary: outcome.summary,
      })
    } catch (e) {
      console.log('NEAT gate check not created (needs checks: write):', e.message)
    }
    if (outcome.merge !== 'none') {
      try {
        if (outcome.merge === 'enable') {
          await mergeOnPass(github, owner, repo, pr)
        } else {
          await github.disableAutoMerge(pr.node_id)
          console.log(
            outcome.rendered.blocks
              ? `NEAT gate did not pass; auto-merge is off for PR #${pr.number}`
              : `NEAT gate passed without a green test result; auto-merge is off for PR #${pr.number}. Wire tests-result to your test job to merge on a pass`,
          )
        }
      } catch (e) {
        // Disabling an auto-merge that was never on errors too; either way nothing merged here.
        console.log(`merge-on-pass could not ${outcome.merge} auto-merge:`, e.message)
      }
    }
  } else {
    console.log('No github-token; no-regression gate preview:\n' + rendered.body)
  }

  if (NO_REGRESSION_GATE === 'fail' && rendered.blocks) {
    console.error('neat-action: the no-regression gate did not pass (no-regression-gate: fail)')
    failNoRegressionGate()
  }
}

// Merge on a pass by the first route that applies. GitHub auto-merge first, so GitHub
// waits for every required check. When GitHub refuses it because the PR can already be
// merged (nothing pending), neat-action merges directly, pinned to the head sha the gate
// checked so a newer commit can't ride this pass. Logs which route merged.
async function mergeOnPass(github, owner, repo, pr) {
  try {
    await github.enableAutoMerge(pr.node_id)
    console.log(`NEAT gate passed; merging PR #${pr.number} by GitHub auto-merge once the required checks are green`)
    return
  } catch (e) {
    if (!isAlreadyMergeable(e)) throw e
  }
  await github.mergePullRequest(owner, repo, pr.number, pr.head?.sha)
  console.log(`NEAT gate passed; merged PR #${pr.number} directly by neat-action (squash, pinned to ${String(pr.head?.sha ?? '').slice(0, 7)})`)
}
