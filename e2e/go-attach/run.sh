#!/usr/bin/env bash
# e2e/go-attach/run.sh: `neat attach go` (ADR-290) on a real multi-endpoint Go service,
# on Linux, end to end, the way a user runs it.
#
#   1. Packs this checkout's packages and installs them with `npm i -g` into a temp
#      prefix, so the run uses the installed `neat`, `neat-mcp` and the rest, not the
#      source tree.
#   2. Builds the shop in e2e/go-attach/shop: two net/http binaries in one module.
#      `orders` keeps orders in SQLite through database/sql and calls `inventory` over
#      HTTP before it accepts one. `GET /orders/{id}/receipt` has a real bug (it reads a
#      column the table never got), so it answers 500 every time.
#   3. Runs bare `neat` in the shop: extraction, the Go installer (.env.neat only, no
#      source edit) and the daemon.
#   4. Starts both binaries and attaches `neat attach go` to each, as root.
#   5. Drives traffic (healthy, 404s, 409s and the 500), then reads what NEAT learned
#      over REST and over MCP (the installed `neat-mcp`, started from the project
#      directory the way an agent's client starts it).
#   6. Cleans up: attach processes, the instrumenter, the services, the daemon, the temp
#      tree, and checks no process still holds a BPF program.
#
# Needs: Linux with BTF (/sys/kernel/btf/vmlinux), root or passwordless sudo, go >= 1.23,
# node >= 20 with npm, curl, jq, git. Build first:
#
#   npx turbo build --filter=@neat.is/core... --filter=@neat.is/mcp... --filter=neat.is --filter=@neat.is/claude-skill
#   e2e/go-attach/run.sh                  # KEEP=1 keeps the temp tree, SPAN_TAP=1 logs every span
#
# Output: PASS / FAIL / KNOWN lines. KNOWN is a gap the run measures and reports but does
# not fail on (each one names the contract or ADR that decides it). Exit code = FAILs.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PASSES=0; FAILS=0; KNOWNS=0
pass() { PASSES=$((PASSES + 1)); echo "PASS  $*"; }
fail() { FAILS=$((FAILS + 1)); echo "FAIL  $*"; }
known() { KNOWNS=$((KNOWNS + 1)); echo "KNOWN $*"; }
check() { local ok=$1; shift; if [ "$ok" = 1 ]; then pass "$@"; else fail "$@"; fi; }
section() { echo; echo "== $* =="; }
indent() { sed 's/^/      | /'; }

section preflight
[ "$(uname -s)" = Linux ] || { echo "Linux only (eBPF)"; exit 2; }
if [ "$(id -u)" = 0 ]; then SUDO=(); elif sudo -n true 2>/dev/null; then SUDO=(sudo); else echo "needs root or passwordless sudo"; exit 2; fi
for t in go node npm curl jq git; do command -v "$t" >/dev/null || { echo "missing $t"; exit 2; }; done
[ -r /sys/kernel/btf/vmlinux ] || { echo "kernel has no BTF (/sys/kernel/btf/vmlinux)"; exit 2; }
[ -f "$REPO/packages/core/dist/cli.cjs" ] && [ -f "$REPO/packages/mcp/dist/index.cjs" ] || { echo "build first (see the header)"; exit 2; }
echo "kernel $(uname -r), $(go version | cut -d' ' -f3), node $(node -v), checkout $REPO"
bpf_fds() { find /proc/[0-9]*/fd -lname 'anon_inode:bpf-prog' 2>/dev/null | grep -v '^/proc/1/' | wc -l; }  # pid 1 (systemd) keeps its own
BPF_BEFORE=$("${SUDO[@]}" bash -c "$(declare -f bpf_fds); bpf_fds")
echo "processes other than pid 1 holding a BPF program before the run: $BPF_BEFORE fd(s)"

W=$(mktemp -d /tmp/neat-go-attach-XXXX)
chmod 755 "$W"
PREFIX="$W/prefix"; SHOP="$W/shop"; LOGS="$W/logs"
mkdir -p "$W/tgz" "$PREFIX" "$LOGS" "$W/home"
export HOME="$W/home" NEAT_HOME="$W/home/.neat" NEAT_TELEMETRY=0 NEAT_NO_UPDATE_CHECK=1
unset NEAT_CORE_URL NEAT_API_URL NEAT_PROFILE NEAT_AUTH_TOKEN
export PATH="$PREFIX/bin:$PATH"
echo "temp tree: $W"

