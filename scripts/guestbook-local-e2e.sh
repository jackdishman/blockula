#!/usr/bin/env bash
# The guestbook program (node/vm/guests/guestbook) end to end on a LOCAL dev chain, driven with
# `blockula program …` as a person would: upload, an immutable create with its initializer,
# imports, signing (and what it refuses), the seal, the views and the beneficiary's balance.
#
# Local only. It starts its own `blockula dev --programs` on 127.0.0.1:$PORT in its own
# BLOCKULA_HOME, makes three throwaway keys in a temporary directory, and when it ends it stops
# the node it started (that PID, nothing else) and deletes that home and the keys. It refuses to
# run against ports 7070, 30300 or 3000, a home that already exists, or a port something else
# holds, and it never reads or writes ~/.blockula or talks to any other network.
#
#   scripts/guestbook-local-e2e.sh
#   BIN=… PORT=… BLOCKULA_HOME=… scripts/guestbook-local-e2e.sh
#   KEEP=1 scripts/guestbook-local-e2e.sh      # keep the home, the keys and every command's output
#
# Prints PASS or FAIL for each step and exits 0 only if every step passed.
set -uo pipefail
cd "$(dirname "$0")/.."

BIN=${BIN:-$HOME/repos/gb-tools/blockula-aarch64-apple-darwin/blockula}
PORT=${PORT:-7171}
DEVHOME=${BLOCKULA_HOME:-$HOME/repos/gb-tools/devhome}
GUESTS=node/vm/tests/programs
RPC="http://127.0.0.1:$PORT"

