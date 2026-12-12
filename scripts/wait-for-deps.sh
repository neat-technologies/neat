#!/usr/bin/env bash
# Wait until the npm registry serves every in-repo package that <pkg-dir>
# depends on, at the version this checkout carries.
#
#   bash scripts/wait-for-deps.sh packages/mcp
#   bash scripts/wait-for-deps.sh packages/neat.is --and-self   # the package itself too
#
# Called right before each `npm publish` in .github/workflows/publish.yml,
# .github/workflows/nightly.yml and scripts/publish.sh. It is the one registry
# wait in the repo. npm accepts a publish whose dependencies it can't serve
# yet, and a published version is `latest` at once, so without this wait
# `npx -y @neat.is/mcp` and `npx neat.is` failed with `notarget` for as long as
# npm took to surface core (about 26 minutes for 0.12.4, #1974). Polls
# `npm view` every 15 s, returns the moment each version appears, and fails
# after WAIT_SECONDS (default 1800, the smoke gate's ceiling).
set -euo pipefail

PKG_DIR="${1:?usage: wait-for-deps.sh <pkg-dir> [--and-self]}"
AND_SELF="${2:-}"
WAIT_SECONDS="${WAIT_SECONDS:-1800}"

# The in-repo, publishable packages PKG_DIR depends on, as "name version" lines.
deps=$(node -e "
  const fs = require('fs')
  const deps = require('./' + process.argv[1] + '/package.json').dependencies || {}
  for (const d of fs.readdirSync('packages')) {
    const f = 'packages/' + d + '/package.json'
    if (!fs.existsSync(f)) continue
    const p = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (!p.private && deps[p.name]) console.log(p.name + ' ' + p.version)
  }
  if (process.argv[2] === '--and-self') {
    const self = require('./' + process.argv[1] + '/package.json')
    console.log(self.name + ' ' + self.version)
  }
" "$PKG_DIR" "$AND_SELF")

while read -r name version; do
  [ -n "$name" ] || continue
  waited=0
  until npm view "${name}@${version}" version > /dev/null 2>&1; do
    if [ "$waited" -ge "$WAIT_SECONDS" ]; then
      echo "::error::${name}@${version} not served by the registry after $((WAIT_SECONDS / 60)) min. Its publish likely succeeded; re-run to publish what depends on it." >&2
      exit 1
    fi
    sleep 15
    waited=$((waited + 15))
    echo "  waiting for ${name}@${version} to be served, ${waited}s elapsed"
  done
  echo "  served: ${name}@${version}"
done <<< "$deps"
