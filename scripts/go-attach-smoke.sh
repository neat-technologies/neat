#!/usr/bin/env bash
# CI smoke for `neat attach go` (ADR-290): build a small net/http service, attach the
# pinned eBPF instrumenter through the real verb as root, and wait for a span batch to
# reach a stub OTLP receiver. Linux only; needs sudo.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
SVC="$WORK/ordersvc"
mkdir -p "$SVC"
cat > "$SVC/go.mod" <<'GOMOD'
module example.com/ordersvc

go 1.23
GOMOD
cat > "$SVC/main.go" <<'GOSRC'
package main

import (
	"fmt"
	"net/http"
)

func main() {
	http.HandleFunc("/orders", func(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, "ok") })
	_ = http.ListenAndServe("127.0.0.1:18080", nil)
}
GOSRC
(cd "$SVC" && CGO_ENABLED=0 GOTOOLCHAIN=local go build -o ordersvc .)
# The installer's default Go path writes .env.neat and nothing else (ADR-290).
HOME="$WORK/home" NEAT_HOME="$WORK/neat-home" node "$ROOT/packages/core/dist/cli.cjs" init "$SVC" --apply --project smoke > "$WORK/init.log" 2>&1 || { cat "$WORK/init.log"; exit 1; }
grep -q '^OTEL_SERVICE_NAME=ordersvc$' "$SVC/.env.neat" || { echo "installer did not name the service"; cat "$SVC/.env.neat"; exit 1; }
grep -q 'sudo .* attach go --exe' "$WORK/init.log" || { echo "installer did not print the attach command"; cat "$WORK/init.log"; exit 1; }
test "$(cat "$SVC/go.mod")" = "$(printf 'module example.com/ordersvc\n\ngo 1.23')" || { echo "installer changed go.mod"; exit 1; }
# The receiver below listens on 127.0.0.1; point the generated endpoint there.
sed -i 's#http://localhost:4318#http://127.0.0.1:4318#' "$SVC/.env.neat"

cat > "$WORK/sink.py" <<'PY'
import http.server, time
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('content-length', 0)); self.rfile.read(n)
        print(f"EXPORT {time.time():.3f} {self.path} {n}B", flush=True)
        self.send_response(200); self.end_headers()
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', 4318), H).serve_forever()
PY
python3 "$WORK/sink.py" > "$WORK/sink.log" 2>&1 &
SINK=$!
"$SVC/ordersvc" &
APP=$!
sleep 1

START=$(date +%s.%N)
sudo NEAT_HOME="$WORK/neat-home" "$(command -v node)" "$ROOT/packages/core/dist/cli.cjs" attach go --exe "$SVC/ordersvc" --service "$SVC" > "$WORK/attach.log" 2>&1 &
ATTACH=$!

ok=0
for _ in $(seq 1 240); do
  curl -fsS http://127.0.0.1:18080/orders > /dev/null || true
  if grep -q '^EXPORT .*/projects/smoke/v1/traces' "$WORK/sink.log"; then ok=1; break; fi
  sleep 0.5
done
END=$(date +%s.%N)

sudo pkill -f otel-go-instrumentation || true
kill "$APP" "$SINK" 2>/dev/null || true
wait "$ATTACH" 2>/dev/null || true

echo "--- attach (tail)"; tail -5 "$WORK/attach.log" | cut -c1-240
echo "--- sink"; cat "$WORK/sink.log"
if [ "$ok" != 1 ]; then echo "no span batch reached the receiver"; exit 1; fi
echo "first span batch after $(python3 -c "print(round($END - $START, 2))") s (includes the one-time fetch)"
