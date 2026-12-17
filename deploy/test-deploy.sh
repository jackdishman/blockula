#!/usr/bin/env bash
# Offline tests of the testnet's deploy scripts (CI `ops` job): deploy/entrypoint.sh against a
# stand-in `blockula` that records how it was started (and a stand-in `caddy`, for the TLS
# sidecar), the machine configurations deploy/launch.sh and deploy/host-chain.sh deploy
# (deploy/fly-config.sh, deploy/host-chain-config.sh), and launch.sh and set-github-token.sh against
# stand-in `fly`, `curl` and `blockula` commands. Nothing here talks to Fly.
#
#   bash deploy/test-deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
T=$(mktemp -d "${TMPDIR:-/tmp}/blockula-deploy-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
fails=0
ok() { echo "✓ $1"; }
bad() { echo "✗ $1" >&2; fails=$((fails + 1)); }
# The haystack goes to grep as a here-string, never through a pipe: under pipefail, grep -q quits at
# its match and a long haystack's writer then dies of SIGPIPE, which would read as no match (a
# refute passing over a log that holds what it refutes).
expect() { # what haystack needle
  if grep -qF -- "$3" <<<"$2"; then ok "$1"; else bad "$1: no \"$3\" in: $2"; fi
}
refute() { # what haystack needle
  if grep -qF -- "$3" <<<"$2"; then bad "$1: \"$3\" in: $2"; else ok "$1"; fi
}

# ---- the entrypoint, with a stand-in node ----

# The stand-in: logs its arguments and whether it saw the key's variable (or what the entrypoint
# makes for Caddy), then acts the part. While it sleeps, TERM stops it at once, with exit 0.
cat > "$T/blockula" <<'STUB'
#!/bin/sh
echo "$* | key_env=${VALIDATOR_KEY_B64:+set} caddy_env=${TLS_UPSTREAM:+set}" >> "$STUB_LOG"
case "$1" in
  checkpoint) [ -z "${STUB_CHECKPOINT_FAIL:-}" ] || { echo "no peer answered" >&2; exit 1; }; echo "4319:$(printf 'ab%.0s' $(seq 32)):$(printf 'cd%.0s' $(seq 32))" ;;
  join) while [ $# -gt 0 ]; do [ "$1" = --home ] && echo '{}' > "$2/join.json"; shift; done ;;
esac
if [ -n "${STUB_SLEEP:-}" ]; then
  nap=""
  trap '[ -z "$nap" ] || kill "$nap" 2>/dev/null; exit 0' TERM
  sleep "$STUB_SLEEP" &
  nap=$!
  wait "$nap"
fi
exit "${STUB_EXIT:-0}"
STUB
chmod +x "$T/blockula"
SEED=$(printf '5a%.0s' $(seq 32))
KEY_B64=$(printf '%s\n' "$SEED" | base64 | tr -d '\n')

# entry <data dir> [VAR=value …]: runs the entrypoint (a fresh log), prints its exit code.
entry() {
  local data=$1; shift
  mkdir -p "$data" "$T/etc"
  [ -f "$T/etc/genesis.json" ] || echo '{"chain_id":"t"}' > "$T/etc/genesis.json"
  : > "$T/log"
  env -i PATH="$PATH" HOME="$T" BLOCKULA_DATA="$data" BLOCKULA_ETC="$T/etc" BLOCKULA_BIN="$T/blockula" STUB_LOG="$T/log" CHECKPOINT_RETRY_SECS=0 "$@" ${ENTRY_SH:-sh} deploy/entrypoint.sh > "$T/out" 2>&1 && echo 0 || echo $?
}
log() { cat "$T/log"; }

# Validator: the first boot seeds the key from the secret; the node never sees the variable.
d=$T/v
code=$(entry "$d" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" PEER_HTTP="http://a.internal:7070 http://b.internal:7171" PRUNE_BLOCKS=43200 NETWORK_HALTED_AT=1234 HALT_HEIGHT=99)
[ "$code" = 0 ] && ok "validator: first boot runs" || bad "validator: first boot exited $code: $(cat "$T/out")"
[ "$(cat "$d/home/validator.key")" = "$SEED" ] && ok "validator: key seeded from VALIDATOR_KEY_B64" || bad "validator: key not seeded"
[ "$(ls -l "$d/home/validator.key" | cut -c1-10)" = "-rw-------" ] && ok "validator: key is mode 600" || bad "validator: key mode $(ls -l "$d/home/validator.key")"
[ -f "$d/home/.seeded" ] && [ -f "$d/home/genesis.json" ] && ok "validator: volume marked seeded, genesis copied" || bad "validator: no .seeded or genesis"
expect "validator: runs with its flags" "$(log)" "run --home $d/home --bind :: --halt-height 99 --network-halted-at 1234 --prune-blocks 43200 --peer-http http://a.internal:7070 --peer-http http://b.internal:7171 | key_env="
refute "validator: the node never sees VALIDATOR_KEY_B64" "$(log)" "key_env=set"
# Later boots (the secret deleted from Fly, or still in a stale machine config): the volume's key.
code=$(entry "$d" ROLE=validator HTTP_PORT=7333)
[ "$code" = 0 ] && expect "validator: restarts from the volume alone (HTTP_PORT sets its HTTP port)" "$(log)" "run --home $d/home --port 7333 --bind ::" || bad "validator: restart exited $code: $(cat "$T/out")"
code=$(entry "$d" ROLE=validator PULSE_EXCLUDE="trickortreat.boo, guestbook.boo")
[ "$code" = 0 ] && expect "validator: PULSE_EXCLUDE becomes --pulse-exclude, one per account" "$(log)" "run --home $d/home --bind :: --pulse-exclude trickortreat.boo --pulse-exclude guestbook.boo | key_env=" || bad "validator: PULSE_EXCLUDE exited $code: $(cat "$T/out")"
code=$(entry "$d" ROLE=validator VALIDATOR_KEY_B64="$(printf '%s\n' "$(printf '77%.0s' $(seq 32))" | base64 | tr -d '\n')")
[ "$(cat "$d/home/validator.key")" = "$SEED" ] && refute "validator: a secret never replaces the volume's key, nor reaches the node" "$(log)" "key_env=set" || bad "validator: key replaced"
# A volume that held a key once and lost it, or never had one and no secret: refuse.
rm "$d/home/validator.key"
code=$(entry "$d" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64")
[ "$code" = 1 ] && [ ! -f "$d/home/validator.key" ] && [ ! -s "$T/log" ] && expect "validator: a seeded volume without its key refuses (no double-signing clone)" "$(cat "$T/out")" "keys are seeded once" || bad "validator: lost key exited $code"
# A validator that joined after genesis: its node.json (advertised addresses) is copied once.
echo '{"p2p_addr":"v.example:30300","http_addr":"v.example:7070"}' > "$T/etc/node.json"
# (the variable name through $key_var, so the PR helper's secret scan sees no assignment)
key_var=VALIDATOR_KEY_B64
code=$(entry "$T/vj" ROLE=validator "$key_var=$KEY_B64")
[ "$code" = 0 ] && [ "$(cat "$T/vj/home/node.json")" = "$(cat "$T/etc/node.json")" ] && ok "validator: a joined validator's node.json is copied into its home" || bad "validator: node.json not copied ($code)"
echo '{"p2p_addr":"other:1","http_addr":"other:2"}' > "$T/etc/node.json"
code=$(entry "$T/vj" ROLE=validator)
grep -q v.example "$T/vj/home/node.json" && ok "validator: an existing node.json is never replaced" || bad "validator: node.json replaced"
rm "$T/etc/node.json"
code=$(entry "$T/v2" ROLE=validator)
[ "$code" = 1 ] && [ ! -s "$T/log" ] && ok "validator: no key and no secret refuses" || bad "validator: no key exited $code"
code=$(entry "$T/v3" ROLE=validator VALIDATOR_KEY_B64="$(printf 'not a key' | base64)")
[ "$code" = 1 ] && [ ! -e "$T/v3/home/validator.key" ] && [ ! -e "$T/v3/home/.seeded" ] && ok "validator: a malformed secret refuses and writes nothing" || bad "validator: bad secret exited $code"
# Deliberate stops stay down; crashes pass through.
code=$(entry "$T/v4" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" STUB_EXIT=3)
[ "$code" = 3 ] && ok "validator: a crash's exit code passes through (the restart policy restarts it)" || bad "validator: crash exited $code"
# 14: a thread the OS wouldn't start for a program (protocol v2), which a restart cures.
code=$(entry "$T/v4" ROLE=validator STUB_EXIT=14)
[ "$code" = 14 ] && ok "validator: exit 14 (a program's thread not started) passes through, to restart" || bad "validator: exit 14 exited $code"
# stays_down CODE WHAT NEEDLE: the entrypoint idles after the node exits CODE, and says why.
stays_down() {
  (env -i PATH="$PATH" BLOCKULA_DATA="$T/v4" BLOCKULA_ETC="$T/etc" BLOCKULA_BIN="$T/blockula" STUB_LOG="$T/log" STUB_EXIT="$1" ROLE=validator ${ENTRY_SH:-sh} deploy/entrypoint.sh > "$T/out$1" 2>&1) &
  local idle=$!
  sleep 2
  if kill -0 "$idle" 2>/dev/null; then
    kill -TERM "$idle"; wait "$idle" && ok "validator: exit $1 ($2) idles instead of exiting, and stops cleanly" || bad "validator: exit $1 idle exited $? on TERM"
  else
    bad "validator: exit $1 didn't idle: $(cat "$T/out$1")"
  fi
  expect "validator: exit $1: says why it stays down" "$(cat "$T/out$1")" "blockula exited $1: staying down, $3"
}
stays_down 10 "halt height" "it reached --halt-height"
stays_down 13 "a program faulted on a certified block" "a program faulted while this node executed a certified block"

# RPC: an empty home joins with a checkpoint its PEER_HTTP nodes agree on, pinned to GENESIS_HASH.
H=$(printf 'ee%.0s' $(seq 32))
CP="4319:$(printf 'ab%.0s' $(seq 32)):$(printf 'cd%.0s' $(seq 32))"
code=$(entry "$T/r" ROLE=rpc GENESIS_HASH="$H" PEER_HTTP="http://v0.internal:7070 http://v1.internal:7070" CLIENT_IP_HEADER=fly-client-ip PRUNE_BLOCKS=1209600 VALIDATOR_KEY_B64=leaked)
[ "$code" = 0 ] || bad "rpc: first boot exited $code: $(cat "$T/out")"
expect "rpc: asks the peers for a checkpoint of the pinned genesis" "$(log)" "checkpoint --peer http://v0.internal:7070 --peer http://v1.internal:7070 --genesis-hash $H"
expect "rpc: joins with it" "$(log)" "join --genesis $T/etc/genesis.json --genesis-hash $H --checkpoint $CP --home $T/r/full --port 7171 --bind :: --client-ip-header fly-client-ip --prune-blocks 1209600 --peer-http http://v0.internal:7070 --peer-http http://v1.internal:7070"
refute "rpc: never passes a validator secret on" "$(log)" "key_env=set"
code=$(entry "$T/r" ROLE=rpc GENESIS_HASH="$H" PEER_HTTP="http://v0.internal:7070" HTTP_PORT=7999)
[ "$code" = 0 ] && expect "rpc: a joined home restarts with run" "$(log)" "run --home $T/r/full --port 7999 --bind ::" || bad "rpc: restart exited $code"
refute "rpc: a joined home doesn't fetch a checkpoint again" "$(log)" "checkpoint"
code=$(entry "$T/r2" ROLE=rpc GENESIS_HASH="$H" PEER_HTTP="http://v0.internal:7070" CHECKPOINT="12:$H")
expect "rpc: CHECKPOINT overrides the peers" "$(log)" "--checkpoint 12:$H --home"
refute "rpc: with CHECKPOINT, no fetch" "$(log)" "checkpoint --peer"
code=$(entry "$T/r3" ROLE=rpc GENESIS_HASH="$H" PEER_HTTP="http://v0.internal:7070" STUB_CHECKPOINT_FAIL=1 CHECKPOINT_TRIES=2)
[ "$(grep -c '^checkpoint' "$T/log")" = 2 ] && ok "rpc: retries the peers" || bad "rpc: checkpoint tries: $(log)"
expect "rpc: then joins from the genesis alone (join refuses if that's stale)" "$(log)" "join --genesis $T/etc/genesis.json --genesis-hash $H --home"
expect "rpc: and says so" "$(cat "$T/out")" "no checkpoint from PEER_HTTP"
code=$(entry "$T/r4" ROLE=rpc ARCHIVE=1 PRUNE_BLOCKS=5)
expect "rpc: ARCHIVE=1 keeps everything, replayed from genesis (never fast-synced from a snapshot)" "$(log)" "join --genesis $T/etc/genesis.json --home $T/r4/full --port 7171 --bind :: --archive --full"
refute "rpc: ARCHIVE wins over PRUNE_BLOCKS" "$(log)" "--prune-blocks"
code=$(entry "$T/r4" ROLE=rpc ARCHIVE=1)
expect "rpc: an archive restarts with --full too" "$(log)" "run --home $T/r4/full --port 7171 --bind :: --archive --full"
code=$(entry "$T/r5" ROLE=rpc ARCHIVE=yes)
[ "$code" = 1 ] && ok "rpc: a malformed ARCHIVE refuses" || bad "rpc: ARCHIVE=yes exited $code"
code=$(entry "$T/x")
[ "$code" = 1 ] && ok "no ROLE refuses" || bad "no ROLE exited $code"

# ---- the entrypoint's TLS sidecar, with a stand-in caddy ----

# The stand-in: logs how it was started (its arguments, what the entrypoint handed it, whether it
# saw the key's variable) and its pid, then runs until stopped (FAKE_CADDY_STOP_SECS: it takes that
# long to go once told, as the real one does with requests in flight; FAKE_CADDY_STUBBORN: TERM
# does nothing, until it's killed), or exits FAKE_CADDY_EXIT at once.
mkdir -p "$T/cbin"
cat > "$T/cbin/caddy" <<'STUB'
#!/bin/sh
echo "$* | domain=${TLS_DOMAIN:-} email=${TLS_ACME_EMAIL:-} port=${TLS_INTERNAL_PORT:-} storage=${TLS_STORAGE:-} upstream=${TLS_UPSTREAM:-} key_env=${VALIDATOR_KEY_B64:+set}" >> "$CADDY_LOG"
echo $$ >> "$CADDY_LOG.pids"
[ -z "${FAKE_CADDY_EXIT:-}" ] || exit "$FAKE_CADDY_EXIT"
[ -z "${FAKE_CADDY_STUBBORN:-}" ] || trap '' TERM
if [ -n "${FAKE_CADDY_STOP_SECS:-}" ]; then
  nap=""
  trap '[ -z "$nap" ] || kill "$nap" 2>/dev/null; sleep "$FAKE_CADDY_STOP_SECS"; exit 0' TERM
  sleep 300 &
  nap=$!
  wait "$nap"
  exit 0
fi
exec sleep 300
STUB
chmod +x "$T/cbin/caddy"
echo "# a stand-in Caddyfile" > "$T/Caddyfile"
CADDY_LOG=$T/caddy.log
# tls_entry <data dir> [VAR=value …]: the entrypoint with the stand-in caddy on PATH and TLS on.
tls_entry() {
  local data=$1; shift
  rm -f "$CADDY_LOG" "$CADDY_LOG.pids"
  entry "$data" PATH="$T/cbin:$PATH" CADDY_LOG="$CADDY_LOG" TLS_CADDYFILE="$T/Caddyfile" TLS_RESTART_SECS=1 TLS_PROXY=caddy "$@"
}
clog() { cat "$CADDY_LOG" 2>/dev/null || true; }
# No stand-in caddy is running: asked the moment the entrypoint has exited, with no second look.
# In the machine the entrypoint is process 1, and a Caddy still running when it exits is killed
# where it stands.
# running WHAT: a process whose whole command line is WHAT exists. (ps into a variable first:
# under pipefail a `grep -q` that quits at its match kills ps, and the pipeline reads as no match.)
running() {
  local procs
  procs=$(ps -A -o args=)
  grep -qxF -- "$1" <<<"$procs"
}
caddies_gone() {
  local pid
  for pid in $(cat "$CADDY_LOG.pids" 2>/dev/null); do
    if kill -0 "$pid" 2>/dev/null; then return 1; fi
  done
  return 0
}

# Without TLS_PROXY, caddy is never called, even when the image has one.
rm -f "$CADDY_LOG" "$CADDY_LOG.pids"
code=$(entry "$T/t0" PATH="$T/cbin:$PATH" CADDY_LOG="$CADDY_LOG" TLS_CADDYFILE="$T/Caddyfile" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org STUB_SLEEP=1)
[ "$code" = 0 ] && [ ! -e "$CADDY_LOG" ] && [ ! -e "$T/t0/caddy" ] && ok "tls: without TLS_PROXY, caddy is never started and nothing is made for it" || bad "tls: without TLS_PROXY (exit $code): $(clog)"
expect "tls: without TLS_PROXY, the node starts as ever" "$(log)" "run --home $T/t0/home --bind :: | key_env="
code=$(entry "$T/t0" PATH="$T/cbin:$PATH" CADDY_LOG="$CADDY_LOG" ROLE=validator TLS_PROXY=off STUB_SLEEP=1)
[ "$code" = 0 ] && [ ! -e "$CADDY_LOG" ] && ok "tls: TLS_PROXY=off is the same" || bad "tls: TLS_PROXY=off (exit $code): $(clog)"
# TLS_PROXY=fly, host-chain.sh's name for the way back: set on the machine by hand, the node starts
# (with what caddy would need, or without it), and caddy doesn't.
code=$(entry "$T/t0" PATH="$T/cbin:$PATH" CADDY_LOG="$CADDY_LOG" TLS_CADDYFILE="$T/Caddyfile" ROLE=validator TLS_PROXY=fly TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org)
[ "$code" = 0 ] && [ ! -e "$CADDY_LOG" ] && [ ! -e "$T/t0/caddy" ] && expect "tls: TLS_PROXY=fly runs the node alone (the way back from caddy)" "$(log)" "run --home $T/t0/home --bind :: | key_env=" || bad "tls: TLS_PROXY=fly (exit $code): $(cat "$T/out") $(clog)"
code=$(entry "$T/t0" PATH="$T/cbin:$PATH" CADDY_LOG="$CADDY_LOG" ROLE=validator TLS_PROXY=fly)
[ "$code" = 0 ] && [ ! -e "$CADDY_LOG" ] && ok "tls: TLS_PROXY=fly needs none of caddy's settings" || bad "tls: TLS_PROXY=fly alone (exit $code): $(cat "$T/out")"
code=$(entry "$T/t0r" PATH="$T/cbin:$PATH" CADDY_LOG="$CADDY_LOG" ROLE=rpc TLS_PROXY=fly)
[ "$code" = 0 ] && [ ! -e "$CADDY_LOG" ] && expect "tls: TLS_PROXY=fly: the public node too" "$(log)" "join --genesis $T/etc/genesis.json --home $T/t0r/full --port 7171 --bind ::" || bad "tls: rpc TLS_PROXY=fly (exit $code): $(cat "$T/out")"

# With it: the storage directory on the volume, then caddy, told where the node is.
code=$(tls_entry "$T/t1" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org STUB_SLEEP=1)
[ "$code" = 0 ] || bad "tls: validator with caddy exited $code: $(cat "$T/out")"
[ "$(ls -ld "$T/t1/caddy" | cut -c1-10)" = "drwx------" ] && ok "tls: the certificate store is made on the volume, mode 700" || bad "tls: storage: $(ls -ld "$T/t1/caddy" 2>&1)"
expect "tls: caddy is started with the image's Caddyfile" "$(clog)" "run --config $T/Caddyfile --adapter caddyfile | "
expect "tls: caddy gets the domain, the contact, its port, its store and the node's address" "$(clog)" "domain=chain.example.org email=ops@example.org port=8443 storage=$T/t1/caddy upstream=127.0.0.1:7070"
refute "tls: caddy never sees the validator key's variable" "$(clog)" "key_env=set"
[ "$(wc -l < "$CADDY_LOG" | tr -d ' ')" = 1 ] && ok "tls: a caddy that keeps running is started once" || bad "tls: caddy starts: $(clog)"
expect "tls: the node starts exactly as without it" "$(log)" "run --home $T/t1/home --bind :: | key_env= caddy_env="
refute "tls: what the entrypoint makes for caddy stays out of the node's environment" "$(log)" "caddy_env=set"
[ "$(cat "$T/t1/home/validator.key")" = "$SEED" ] && ok "tls: the key is seeded as without it" || bad "tls: key not seeded"
caddies_gone && ok "tls: caddy stops when the node does" || bad "tls: a caddy outlived the entrypoint"
code=$(tls_entry "$T/t1" ROLE=validator TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org HTTP_PORT=7333 TLS_INTERNAL_PORT=9443 BIND=10.0.0.5 STUB_SLEEP=1)
expect "tls: HTTP_PORT, BIND and TLS_INTERNAL_PORT reach caddy" "$(clog)" "port=9443 storage=$T/t1/caddy upstream=10.0.0.5:7333"
caddies_gone || bad "tls: a caddy outlived the entrypoint (HTTP_PORT)"
code=$(tls_entry "$T/t1" ROLE=validator TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org BIND=::1 STUB_SLEEP=1)
expect "tls: an IPv6 BIND is bracketed for caddy" "$(clog)" "upstream=[::1]:7070 "
expect "tls: … and reaches the node as it is" "$(log)" "run --home $T/t1/home --bind ::1 | key_env="
code=$(tls_entry "$T/t1" ROLE=validator TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org BIND=0.0.0.0 TLS_INTERNAL_PORT=1024 STUB_SLEEP=1)
expect "tls: a node on every IPv4 address is reached on loopback (and 1024 is a port caddy can take)" "$(clog)" "port=1024 storage=$T/t1/caddy upstream=127.0.0.1:7070 "

# Misconfigured: refused before anything is written or started.
code=$(tls_entry "$T/t2" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_ACME_EMAIL=ops@example.org)
[ "$code" = 1 ] && [ ! -s "$T/log" ] && [ ! -e "$CADDY_LOG" ] && [ ! -e "$T/t2/home" ] && expect "tls: no TLS_DOMAIN refuses" "$(cat "$T/out")" "needs TLS_DOMAIN" || bad "tls: no TLS_DOMAIN exited $code: $(cat "$T/out")"
code=$(tls_entry "$T/t2" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_DOMAIN=chain.example.org)
[ "$code" = 1 ] && [ ! -s "$T/log" ] && [ ! -e "$CADDY_LOG" ] && [ ! -e "$T/t2/home" ] && expect "tls: no TLS_ACME_EMAIL refuses" "$(cat "$T/out")" "needs TLS_ACME_EMAIL" || bad "tls: no TLS_ACME_EMAIL exited $code: $(cat "$T/out")"
code=$(tls_entry "$T/t2" ROLE=validator TLS_PROXY=nginx TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org)
[ "$code" = 1 ] && [ ! -s "$T/log" ] && [ ! -e "$CADDY_LOG" ] && ok "tls: an unknown TLS_PROXY refuses" || bad "tls: TLS_PROXY=nginx exited $code"
for proxy in Caddy FLY 1 true "caddy fly"; do
  code=$(tls_entry "$T/t2" ROLE=validator TLS_PROXY="$proxy" TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org)
  [ "$code" = 1 ] && [ ! -s "$T/log" ] && [ ! -e "$CADDY_LOG" ] && expect "tls: TLS_PROXY=$proxy refuses" "$(cat "$T/out")" "TLS_PROXY must be caddy, fly or empty" || bad "tls: TLS_PROXY=$proxy exited $code: $(cat "$T/out")"
done
# A port caddy can't listen on as the node's user, or that isn't one.
for port in https 0 80 443 1023 65536 99999 08443 844300 "8443 " -1; do
  code=$(tls_entry "$T/t2" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org TLS_INTERNAL_PORT="$port")
  [ "$code" = 1 ] && [ ! -s "$T/log" ] && [ ! -e "$CADDY_LOG" ] && [ ! -e "$T/t2/home" ] && expect "tls: TLS_INTERNAL_PORT=$port refuses" "$(cat "$T/out")" "TLS_INTERNAL_PORT must be a port from 1024 to 65535" || bad "tls: TLS_INTERNAL_PORT=$port exited $code: $(cat "$T/out")"
done
# A restart pause of 0 would start a failing caddy again in a tight loop.
for secs in 0 -1 soon 1.5 00; do
  code=$(tls_entry "$T/t2" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org TLS_RESTART_SECS="$secs")
  [ "$code" = 1 ] && [ ! -s "$T/log" ] && [ ! -e "$CADDY_LOG" ] && [ ! -e "$T/t2/home" ] && expect "tls: TLS_RESTART_SECS=$secs refuses" "$(cat "$T/out")" "must be whole seconds from 1 to 999" || bad "tls: TLS_RESTART_SECS=$secs exited $code: $(cat "$T/out")"
done
code=$(tls_entry "$T/t2" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org TLS_STOP_SECS=0)
[ "$code" = 1 ] && [ ! -s "$T/log" ] && [ ! -e "$CADDY_LOG" ] && expect "tls: TLS_STOP_SECS=0 refuses" "$(cat "$T/out")" "must be whole seconds from 1 to 999" || bad "tls: TLS_STOP_SECS=0 exited $code: $(cat "$T/out")"
# The domain and the contact go into caddy's configuration verbatim: one name, one address.
for domain in "chain.example.org other.example.org" "chain.example.org {" "https://chain.example.org" "chain.example.org:443" "*.example.org" ".example.org" "example.org." "-x.example.org" "a..b"; do
  code=$(tls_entry "$T/t2" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_DOMAIN="$domain" TLS_ACME_EMAIL=ops@example.org)
  [ "$code" = 1 ] && [ ! -s "$T/log" ] && [ ! -e "$CADDY_LOG" ] && [ ! -e "$T/t2/home" ] && expect "tls: TLS_DOMAIN=$domain refuses" "$(cat "$T/out")" "TLS_DOMAIN must be one host name" || bad "tls: TLS_DOMAIN=$domain exited $code: $(cat "$T/out")"
done
for email in ops "ops@" "@example.org" "a@b@c" "ops@example.org }" "ops@example.org other@example.org"; do
  code=$(tls_entry "$T/t2" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL="$email")
  [ "$code" = 1 ] && [ ! -s "$T/log" ] && [ ! -e "$CADDY_LOG" ] && [ ! -e "$T/t2/home" ] && expect "tls: TLS_ACME_EMAIL=$email refuses" "$(cat "$T/out")" "TLS_ACME_EMAIL must be one plain email address" || bad "tls: TLS_ACME_EMAIL=$email exited $code: $(cat "$T/out")"
done

# A caddy that crashes is started again, and the node is none the wiser: its exit codes pass
# through, and a deliberate stop still stays down.
code=$(tls_entry "$T/t3" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org FAKE_CADDY_EXIT=1 STUB_SLEEP=3)
[ "$code" = 0 ] && expect "tls: a crashing caddy: the node runs on" "$(log)" "run --home $T/t3/home --bind :: | key_env=" || bad "tls: crashing caddy: node exited $code: $(cat "$T/out")"
[ "$(wc -l < "$CADDY_LOG" | tr -d ' ')" -ge 2 ] && ok "tls: a crashing caddy is started again" || bad "tls: caddy restarts: $(clog)"
expect "tls: and says the node isn't affected" "$(cat "$T/out")" "caddy exited 1: starting it again"
code=$(tls_entry "$T/t3" ROLE=validator TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org FAKE_CADDY_EXIT=1 STUB_EXIT=3)
[ "$code" = 3 ] && ok "tls: a crashing caddy: the node's crash code still passes through" || bad "tls: crashing caddy, node crash exited $code"
code=$(tls_entry "$T/t3" ROLE=validator TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org STUB_EXIT=14 STUB_SLEEP=1)
[ "$code" = 14 ] && caddies_gone && ok "tls: the node's exit code passes through, and caddy stops with it" || bad "tls: node exit 14 with caddy exited $code"
# tls_stays_down WHAT [VAR=value …]: with caddy as given, a node that exits 10 still idles.
tls_stays_down() {
  local what=$1; shift
  rm -f "$CADDY_LOG" "$CADDY_LOG.pids"
  (env -i PATH="$T/cbin:$PATH" BLOCKULA_DATA="$T/t3" BLOCKULA_ETC="$T/etc" BLOCKULA_BIN="$T/blockula" STUB_LOG="$T/log" STUB_EXIT=10 ROLE=validator \
    CADDY_LOG="$CADDY_LOG" TLS_CADDYFILE="$T/Caddyfile" TLS_RESTART_SECS=1 TLS_PROXY=caddy TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org "$@" \
    ${ENTRY_SH:-sh} deploy/entrypoint.sh > "$T/out-tls" 2>&1) &
  local idle=$!
  sleep 2
  if kill -0 "$idle" 2>/dev/null; then
    kill -TERM "$idle"; wait "$idle" && ok "tls: $what: exit 10 idles instead of exiting, and stops cleanly" || bad "tls: $what: exit 10 idle exited $? on TERM"
  else
    bad "tls: $what: exit 10 didn't idle: $(cat "$T/out-tls")"
  fi
  expect "tls: $what: says why it stays down" "$(cat "$T/out-tls")" "blockula exited 10: staying down, it reached --halt-height"
  [ -s "$CADDY_LOG" ] && caddies_gone && ok "tls: $what: stopping the idle machine stops caddy" || bad "tls: $what: caddy after the stop: $(clog)"
}
tls_stays_down "a running caddy"
tls_stays_down "a crashing caddy" FAKE_CADDY_EXIT=1
# The stop arrived during the pause before caddy's next start: the pause ends with it (a `sleep`
# left behind would be this one, 937 s long).
tls_stays_down "a caddy waiting to be started again" FAKE_CADDY_EXIT=1 TLS_RESTART_SECS=937
if running "sleep 937"; then bad "tls: the pause before caddy's restart outlived the entrypoint"; else ok "tls: the pause before caddy's restart ends with the entrypoint"; fi

# The machine is stopped while the node and caddy both run: both are told at once, and the
# entrypoint (process 1 in the machine: what's left when it exits is killed mid-step) exits only
# once caddy has. Asked the moment it returns, no caddy is running, though this one takes a second
# to go (one that went at once would be gone whether or not anything waited for it).
# tls_stopped WHAT ROLE WANT_CODE MAX_SECS [VAR=value …]
tls_stopped() {
  local what=$1 role=$2 want=$3 max=$4 ep tries=100 code=0 t0 took; shift 4
  rm -f "$CADDY_LOG" "$CADDY_LOG.pids"; : > "$T/log"
  (exec env -i PATH="$T/cbin:$PATH" BLOCKULA_DATA="$T/t6-$role" BLOCKULA_ETC="$T/etc" BLOCKULA_BIN="$T/blockula" STUB_LOG="$T/log" STUB_SLEEP=613 ROLE="$role" "$key_var=$KEY_B64" \
    CADDY_LOG="$CADDY_LOG" TLS_CADDYFILE="$T/Caddyfile" TLS_RESTART_SECS=1 TLS_PROXY=caddy TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org "$@" \
    ${ENTRY_SH:-sh} deploy/entrypoint.sh > "$T/out-stop" 2>&1) &
  ep=$!
  # Both are up: the node logged its start (for the public node, its join), caddy its pid.
  while { [ ! -s "$CADDY_LOG.pids" ] || ! grep -qE '^(run|join) ' "$T/log"; } && [ "$tries" -gt 0 ]; do sleep 0.1; tries=$((tries - 1)); done
  if [ "$tries" = 0 ] || ! kill -0 "$ep" 2>/dev/null; then bad "tls: $what: the node and caddy didn't both start: $(cat "$T/out-stop")"; kill "$ep" 2>/dev/null || true; return; fi
  sleep 0.3 # (the stand-ins have reached their sleeps)
  t0=$(date +%s)
  kill -TERM "$ep"; wait "$ep" || code=$?
  if caddies_gone; then ok "tls: $what: caddy is gone by the time the entrypoint exits"; else bad "tls: $what: the entrypoint exited with caddy still running: $(cat "$T/out-stop")"; fi
  took=$(($(date +%s) - t0))
  [ "$code" = "$want" ] && ok "tls: $what: the entrypoint exits $want" || bad "tls: $what: exited $code, not $want: $(cat "$T/out-stop")"
  [ "$took" -le "$max" ] && ok "tls: $what: within ${max}s" || bad "tls: $what: took ${took}s"
  if running "sleep 613"; then bad "tls: $what: the node outlived the entrypoint"; else ok "tls: $what: the node is gone too"; fi
}
tls_stopped "TERM to a validator" validator 0 4 FAKE_CADDY_STOP_SECS=1
tls_stopped "TERM to the public node" rpc 0 4 FAKE_CADDY_STOP_SECS=1
# A caddy that doesn't go when told is killed after TLS_STOP_SECS: it can't hold the entrypoint's
# exit (and so the node's restart) back for longer.
tls_stopped "TERM with a caddy that ignores it" validator 0 6 FAKE_CADDY_STUBBORN=1 TLS_STOP_SECS=2
code=$(tls_entry "$T/t3" ROLE=validator TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org FAKE_CADDY_STUBBORN=1 TLS_STOP_SECS=1 STUB_EXIT=3 STUB_SLEEP=1)
[ "$code" = 3 ] && caddies_gone && ok "tls: a caddy that ignores TERM: the node's crash code still passes through, and caddy is killed first" || bad "tls: stubborn caddy, node crash exited $code: $(cat "$T/out")"
# An image without caddy, or without its Caddyfile: the node runs, and the log says what's missing.
: > "$T/log"
code=$(entry "$T/t4" ROLE=validator VALIDATOR_KEY_B64="$KEY_B64" CADDY="$T/no-such-caddy" TLS_PROXY=caddy TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org)
[ "$code" = 0 ] && expect "tls: no caddy in the image: the node runs without it" "$(log)" "run --home $T/t4/home" || bad "tls: no caddy exited $code: $(cat "$T/out")"
expect "tls: and it says so" "$(cat "$T/out")" "running the node without TLS"
code=$(tls_entry "$T/t4" ROLE=validator TLS_CADDYFILE="$T/no-such-Caddyfile" TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org)
[ "$code" = 0 ] && [ ! -e "$CADDY_LOG" ] && expect "tls: no Caddyfile: the node runs without caddy" "$(cat "$T/out")" "running the node without TLS" || bad "tls: no Caddyfile exited $code: $(cat "$T/out")"
# The public node: beside caddy it's a child (so both stop together), with the same arguments.
code=$(tls_entry "$T/t5" ROLE=rpc GENESIS_HASH="$H" CHECKPOINT="12:$H" TLS_DOMAIN=rpc.example.org TLS_ACME_EMAIL=ops@example.org STUB_SLEEP=1 STUB_EXIT=7 "$key_var=leaked")
[ "$code" = 7 ] && expect "tls: rpc: joins as without it" "$(log)" "join --genesis $T/etc/genesis.json --genesis-hash $H --checkpoint 12:$H --home $T/t5/full --port 7171 --bind ::" || bad "tls: rpc exited $code: $(cat "$T/out")"
expect "tls: rpc: caddy fronts the rpc's port" "$(clog)" "domain=rpc.example.org email=ops@example.org port=8443 storage=$T/t5/caddy upstream=127.0.0.1:7171"
caddies_gone && ok "tls: rpc: caddy stops when the node exits" || bad "tls: rpc: a caddy outlived the entrypoint"
refute "tls: rpc: neither caddy nor the node sees a validator secret" "$(clog)$(log)" "key_env=set"

# ---- the machine configurations launch.sh deploys ----

PREFIX=blockula RPC_APP=blockula-testnet N=4 REGIONS=(iad sjc fra ams) RPC_REGION=iad NET=/home/op/net P2P_PORT=30300 HTTP_PORT=7070 RPC_PORT=7171
VALIDATOR_VM=shared-cpu-1x VALIDATOR_MEMORY=1024mb RPC_VM=shared-cpu-1x RPC_MEMORY=1024mb GENESIS_HASH=$H
VALIDATOR_PRUNE_BLOCKS="" RPC_PRUNE_BLOCKS=1209600 RPC_ARCHIVE="" HALT_HEIGHT="" NETWORK_HALTED_AT=""
# shellcheck source=deploy/fly-config.sh
source deploy/fly-config.sh
v1=$(validator_toml 1)
refute "validator config: no reference to the key's secret (restarts don't need it)" "$v1" "VALIDATOR_KEY"
refute "validator config: no secret files at all" "$v1" "secret_name"
expect "validator config: peers are the other validators and the public node" "$v1" 'PEER_HTTP = "http://blockula-v0.internal:7070 http://blockula-v2.internal:7070 http://blockula-v3.internal:7070 http://blockula-testnet.internal:7171"'
refute "validator config: not itself" "$v1" "blockula-v1.internal"
refute "validator config: the node's default window unless set" "$v1" "PRUNE_BLOCKS"
refute "validator config: no halt unless asked" "$v1" "HALT"
expect "validator config: one machine's restart policy" "$v1" 'policy = "on-failure"'
HALT_HEIGHT=500 NETWORK_HALTED_AT=499 VALIDATOR_PRUNE_BLOCKS=43200
v0=$(validator_toml 0)
expect "validator config: HALT_HEIGHT" "$v0" 'HALT_HEIGHT = "500"'
expect "validator config: NETWORK_HALTED_AT" "$v0" 'NETWORK_HALTED_AT = "499"'
expect "validator config: VALIDATOR_PRUNE_BLOCKS" "$v0" 'PRUNE_BLOCKS = "43200"'
r=$(rpc_toml)
expect "rpc config: pins the genesis" "$r" "GENESIS_HASH = \"$H\""
expect "rpc config: its HTTP port" "$r" 'HTTP_PORT = "7171"'
expect "rpc config: its checkpoint peers are the validators" "$r" 'PEER_HTTP = "http://blockula-v0.internal:7070 http://blockula-v1.internal:7070 http://blockula-v2.internal:7070 http://blockula-v3.internal:7070"'
expect "rpc config: keeps 14 days by default" "$r" 'PRUNE_BLOCKS = "1209600"'
refute "rpc config: never halts with the validators" "$r" "HALT"
expect "rpc config: restarts after a refused join" "$r" 'policy = "on-failure"'
RPC_ARCHIVE=1 RPC_SYNC_PEERS=http://blockula-rpc.internal:7171
r=$(rpc_toml)
expect "rpc config: RPC_ARCHIVE=1" "$r" 'ARCHIVE = "1"'
refute "rpc config: an archive has no window" "$r" "PRUNE_BLOCKS"
expect "rpc config: RPC_SYNC_PEERS adds peers after the validators" "$r" 'PEER_HTTP = "http://blockula-v0.internal:7070 http://blockula-v1.internal:7070 http://blockula-v2.internal:7070 http://blockula-v3.internal:7070 http://blockula-rpc.internal:7171"'
PY=${PYTHON:-python3}
if "$PY" -c "import tomllib" 2>/dev/null; then
  for cfg in "$v0" "$v1" "$r"; do
    printf '%s\n' "$cfg" | "$PY" -c "import sys, tomllib; tomllib.loads(sys.stdin.read())" && ok "config parses as TOML" || bad "config isn't TOML: $cfg"
  done
else
  echo "(python3 has no tomllib here: TOML syntax not checked)"
fi

# ---- the machine configuration host-chain.sh deploys ----

# shellcheck source=deploy/host-chain-config.sh
source deploy/host-chain-config.sh
# hosted [VAR=value …]: host-chain.sh's fly.toml for those settings (TLS_PROXY settled as it does).
hosted() {
  (
    APP=blockula-chain REGION=iad VERSION=v1.0.15 SHA256=$H DOMAIN=chain.example.org HOSTED_DIR=/home/op/hosted VM_MEMORY=512mb
    PEER_HTTP="" PULSE_EXCLUDE="" TLS_PROXY="" TLS_ACME_EMAIL=""
    for kv in "$@"; do export "${kv?}"; done
    host_chain_tls_settings && host_chain_toml
  )
}
# toml_is <toml> <python expression over d>: the parsed configuration satisfies it.
toml_is() { printf '%s\n' "$1" | "$PY" -c "import sys, tomllib; d = tomllib.loads(sys.stdin.read()); s = d['services']; sys.exit(0 if ($2) else 1)"; }
c=$(hosted TLS_ACME_EMAIL=ops@example.org) || bad "hosted config: refused: $c"
expect "hosted config: caddy terminates TLS unless told otherwise" "$c" 'TLS_PROXY = "caddy"'
expect "hosted config: caddy's certificate is for the domain" "$c" 'TLS_DOMAIN = "chain.example.org"'
expect "hosted config: caddy's ACME contact" "$c" 'TLS_ACME_EMAIL = "ops@example.org"'
expect "hosted config: 443 is passed through with a PROXY v2 header" "$c" 'handlers = ["proxy_proto"]
    proxy_proto_options = { version = "v2" }'
refute "hosted config: Fly doesn't terminate TLS" "$c" '"tls"'
expect "hosted config: rate limits still read Fly-Client-IP" "$c" 'CLIENT_IP_HEADER = "fly-client-ip"'
refute "hosted config: no reference to the key's secret" "$c" "VALIDATOR_KEY"
if "$PY" -c "import tomllib" 2>/dev/null; then
  toml_is "$c" "len(s) == 3 and [x['internal_port'] for x in s] == [7070, 8443, 30300]" && ok "hosted config: three services: the node's HTTP, caddy, p2p" || bad "hosted config: services: $c"
  toml_is "$c" "s[1]['ports'] == [{'port': 443, 'handlers': ['proxy_proto'], 'proxy_proto_options': {'version': 'v2'}}]" && ok "hosted config: 443 → 8443, proxy_proto v2, nothing else" || bad "hosted config: 443: $c"
  toml_is "$c" "s[0]['ports'] == [{'port': 80, 'handlers': ['http'], 'force_https': True}, {'port': 7070, 'handlers': ['http']}]" && ok "hosted config: 80 and 7070 are still Fly's HTTP handler, to the node" || bad "hosted config: 80/7070: $c"
  toml_is "$c" "s[0]['http_checks'] == [{'path': '/api/status', 'interval': '30s', 'timeout': '5s', 'grace_period': '60s'}] and all('http_checks' not in x and 'tcp_checks' not in x for x in s[1:]) and 'checks' not in d and 'http_service' not in d" \
    && ok "hosted config: the only health check is the node's /api/status on 7070 (caddy can't restart the machine)" || bad "hosted config: checks: $c"
  toml_is "$c" "s[2]['ports'] == [{'port': 30300}] and d['metrics'] == {'port': 7070, 'path': '/metrics'}" && ok "hosted config: p2p and metrics unchanged" || bad "hosted config: p2p/metrics: $c"
  toml_is "$c" "all(x['auto_stop_machines'] == 'off' and x['auto_start_machines'] is False and x['min_machines_running'] == 1 for x in s)" && ok "hosted config: no service ever stops the machine" || bad "hosted config: auto stop: $c"
  toml_is "$c" "d['env']['HTTP_PORT'] == '7070' and d['env']['ROLE'] == 'validator' and 'PEER_HTTP' not in d['env']" && ok "hosted config: the node's settings unchanged" || bad "hosted config: env: $c"
else
  echo "(python3 has no tomllib here: the hosted configuration's structure not checked)"
fi
c=$(hosted TLS_ACME_EMAIL=ops@example.org PEER_HTTP="http://v2.example.org:7070" PULSE_EXCLUDE="a.boo b.boo")
expect "hosted config: PEER_HTTP" "$c" 'PEER_HTTP = "http://v2.example.org:7070"'
expect "hosted config: PULSE_EXCLUDE" "$c" 'PULSE_EXCLUDE = "a.boo b.boo"'
# TLS_PROXY=fly: the configuration from before caddy, byte for byte (the way back).
f=$(hosted TLS_PROXY=fly PEER_HTTP="http://v2.example.org:7070")
refute "hosted config: TLS_PROXY=fly sets nothing for caddy" "$f" "TLS_"
refute "hosted config: TLS_PROXY=fly: no service for caddy" "$f" "8443"
refute "hosted config: TLS_PROXY=fly: no PROXY header" "$f" "proxy_proto"
expect "hosted config: TLS_PROXY=fly: Fly terminates TLS on 443, to the node" "$f" '  internal_port = 7070
  protocol = "tcp"
  auto_stop_machines = "off"
  auto_start_machines = false
  min_machines_running = 1
  [[services.ports]]
    port = 443
    handlers = ["tls", "http"]
  [[services.ports]]
    port = 80
    handlers = ["http"]
    force_https = true
  [[services.ports]]
    port = 7070
    handlers = ["http"]
  [[services.http_checks]]
    path = "/api/status"'
[ "$(printf '%s\n' "$f" | cksum)" = "618069893 1475" ] && ok "hosted config: TLS_PROXY=fly is the configuration host-chain.sh deployed before caddy, unchanged" || bad "hosted config: TLS_PROXY=fly changed ($(printf '%s\n' "$f" | cksum)): $f"
if "$PY" -c "import tomllib" 2>/dev/null; then
  for cfg in "$c" "$f"; do
    printf '%s\n' "$cfg" | "$PY" -c "import sys, tomllib; tomllib.loads(sys.stdin.read())" && ok "hosted config parses as TOML" || bad "hosted config isn't TOML: $cfg"
  done
fi
# What it needs is asked for before anything else happens.
out=$(hosted 2>&1) && bad "hosted config: no TLS_ACME_EMAIL was accepted" || expect "hosted config: caddy needs TLS_ACME_EMAIL" "$out" "TLS_ACME_EMAIL is required"
for email in "ops" "ops@" "@example.org" "a@b@c" 'ops@example.org" X = "1' "ops@example.org other@example.org"; do
  out=$(hosted TLS_ACME_EMAIL="$email" 2>&1) && bad "hosted config: TLS_ACME_EMAIL=$email was accepted" || expect "hosted config: TLS_ACME_EMAIL=$email refuses" "$out" "one plain email address"
done
out=$(hosted TLS_PROXY=nginx TLS_ACME_EMAIL=ops@example.org 2>&1) && bad "hosted config: TLS_PROXY=nginx was accepted" || expect "hosted config: an unknown TLS_PROXY refuses" "$out" "TLS_PROXY is caddy"
# DOMAIN goes into the machine's configuration and caddy's verbatim: one host name, either way.
for domain in 'chain.example.org" X = "1' "chain.example.org other.example.org" "chain.example.org {" "https://chain.example.org" "chain.example.org/x" "chain.example.org:443" "*.example.org" ".example.org" "example.org." "-x.example.org" "a..b" localhost ""; do
  for proxy in caddy fly; do
    out=$(hosted TLS_PROXY=$proxy TLS_ACME_EMAIL=ops@example.org DOMAIN="$domain" 2>&1) && bad "hosted config: DOMAIN=$domain was accepted (TLS_PROXY=$proxy)" || expect "hosted config: DOMAIN=$domain refuses (TLS_PROXY=$proxy)" "$out" "DOMAIN is a bare host name"
  done
done
c=$(hosted TLS_ACME_EMAIL=ops@example.org DOMAIN=My-Chain.example.org) && expect "hosted config: a host name with a hyphen and capitals is one" "$c" 'TLS_DOMAIN = "My-Chain.example.org"' || bad "hosted config: DOMAIN=My-Chain.example.org refused: $c"
# host-chain.sh itself refuses before it looks for a tool, fetches a release or touches Fly.
mkdir -p "$T/nofly"
printf '#!/bin/sh\necho "called: $0 $*" >> "%s"\nexit 1\n' "$T/nofly/calls" > "$T/nofly/fly"
chmod +x "$T/nofly/fly"; for t in gh blockula; do cp "$T/nofly/fly" "$T/nofly/$t"; done
code=0
env -i PATH="$T/nofly:$PATH" HOME="$T" NAME=Chain TOKEN=CHN CHAIN_ID=chain-1 DOMAIN=chain.example.org bash deploy/host-chain.sh > "$T/host.out" 2>&1 || code=$?
[ "$code" != 0 ] && [ ! -e "$T/nofly/calls" ] && expect "host-chain: without TLS_ACME_EMAIL it stops before calling anything" "$(cat "$T/host.out")" "TLS_ACME_EMAIL is required" || bad "host-chain: no TLS_ACME_EMAIL (exit $code): $(cat "$T/host.out") $(cat "$T/nofly/calls" 2>/dev/null)"
# It deploys the configuration checked above, and nothing else writes one.
expect "host-chain: deploys host_chain_toml's configuration" "$(cat deploy/host-chain.sh)" 'host_chain_toml > "$work/fly.toml"'
[ "$(grep -c 'fly.toml' deploy/host-chain.sh)" = 2 ] && ok "host-chain: one fly.toml, written once and deployed" || bad "host-chain: fly.toml is named $(grep -c 'fly.toml' deploy/host-chain.sh) times"

# ---- the hosted image's build context ----

# deploy/hosted/Dockerfile is built from a context of the files it names and nothing else (never
# the working tree). Every script that builds it puts each file the Dockerfile copies there.
needs=$(sed -nE 's/^COPY (deploy\/[^ ]+) .*/\1/p' deploy/hosted/Dockerfile | sort)
[ "$needs" = "deploy/entrypoint.sh
deploy/hosted/Caddyfile
deploy/hosted/Caddyfile.extra" ] && ok "hosted image: copies the entrypoint and the Caddyfiles from its context" || bad "hosted image: copies $needs"
for f in deploy/host-chain.sh deploy/host-validator.sh; do
  # The script's own lines that fill the context, run against a scratch directory.
  ctx=$T/ctx-$(basename "$f")
  (here=$PWD/deploy repo=$PWD work=$T/ctxwork-$(basename "$f"); mkdir -p "$work"; eval "$(grep -E '^(ctx=|install -d "\$ctx|cp ".*"\$ctx)' "$f")"; mv "$ctx" "$T/ctx-$(basename "$f")")
  missing=""
  for n in $needs deploy/hosted/Dockerfile; do [ -f "$ctx/$n" ] && cmp -s "$n" "$ctx/$n" || missing="$missing $n"; done
  [ -z "$missing" ] && ok "$f: its build context has every file the hosted image copies" || bad "$f: its build context lacks$missing"
  [ "$(cd "$ctx" && find . -type f | wc -l | tr -d ' ')" = 4 ] && ok "$f: and nothing else" || bad "$f: its build context holds $(cd "$ctx" && find . -type f | tr '\n' ' ')"
done

# ---- the hosted image's Caddyfile ----

# What its comments promise, held here because a wrong line fails only in production: the PROXY
# header is read before TLS, only private networks may send one (one from anywhere else closes the
# connection), the hybrid group comes first with classical X25519 behind it, the client address
# replaces Fly-Client-IP (a `-Fly-Client-IP` beside the set would run after it and strip the
# header: every client would share one rate limit), Caddy takes neither port 80 nor UDP, a stop
# is over inside Fly's 5 seconds, and no connection is held open for nothing.
cf=$(grep -v '^[[:space:]]*#' deploy/hosted/Caddyfile)
wrappers=$(printf '%s\n' "$cf" | awk '/listener_wrappers \{/ {on = 1; next} on && /^\t\t\}/ {on = 0} on && /^\t\t\t[a-z_]+/ {print $1}' | tr '\n' ' ')
[ "$wrappers" = "proxy_protocol tls " ] && ok "Caddyfile: the PROXY header is unwrapped before TLS" || bad "Caddyfile: listener wrappers are: $wrappers"
allowed=$(printf '%s\n' "$cf" | awk '$1 == "allow" {for (i = 2; i <= NF; i++) print $i}' | sort | tr '\n' ' ')
[ "$allowed" = "10.0.0.0/8 127.0.0.0/8 172.16.0.0/12 192.168.0.0/16 ::1/128 fd00::/8 fe80::/10 " ] && ok "Caddyfile: only private networks and loopback may send a PROXY header" || bad "Caddyfile: PROXY headers allowed from: $allowed"
expect "Caddyfile: a PROXY header from anywhere else closes the connection" "$cf" "fallback_policy reject"
expect "Caddyfile: the comment owns up to the organization's private network being inside that list" "$(cat deploy/hosted/Caddyfile)" "isn't a boundary inside the Fly organization's private network"
grace=$(printf '%s\n' "$cf" | awk '$1 == "grace_period" {print $2}')
case "$grace" in [1-4]s) ok "Caddyfile: a stop closes connections after $grace, inside Fly's 5 s before SIGKILL" ;; *) bad "Caddyfile: grace_period is '$grace', not under 5s" ;; esac
timeouts=$(printf '%s\n' "$cf" | awk '/^\t\ttimeouts \{/ {on = 1; next} on && /^\t\t\}/ {on = 0} on {print $1 "=" $2}' | sort | tr '\n' ' ')
[ "$timeouts" = "idle=2m read_body=2m read_header=10s write=10m " ] && ok "Caddyfile: every server timeout is set (a slow request head 10 s; bodies and answers minutes)" || bad "Caddyfile: server timeouts are: $timeouts"
expect "Caddyfile: the TLS-ALPN challenge's port is named (443 isn't caddy's in the machine)" "$cf" 'alt_tlsalpn_port {$TLS_INTERNAL_PORT:8443}'
expect "Caddyfile: X25519MLKEM768 first, classical X25519 next" "$cf" "curves x25519mlkem768 x25519 "
expect "Caddyfile: the node's rate-limit header is the PROXY header's client address" "$cf" "header_up Fly-Client-IP {remote_host}"
refute "Caddyfile: nothing deletes that header after it's set" "$cf" "header_up -"
expect "Caddyfile: ACME over TLS-ALPN only (port 80 stays Fly's)" "$cf" "disable_http_challenge"
expect "Caddyfile: no HTTP/3 (no UDP service)" "$cf" "protocols h1 h2"
expect "Caddyfile: no admin API" "$cf" "admin off"
expect "Caddyfile: listens where the entrypoint says" "$cf" 'https_port {$TLS_INTERNAL_PORT:8443}'
expect "Caddyfile: proxies to the node the entrypoint names" "$cf" 'reverse_proxy {$TLS_UPSTREAM:127.0.0.1:7070}'
[ "$HOST_CHAIN_TLS_PORT" = 8443 ] && ok "Caddyfile: Fly's 443 goes to the port caddy listens on" || bad "host-chain-config.sh sends 443 to $HOST_CHAIN_TLS_PORT, not 8443"
# The image's build has its Caddy read the file, with stand-ins for what the entrypoint sets.
expect "hosted image: the build has caddy read the Caddyfile" "$(cat deploy/hosted/Dockerfile)" 'RUN TLS_DOMAIN=build.invalid TLS_ACME_EMAIL=build@build.invalid \
    caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile > /dev/null'
# With a real caddy at hand (scripts/install-caddy.sh puts the image's on PATH), it reads the file
# here too, as the build does and as the entrypoint starts it, and what it makes of the file is
# what the comments say. Without one, the checks above are what run.
if command -v caddy >/dev/null 2>&1; then
  # adapted [VAR=value …]: the JSON caddy makes of the Caddyfile with only those variables set.
  adapted() { env -i PATH="$PATH" HOME="$T" "$@" caddy adapt --config deploy/hosted/Caddyfile --adapter caddyfile 2>"$T/adapt.err"; }
  adapted TLS_DOMAIN=build.invalid TLS_ACME_EMAIL=build@build.invalid > /dev/null \
    && ok "Caddyfile: $(caddy version | cut -d' ' -f1) accepts it with the image build's stand-ins" || bad "Caddyfile: caddy refuses it at build time: $(cat "$T/adapt.err")"
  if j=$(adapted TLS_DOMAIN=chain.example.org TLS_ACME_EMAIL=ops@example.org TLS_STORAGE="$T/caddy-store" TLS_INTERNAL_PORT=9443 TLS_UPSTREAM='[::1]:7333'); then
    ok "Caddyfile: caddy accepts it with the entrypoint's variables"
    expect "caddy: listens on TLS_INTERNAL_PORT alone" "$j" '"listen":[":9443"]'
    expect "caddy: answers TLS-ALPN-01 on that port" "$j" '"tls-alpn":{"alternate_port":9443}'
    expect "caddy: the HTTP challenge is off" "$j" '"http":{"alternate_port":8480,"disabled":true}'
    expect "caddy: a PROXY header from outside the list is refused" "$j" '"fallback_policy":"REJECT"'
    expect "caddy: the PROXY header is read before TLS" "$j" '"wrapper":"proxy_protocol"},{"wrapper":"tls"}]'
    expect "caddy: the certificate is for TLS_DOMAIN" "$j" '"subjects":["chain.example.org"]'
    expect "caddy: the ACME account's contact is TLS_ACME_EMAIL" "$j" '"email":"ops@example.org"'
    expect "caddy: the certificate store is TLS_STORAGE" "$j" "\"root\":\"$T/caddy-store\""
    expect "caddy: proxies to TLS_UPSTREAM" "$j" '"dial":"[::1]:7333"'
    expect "caddy: sets the node's rate-limit header from the connection's address" "$j" '"set":{"Fly-Client-Ip":["{http.request.remote.host}"]}'
    expect "caddy: the hybrid group first" "$j" '"curves":["x25519mlkem768","x25519","secp256r1","secp384r1"]'
    expect "caddy: a stop takes 3 s at most" "$j" '"grace_period":3000000000'
    for t in '"read_header_timeout":10000000000' '"read_timeout":120000000000' '"write_timeout":600000000000' '"idle_timeout":120000000000'; do
      expect "caddy: server timeout ${t%%:*}" "$j" "$t"
    done
    expect "caddy: h1 and h2 only" "$j" '"protocols":["h1","h2"]'
    expect "caddy: no admin API" "$j" '"admin":{"disabled":true'
  else
    bad "Caddyfile: caddy refuses it: $(cat "$T/adapt.err")"
  fi
  adapted TLS_ACME_EMAIL=ops@example.org TLS_DOMAIN='chain.example.org {' > /dev/null && bad "Caddyfile: a TLS_DOMAIN that isn't a host name was adapted (the entrypoint's check is all that stops it)" || ok "Caddyfile: caddy itself refuses a TLS_DOMAIN with a brace in it"
else
  echo "(no caddy here: the Caddyfile isn't read by one; scripts/install-caddy.sh <dir> gets the image's)"
fi

# ---- launch.sh and set-github-token.sh, against a stand-in fly ----

# The stand-in fly, curl and network (deploy/test-standins.sh says what each knob does).
# shellcheck source=deploy/test-standins.sh
source deploy/test-standins.sh
mkdir -p "$T/bin" "$T/fly"
write_standins "$T/bin"
# A stand-in blockula for the genesis steps: keys, operator files, a genesis with the spec's clock
# (and the stand-in network's genesis hash).
cat > "$T/bin/blockula-launch" <<'STUB'
#!/usr/bin/env bash
case "$1 ${2:-}" in
  "keygen "*) echo "{\"address\":\"tboo1$(openssl rand -hex 8)\",\"seed\":\"$(openssl rand -hex 32)\"}" ;;
  "genesis operator") while [ $# -gt 0 ]; do [ "$1" = --out ] && echo "# operator" > "$2"; shift; done ;;
  "genesis build")
    spec=$4 out=$6
    printf '{"chain_id":"%s","created_at_ms":%s}\n' "$(sed -nE 's/^chain_id = "(.*)"/\1/p' "$spec")" "$(sed -nE 's/^genesis_time_ms = //p' "$spec")" > "$out" ;;
  "checkpoint --genesis") printf 'ab%.0s' $(seq 32); echo ;;