PIDS=(); ATTACH_PIDS=(); CLEANED=0
cleanup() {
  [ "$CLEANED" = 1 ] && return; CLEANED=1
  section cleanup
  for p in "${ATTACH_PIDS[@]}"; do "${SUDO[@]}" kill -INT "$p" 2>/dev/null; done
  for _ in $(seq 1 20); do
    alive=0; for p in "${ATTACH_PIDS[@]}"; do "${SUDO[@]}" kill -0 "$p" 2>/dev/null && alive=1; done
    [ "$alive" = 0 ] && break; sleep 0.5
  done
  # Stop any instrumenter this run left behind, and only those: each one targets a
  # binary under this run's own temp tree.
  "${SUDO[@]}" pkill -f "otel-go-instrumentation -target-exe $SHOP/bin/" 2>/dev/null
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done
  if [ -f "$SHOP/neat-out/daemon.json" ]; then
    dpid=$(jq -r .pid "$SHOP/neat-out/daemon.json" 2>/dev/null)
    (cd "$SHOP" && neat uninstall shop >/dev/null 2>&1)
    [ -n "$dpid" ] && kill "$dpid" 2>/dev/null
  fi
  sleep 1
  left=$(pgrep -fa "otel-go-instrumentation|$SHOP/bin/|span-tap.mjs" | grep -v pgrep | wc -l)
  [ -n "${dpid:-}" ] && kill -0 "$dpid" 2>/dev/null && left=$((left + 1))
  check $([ "$left" = 0 ] && echo 1 || echo 0) "no process from this run is left (instrumenters, services, daemon)"
  bpf_after=$("${SUDO[@]}" bash -c "$(declare -f bpf_fds); bpf_fds")
  check $([ "$bpf_after" -le "$BPF_BEFORE" ] && echo 1 || echo 0) "BPF programs released: $bpf_after fd(s) held outside pid 1 after the run, $BPF_BEFORE before"
  if [ "${KEEP:-0}" = 1 ]; then echo "kept $W"; else "${SUDO[@]}" rm -rf "$W"; echo "removed $W"; fi
  echo
  echo "RESULT: $PASSES passed, $FAILS failed, $KNOWNS known gaps"
  [ "$FAILS" -gt 0 ] && exit "$FAILS"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

section "install NEAT from packed tarballs (npm i -g)"
for p in types core mcp neat.is claude-skill; do
  (cd "$REPO/packages/$p" && npm pack --silent --pack-destination "$W/tgz" >/dev/null 2>&1) || { fail "npm pack packages/$p"; exit 1; }
done
echo "packed: $(cd "$W/tgz" && ls | tr '\n' ' ')"
if npm i -g --prefix "$PREFIX" "$W"/tgz/*.tgz --no-audit --no-fund >"$LOGS/npm-install.log" 2>&1; then
  pass "npm i -g installs neat $(neat --version 2>&1 | head -1) into the temp prefix"
else
  fail "npm i -g"; tail -20 "$LOGS/npm-install.log" | indent; exit 1
fi
NM="$PREFIX/lib/node_modules"
CORE_PKG="$NM/@neat.is/core"; MCP_PKG="$NM/@neat.is/mcp"
[ -d "$CORE_PKG" ] || CORE_PKG="$NM/neat.is/node_modules/@neat.is/core"
[ -d "$MCP_PKG" ] || MCP_PKG="$NM/neat.is/node_modules/@neat.is/mcp"

section "the shop: build both binaries"
cp -r "$HERE/shop" "$SHOP"
(cd "$SHOP" && git init -q && git add -A && git -c user.name=dev -c user.email=dev@shop.invalid commit -qm "the shop")
if (cd "$SHOP" && mkdir -p bin && CGO_ENABLED=0 go build -o bin/orders ./cmd/orders && CGO_ENABLED=0 go build -o bin/inventory ./cmd/inventory) >"$LOGS/go-build.log" 2>&1; then
  pass "go build: bin/orders and bin/inventory ($(du -h "$SHOP/bin/orders" | cut -f1), $(du -h "$SHOP/bin/inventory" | cut -f1))"
else
  fail "go build"; indent <"$LOGS/go-build.log"; exit 1
fi
GOMOD_BEFORE=$(sha256sum "$SHOP/go.mod" | cut -d' ' -f1)

section "bare \`neat\` in the shop (extract, install, daemon)"
(cd "$SHOP" && neat </dev/null >"$LOGS/neat.log" 2>&1); rc=$?
grep -E "discovered|is Go|sudo neat attach|instrumented|graph:|daemon running" "$LOGS/neat.log" | indent
check $([ $rc = 0 ] && echo 1 || echo 0) "\`neat\` exits 0"
REST="http://127.0.0.1:$(jq -r .ports.rest "$SHOP/neat-out/daemon.json" 2>/dev/null)"
for _ in $(seq 1 60); do curl -fs "$REST/health" >/dev/null && break; sleep 0.5; done
check $(curl -fs "$REST/health" >/dev/null && echo 1 || echo 0) "daemon answers $REST/health"
for svc in orders inventory; do
  env_file="$SHOP/cmd/$svc/.env.neat"
  check $(grep -qx "OTEL_SERVICE_NAME=$svc" "$env_file" 2>/dev/null && grep -q '^OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:[0-9]*/projects/shop/v1/traces$' "$env_file" && echo 1 || echo 0) \
    "cmd/$svc/.env.neat names the service \`$svc\` and the project's OTLP path (one service per cmd binary, ADR-255)"
done
check $([ "$(sha256sum "$SHOP/go.mod" | cut -d' ' -f1)" = "$GOMOD_BEFORE" ] && [ -z "$(cd "$SHOP" && git status --porcelain --untracked-files=no)" ] && echo 1 || echo 0) \
  "no tracked file changed: go.mod and every .go file are as committed (eBPF attach edits no source)"

graph() { curl -fs "$REST/graph"; }
G=$(graph)
nodes_of() { jq -r --arg t "$1" '.nodes[] | select(.type==$t) | .id' <<<"$G"; }
echo "  static graph: $(jq '.nodes|length' <<<"$G") nodes, $(jq '.edges|length' <<<"$G") edges"
ROUTES="route:orders:GET /healthz|route:orders:GET /orders|route:orders:GET /orders/{id}|route:orders:POST /orders|route:orders:GET /orders/{id}/receipt|route:inventory:GET /healthz|route:inventory:GET /stock/{sku}|route:inventory:POST /reserve"
IFS='|' read -r -a ROUTE_IDS <<<"$ROUTES"
missing=0; for r in "${ROUTE_IDS[@]}"; do nodes_of RouteNode | grep -qxF "$r" || { missing=1; echo "      missing $r"; }; done
check $([ $missing = 0 ] && echo 1 || echo 0) "all 8 net/http routes extracted as RouteNodes, each at its HandleFunc file:line"
jq -r '.nodes[] | select(.type=="RouteNode") | "\(.id)  \(.path):\(.line)"' <<<"$G" | indent
HANDLERS="symbol:orders:cmd/orders/main.go#server.orderReceipt symbol:orders:cmd/orders/main.go#server.createOrder symbol:orders:cmd/orders/main.go#server.reserve symbol:orders:internal/store/store.go#Store.Total symbol:inventory:cmd/inventory/main.go#inventory.reserve"
missing=0; for s in $HANDLERS; do nodes_of SymbolNode | grep -qxF "$s" || { missing=1; echo "      missing $s"; }; done
check $([ $missing = 0 ] && echo 1 || echo 0) "handler and store functions extracted as SymbolNodes (function grain), e.g. server.orderReceipt, Store.Total"
static_calls=$(jq -r '.edges[] | select(.type=="CALLS" and .provenance=="EXTRACTED" and (.source|startswith("symbol:"))) | "\(.source) -> \(.target)"' <<<"$G")
echo "  EXTRACTED symbol CALLS: $(wc -l <<<"$static_calls")"
grep -q 'server.createOrder -> symbol:orders:cmd/orders/main.go#server.reserve' <<<"$static_calls" && pass "same-package call server.createOrder -> server.reserve is an EXTRACTED CALLS edge" || fail "server.createOrder -> server.reserve CALLS"
if grep -q 'server.orderReceipt -> symbol:orders:internal/store/store.go#Store.Total' <<<"$static_calls"; then
  pass "s.db.Total(...) resolves to Store.Total"
else
  known "no CALLS from server.orderReceipt to Store.Total: the call is on a field of type *store.Store from another package, which ADR-290 §4 leaves unresolved (only a receiver whose struct is declared in the same package resolves)"
fi
if jq -e '.edges[] | select(.provenance=="EXTRACTED" and (.target|test("inventory")) and (.source|test("orders")) and .type=="CALLS")' <<<"$G" >/dev/null; then
  pass "static outbound HTTP: orders -> inventory"
else
  known "no EXTRACTED orders -> inventory edge: the Go client recognizer reads http://127.0.0.1:18082/reserve, but a loopback host names no service, so the call site has no target (ADR-219, no guessing)"
fi

section "start the services and \`neat attach go\` (eBPF, as root)"
if [ "${SPAN_TAP:-0}" = 1 ]; then
  OTLP_PORT=$(jq -r .ports.otlp "$SHOP/neat-out/daemon.json")
  node "$HERE/span-tap.mjs" "$CORE_PKG" 14318 "http://127.0.0.1:$OTLP_PORT" >"$LOGS/tap.log" 2>&1 &
  PIDS+=($!)
  sed -i 's#http://localhost:[0-9]*/#http://127.0.0.1:14318/#' "$SHOP"/cmd/*/.env.neat
  echo "  SPAN_TAP=1: both .env.neat files point at a pass-through tap on :14318 that forwards to the daemon"
fi
(cd "$SHOP" && ORDERS_DB="$LOGS/orders.db" exec ./bin/orders) >"$LOGS/orders.log" 2>&1 &
PIDS+=($!)
(cd "$SHOP" && exec ./bin/inventory) >"$LOGS/inventory.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 40); do curl -fs http://127.0.0.1:18081/healthz >/dev/null && curl -fs http://127.0.0.1:18082/healthz >/dev/null && break; sleep 0.25; done
check $(curl -fs http://127.0.0.1:18081/healthz >/dev/null && curl -fs http://127.0.0.1:18082/healthz >/dev/null && echo 1 || echo 0) "orders on :18081 and inventory on :18082 answer /healthz"
NEAT_BIN="$(command -v neat)"
T0=$(date +%s.%N)
for svc in inventory orders; do
  # `env` keeps this run's NEAT_HOME under sudo; as root it's a plain `neat attach go`.
  "${SUDO[@]}" env PATH="$PATH" NEAT_HOME="$NEAT_HOME" HOME="$HOME" "$(command -v node)" "$NEAT_BIN" attach go --exe "$SHOP/bin/$svc" --service "$SHOP/cmd/$svc" >"$LOGS/attach-$svc.log" 2>&1 &
  ATTACH_PIDS+=($!)
done
loaded=0
for _ in $(seq 1 240); do
  [ "$(cat "$LOGS"/attach-*.log | grep -c 'instrumentation loaded successfully')" = 2 ] && { loaded=1; break; }
  grep -lqi '"level":"ERROR"' "$LOGS"/attach-*.log 2>/dev/null && break
  sleep 0.5
done
T1=$(date +%s.%N)
for svc in inventory orders; do
  echo "  attach $svc:"; { grep -m1 '^neat attach go' "$LOGS/attach-$svc.log"; grep '"loading probe"' "$LOGS/attach-$svc.log" | jq -r '"    probe \(.name.InstrumentedPkg) kind=\(.name.SpanKind)"' 2>/dev/null; grep -i '"level":"ERROR"' "$LOGS/attach-$svc.log" | cut -c1-300; } | indent
done
check $loaded "both instrumenters loaded their probes ($(awk "BEGIN{printf \"%.1f\", $T1-$T0}") s, including the one-time fetch into NEAT_HOME on a cold run)"
[ $loaded = 1 ] || exit 1

section "traffic"
O=http://127.0.0.1:18081
declare -A SENT
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
tally() { SENT["$1 $2"]=$(( ${SENT["$1 $2"]:-0} + 1 )); }
codes=""
for i in $(seq 1 10); do
  codes+="$(code $O/healthz) "; tally orders "GET /healthz"
  codes+="$(code -XPOST $O/orders -d '{"sku":"tea","quantity":1}') "; tally orders "POST /orders"; tally inventory "POST /reserve"
  codes+="$(code $O/orders) "; tally orders "GET /orders"
  codes+="$(code $O/orders/$i) "; tally orders "GET /orders/{id}"
  codes+="$(code http://127.0.0.1:18082/stock/mug) "; tally inventory "GET /stock/{sku}"
  codes+="$(code http://127.0.0.1:18082/healthz) "; tally inventory "GET /healthz"
  sleep 0.3
done
for i in 1 2 3; do codes+="$(code $O/orders/9999) "; tally orders "GET /orders/{id}"; done
for i in 1 2 3; do codes+="$(code -XPOST $O/orders -d '{"sku":"kettle","quantity":50}') "; tally orders "POST /orders"; tally inventory "POST /reserve"; done
for i in 1 2 3 4 5; do codes+="$(code $O/orders/$i/receipt) "; tally orders "GET /orders/{id}/receipt"; sleep 0.3; done
echo "  status codes: $(tr ' ' '\n' <<<"$codes" | grep . | sort | uniq -c | awk '{printf "%s x %s, ", $1, $2}' | sed 's/, $//')"
echo "  receipt answer: $(curl -s $O/orders/1/receipt)"; tally orders "GET /orders/{id}/receipt"
total=0; for k in "${!SENT[@]}"; do total=$((total + SENT[$k])); done
echo "  $total requests sent to the services"

section "what NEAT observed (REST)"
# The instrumenter batches every 5 s; wait until every route has seen its traffic.
for _ in $(seq 1 60); do
  G=$(graph)
  got=$(jq '[.edges[] | select(.provenance=="OBSERVED" and .type=="CONTAINS" and (.target|startswith("route:")))] | length' <<<"$G")
  rc_count=$(jq -r '.edges[] | select(.provenance=="OBSERVED" and .target=="route:orders:GET /orders/{id}/receipt") | .callCount' <<<"$G")
  [ "$got" = 8 ] && [ "${rc_count:-0}" -ge 6 ] && break
  sleep 1
done
sleep 6; G=$(graph)
echo "  OBSERVED edges:"
jq -r '.edges[] | select(.provenance=="OBSERVED") | "\(.type) \(.source) -> \(.target)  spans=\(.signal.spanCount // .callCount) errors=\(.signal.errorCount // 0)"' <<<"$G" | indent
for r in "${ROUTE_IDS[@]}"; do
  svc=${r#route:}; svc=${svc%%:*}; key="${r#route:$svc:}"
  n=$(jq -r --arg r "$r" '.edges[] | select(.provenance=="OBSERVED" and .type=="CONTAINS" and .target==$r) | .callCount' <<<"$G")
  sent=${SENT["$svc $key"]:-0}
  if [ -z "$n" ]; then fail "$r: no OBSERVED edge ($sent requests sent)"
  elif [ "$n" = "$sent" ]; then pass "$r: SERVER spans fuse onto the declared route, OBSERVED, $n of $sent requests"
  elif [ "$n" -gt "$sent" ]; then known "$r: OBSERVED with $n spans for $sent requests: an export the instrumenter re-sent was counted again (ingest keeps no span-id dedupe)"
  else fail "$r: OBSERVED but only $n of $sent requests"; fi
done
rerr=$(jq -r '.edges[] | select(.provenance=="OBSERVED" and .target=="route:orders:GET /orders/{id}/receipt") | .signal.errorCount // 0' <<<"$G")
check $([ "${rerr:-0}" -ge 6 ] && echo 1 || echo 0) "the receipt route's OBSERVED edge carries the failures: errorCount ${rerr:-0} of ${SENT["orders GET /orders/{id}/receipt"]}"
n_calls=$(jq -r '.edges[] | select(.provenance=="OBSERVED" and .type=="CALLS" and .source=="service:orders" and .target=="service:inventory") | .callCount' <<<"$G")
sent=${SENT["inventory POST /reserve"]}
RACE="the client span names a loopback peer, so only the parent-span fallback can mint this edge, and a child (inventory's SERVER span) that reaches the daemon before its parent (orders' CLIENT span) is dropped: otel-ingest.md says \"out-of-order arrival (child before parent) drops the child; we don't buffer\" (#133). Each attach exports its own 5 s batches, so the order is a coin toss per batch"
if [ "${n_calls:-0}" -ge "$sent" ]; then pass "OBSERVED CALLS service:orders -> service:inventory, $n_calls of $sent calls"
else known "OBSERVED CALLS service:orders -> service:inventory counts ${n_calls:-0} of $sent calls: $RACE"; fi
if jq -e '.edges[] | select(.provenance=="OBSERVED" and ((.target|startswith("database:")) or (.target|startswith("infra:sql-table"))))' <<<"$G" >/dev/null; then
  pass "an OBSERVED database edge from orders"
else
  known "no OBSERVED database edge: the pinned instrumenter's database/sql spans are named \"DB\" and carry no attributes (no db.system, no statement, and status unset even when the query fails), so ingest has nothing to key a DatabaseNode or table on. ADR-290 says DB spans \"stay at service grain\"; in practice they land nowhere"
fi
if jq -e '.edges[] | select(.provenance=="OBSERVED" and (.source|startswith("symbol:") or startswith("file:")))' <<<"$G" >/dev/null; then
  pass "an OBSERVED edge starts at a file or symbol"
else
  known "no OBSERVED edge at file or function grain: eBPF spans carry no code.* attributes (ADR-290, \"What eBPF sees\"), so runtime lands at route grain; function grain comes from the static side only, and nothing links a RouteNode to its handler symbol"
fi
INC=$(curl -fs "$REST/incidents")
n500=$(jq '[.events[] | select(.httpStatusCode==500 and (.errorMessage|test("receipt")))] | length' <<<"$INC")
check $([ "$n500" -ge 6 ] && echo 1 || echo 0) "incidents: $n500 x \"500 on GET /orders/{id}/receipt\" recorded (6 sent)"
jq -r '[.events[] | {m: .errorMessage, a: .affectedNode}] | group_by(.m) | .[] | "\(length) x \(.[0].m) on \(.[0].a)"' <<<"$INC" | indent
aff=$(jq -r '[.events[] | select(.httpStatusCode==500)][0].affectedNode' <<<"$INC")
if [ "$aff" = "route:orders:GET /orders/{id}/receipt" ] || [[ "$aff" == symbol:* ]]; then pass "the 500 lands on $aff"
else known "the 500 lands on $aff, not the route or its handler: with no code.* and no stacktrace, incidentLocus keeps the service (incident-card.md §2), although the span's http.route fused onto route:orders:GET /orders/{id}/receipt"; fi
n409=$(jq '[.events[] | select(.httpStatusCode==409)] | length' <<<"$INC")
echo "  (the 409s: $n409 incident(s) from orders' CLIENT span to /reserve, a client 4xx counted as an error per semconv; inventory's own SERVER 409s are not errors)"

section "the same answers over MCP (installed neat-mcp, from the project directory)"
mcp() { (cd "$SHOP" && node "$HERE/mcp.mjs" "$MCP_PKG" "$@"); }
OUT=$(mcp get_observed_dependencies '{"nodeId":"service:orders"}' \
          get_incident_card '{"nodeId":"service:orders"}' \
          get_root_cause '{"errorNode":"service:orders"}' \
          get_blast_radius '{"nodeId":"route:orders:GET /orders/{id}/receipt"}' \
          get_divergences '{}' 2>&1); mrc=$?
echo "$OUT" | indent
check $([ $mrc = 0 ] && echo 1 || echo 0) "five MCP tool calls answer without an error"
if grep -q 'service:inventory .*CALLS' <<<"$OUT"; then pass "get_observed_dependencies: orders -> inventory, CALLS, confirmed by OTel"
elif [ "${n_calls:-0}" = 0 ]; then known "get_observed_dependencies has no runtime dependency for orders, because no CALLS edge landed this run (above)"
else fail "get_observed_dependencies names inventory"; fi
grep -q '500 on GET /orders/{id}/receipt' <<<"$OUT" && pass "get_incident_card carries the incident: 500 on GET /orders/{id}/receipt" || fail "get_incident_card carries the 500"
if grep -q 'locus: none recovered' <<<"$OUT"; then
  known "incident card locus: \"none recovered, service grain\", so the card grades out (locusResolves fails). The fix line names the route (\"Inspect orders's handler for /orders/{id}/receipt\") but not cmd/orders/main.go:39 or server.orderReceipt, which the graph holds"
else
  grep -m1 'locus:' <<<"$OUT" | indent; pass "incident card has a locus"
fi
grep -q 'missing-extracted.*service:orders → service:inventory' <<<"$OUT" && pass "get_divergences: missing-extracted orders -> inventory (runtime saw a call static analysis didn't place)" || echo "  (no missing-extracted orders -> inventory)"
grep -q 'missing-observed.*infra:sql-table:orders' <<<"$OUT" && known "get_divergences: missing-observed store.go -> sql-table:orders, a false divergence: the table is read on every request, but the DB spans carry nothing to match it with"

if [ "${SPAN_TAP:-0}" = 1 ]; then
  section "what the instrumenter sent (span tap, the first span of each shape)"
  awk '{k=$2" "$3" "$4" "$5; if (!(k in seen)) {seen[k]=1; print}}' "$LOGS/tap.log" | cut -c1-420 | indent
fi
exit "$FAILS"