die() { echo "guestbook-local-e2e: $*" >&2; exit 2; }
case "$PORT" in 7070 | 30300 | 3000) die "port $PORT is not this script's to use" ;; esac
[[ -x "$BIN" ]] || die "no blockula binary at $BIN (set BIN)"
[[ -f "$GUESTS/guestbook.wasm" && -f "$GUESTS/guestbook.iface.json" ]] || die "no built guestbook in $GUESTS (run node/vm/guests/build.sh)"
[[ ! -e "$DEVHOME" ]] || die "$DEVHOME exists already: this script makes its own and deletes it afterwards"
case "$DEVHOME" in "$HOME/.blockula" | "$HOME/.blockula"/* | "$HOME" | / | "") die "refusing to use $DEVHOME as a home" ;; esac
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN > /dev/null 2>&1; then die "something already listens on port $PORT"; fi

export BLOCKULA_HOME="$DEVHOME"
# Nothing from the caller's environment may point the CLI at another network.
unset BLOCKULA_RPC BLOCKULA_NETWORK BLOCKULA_CHAIN_ID BLOCKULA_GENESIS_HASH
TMP=$(mktemp -d "${TMPDIR:-/tmp}/guestbook-e2e.XXXXXX")
OUT="$TMP/out"
mkdir -p "$DEVHOME" "$OUT"
DEV_PID=""
N=0
FAILED=0
LAST=/dev/null

cleanup() {
  if [[ -n "$DEV_PID" ]] && kill -0 "$DEV_PID" 2> /dev/null; then
    kill "$DEV_PID" 2> /dev/null
    wait "$DEV_PID" 2> /dev/null
    echo "stopped the dev node (pid $DEV_PID)"
  fi
  if [[ -n "${KEEP:-}" ]]; then
    echo "kept $DEVHOME and $TMP"
  else
    rm -rf "$DEVHOME" "$TMP"
    echo "deleted $DEVHOME and the throwaway keys"
  fi
}
trap cleanup EXIT

pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILED=$((FAILED + 1)); }
# A step nothing after it can do without.
need() { if [[ "$FAILED" != 0 ]]; then echo "stopping: the steps after this need it"; [[ -f "$TMP/dev.log" ]] && tail -5 "$TMP/dev.log"; exit 1; fi; }
py() { python3 -I -c "$@"; }

# run <name> <command…>: runs it with stdin closed, keeps its output in $LAST; its exit status.
run() {
  local name=$1; shift
  N=$((N + 1)); LAST=$(printf '%s/%02d-%s.txt' "$OUT" "$N" "$name")
  echo "\$ $*" > "$LAST"
  "$@" >> "$LAST" 2>&1 < /dev/null
}
show_last() { sed 's/^/      | /' "$LAST"; }
# ok <label> <name> <command…>: the command must succeed.
ok() {
  local label=$1 name=$2; shift 2
  if run "$name" "$@"; then pass "$label"; else fail "$label"; show_last; fi
}
# refused <label> <phrase> <name> <command…>: the command must fail, saying <phrase>, and the
# book's count must be what it was.
refused() {
  local label=$1 phrase=$2 name=$3; shift 3
  local before; before=$(view count)
  if run "$name" "$@"; then fail "$label (it went through)"; show_last; return; fi
  if ! grep -q -- "$phrase" "$LAST"; then fail "$label (it failed, but without “$phrase”)"; show_last; return; fi
  local after; after=$(view count)
  if [[ -z "$before" || "$before" != "$after" ]]; then fail "$label (the count went from $before to $after)"; return; fi
  pass "$label"
}
# check <label> <got> <want>
check() { if [[ "$2" == "$3" ]]; then pass "$1"; else fail "$1: got $2, want $3"; fi; }

api() { curl -fsS -m 5 "$RPC/api$1"; }
P=("$BIN" program)
# A view's return data, as hex.
view() { # method [input hex]
  local out
  if [[ -n "${2:-}" ]]; then out=$("${P[@]}" view "$BOOK" "$1" --input "$2" --rpc "$RPC" 2>&1 < /dev/null); else out=$("${P[@]}" view "$BOOK" "$1" --rpc "$RPC" 2>&1 < /dev/null); fi || { echo "view-failed: $out" | tr '\n' ' '; return 1; }
  # A view that aborts may still exit 0: only a "return data" line is an answer.
  echo "$out" | grep -q 'return data [0-9a-f]*$' || { echo "view-failed: $out" | tr '\n' ' '; return 1; }
  echo "$out" | sed -n 's/^.*return data \([0-9a-f]*\)$/\1/p' | head -1
}
# An account's balance in drops.
drops() { api "/account/$1" | py 'import json,sys; print(int(json.load(sys.stdin)["balance"]))'; }

# --- encodings (Borsh, as the interface's types say) ---
le64() { py 'import sys; print(int(sys.argv[1]).to_bytes(8, "little").hex())' "$1"; }
# A text: a u32 LE byte count, then the bytes (given as hex).
text() { py 'import sys; b = bytes.fromhex(sys.argv[1]); print(len(b).to_bytes(4, "little").hex() + b.hex())' "${1:-}"; }
hex_of() { py 'import sys; print(sys.argv[1].encode().hex())' "$1"; }
# The 32 bytes of a boo1… address (bech32 data, 5 bits a character, less the 6-character checksum).
addr_hex() {
  py '
import sys
A = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
data = [A.index(c) for c in sys.argv[1].rsplit("1", 1)[1][:-6]]
acc = bits = 0; out = bytearray()
for v in data:
    acc = (acc << 5) | v; bits += 5
    if bits >= 8:
        bits -= 8; out.append((acc >> bits) & 0xff)
assert len(out) == 32, len(out)
print(out.hex())' "$1"
}
# Fields of a view record (after the bytes count): signer, height, amount, imported, origin_tx, memo.
record() { # hex of at()'s return data, field
  py '
import sys
b = bytes.fromhex(sys.argv[1]); n = int.from_bytes(b[:4], "little"); r = b[4:]
assert n == len(r), (n, len(r))
signer, height, amount, imported = r[:32].hex(), int.from_bytes(r[32:40], "little"), int.from_bytes(r[40:48], "little"), r[48]
at = 50; origin = "none"
if r[49] == 1: origin = r[50:82].hex(); at = 82
m = int.from_bytes(r[at:at + 4], "little"); memo = r[at + 4:]
assert len(memo) == m, (len(memo), m)
print({"signer": signer, "height": height, "amount": amount, "imported": imported, "origin_tx": origin, "memo": memo.hex(), "memo_len": m}[sys.argv[2]])' "$1" "$2"
}
# The indexes of a page, newest first, as "4,3,2".
page_indexes() {
  py '
import sys
b = bytes.fromhex(sys.argv[1]); assert int.from_bytes(b[:4], "little") == len(b) - 4
n = int.from_bytes(b[4:8], "little"); at = 8; out = []
for _ in range(n):
    out.append(int.from_bytes(b[at:at + 8], "little")); at += 8 + 48 + 1
    tag = b[at]; at += 1 + (32 if tag else 0)
    at += 4 + int.from_bytes(b[at:at + 4], "little")
assert at == len(b), (at, len(b))
print(",".join(map(str, out)) or "empty")' "$1"
}

# ------------------------------------------------------------------------------- the dev chain
"$BIN" --version > "$TMP/version.txt" 2>&1
echo "binary: $(cat "$TMP/version.txt") ($BIN)"
"$BIN" dev --programs --port "$PORT" > "$TMP/dev.log" 2>&1 &
DEV_PID=$!
for _ in $(seq 1 90); do
  if api /status 2> /dev/null | grep -q '"height":[1-9]'; then break; fi
  kill -0 "$DEV_PID" 2> /dev/null || break
  sleep 1
done
if api /status 2> /dev/null | grep -q '"height":[1-9]' && [[ "$(api /params | py 'import json,sys; print(json.load(sys.stdin)["programs"]["status"])')" == on ]]; then
  pass "a local dev chain with programs on at $RPC (pid $DEV_PID, home $DEVHOME)"
else
  fail "blockula dev --programs --port $PORT didn't start"
fi
need
# The node is ours and bound nothing it shouldn't.
LISTENING=$(lsof -nP -a -p "$DEV_PID" -iTCP -sTCP:LISTEN 2> /dev/null | awk 'NR > 1 {print $9}' | sort -u | tr '\n' ' ')
if echo "$LISTENING" | grep -Eq ':(7070|30300|3000)( |$)' || ! echo "$LISTENING" | grep -q ":$PORT"; then fail "the dev node listens on: $LISTENING"; else pass "the dev node listens only on loopback ports: $LISTENING"; fi
need
CHAIN=$(api /status | py 'import json,sys; print(json.load(sys.stdin)["chain_id"])')
case "$CHAIN" in blockula-1 | blockula-demo* | blockula-testnet*) fail "the node at $RPC is on $CHAIN, not a dev chain"; need ;; esac
echo "chain: $CHAIN"

# ------------------------------------------------------------------------------- three wallets
# A deploys (and so imports), B is the beneficiary, C signs. Each key is a seed in a temp file.
for w in A B C; do
  "$BIN" keygen > "$TMP/$w.json" 2> /dev/null
  (umask 077; py 'import json,sys; print(json.load(open(sys.argv[1]))["seed"])' "$TMP/$w.json" > "$TMP/$w.key")
  eval "ADDR_$w=\$(py 'import json,sys; print(json.load(open(sys.argv[1]))[\"address\"])' \"$TMP/$w.json\")"
  rm -f "$TMP/$w.json"
done
A_HEX=$(addr_hex "$ADDR_A"); B_HEX=$(addr_hex "$ADDR_B"); C_HEX=$(addr_hex "$ADDR_C")
for w in A B C; do
  eval "a=\$ADDR_$w"
  if run "faucet-$w" "$BIN" wallet faucet --to "$a" --rpc "$RPC"; then :; else fail "faucet for wallet $w"; show_last; fi
done
sleep 2
if [[ "$(drops "$ADDR_A")" == 100000000000 && "$(drops "$ADDR_B")" == 100000000000 && "$(drops "$ADDR_C")" == 100000000000 ]]; then
  pass "three throwaway wallets with 100 FANG each (A deploys, B is the beneficiary, C signs)"
else
  fail "the wallets weren't funded"
fi
need
B_START=$(drops "$ADDR_B")

# ------------------------------------------------------------------------------- upload, create
ok "upload the code and its interface" upload "${P[@]}" upload "$GUESTS/guestbook.wasm" --interface "$GUESTS/guestbook.iface.json" --yes --key "$TMP/A.key" --rpc "$RPC"
need
HASH_W=$(awk '/^code / {print $2; exit}' "$LAST"); HASH_I=$(awk '/^interface / {print $2; exit}' "$LAST")
SHA=$(shasum -a 256 "$GUESTS/guestbook.wasm" | cut -d' ' -f1)
echo "      code $HASH_W (sha256 $SHA), interface $HASH_I"
# Immutable: no --authority. No --accepts-transfers either. init(beneficiary = B), run by A.
ok "create it immutable with init(beneficiary = B)" create "${P[@]}" create "$HASH_W" "$HASH_I" --init init --input "$B_HEX" --storage-limit 0.2 --yes --key "$TMP/A.key" --rpc "$RPC"
need
BOOK=$(awk '/^program / {print $2; exit}' "$LAST")
[[ "$BOOK" == boo1* ]] || { fail "no program address from create"; show_last; need; }
echo "      program $BOOK"
run show "${P[@]}" show "$BOOK" --rpc "$RPC"
if grep -qi "immutable" "$LAST" && [[ "$(api "/program/$BOOK" | py 'import json,sys; d=json.load(sys.stdin); print(d.get("authority"), d.get("accepts_transfers"))')" == "None False" ]]; then
  pass "the program is immutable (no authority) and takes no plain transfers"
else
  fail "the program's record isn't immutable without transfers"; show_last
fi
check "beneficiary() is B" "$(view beneficiary)" "$B_HEX"
check "importer() is A, the deployer" "$(view importer)" "$A_HEX"
check "count() starts at 0" "$(view count)" "$(le64 0)"
check "sealed() starts false" "$(view sealed)" "00"

# ------------------------------------------------------------------------------- imports
OLD1=$(py 'print("11" * 32)'); OLD2=$(py 'print("22" * 32)')
TX1=$(py 'print("a1" * 32)'); TX2=$(py 'print("b2" * 32)')
MEMO1=$(hex_of "hello from the old book"); MEMO2=$(hex_of "second, with a ghost 👻")
IMPORT1="$OLD1$(le64 1234)$(le64 500000000)$(text "$MEMO1")$TX1"
IMPORT2="$OLD2$(le64 5678)$(le64 2000000000)$(text "$MEMO2")$TX2"
ok "import entry 0 from the deployer" import-0 "${P[@]}" call "$BOOK" import --input "$IMPORT1" --storage-limit 0.05 --key "$TMP/A.key" --rpc "$RPC"
ok "import entry 1 from the deployer" import-1 "${P[@]}" call "$BOOK" import --input "$IMPORT2" --storage-limit 0.05 --key "$TMP/A.key" --rpc "$RPC"
check "count() is 2 after the imports" "$(view count)" "$(le64 2)"
refused "an import by someone else (C) fails: abort 16" "aborted with code 16 " import-by-c "${P[@]}" call "$BOOK" import --input "$IMPORT1" --storage-limit 0.05 --key "$TMP/C.key" --rpc "$RPC"

# ------------------------------------------------------------------------------- signing
MEMO200=$(py 'print(("guestbook " * 20).encode().hex())')
MEMO201=$(py 'print(("guestbook " * 20 + "!").encode().hex())')
ok "sign with an empty memo and 0.1 FANG" sign-empty "${P[@]}" call "$BOOK" sign --input "$(text "")" --value 0.1 --storage-limit 0.05 --yes --key "$TMP/C.key" --rpc "$RPC"
check "B was paid the 0.1 FANG" "$(($(drops "$ADDR_B") - B_START))" 100000000
ok "sign with a 200-byte memo and 0.25 FANG" sign-200 "${P[@]}" call "$BOOK" sign --input "$(text "$MEMO200")" --value 0.25 --storage-limit 0.05 --yes --key "$TMP/C.key" --rpc "$RPC"
check "B was paid all of the 0.25 FANG" "$(($(drops "$ADDR_B") - B_START))" 350000000
refused "a 201-byte memo fails: abort 14" "aborted with code 14 " sign-201 "${P[@]}" call "$BOOK" sign --input "$(text "$MEMO201")" --value 0.1 --storage-limit 0.05 --yes --key "$TMP/C.key" --rpc "$RPC"
refused "a sign with 0.05 FANG fails: abort 13" "aborted with code 13 " sign-cheap "${P[@]}" call "$BOOK" sign --input "$(text "$(hex_of cheap)")" --value 0.05 --storage-limit 0.05 --yes --key "$TMP/C.key" --rpc "$RPC"
refused "a memo that isn't UTF-8 fails: abort 15" "aborted with code 15 " sign-bad-utf8 "${P[@]}" call "$BOOK" sign --input "$(text "fffe")" --value 0.1 --storage-limit 0.05 --yes --key "$TMP/C.key" --rpc "$RPC"
check "B's balance didn't move for the refused signs" "$(($(drops "$ADDR_B") - B_START))" 350000000

# ------------------------------------------------------------------------------- the seal
refused "a seal by someone else (C) fails: abort 16" "aborted with code 16 " seal-by-c "${P[@]}" call "$BOOK" seal --key "$TMP/C.key" --rpc "$RPC"
check "sealed() is still false" "$(view sealed)" "00"
ok "seal, from the deployer" seal "${P[@]}" call "$BOOK" seal --key "$TMP/A.key" --rpc "$RPC"
check "sealed() is true" "$(view sealed)" "01"
refused "an import after the seal fails: abort 17" "aborted with code 17 " import-after-seal "${P[@]}" call "$BOOK" import --input "$IMPORT1" --storage-limit 0.05 --key "$TMP/A.key" --rpc "$RPC"
ok "signing still works after the seal (0.1 FANG)" sign-after-seal "${P[@]}" call "$BOOK" sign --input "$(text "$(hex_of "after the seal")")" --value 0.1 --storage-limit 0.05 --yes --key "$TMP/C.key" --rpc "$RPC"

# ------------------------------------------------------------------------------- the views
check "count() is 5" "$(view count)" "$(le64 5)"
E0=$(view at "$(le64 0)"); E1=$(view at "$(le64 1)"); E2=$(view at "$(le64 2)"); E3=$(view at "$(le64 3)")
check "at(0) is the first import: signer, height, amount, imported, origin_tx, memo" \
  "$(record "$E0" signer) $(record "$E0" height) $(record "$E0" amount) $(record "$E0" imported) $(record "$E0" origin_tx) $(record "$E0" memo)" \
  "$OLD1 1234 500000000 1 $TX1 $MEMO1"
check "at(1) is the second import" "$(record "$E1" signer) $(record "$E1" height) $(record "$E1" amount) $(record "$E1" imported) $(record "$E1" origin_tx) $(record "$E1" memo)" "$OLD2 5678 2000000000 1 $TX2 $MEMO2"
check "at(2) is C's native entry: 0.1 FANG, not imported, no origin_tx, an empty memo" "$(record "$E2" signer) $(record "$E2" amount) $(record "$E2" imported) $(record "$E2" origin_tx) $(record "$E2" memo_len)" "$C_HEX 100000000 0 none 0"
check "at(3) holds the 200-byte memo and 0.25 FANG" "$(record "$E3" signer) $(record "$E3" amount) $(record "$E3" imported) $(record "$E3" memo)" "$C_HEX 250000000 0 $MEMO200"
H2=$(record "$E2" height); H3=$(record "$E3" height); NOW=$(api /status | py 'import json,sys; print(json.load(sys.stdin)["height"])')
if [[ "$H2" -gt 0 && "$H3" -gt "$H2" && "$H3" -le "$NOW" ]]; then pass "native entries carry the block that ran them ($H2, then $H3; the chain is at $NOW)"; else fail "native heights $H2, $H3 at chain height $NOW"; fi
MAX=ffffffffffffffff
check "page(max, 25) is all five, newest first" "$(page_indexes "$(view page "$MAX$(le64 25)")")" "4,3,2,1,0"
check "page(5, 2) is the newest two" "$(page_indexes "$(view page "$(le64 5)$(le64 2)")")" "4,3"
check "page(3, 2) carries on below 3" "$(page_indexes "$(view page "$(le64 3)$(le64 2)")")" "2,1"
check "page(1, 25) is entry 0 alone" "$(page_indexes "$(view page "$(le64 1)$(le64 25)")")" "0"
check "page(0, 25) is empty" "$(page_indexes "$(view page "$(le64 0)$(le64 25)")")" "empty"
check "page(max, 0) is empty" "$(page_indexes "$(view page "$MAX$(le64 0)")")" "empty"
check "page(max, 1000) is capped (all five here)" "$(page_indexes "$(view page "$MAX$(le64 1000)")")" "4,3,2,1,0"
if view at "$(le64 5)" > "$OUT/at-5.txt" 2>&1; then
  fail "at(5) returned something: $(cat "$OUT/at-5.txt")"
elif grep -Eq "(code|abort(ed)?[^0-9]*) ?18([^0-9]|$)" "$OUT/at-5.txt"; then
  pass "at(5) is refused: abort 18, no such entry"
else
  fail "at(5) failed without abort 18: $(cat "$OUT/at-5.txt")"
fi

# ------------------------------------------------------------------------------- the money
check "B's balance is up by exactly 0.1 + 0.25 + 0.1 FANG" "$(($(drops "$ADDR_B") - B_START))" 450000000
check "the program's own balance is 0" "$(drops "$BOOK")" 0

echo
if [[ "$FAILED" == 0 ]]; then echo "PASS: every step ($N commands) against $CHAIN at $RPC"; else echo "FAIL: $FAILED step(s)"; fi
if [[ -n "${KEEP:-}" ]]; then echo "outputs in $OUT"; fi
[[ "$FAILED" == 0 ]]
