import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
// @ts-expect-error: a plain .mjs script without types
import { NEVER_MOVED, UNDO_ORDER, environmentProblems, inputProblems, registryCheck, undoCommands } from '../../../scripts/npm-undo.mjs'

// publish-system.md, Undo through CI (#2699).
const REPO_ROOT = join(__dirname, '..', '..', '..')
const ok = { bad: '0.14.6', good: '0.14.5', confirmBad: '', dryRun: true, ref: 'refs/heads/main', message: '' }
const allAt = (latest: string, versions = ['0.14.5', '0.14.6']) =>
  Object.fromEntries((UNDO_ORDER as string[]).map((p) => [p, { versions, latest }]))

describe('npm undo inputs', () => {
  it('takes a dry run with two plain versions from main', () => {
    expect(inputProblems(ok)).toEqual([])
  })

  it('needs the bad version typed again for a real run, and nothing else stands in for it', () => {
    expect(inputProblems({ ...ok, dryRun: false })).toHaveLength(1)
    expect(inputProblems({ ...ok, dryRun: false, confirmBad: '0.14.5' })).toHaveLength(1)
    expect(inputProblems({ ...ok, dryRun: false, confirmBad: '0.14.6' })).toEqual([])
  })

  it('refuses anything but plain versions, the same version twice, a branch other than main, and a multi-line message', () => {
    expect(inputProblems({ ...ok, bad: '0.14.6; rm -rf /' })).toHaveLength(1)
    expect(inputProblems({ ...ok, good: 'latest' })).toHaveLength(1)
    expect(inputProblems({ ...ok, good: '0.14.6' })).toHaveLength(1)
    expect(inputProblems({ ...ok, ref: 'refs/heads/some-branch' })).toHaveLength(1)
    expect(inputProblems({ ...ok, message: 'one\ntwo' })).toHaveLength(1)
  })
})

describe('npm undo environment', () => {
  it('refuses when the environment is missing or has no required reviewer', () => {
    expect(environmentProblems(null)).toHaveLength(1)
    expect(environmentProblems({ protection_rules: [] })).toHaveLength(1)
    expect(environmentProblems({ protection_rules: [{ type: 'wait_timer', wait_timer: 5 }] })).toHaveLength(1)
    expect(environmentProblems({ protection_rules: [{ type: 'required_reviewers', reviewers: [] }] })).toHaveLength(1)
  })

  it('takes one required reviewer', () => {
    expect(environmentProblems({ protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { login: 'someone' } }] }] })).toEqual([])
  })
})

describe('npm undo against npm', () => {
  it('moves every lockstep package, umbrella first, and never the registry', () => {
    const { problems, toMove } = registryCheck(allAt('0.14.6'), ok)
    expect(problems).toEqual([])
    expect(toMove).toEqual(UNDO_ORDER)
    expect(UNDO_ORDER[0]).toBe('neat.is')
    for (const never of NEVER_MOVED as string[]) expect(UNDO_ORDER).not.toContain(never)
    expect(UNDO_ORDER).toHaveLength(6)
  })

  it('leaves a package already back on good, so a rerun finishes a partial one', () => {
    const state = { ...allAt('0.14.6'), 'neat.is': { versions: ['0.14.5', '0.14.6'], latest: '0.14.5' } }
    expect(registryCheck(state, ok).toMove).not.toContain('neat.is')
  })

  it('refuses a missing package or version, and a latest that is neither version', () => {
    expect(registryCheck({ ...allAt('0.14.6'), '@neat.is/core': null }, ok).problems).toHaveLength(1)
    expect(registryCheck(allAt('0.14.6', ['0.14.6']), ok).problems).toHaveLength(6)
    expect(registryCheck(allAt('0.14.7'), ok).problems).toHaveLength(6)
  })

  it('sends the moves first, then the deprecations, and no deprecation when asked not to', () => {
    const c = undoCommands({ ...ok, deprecate: true }, ['neat.is', '@neat.is/core'])
    expect(c[0]).toEqual(['dist-tag', 'add', 'neat.is@0.14.5', 'latest'])
    expect(c[1]).toEqual(['dist-tag', 'add', '@neat.is/core@0.14.5', 'latest'])
    expect(c.slice(2).every((x: string[]) => x[0] === 'deprecate' && x[1]!.endsWith('@0.14.6'))).toBe(true)
    expect(c.slice(2)).toHaveLength(6)
    expect(undoCommands({ ...ok, deprecate: false }, ['neat.is'])).toHaveLength(1)
  })
})

describe('npm-undo.yml', () => {
  const yml = parseYaml(readFileSync(join(REPO_ROOT, '.github/workflows/npm-undo.yml'), 'utf8')) as {
    on: Record<string, { inputs: Record<string, { default?: unknown }> }>
    jobs: Record<string, { needs?: string; if?: string; environment?: string; permissions?: Record<string, string>; steps: Array<{ run?: string }> }>
  }

  it('starts by hand only, with a dry run by default', () => {
    expect(Object.keys(yml.on)).toEqual(['workflow_dispatch'])
    expect(yml.on.workflow_dispatch!.inputs.dry_run!.default).toBe(true)
  })

  it('plans without an environment and with read permissions only', () => {
    const plan = yml.jobs.plan!
    expect(plan.environment).toBeUndefined()
    expect(Object.values(plan.permissions ?? {}).every((v) => v === 'read')).toBe(true)
    expect(plan.steps.some((s) => s.run === 'node scripts/npm-undo.mjs plan')).toBe(true)
  })

  it('sends only after the plan, only on a real run, and only through the approved environment', () => {
    const undo = yml.jobs.undo!
    expect(undo.needs).toBe('plan')
    expect(undo.if).toBe('${{ inputs.dry_run == false }}')
    expect(undo.environment).toBe('npm-undo')
    expect(undo.steps.some((s) => s.run === 'node scripts/npm-undo.mjs apply')).toBe(true)
  })

  it('passes every input through the environment, never into a shell line', () => {
    for (const job of Object.values(yml.jobs)) for (const s of job.steps) expect(s.run ?? '').not.toContain('${{')
  })
})
