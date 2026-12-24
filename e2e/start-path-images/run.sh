#!/usr/bin/env bash
# e2e/start-path-images/run.sh: does the Dockerfile start path NEAT writes boot
# the app, in each install layout? (#2369)
#
# For each fixture (a pnpm workspace with pnpm's default isolated layout, an npm
# workspace, a single CommonJS package): copy it, run `neat init --apply` with
# the CLI under test, point the added @neat.is/otel-node dependency at the
# tarball packed from this build, install with the fixture's own package
# manager (so the lockfile matches and the image's frozen install passes),
# build the service image, and run it beside an OTLP sink. A fixture passes
# when the planned CMD carries the preload, the container is still running,
# and the sink received a span named for the service.
#
#   npx turbo build --filter=@neat.is/core... --filter=@neat.is/otel-node
#   ./e2e/start-path-images/run.sh
#
# Needs docker and corepack (for pnpm). NEAT_CLI overrides the CLI under test
# (default: packages/core/dist/cli.cjs); OTEL_NODE_TGZ a prebuilt tarball.
# Exit code = number of failing fixtures.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${HERE}/../.." && pwd)"
NEAT_CLI=${NEAT_CLI:-"$REPO_ROOT/packages/core/dist/cli.cjs"}
W=$(mktemp -d /tmp/neat-start-images-XXXX)
FAILED=0
NET="neat-e2e-start-$$"

command -v docker >/dev/null || { echo "FAIL docker is not on PATH"; exit 1; }
[ -f "$NEAT_CLI" ] || { echo "FAIL no CLI at $NEAT_CLI (build core first)"; exit 1; }
if [ -z "${OTEL_NODE_TGZ:-}" ]; then
  (cd "$REPO_ROOT/packages/otel-node" && npm pack --silent --pack-destination "$W" >/dev/null 2>&1) || { echo "FAIL pack otel-node (is it built?)"; exit 1; }
  OTEL_NODE_TGZ=$(ls "$W"/neat.is-otel-node-*.tgz)
fi

# The sink: records OTLP bodies, answers the app's ping.
mkdir -p "$W/sink"
cat >"$W/sink/sink.mjs" <<'EOF'
import http from 'node:http'
import fs from 'node:fs'
http.createServer((req, res) => {
  let b = ''
  req.on('data', (c) => (b += c))
  req.on('end', () => {
    if (req.url.startsWith('/v1/traces')) fs.appendFileSync('/out/spans.jsonl', b + '\n')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
}).listen(4318, '0.0.0.0')
EOF
docker network create "$NET" >/dev/null
docker run -d --rm --name "$NET-sink" --network "$NET" -v "$W/sink:/app:ro" -v "$W/sink:/out" node:22-slim node /app/sink.mjs >/dev/null
trap 'docker rm -f "$NET-sink" >/dev/null 2>&1; docker network rm "$NET" >/dev/null 2>&1' EXIT

# fixture  service-dir  install-command  service-name
run_fixture() {
  local fx=$1 svc=$2 install=$3 name=$4
  local D="$W/$fx"
  cp -R "$HERE/fixtures/$fx" "$D"
  mkdir -p "$D/vendor" && cp "$OTEL_NODE_TGZ" "$D/vendor/otel-node.tgz"
  (cd "$D" && git init -q && eval "$install") >"$D.install0.log" 2>&1 || { echo "FAIL $fx: first install"; return 1; }
  # The tarball replaces the @neat.is/otel-node NEAT adds, so the version it
  # writes needn't be on npm yet (#2420).
  HOME="$W/home-$fx" NEAT_INDEX_CHECK=off node "$NEAT_CLI" init "$D" --apply >"$D.init.log" 2>&1 || { echo "FAIL $fx: neat init --apply"; return 1; }
  if ! grep -q 'otel-node/register' "$D/$svc/Dockerfile"; then
    echo "FAIL $fx: the Dockerfile CMD carries no preload: $(grep -E '^(CMD|ENTRYPOINT)' "$D/$svc/Dockerfile")"
    return 1
  fi
  # The artifact under test, not the published version.
  local rel
  rel=$(python3 -c "import os,sys;print(os.path.relpath(sys.argv[1],sys.argv[2]))" "$D/vendor/otel-node.tgz" "$D/$svc")
  node -e "const f=process.argv[1],p=require(f);p.dependencies['@neat.is/otel-node']='file:'+process.argv[2];require('fs').writeFileSync(f,JSON.stringify(p,null,2)+'\n')" "$D/$svc/package.json" "$rel"
  (cd "$D" && eval "$install") >"$D.install.log" 2>&1 || { echo "FAIL $fx: install after apply"; return 1; }
  docker build -q -f "$D/$svc/Dockerfile" -t "$NET-$fx" "$D" >"$D.build.log" 2>&1 || { echo "FAIL $fx: docker build: $(tail -3 "$D.build.log" | tr '\n' ' ')"; return 1; }
  : >"$W/sink/spans.jsonl"
  docker run -d --name "$NET-$fx" --network "$NET" \
    -e OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://$NET-sink:4318/v1/traces" -e PING_URL="http://$NET-sink:4318/ping" \
    "$NET-$fx" >/dev/null
  local ok=0
  for _ in $(seq 1 30); do
    if grep -q "\"$name\"" "$W/sink/spans.jsonl" 2>/dev/null; then ok=1; break; fi
    sleep 1
  done
  local running logs
  running=$(docker inspect -f '{{.State.Running}}' "$NET-$fx" 2>/dev/null)
  logs=$(docker logs "$NET-$fx" 2>&1 | head -5 | tr '\n' ' ')
  docker rm -f "$NET-$fx" >/dev/null 2>&1
  if [ "$running" = true ] && [ $ok = 1 ]; then
    echo "PASS $fx: $(grep -E '^(CMD|ENTRYPOINT)' "$D/$svc/Dockerfile"), spans for $name received"
  else
    echo "FAIL $fx: running=$running spans=$ok logs: $logs"
    return 1
  fi
}

run_fixture pnpm-isolated apps/api "corepack pnpm@10.28.0 install --no-frozen-lockfile" "@mono/api" || FAILED=$((FAILED + 1))
run_fixture npm-workspaces apps/api "npm install --no-audit --no-fund" "api" || FAILED=$((FAILED + 1))
run_fixture single . "npm install --no-audit --no-fund" "single" || FAILED=$((FAILED + 1))
echo "logs: $W"
exit $FAILED
