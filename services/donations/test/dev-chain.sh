#!/usr/bin/env bash
# The service's local-chain test (test/dev.ts) on a throwaway chain of its own: `blockula dev`
# with its own home directory, listening only on 127.0.0.1:PORT. Base is a stand-in inside the
# test. Nothing here touches ~/.blockula, another node, a shared chain or a real Base endpoint,
# and the node is stopped at the end (only the process this script started).
#
#   npm run test:dev -w @blockula/donations
#   BIN=/path/to/blockula PORT=17171 BLOCKULA_HOME=/some/empty/dir npm run test:dev -w @blockula/donations
#   KEEP=1 …    keep the chain's directory afterwards
set -euo pipefail
cd "$(dirname "$0")/../../.."

BIN=${BIN:-node/target/release/blockula}
PORT=${PORT:-17171}
case "$PORT" in 7070 | 30300 | 3000) echo "PORT $PORT is another service's: pick another" >&2; exit 2 ;; esac
[[ -x "$BIN" ]] || { echo "no node binary at $BIN: set BIN (a release binary works)" >&2; exit 2; }
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN > /dev/null 2>&1; then echo "port $PORT is in use: set PORT" >&2; exit 2; fi
MADE=""
if [[ -z "${BLOCKULA_HOME:-}" ]]; then
  BLOCKULA_HOME=$(mktemp -d "${TMPDIR:-/tmp}/blockula-donations.XXXXXX")
  MADE=1
fi
case "$BLOCKULA_HOME" in "$HOME/.blockula" | "$HOME/.blockula/"*) echo "BLOCKULA_HOME must not be ~/.blockula" >&2; exit 2 ;; esac
export BLOCKULA_HOME
mkdir -p "$BLOCKULA_HOME"
LOG="$BLOCKULA_HOME/donations-dev-node.log"
PID=""

cleanup() {
  local code=$?
  [[ -n "$PID" ]] && kill "$PID" 2>/dev/null || true
  wait 2>/dev/null || true
  if [[ -n "$MADE" && -z "${KEEP:-}" ]]; then rm -rf "$BLOCKULA_HOME"; fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
fail() { echo "❌ FAIL: $*" >&2; tail -20 "$LOG" >&2 || true; exit 1; }

RPC="http://127.0.0.1:$PORT"
"$BIN" dev --reset --port "$PORT" > "$LOG" 2>&1 &
PID=$!
height() { curl -fsS -m 5 "$RPC/api/status" 2>/dev/null | python3 -I -c "import json,sys; print(json.load(sys.stdin)['height'])" 2>/dev/null || echo 0; }
for _ in $(seq 1 120); do [[ "$(height)" -ge 2 ]] && break; sleep 0.5; done
[[ "$(height)" -ge 2 ]] || fail "the chain never reached height 2"
echo "✓ a dev chain at $RPC (pid $PID, home $BLOCKULA_HOME)"

BLOCKULA_RPC="$RPC" node --import tsx services/donations/test/dev.ts || fail "the local-chain test failed (its output is above)"