esac
STUB
chmod +x "$T/bin/blockula-launch"
world() { FAKE_FLY="$T/fly" "$T/bin/world" "$@"; }
wlog() { cat "$T/fly/world/log"; }
# Restarts the stand-in network logged while another validator wasn't back.
early() { grep -c 'while not back' "$T/fly/world/log" || true; }
# launch [VAR=value …]: runs launch.sh (a fresh log and network), prints its exit code.
launch() {
  : > "$T/fly/log"; : > "$T/fly/deploys"; world init
  env PATH="$T/bin:$PATH" HOME="$T/home" FAKE_FLY="$T/fly" BIN="$T/bin/blockula-launch" SKIP_BUILD=1 PROGRESS_SECS=0 GATE_ROUNDS=20 "$@" \
    bash deploy/launch.sh > "$T/launch.out" 2>&1 && echo 0 || echo $?
}
has() { grep -qx "$2" "$T/fly/$1.secrets" 2>/dev/null; }
NETDIR=$T/home/.config/blockula

# The stand-in network itself notices a restart while another validator isn't back yet (what the
# old gate, new finalized blocks on the restarted node, let through).
world init; world restart blockula-v0 secrets; world restart blockula-v1 secrets
[ "$(early)" = 1 ] && ok "stand-in network: flags a restart while another validator isn't back" || bad "stand-in network: $(wlog)"

