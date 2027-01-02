import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NodeType } from '@neat.is/types'
import { runGateCommand } from '../src/gate-cli.js'

// neat#2715, formal-proofs.md section 1: `neat gate` finds the default branch itself when a change goes into another one,
// in the ref form (a repository), a Recon worker's checkout (a commit it was given) and the checkout form (directories).

const POLICY = JSON.stringify({ version: 1, policies: [{ id: 'narrow', name: 'narrow', severity: 'critical', rule: { type: 'blast-radius', nodeType: NodeType.ServiceNode, maxAffected: 1 } }] })

let root: string
let repo: string
let tmpRoot: string
const sh = (args: string[], cwd = repo): string => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
const write = async (file: string, text: string, message: string): Promise<void> => {
  await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true })
  await fs.writeFile(path.join(repo, file), text)
  sh(['add', file])
  sh(['commit', '-q', '-m', message])
}

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gate-default-')))
  repo = path.join(root, 'app')
  await fs.mkdir(repo)
  sh(['init', '-q', '-b', 'main'])
  sh(['config', 'user.email', 't@example.com'])
  sh(['config', 'user.name', 't'])
  await write('a.ts', 'export const a = 1\n', 'first')
  sh(['checkout', '-q', '-b', 'release'])
  sh(['checkout', '-q', '-b', 'hotfix'])
  await write('b.ts', 'export const b = 2\n', 'hotfix')
  sh(['checkout', '-q', 'main'])
  await write('policy.json', POLICY, 'the rule')
  sh(['checkout', '-q', '-b', 'linked'])
  await write('config/rules.json', POLICY, 'rules elsewhere')
  await fs.rm(path.join(repo, 'policy.json'))
  await fs.symlink('config/rules.json', path.join(repo, 'policy.json'))
  sh(['add', '-A'])
  sh(['commit', '-q', '-m', 'a link to them'])
  sh(['checkout', '-q', '-b', 'large', 'main'])
  await write('policy.json', POLICY + ' '.repeat(3 * 1024 * 1024), 'the rule, padded')
  sh(['checkout', '-q', '-b', 'described', 'main'])
  await write('docs/api.json', '{}', 'an API description')
  await write('policy.json', POLICY.replace(/\{"type".*?\}/, '{"type":"openapi","spec":"docs/api.json"}'), 'a rule about it')
  sh(['checkout', '-q', 'hotfix'])
})
afterAll(() => fs.rm(root, { recursive: true, force: true }))
beforeEach(async () => void (tmpRoot = await fs.mkdtemp(path.join(root, 'scratch-'))))
afterEach(async () => expect(await fs.readdir(tmpRoot)).toEqual([]))

/** What the run holds the change to: whether the policy check is in it, and the files copied from the default branch. */
async function gate(args: string[], env: NodeJS.ProcessEnv = {}) {
  let seen: { required: boolean | undefined; copied: string[] | undefined } | undefined
  const code = await runGateCommand(args, {
    cwd: repo,
    tmpRoot,
    env,
    out: () => undefined,
    err: () => undefined,
    gate: async (input) => {
      const [scratch] = await fs.readdir(tmpRoot)
      const copied = await fs.readdir(path.join(tmpRoot, scratch!, 'default')).catch(() => undefined)
      seen = { required: input.providers?.find((p) => p.name === 'proven-policies')?.required, copied: copied?.sort() }
      return { conditions: [], findings: [], passed: true }
    },
  })
  expect(code).toBe(0)
  return seen!
}
const INTO_RELEASE = ['--base', 'release', '--head', 'hotfix']

