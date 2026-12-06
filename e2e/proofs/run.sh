#!/usr/bin/env bash
# e2e/proofs/run.sh: the gate's Lean proofs end to end (ADR-281, formal-proofs.md).
# An agent states conditions through the check_conditions MCP tool, `neat gate`
# proves them with Lean, a change that breaks one is refused with a witness, and a
# machine that can't get Lean reads "unavailable", never a pass. Runs in a throwaway
# NEAT_HOME and a throwaway git repo built from fixture/. See README.md.
set -u
HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${HARNESS_DIR}/../.." && pwd)"
CORE=${CORE:-$REPO_ROOT/packages/core}
MCP=${MCP:-$REPO_ROOT/packages/mcp}
PORT=${PORT:-18919}
OTEL_PORT=${OTEL_PORT:-18920}
FAILED=0
W=$(mktemp -d "${TMPDIR:-/tmp}/neat-proofs-XXXX")
export NEAT_HOME=$W/home NO_COLOR=1
# The toolchain is cached between runs (about 550 MB to download, 2.8 GB on disk).
# The first run installs it here; NEAT never touches the user's own elan or PATH.
export NEAT_LEAN_ELAN_HOME=${NEAT_LEAN_ELAN_HOME:-$HOME/.neat/lean/elan}
unset NEAT_API_URL NEAT_PROFILE NEAT_PROJECT NEAT_AUTH_TOKEN
mkdir -p "$NEAT_HOME"
LOG=$W/log; : > "$LOG"
pass() { echo "PASS case $1: $2"; }
fail() { echo "FAIL case $1: $2"; FAILED=$((FAILED + 1)); }
skip() { echo "SKIP case $1: $2"; }
neat() { echo "\$ neat $*" >>"$LOG"; node "$CORE/dist/cli.cjs" "$@" >"$W/out" 2>"$W/err"; local c=$?; cat "$W/out" "$W/err" >>"$LOG"; echo "exit=$c" >>"$LOG"; return $c; }
# One gate condition from a GateRun on stdin: "<status>\t<detail>".
condition() { node -e '
  let run
  try { run = JSON.parse(require("fs").readFileSync(0, "utf8")) } catch { process.stdout.write("no-verdict	"); process.exit(0) }
  const c = run.verdict.conditions.find((x) => x.name === process.argv[1])
  process.stdout.write(c ? `${c.status}\t${c.detail}` : "absent\t")' "$1"; }
# The stated-conditions evidence: each outcome's status, detail and witness, one per line.
outcomes() { node -e '
  let run
  try { run = JSON.parse(require("fs").readFileSync(0, "utf8")) } catch { process.exit(0) }
  const ev = run.proofs?.["stated-conditions"] ?? run.proofs?.statedConditions
  for (const o of ev?.conditions ?? []) console.log(JSON.stringify({ status: o.status, detail: o.detail, witness: o.witness, change: o.change }))'; }
# A path as node sees it (a Windows path under Git Bash, unchanged elsewhere).
native() { (cd "$(dirname "$1")" && echo "$(pwd -W 2>/dev/null || pwd)/$(basename "$1")"); }
commit() { git -c user.email=e2e@neat.is -c user.name=e2e commit -qm "$1"; }

cleanup() { [ -n "${DAEMON:-}" ] && kill "$DAEMON" 2>/dev/null; }
trap cleanup EXIT

# ── the fixture: web calls billing's POST /charge, billing also has POST /refund ──
cp -r "$HARNESS_DIR/fixture" "$W/app"
cd "$W/app" && git init -q -b main && git config core.autocrlf false && git add -A && commit base && git checkout -qb change

# ── case 1: the agent states its conditions through check_conditions ──────────────
# The daemon reads the fixture; the MCP server resolves names to ids, previews each
# condition over the graph, and writes .neat/conditions.json at the git root.
NEAT_SCAN_PATH=$W/app NEAT_OUT_DIR=$W/out-graph HOST=127.0.0.1 PORT=$PORT OTEL_PORT=$OTEL_PORT \
  node "$CORE/dist/server.cjs" >"$W/daemon.log" 2>&1 &
DAEMON=$!
for _ in $(seq 1 120); do
  curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/graph" 2>/dev/null | grep -q 200 && break
  sleep 1
done
APP_DIR_NATIVE=$(cd "$W/app" && (pwd -W 2>/dev/null || pwd))
CONDITIONS='[{"kind":"no-path","from":"file:web:index.js","to":"route:billing:POST /refund"},{"kind":"no-new-node-of-type","nodeType":"DatabaseNode"}]'
REQ=$(node -e 'process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",
  params: { name: "check_conditions", arguments: { conditions: JSON.parse(process.argv[1]), dir: process.argv[2] } } }))' "$CONDITIONS" "$APP_DIR_NATIVE")
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"e2e","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' "$REQ" \
  | NEAT_CORE_URL=http://127.0.0.1:$PORT perl -e 'alarm 60; exec @ARGV' node "$MCP/dist/index.cjs" 2>"$W/mcp.err" | grep '"id":2' >"$W/mcp.out"