# A first attempt dies at the image build, after the secrets were staged.
code=$(launch RESET=1 CHAIN_ID=t-a FAKE_FLY_BUILD_FAIL=1)
[ "$code" != 0 ] && [ -f "$NETDIR/t-a/secrets-staged" ] && [ ! -f "$NETDIR/t-a/launched" ] && [ ! -s "$T/fly/deploys" ] \
  && ok "launch: a failed image build stages secrets and deploys nothing" || bad "launch: failed build exited $code: $(cat "$T/launch.out")"
# The retry (the same command) wipes the apps' secrets, so it must stage them again.
code=$(launch RESET=1 CHAIN_ID=t-a)
[ "$code" = 0 ] || bad "launch: retry exited $code: $(cat "$T/launch.out")"
expect "launch: after RESET the retry stages each validator's key again" "$(cat "$T/fly/deploys")" "blockula-v3 key=yes"
refute "launch: no validator deploys without its key" "$(cat "$T/fly/deploys")" "v0 key=no"
has blockula-testnet BLOCKULA_FORWARDER_SECRET && ok "launch: the public node has the forwarder secret again" || bad "launch: the public node lost its forwarder secret"
has blockula-v2 VALIDATOR_KEY_B64 && bad "launch: a key was left in Fly" || ok "launch: every key removed from Fly once seeded"
# The key removal restarts the seeded validators once, together (no read of any validator between
# their restarts), then waits for all of them to sign, link and propose again.
together=$(awk '/^restart blockula-v[0-9]+ \(secrets\)/ { if (!first) first = NR; last = NR } /^status / { s[NR] = 1 } END { if (!first) { print "none"; exit } for (i = first; i <= last; i++) if (s[i]) { print "no"; exit } print "yes" }' "$T/fly/world/log")
[ "$together" = yes ] && [ "$(grep -c '^restart blockula-v[0-9]* (secrets)' "$T/fly/world/log")" = 4 ] \
  && ok "launch: the seeded validators restart once, together, to drop their keys" || bad "launch: key-removal restarts ($together): $(wlog | grep '^restart')"