describe('the default branch of a repository', () => {
  it('holds a change into a branch without policies, and copies only the policy files', async () => {
    expect(await gate(INTO_RELEASE)).toEqual({ required: true, copied: ['policy.json'] })
  })

  it('is not read again when base is its commit, or when the caller says base is it', async () => {
    expect(await gate(['--base', 'main', '--head', 'hotfix'])).toEqual({ required: true, copied: undefined })
    expect(await gate(INTO_RELEASE, { NEAT_GATE_SUITE_FROM: 'base' })).toEqual({ required: undefined, copied: undefined })
  })

  it("takes the commit a worker gives, and says it couldn't read one it can't find", async () => {
    expect(await gate(INTO_RELEASE, { NEAT_GATE_SUITE_FROM: 'none', NEAT_GATE_DEFAULT_BRANCH: sh(['rev-parse', 'main']) })).toEqual({ required: true, copied: ['policy.json'] })
    expect(await gate(INTO_RELEASE, { NEAT_GATE_SUITE_FROM: 'none', NEAT_GATE_DEFAULT_BRANCH: 'unread' })).toEqual({ required: false, copied: undefined })
  })

  it('reads a policy.json larger than the files a gate without --sandbox copies', async () => {
    expect(await gate(INTO_RELEASE, { NEAT_GATE_DEFAULT_BRANCH: 'large' })).toEqual({ required: true, copied: ['policy.json'] })
  })

  it("copies the branch's other files when a rule names an API description", async () => {
    expect(await gate(INTO_RELEASE, { NEAT_GATE_DEFAULT_BRANCH: 'described' })).toEqual({ required: true, copied: ['a.ts', 'docs', 'policy.json'] })
  })

  it('follows a policy.json that is a link inside the repository', async () => {
    expect(await gate(INTO_RELEASE, { NEAT_GATE_DEFAULT_BRANCH: 'linked' })).toEqual({ required: true, copied: ['a.ts', 'config', 'policy.json'] })
  })
})

describe('the checkout form', () => {
  const checkout = async (ref: string, fetch: string[] = []): Promise<string> => {
    const at = await fs.mkdtemp(path.join(root, 'checkout-'))
    sh(['clone', '-q', '--single-branch', '--branch', ref, `file://${repo}`, '.'], at)
    for (const other of fetch) sh(['fetch', '-q', 'origin', `${other}:refs/remotes/origin/${other}`], at)
    return at
  }
  const event = async (into: string): Promise<NodeJS.ProcessEnv> => {
    const file = path.join(root, `event-${into}.json`)
    await fs.writeFile(file, JSON.stringify({ pull_request: { base: { ref: into } }, repository: { default_branch: 'main' } }))
    return { GITHUB_EVENT_PATH: file }
  }

  it('looks for the default branch when the GitHub event says base is another one', async () => {
    const head = await checkout('hotfix')
    const args = async (fetch: string[]) => ['--base', await checkout('release', fetch), '--head', head]
    expect(await gate(await args(['main']), await event('release'))).toEqual({ required: true, copied: ['policy.json'] })
    // Not fetched there: said, and not blocking.
    expect(await gate(await args([]), await event('release'))).toEqual({ required: false, copied: undefined })
    // Into the default branch, or with nothing to say otherwise, base is taken as given.
    expect((await gate(await args(['main']), await event('main'))).required).toBeUndefined()
    expect((await gate(await args(['main']))).required).toBeUndefined()
  })

  it('finds it the way neat-action lays the checkouts out, with base a worktree of the head checkout', async () => {
    const head = await checkout('hotfix', ['main', 'release'])
    const base = path.join(await fs.mkdtemp(path.join(root, 'action-')), 'app')
    sh(['worktree', 'add', '-q', '--detach', base, 'origin/release'], head)
    expect(await gate(['--base', base, '--head', head], await event('release'))).toEqual({ required: true, copied: ['policy.json'] })
  })

  it('takes a directory for it', async () => {
    const args = ['--base', await checkout('release'), '--head', await checkout('hotfix')]
    expect((await gate(args, { NEAT_GATE_DEFAULT_BRANCH: await checkout('main') })).required).toBe(true)
  })
})