echo "--- check_conditions reply" >>"$LOG"; cat "$W/mcp.out" >>"$LOG"
if [ -f "$W/app/.neat/conditions.json" ] && grep -q '"no-path"' "$W/app/.neat/conditions.json"; then
  pass 1 "check_conditions wrote .neat/conditions.json ($(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).length)' "$W/app/.neat/conditions.json") conditions)"
  echo "    tool said: $(node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log((r.result?.content?.[0]?.text ?? "").split("\n")[0])' <"$W/mcp.out")"
else
  fail 1 "no conditions file; reply: $(head -c 400 "$W/mcp.out") $(tail -3 "$W/mcp.err")"
  # Write it by hand so the proof cases still run.
  mkdir -p "$W/app/.neat" && echo "$CONDITIONS" >"$W/app/.neat/conditions.json"
fi
kill "$DAEMON" 2>/dev/null; wait "$DAEMON" 2>/dev/null; DAEMON=

# The agent's change: a new route that still keeps both conditions. It commits the
# conditions file with the change, as the contract says.
cat >>"$W/app/web/index.js" <<'EOF'

app.get('/health', (_req, res) => res.json({ ok: true }))
EOF
git add -A && commit "add a health route, state conditions"

# ── case 2: the gate proves the stated conditions with Lean ───────────────────────
# --conditions names the committed file explicitly, which every gate version reads.
neat gate --base main --tests pass --conditions .neat/conditions.json --json; c=$?
cp "$W/out" "$W/proven.json"
IFS=$'\t' read -r st detail < <(condition stated-conditions <"$W/proven.json")
if [ $c = 0 ] && [ "$st" = pass ] && [[ $detail == "proven over NEAT's graph"* ]]; then pass 2 "gate passed, stated-conditions: $detail"
else fail 2 "exit=$c stated-conditions=$st: $detail $(tail -3 "$W/err")"; fi

# ── case 2b: the gate reads .neat/conditions.json on its own (#1893) ───────────────
neat gate --base main --tests pass --json; c=$?
IFS=$'\t' read -r st detail < <(condition stated-conditions <"$W/out")
if [ "$st" = absent ]; then skip 2b "this build's gate doesn't read .neat/conditions.json without --conditions (lands with #1893)"
elif [ $c = 0 ] && [ "$st" = pass ]; then pass 2b "gate read the committed file and proved it: $detail"
else fail 2b "exit=$c stated-conditions=$st: $detail"; fi

# ── case 3: a change that breaks a condition is refused, with a witness ───────────
cat >"$W/app/web/index.js" <<'EOF'
const express = require('express')
const axios = require('axios')

const app = express()
const billing = process.env.BILLING_URL ?? 'http://billing:3001'

app.post('/checkout', async (_req, res) => {
  const r = await axios.post(`${billing}/charge`, { amount: 100 })
  res.json(r.data)
})

app.post('/cancel', async (_req, res) => {
  const r = await axios.post(`${billing}/refund`, { amount: 100 })
  res.json(r.data)
})

app.get('/health', (_req, res) => res.json({ ok: true }))

app.listen(3000)
EOF
git add -A && commit "refund on cancel"
neat gate --base main --tests pass --conditions .neat/conditions.json --json; c=$?
cp "$W/out" "$W/refuted.json"
IFS=$'\t' read -r st detail < <(condition stated-conditions <"$W/refuted.json")
outcomes <"$W/refuted.json" >"$W/outcomes"
if [ $c = 1 ] && [ "$st" = fail ]; then
  pass 3 "gate refused the change (exit 1), stated-conditions: $detail"
  sed 's/^/    /' "$W/outcomes"
  if grep -q '"status":"refuted".*"witness"' "$W/outcomes"; then pass 3b "the refuted condition carries a witness"
  else skip 3b "no witness on the refuted condition in this build (witnesses land with #1893)"; fi
else fail 3 "exit=$c stated-conditions=$st: $detail"; fi

# ── case 4: no Lean, and none can be fetched: unavailable, never a pass ───────────
# An empty ELAN_HOME, no elan or lean on PATH, and fetch refused, which is a machine
# offline with no toolchain.
cat >"$W/offline.cjs" <<'EOF'
globalThis.fetch = async () => { throw new Error('offline (e2e)') }
EOF
git checkout -q HEAD~1
NOLEAN_PATH=$(echo "$PATH" | tr ':' '\n' | grep -vi 'elan\|lean' | paste -sd: -)
PATH=$NOLEAN_PATH NEAT_LEAN_ELAN_HOME=$W/no-lean NEAT_HOME=$W/home-nolean NODE_OPTIONS="--require $(native "$W/offline.cjs")" \
  neat gate --base main --tests pass --conditions .neat/conditions.json --json; c=$?
IFS=$'\t' read -r st detail < <(condition stated-conditions <"$W/out")
if [ $c = 1 ] && [ "$st" = unknown ] && [[ $detail == "Lean toolchain unavailable: "* ]]; then pass 4 "exit 1, stated-conditions $st: $detail"
else fail 4 "exit=$c stated-conditions=$st: $detail"; fi
if command -v lean >/dev/null 2>&1 && PATH=$NOLEAN_PATH command -v lean >/dev/null 2>&1; then echo "    note: lean is still on the stripped PATH"; fi

echo "log: $LOG"
[ $FAILED = 0 ] && echo "all cases passed" || echo "$FAILED case(s) failed"
exit $FAILED