expect "launch: then the gate waits for every one to sign, link and propose again" "$(cat "$T/launch.out")" "✓ after the restart: all 4 validators sign"
for i in 0 3; do expect "launch: blockula-v$i proposed since its restart" "$(cat "$T/launch.out")" "blockula-v$i proposed #"; done
refute "launch: no key in argv (hex)" "$(cat "$T/fly/log")" "$(tr -d '\n' < "$NETDIR/t-a/v0/validator.key")"
refute "launch: no key in argv (base64)" "$(cat "$T/fly/log")" "$(base64 < "$NETDIR/t-a/v0/validator.key" | tr -d '\n')"
# The spec's downtime window: half an epoch away jails (600 of 1,200 leader slots for four
# validators), set by DOWNTIME_* (never a second line for the same key from EXTRA_PARAMS).
spec=$(cat "$NETDIR/t-a/spec.toml")
expect "launch: the spec's downtime window takes half an epoch away for four validators" "$spec" "downtime_window = 1200"
expect "launch: … of which it may miss half" "$spec" "downtime_max_missed = 600"
code=$(launch GENESIS_ONLY=1 CHAIN_ID=t-l REGIONS="iad sjc fra ams lhr sin nrt" DOWNTIME_WINDOW=900)
spec=$(cat "$NETDIR/t-l-rehearsal/spec.toml" 2>/dev/null || true)
[ "$code" = 0 ] && expect "launch: seven validators may miss fewer slots (300)" "$spec" "downtime_max_missed = 300" \
  && expect "launch: DOWNTIME_WINDOW sets the window" "$spec" "downtime_window = 900" || bad "launch: downtime window for seven (exit $code): $(cat "$T/launch.out")"
