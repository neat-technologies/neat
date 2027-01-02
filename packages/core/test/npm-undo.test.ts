import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
// @ts-expect-error: a plain .mjs script without types
import { NEVER_MOVED, UNDO_ORDER, environmentProblems, inputProblems, registryCheck, sendAll, shownInput, undoCommands } from '../../../scripts/npm-undo.mjs'

// publish-system.md, Undo through CI (#2699).
const REPO_ROOT = join(__dirname, '..', '..', '..')
const ok = { bad: '0.14.6', good: '0.14.5', confirmBad: '', dryRun: true, ref: 'refs/heads/main', message: '' }
const allAt = (latest: string, versions = ['0.14.5', '0.14.6']) =>
  Object.fromEntries((UNDO_ORDER as string[]).map((p) => [p, { versions, latest }]))

describe('npm undo inputs', () => {
  it('takes a dry run with two plain versions from main', () => {
    expect(inputProblems(ok)).toEqual([])
  })

  it('sends nothing on a dry run, whatever started the send', () => {
    expect(inputProblems({ ...ok, dryRun: true }, 'apply')).toHaveLength(1)
    expect(inputProblems({ ...ok, dryRun: false, confirmBad: '0.14.6' }, 'apply')).toEqual([])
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
  const reviewer = { type: 'required_reviewers', reviewers: [{ type: 'User', reviewer: { login: 'someone' } }] }
  const mainOnly = { protected_branches: false, custom_branch_policies: true }
  const main = [{ name: 'main', type: 'branch' }]

  it('takes one required reviewer and runs from main only', () => {
    expect(environmentProblems({ protection_rules: [reviewer], deployment_branch_policy: mainOnly }, main)).toEqual([])
  })

  it('refuses when the environment is missing or has no required reviewer', () => {
    expect(environmentProblems(null)).toHaveLength(1)
    expect(environmentProblems({ protection_rules: [], deployment_branch_policy: mainOnly }, main)).toHaveLength(1)
    expect(environmentProblems({ protection_rules: [{ type: 'wait_timer', wait_timer: 5 }], deployment_branch_policy: mainOnly }, main)).toHaveLength(1)
    expect(environmentProblems({ protection_rules: [{ type: 'required_reviewers', reviewers: [] }], deployment_branch_policy: mainOnly }, main)).toHaveLength(1)
  })

  it('refuses unless runs are limited to main alone', () => {
    const with_ = (policy: unknown, policies: unknown[] = main) => environmentProblems({ protection_rules: [reviewer], deployment_branch_policy: policy }, policies)
    expect(with_(null)).toHaveLength(1)
    expect(with_({ protected_branches: true, custom_branch_policies: false })).toHaveLength(1)
    expect(with_(mainOnly, [])).toHaveLength(1)
    expect(with_(mainOnly, [{ name: 'main', type: 'branch' }, { name: 'release/*', type: 'branch' }])).toHaveLength(1)
    expect(with_(mainOnly, [{ name: 'main', type: 'tag' }])).toHaveLength(1)
    expect(with_(mainOnly, [{ name: '*', type: 'branch' }])).toHaveLength(1)
  })
})

describe('npm undo output', () => {
  it('prints no input that could start a line of its own', () => {
    const planted = '0.14.6\n::add-mask::x\r\n::set-env name=X::y'
    expect(shownInput(planted)).not.toMatch(/[\r\n]/)
    for (const p of inputProblems({ ...ok, bad: planted, good: planted, ref: `refs/heads/x\n::error::y` })) expect(p).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(shownInput('a'.repeat(500)).length).toBeLessThan(100)
  })

  it('refuses a message with a control character', () => {
    expect(inputProblems({ ...ok, message: 'fine\u0007' })).toHaveLength(1)
  })

  it('says which packages moved when a send fails halfway, and that a rerun finishes', () => {
    const commands = undoCommands({ ...ok, deprecate: true }, ['neat.is', '@neat.is/claude-skill', '@neat.is/mcp'])
    let n = 0
    const r = sendAll(commands, () => {
      if (++n === 3) throw new Error('E403')
    })
    expect(r.ok).toBe(false)
    expect(r.lines.join('\n')).toContain('latest moved back: neat.is, @neat.is/claude-skill.')
    expect(r.lines.join('\n')).toContain('Stopped at: dist-tag @neat.is/mcp@0.14.5')
    expect(r.lines.join('\n')).toContain('Run it again with the same inputs to finish')
    expect(sendAll(commands, () => undefined)).toEqual({ ok: true, lines: [] })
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

  it("sends with the environment's own token, never the repository's NPM_TOKEN", () => {
    const text = readFileSync(join(REPO_ROOT, '.github/workflows/npm-undo.yml'), 'utf8')
    expect(text).toContain('NODE_AUTH_TOKEN: ${{ secrets.NPM_UNDO_TOKEN }}')
    expect(text).not.toContain('secrets.NPM_TOKEN')
    expect(yml.jobs.plan!.steps.some((s) => JSON.stringify(s).includes('secrets.'))).toBe(false)
  })

  it('passes every input through the environment, never into a shell line', () => {
    for (const job of Object.values(yml.jobs)) for (const s of job.steps) expect(s.run ?? '').not.toContain('${{')
  })
})
