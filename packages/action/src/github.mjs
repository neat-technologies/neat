// Posting to the pull request: one sticky comment per marker, edited in place on
// every run instead of piling up.

import { TOKEN } from './config.mjs'

async function githubApi(method, url, body) {
  const res = await fetch('https://api.github.com' + url, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'neat-action',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(`GitHub ${method} ${url} → ${res.status}`)
  return res.json()
}

export async function postSticky(owner, repo, prNumber, marker, bodyText) {
  const comments = await githubApi(
    'GET',
    `/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`,
  )
  const existing = comments.find((c) => (c.body || '').includes(marker))
  if (existing) {
    await githubApi('PATCH', `/repos/${owner}/${repo}/issues/comments/${existing.id}`, {
      body: bodyText,
    })
  } else {
    await githubApi('POST', `/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
      body: bodyText,
    })
  }
}

// The gate as its own named check on the head commit, so branch protection can
// require "NEAT gate" by name, apart from whatever else the workflow job does.
export const GATE_CHECK_NAME = 'NEAT gate'

export async function createCheckRun(owner, repo, headSha, { conclusion, title, summary }) {
  await githubApi('POST', `/repos/${owner}/${repo}/check-runs`, {
    name: GATE_CHECK_NAME,
    head_sha: headSha,
    status: 'completed',
    conclusion,
    output: { title, summary },
  })
}

async function githubGraphql(query, variables) {
  const res = await githubApi('POST', '/graphql', { query, variables })
  if (res.errors?.length) throw new Error(`GitHub GraphQL: ${res.errors.map((e) => e.message).join('; ')}`)
  return res.data
}

/** Turn on GitHub auto-merge (squash) for a pull request. GitHub merges once every required check passes. */
export async function enableAutoMerge(pullRequestNodeId) {
  await githubGraphql(
    'mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { clientMutationId } }',
    { id: pullRequestNodeId },
  )
}

/** Turn auto-merge off again, so a commit that no longer passes the gate can't ride an earlier enable. */
export async function disableAutoMerge(pullRequestNodeId) {
  await githubGraphql(
    'mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }',
    { id: pullRequestNodeId },
  )
}

/**
 * Squash-merge a pull request through the REST merge API, pinned to `sha`: GitHub refuses the merge
 * when the head has moved past the commit the gate checked, so a newer commit can't ride a pass.
 */
export async function mergePullRequest(owner, repo, prNumber, sha) {
  await githubApi('PUT', `/repos/${owner}/${repo}/pulls/${prNumber}/merge`, { merge_method: 'squash', sha })
}

/** True when GitHub refused auto-merge because the pull request can already be merged (nothing pending). */
export function isAlreadyMergeable(error) {
  return /clean status/i.test(String(error?.message ?? ''))
}