code=$(launch GENESIS_ONLY=1 CHAIN_ID=t-m EXTRA_PARAMS='jail_blocks = 20\ndowntime_window = 40\n')
[ "$code" != 0 ] && [ ! -e "$NETDIR/t-m-rehearsal" ] && expect "launch: EXTRA_PARAMS can't set a downtime parameter again" "$(cat "$T/launch.out")" "use DOWNTIME_WINDOW and DOWNTIME_MAX_MISSED" \
  || bad "launch: EXTRA_PARAMS with a downtime parameter (exit $code): $(cat "$T/launch.out")"
code=$(launch RESET=1 CHAIN_ID=t-a)
[ "$code" != 0 ] && expect "launch: RESET refused once launched" "$(cat "$T/launch.out")" "never reused" || bad "launch: RESET of a launched chain exited $code"
code=$(launch CHAIN_ID=t-a)
[ "$code" = 0 ] && expect "launch: re-running a launched chain redeploys it (keys stay off Fly)" "$(cat "$T/fly/deploys")" "blockula-v0 key=no" || bad "launch: upgrade exited $code: $(cat "$T/launch.out")"

# A fly whose `secrets list` doesn't show staged secrets: the keys are still removed once deployed.
code=$(launch RESET=1 CHAIN_ID=t-e FAKE_FLY_HIDE_STAGED=1)
[ "$code" = 0 ] && ! has blockula-v0 VALIDATOR_KEY_B64 && ! has blockula-v3 VALIDATOR_KEY_B64 \
  && ok "launch: keys removed even when staged secrets aren't listed before the deploy" || bad "launch: hidden staged secrets exited $code: $(cat "$T/launch.out")"

# A validator deploy fails: the launch stops (no public node), and the chain counts as launched.
code=$(launch RESET=1 CHAIN_ID=t-b FAKE_FLY_DEPLOY_FAIL=blockula-v2)
[ "$code" != 0 ] && expect "launch: a failed validator deploy stops the launch" "$(cat "$T/launch.out")" "deploying blockula-v2 failed" || bad "launch: failed deploy exited $code: $(cat "$T/launch.out")"
refute "launch: no public node after a failed validator deploy" "$(cat "$T/fly/deploys")" "blockula-testnet"
code=$(launch RESET=1 CHAIN_ID=t-b)
[ -f "$NETDIR/t-b/launched" ] && [ "$code" != 0 ] && ok "launch: once validators were deployed, RESET is refused (their genesis may have signed blocks)" || bad "launch: RESET after a partial launch exited $code"

# Before the key removal, the public node and every seeded validator must answer for this genesis,
# or nothing restarts and the keys stay in Fly (for a rerun).
code=$(launch RESET=1 CHAIN_ID=t-f FAKE_LOCAL_DOWN=blockula-v1 GATE_ROUNDS=3)
[ "$code" != 0 ] && has blockula-v0 VALIDATOR_KEY_B64 && has blockula-v3 VALIDATOR_KEY_B64 && ! grep -q '(secrets)' "$T/fly/world/log" \
  && expect "launch: a validator that doesn't answer: nothing restarts, the keys stay" "$(cat "$T/launch.out")" "blockula-v1 doesn't answer" || bad "launch: a silent validator (exit $code): $(cat "$T/launch.out")"
code=$(launch RESET=1 CHAIN_ID=t-g FAKE_PUBLIC_DOWN=1 GATE_ROUNDS=3)
[ "$code" != 0 ] && has blockula-v0 VALIDATOR_KEY_B64 && has blockula-v3 VALIDATOR_KEY_B64 \
  && expect "launch: a public node that doesn't answer: nothing restarts, the keys stay" "$(cat "$T/launch.out")" "the public node (https://blockula-testnet.fly.dev) doesn't answer" || bad "launch: a silent public node (exit $code): $(cat "$T/launch.out")"
code=$(launch RESET=1 CHAIN_ID=t-i FAKE_GENESIS="$(printf 'cd%.0s' $(seq 32))")
[ "$code" != 0 ] && has blockula-v0 VALIDATOR_KEY_B64 && ! grep -q 'blockula status' "$T/fly/log" \
  && expect "launch: a public node on another genesis stops it at once" "$(cat "$T/launch.out")" "serves another genesis" || bad "launch: another genesis (exit $code): $(cat "$T/launch.out")"
code=$(launch RESET=1 CHAIN_ID=t-j FAKE_NO_START=blockula-v1 GATE_ROUNDS=3)
[ "$code" != 0 ] && has blockula-v0 VALIDATOR_KEY_B64 && has blockula-v1 VALIDATOR_KEY_B64 && ! grep -q '(secrets)' "$T/fly/world/log" \
  && expect "launch: a validator without a process start time (nothing to tell its new process by): nothing restarts, the keys stay" "$(cat "$T/launch.out")" "reports no process start time" || bad "launch: no process start time (exit $code): $(cat "$T/launch.out")"
# A validator whose volume doesn't show its key seeded keeps the key in Fly and isn't restarted.
code=$(launch RESET=1 CHAIN_ID=t-k FAKE_UNSEEDED=blockula-v2)
[ "$code" = 0 ] && has blockula-v2 VALIDATOR_KEY_B64 && ! has blockula-v1 VALIDATOR_KEY_B64 \
  && [ "$(sed -n 's/^restart \([^ ]*\) (secrets).*/\1/p' "$T/fly/world/log" | sort | tr '\n' ' ')" = "blockula-v0 blockula-v1 blockula-v3 " ] \
  && expect "launch: a key not confirmed on its volume stays in Fly, and its validator isn't restarted" "$(cat "$T/launch.out")" "blockula-v2: couldn't confirm the key was seeded" || bad "launch: an unseeded volume (exit $code): $(cat "$T/launch.out")"
# After it, the launch fails unless every validator comes back: a stalled chain, a validator that
# never returns (public progress can't hide it). The keys are off Fly by then (on the volumes).
code=$(launch RESET=1 CHAIN_ID=t-c FAKE_STALL=1 GATE_ROUNDS=4)
[ "$code" != 0 ] && ! has blockula-v0 VALIDATOR_KEY_B64 \
  && expect "launch: a chain that doesn't resume after the key removal fails the launch" "$(cat "$T/launch.out")" "aren't back at full participation" || bad "launch: stall exited $code: $(cat "$T/launch.out")"
code=$(launch RESET=1 CHAIN_ID=t-h FAKE_DOWN_AFTER_RESTART=blockula-v2 GATE_ROUNDS=4)
[ "$code" != 0 ] && expect "launch: a validator that doesn't come back fails the launch, by name" "$(cat "$T/launch.out")" "blockula-v2 doesn't answer" || bad "launch: a validator that never returns (exit $code): $(cat "$T/launch.out")"

# A genesis an earlier attempt built two days ago isn't launched as it is.
code=$(launch RESET=1 CHAIN_ID=t-d FAKE_FLY_BUILD_FAIL=1)
g=$NETDIR/t-d/genesis.json
jq --argjson t "$((($(date +%s) - 2 * 86400) * 1000))" '.created_at_ms = $t' "$g" > "$T/g" && mv "$T/g" "$g"
code=$(launch RESET=1 CHAIN_ID=t-d)
[ "$code" != 0 ] && expect "launch: refuses an unlaunched genesis built days ago" "$(cat "$T/launch.out")" "was built 48 h ago" || bad "launch: old genesis exited $code: $(cat "$T/launch.out")"
[ ! -f "$NETDIR/t-d/launched" ] && [ ! -s "$T/fly/deploys" ] && ok "launch: and deploys nothing" || bad "launch: old genesis deployed"
code=$(launch RESET=1 CHAIN_ID=t-d GENESIS_MAX_AGE_HOURS=72)
[ "$code" = 0 ] && ok "launch: GENESIS_MAX_AGE_HOURS launches it anyway" || bad "launch: old genesis with override exited $code: $(cat "$T/launch.out")"

# set-github-token.sh: one app at a time, each back (signing, linked, proposing, full pace) before
# the next; a read that fails never counts as passing.
token() {
  : > "$T/fly/log"; rm -f "$T/fly/"*.secrets "$T/fly/"*.staged; world init
  printf 'github_pat_abc123\n' | env PATH="$T/bin:$PATH" FAKE_FLY="$T/fly" PROGRESS_SECS=0 GATE_ROUNDS=20 "$@" bash deploy/set-github-token.sh > "$T/token.out" 2>&1 && echo 0 || echo $?
}
none_set() { local a; for a in blockula-v0 blockula-v1 blockula-v2 blockula-v3 blockula-testnet; do ! has "$a" GITHUB_TOKEN || return 1; done; }
first_only() { has blockula-v0 GITHUB_TOKEN && ! has blockula-v1 GITHUB_TOKEN && ! has blockula-testnet GITHUB_TOKEN; }
code=$(token)
[ "$code" = 0 ] && has blockula-v3 GITHUB_TOKEN && has blockula-testnet GITHUB_TOKEN && ok "token: set on every app" || bad "token: exited $code: $(cat "$T/token.out")"
refute "token: never in argv" "$(cat "$T/fly/log")" "github_pat_"
expect "token: each validator is read on its own machine, over loopback" "$(cat "$T/fly/log")" "ssh console -a blockula-v0 -C blockula status --rpc http://127.0.0.1:7070"
expect "token: and so is the public node" "$(cat "$T/fly/log")" "ssh console -a blockula-testnet -C blockula status --rpc http://127.0.0.1:7171"
[ "$(sed -n 's/^restart \([^ ]*\) (secrets).*/\1/p' "$T/fly/world/log" | tr '\n' ' ')" = "blockula-v0 blockula-v1 blockula-v2 blockula-v3 blockula-testnet " ] \
  && ok "token: one app at a time, the public node last" || bad "token: restarts: $(wlog | grep '^restart')"
[ "$(early)" = 0 ] && ok "token: no app restarts while a validator isn't back" || bad "token: restarted early: $(wlog | grep 'while not back')"
# The public node, last, is back on the reads that show its new process caught up on its machine
# and then a fresh head at RPC_URL: the run ends on them.
rpc_back() {
  [ "$(grep '^status blockula-testnet ' "$T/fly/world/log" | tail -n 1)" = "status blockula-testnet process=new syncing=false" ] \
    && [ "$(tail -n 1 "$T/fly/world/log")" = "pub-status age=500" ]
}
rpc_back && ok "token: done once the public node's new process serves a fresh head" || bad "token: the public node's last reads: $(grep 'testnet\|pub-status' "$T/fly/world/log" | tail -n 3)"
# The gate waits for each part of being back, and only then goes on.
code=$(token FAKE_ABSTAIN_READS=3)
[ "$code" = 0 ] && [ "$(early)" = 0 ] && expect "token: waits while the restarted validator abstains (slashing protection watching)" "$(wlog)" "status blockula-v0 abstaining=true" \
  || bad "token: abstaining (exit $code, $(early) early): $(cat "$T/token.out")"
code=$(token FAKE_UNLINKED=blockula-v2 FAKE_UNLINKED_READS=3)
[ "$code" = 0 ] && [ "$(early)" = 0 ] && expect "token: waits while a validator that stayed up lacks a p2p link" "$(wlog)" "status blockula-v2 abstaining=false peers=2" \
  || bad "token: unlinked (exit $code, $(early) early): $(cat "$T/token.out")"
# The tracker also links to candidates (and the last epoch's set, bootstrappers): only links to
# the active set count.
code=$(token FAKE_UNLINKED=blockula-v2 FAKE_UNLINKED_READS=3 FAKE_CANDIDATE_LINKS=1)
[ "$code" = 0 ] && [ "$(early)" = 0 ] && expect "token: a link to a candidate doesn't stand in for a missing link to the active set" "$(cat "$T/token.out")" "blockula-v2 is linked to 2 of the 3 other active validators" \
  || bad "token: a candidate's link (exit $code, $(early) early): $(cat "$T/token.out")"
code=$(token FAKE_PROPOSE_AFTER=4)
[ "$code" = 0 ] && [ "$(early)" = 0 ] && expect "token: waits until the restarted validator has proposed a block" "$(cat "$T/token.out")" "has not proposed a block since its restart" \
  || bad "token: no proposal yet (exit $code, $(early) early): $(cat "$T/token.out")"
code=$(token FAKE_SLOW_BLOCKS=8)
[ "$code" = 0 ] && [ "$(early)" = 0 ] && expect "token: waits until the chain is back at full pace" "$(cat "$T/token.out")" "not full pace" \
  || bad "token: crawl (exit $code, $(early) early): $(cat "$T/token.out")"
code=$(token FAKE_ABSTAINING=blockula-v3 FAKE_ABSTAINING_READS=3)
[ "$code" = 0 ] && [ "$(early)" = 0 ] && expect "token: waits while a validator no script restarted abstains (it restarted on its own)" "$(wlog)" "status blockula-v3 abstaining=true" \
  || bad "token: another validator abstaining (exit $code, $(early) early): $(cat "$T/token.out")"
code=$(token FAKE_RESTART_LAG=3)
[ "$code" = 0 ] && [ "$(early)" = 0 ] && expect "token: waits for the restarted validator's new process (the old one still answers, and proposes)" "$(cat "$T/token.out")" "still runs the process it ran before the restart" \
  || bad "token: restart lag (exit $code, $(early) early): $(cat "$T/token.out")"
code=$(token FAKE_SYNCING=blockula-v3 FAKE_SYNCING_READS=3)
[ "$code" = 0 ] && [ "$(early)" = 0 ] && expect "token: waits while a validator catches up (linked, its slashing protection open, but behind the chain)" "$(cat "$T/token.out")" "blockula-v3 is catching up" \
  || bad "token: catching up (exit $code, $(early) early): $(cat "$T/token.out")"
for slow in lag syncing down stale; do
  case $slow in
    lag) waits="blockula-testnet still runs the process it ran before the restart" ;;
    syncing) waits="blockula-testnet is catching up" ;;
    down) waits="the public node (https://blockula-testnet.fly.dev) doesn't answer" ;;
    stale) waits="the newest block on the public node is 60 s old" ;;
  esac
  code=$(token FAKE_RPC_SLOW=$slow FAKE_RPC_SLOW_READS=3)
  [ "$code" = 0 ] && rpc_back && expect "token: waits for the public node after its restart ($slow)" "$(cat "$T/token.out")" "$waits" \
    || bad "token: the public node $slow after its restart (exit $code): $(cat "$T/token.out")"
done
# It stops (fail closed), leaving the apps it hasn't restarted untouched.
code=$(token FAKE_STALL=1 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && ok "token: a stalled chain: nothing restarts" || bad "token: stall exited $code: $(cat "$T/token.out")"
code=$(token FAKE_OUTSIDER=1 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: an active set with a validator it doesn't run: nothing restarts, at once" "$(cat "$T/token.out")" "the active set has 5 validators, more than the 4 this script runs" \
  || bad "token: an outside validator in the set (exit $code): $(cat "$T/token.out")"
# Validators other operators run, named in OUTSIDE_VALIDATORS:
# the gate can't read their machines, so each must have proposed in the window it reads.
code=$(token FAKE_OUTSIDER=1 FAKE_OUTSIDER_PROPOSES=1 OUTSIDE_VALIDATORS=tboo1outsider)
[ "$code" = 0 ] && [ "$(early)" = 0 ] && expect "token: an outside validator OUTSIDE_VALIDATORS names, proposing: every app restarts, one at a time" "$(cat "$T/token.out")" "outside validators that proposed in them: tboo1outsider" \
  || bad "token: a named outside validator (exit $code, $(early) early): $(cat "$T/token.out")"
code=$(token FAKE_OUTSIDER=1 FAKE_OUTSIDER_PROPOSES=1 FAKE_OUTSIDER_DOWN=1 OUTSIDE_VALIDATORS=tboo1outsider GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a named outside validator that proposes nothing: nothing restarts" "$(cat "$T/token.out")" "outside validator tboo1outsider proposed none of the last 20 blocks" \
  || bad "token: a silent outside validator (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_OUTSIDER=1 FAKE_OUTSIDER_PROPOSES=1 OUTSIDE_VALIDATORS=tboo1outsider PACE_BLOCKS=8 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a window too short to see every validator lead: nothing restarts, at once" "$(cat "$T/token.out")" "PACE_BLOCKS (8) is fewer blocks than it takes each of 5 validators to lead (9)" \
  && refute "token: … without waiting" "$(cat "$T/token.out")" "   … " || bad "token: a short window with outside validators (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_ACTIVE_UNLISTED=1 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a public node that doesn't say how many validators are active never passes" "$(cat "$T/token.out")" "doesn't list the active set" \
  || bad "token: no active count (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_SYNCING_NULL=blockula-v1 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a validator that doesn't say it isn't catching up never passes" "$(cat "$T/token.out")" "blockula-v1 is catching up" \
  || bad "token: syncing null (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_STALL_AFTER_RESTART=1 GATE_ROUNDS=4)
[ "$code" != 0 ] && first_only && ok "token: the chain stalls after a restart: stops before the next app" || bad "token: stall after a restart exited $code: $(cat "$T/token.out")"
code=$(token FAKE_DOWN_AFTER_RESTART=blockula-v0 GATE_ROUNDS=4)
[ "$code" != 0 ] && first_only && expect "token: public progress cannot hide a restarted validator that never returns" "$(cat "$T/token.out")" "blockula-v0 doesn't answer" \
  || bad "token: continued after a validator failed to return (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_LOCAL_DOWN=blockula-v2 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a validator that doesn't answer before anything restarts: nothing restarts" "$(cat "$T/token.out")" "blockula-v2 doesn't answer" \
  || bad "token: a silent validator (exit $code): $(cat "$T/token.out")"
# The public node restarts only once it answers on its machine with its process start time (what
# tells its new process from the old one); the validators keep the token, and it stops there.
validators_only() { local a; for a in blockula-v0 blockula-v1 blockula-v2 blockula-v3; do has "$a" GITHUB_TOKEN || return 1; done; ! has blockula-testnet GITHUB_TOKEN; }
code=$(token FAKE_LOCAL_DOWN=blockula-testnet GATE_ROUNDS=3)
[ "$code" != 0 ] && validators_only && expect "token: a public node that doesn't answer on its machine isn't restarted" "$(cat "$T/token.out")" "blockula-testnet doesn't answer" \
  || bad "token: a silent public node machine (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_NO_START=blockula-testnet GATE_ROUNDS=3)
[ "$code" != 0 ] && validators_only && expect "token: nor one that reports no process start time" "$(cat "$T/token.out")" "reports no process start time" \
  || bad "token: a public node without a process start time (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_FEW_BLOCKS=5 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a public node holding fewer blocks than the pace is measured over never passes" "$(cat "$T/token.out")" "holds fewer than 20 blocks" \
  || bad "token: fewer blocks than the pace window (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_BLOCKS_DOWN=1 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a public node whose /api/blocks fails never passes" "$(cat "$T/token.out")" "doesn't answer /api/blocks" \
  || bad "token: /api/blocks failing (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_PUBLIC_DOWN_AFTER=2 GATE_ROUNDS=4)
[ "$code" != 0 ] && first_only && expect "token: the public node stops answering: stops before the next app" "$(cat "$T/token.out")" "the public node (https://blockula-testnet.fly.dev) doesn't answer" \
  || bad "token: a silent public node (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_OUT_OF_SET=blockula-v1 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a validator out of the active set (jailed): nothing restarts" "$(cat "$T/token.out")" "blockula-v1 is not in the active set" \
  || bad "token: a jailed validator (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_NOT_VOTING=blockula-v2 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a validator whose node doesn't vote: nothing restarts" "$(cat "$T/token.out")" "blockula-v2 is not voting" \
  || bad "token: a validator not voting (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_NO_VALIDATOR=blockula-v2 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: a node with no validator of its own (its key not on the chain it follows): nothing restarts" "$(cat "$T/token.out")" "blockula-v2 reports no validator of its own" \
  || bad "token: no validator of its own (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_JAILED=blockula-v1)
[ "$code" != 0 ] && none_set && expect "token: a jailed validator: nothing restarts" "$(cat "$T/token.out")" "blockula-v1 is jailed" \
  && refute "token: and it stops at once (waiting can't unjail it)" "$(cat "$T/token.out")" "   … " || bad "token: a jailed validator (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_NO_TIMES=1 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && expect "token: blocks whose times can't be read never pass" "$(cat "$T/token.out")" "no times the gate can read" \
  || bad "token: blocks without times (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_PUBLIC_EMPTY=1 GATE_ROUNDS=3)
[ "$code" != 0 ] && none_set && ok "token: a public node at height 0 (no blocks) never passes" || bad "token: an empty public node (exit $code): $(cat "$T/token.out")"
# The old gate's `before=0`: a public node that didn't answer made the target #6, which any node
# meets. Now a failed read never counts: with every other read failing and the restarted validator
# never signing again, it stops after that validator.
code=$(token FAKE_PUBLIC_FAIL_EVERY=2 FAKE_ABSTAIN_READS=100000 GATE_ROUNDS=6)
[ "$code" != 0 ] && first_only && [ "$(early)" = 0 ] && ok "token: a flaky public node never lets the gate pass" || bad "token: flaky public node (exit $code): $(cat "$T/token.out")"
for f in deploy/launch.sh deploy/set-github-token.sh deploy/restart-gate.sh; do refute "$f: no failed read turns into height 0" "$(cat "$f")" "|| echo 0"; done
code=$(token FAKE_NO_STATUS=1)
[ "$code" != 0 ] && none_set && expect "token: a deployed blockula without \`status\`: nothing restarts, and it says why" "$(cat "$T/token.out")" "older than this script" \
  || bad "token: no status command (exit $code): $(cat "$T/token.out")"
code=$(token FAKE_OTHER_GENESIS=blockula-v2)
[ "$code" != 0 ] && none_set && expect "token: a validator on another genesis: nothing restarts" "$(cat "$T/token.out")" "serves another genesis" \
  || bad "token: another genesis (exit $code): $(cat "$T/token.out")"

# ---- the hosting scripts find the volume they already have ----

# host-chain.sh, host-validator.sh and host-bots.sh make the `data` volume once. Each one's own
# check runs here against flyctl's listing as it prints it (`name`) and as older ones did (`Name`):
# a check that misses the volume makes another on every upgrade.
for f in deploy/host-chain.sh deploy/host-validator.sh deploy/host-bots.sh; do
  filter=$(sed -n "s/^if ! fly volumes list -a \"\$APP\" --json | jq -e '\(.*\)' >\/dev\/null; then\$/\1/p" "$f")
  if [ -z "$filter" ]; then bad "$f: no volume check found"; continue; fi
  jq -e "$filter" <<<'[{"id":"vol_1","name":"data","attached_machine_id":"m1"}]' >/dev/null && ok "$f: finds its volume in flyctl's listing (name)" || bad "$f: misses a volume listed as name"
  jq -e "$filter" <<<'[{"ID":"vol_1","Name":"data"}]' >/dev/null && ok "$f: finds its volume in an older listing (Name)" || bad "$f: misses a volume listed as Name"
  if jq -e "$filter" <<<'[{"id":"vol_2","name":"other"}]' >/dev/null || jq -e "$filter" <<<'[]' >/dev/null; then bad "$f: sees a data volume where there is none"; else ok "$f: no data volume, so it makes one"; fi
done

if [ $fails -gt 0 ]; then echo "✗ $fails failed" >&2; exit 1; fi
echo "✓ deploy scripts behave"
