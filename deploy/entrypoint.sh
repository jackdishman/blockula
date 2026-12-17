#!/bin/sh
# Seeds the node's home on the persistent volume, then runs the node as the unprivileged
# `blockula` user.
#   ROLE=validator: the validator key is written from the VALIDATOR_KEY_B64 secret (an
#                   environment variable, base64 of validator.key) ONLY when this volume has never
#                   held a key. launch.sh deletes that secret after the first boot, so a
#                   cloned/scaled/replacement machine with an empty volume can't come up signing
#                   with the same key (double-signing). Nothing in the machine's configuration
#                   refers to the secret, so restarts after it's gone read the key from the volume
#                   alone. The variable is dropped before the node starts. $BLOCKULA_ETC/node.json,
#                   if the machine has one (a validator that joined after genesis: the addresses
#                   it advertises), is copied into the home once, like genesis.json.
#   ROLE=rpc:      public full node; with an empty home it joins once (pinning GENESIS_HASH,
#                   which `join` requires for a chain this binary doesn't know, and a checkpoint:
#                   CHECKPOINT, or one its PEER_HTTP nodes agree on, below), then restarts with
#                   `blockula run`.
# Optional env (fly.toml): P2P_PRESET, CLIENT_IP_HEADER, PEER_HTTP (space-separated URLs), BIND,
# GENESIS_HASH, HALT_HEIGHT (a coordinated stop: OPERATIONS.md "Incidents"), NETWORK_HALTED_AT
# (`--network-halted-at`: the whole network is halted at that height, OPERATIONS.md), PRUNE_BLOCKS
# (`--prune-blocks`: the block window to keep; validators keep ~2 days without it, full nodes
# everything), ARCHIVE=1 (`--archive --full`: every block, replayed from genesis, never a node
# fast-synced from a snapshot, which holds history only from there), CHECKPOINT
# (HEIGHT:HASH:SET_HASH for an empty rpc home), HTTP_PORT (the HTTP port: the rpc's 7171 and a
# validator's 7070 by default), PULSE_EXCLUDE (`--pulse-exclude`: addresses or .boo names, comma-
# or space-separated, the pulse doesn't count as people, e.g. the playground's house bots; needs a
# release that has the flag).
#
# TLS in the machine (deploy/host-chain.sh, docs/PQ-TRANSPORT.md "Public RPC"): TLS_PROXY=caddy
# runs Caddy beside the node, as the same unprivileged user, to terminate HTTPS with
# X25519MLKEM768 first on TLS_INTERNAL_PORT (8443, which Fly's port 443 is passed through to) and
# hand requests to the node's plain HTTP port on loopback. It needs TLS_DOMAIN (the host name the
# certificate is for) and TLS_ACME_EMAIL (the Let's Encrypt account's contact), and refuses to
# start without them. Certificates live in TLS_STORAGE ($data/caddy, mode 700, on the volume so a
# restart doesn't ask for new ones); TLS_CADDYFILE (/etc/caddy/Caddyfile) and CADDY (caddy) name
# the configuration and the binary. Caddy is never the machine's health: it starts once the node
# is about to, a Caddy that exits is started again (after TLS_RESTART_SECS, 2, doubling to a
# minute) without touching the node, an image without Caddy or its Caddyfile runs the node alone
# and says so, and the node's exit code and the stay-down rule below are what they are without it.
# Stopping the machine stops both, at the same moment, and this script exits only once Caddy has:
# it's process 1 in the machine, and whatever still runs when it exits is killed where it stands
# (Caddy possibly mid-write in its certificate store). A Caddy that hasn't gone TLS_STOP_SECS (10)
# after it was told to is killed, so it can't hold the node's exit code (and the restart that
# follows a crash) back for longer. Unset, or "fly" (host-chain.sh's name for Fly's edge
# terminating TLS: the way back from Caddy), nothing here runs (deploy/host-validator.sh,
# deploy/launch.sh).
#
# Joining after the weak-subjectivity period (relaunch problem 1): a full node with an empty home
# refuses to sync from a root older than the period (OPERATIONS.md "Weak subjectivity"), and a
# testnet's genesis is older than that within days. So an empty rpc home takes its checkpoint
# from CHECKPOINT if set, else asks `blockula checkpoint` for the one every PEER_HTTP node agrees
# on (each must serve the genesis GENESIS_HASH pins). On the testnet those are the operator's own
# validators over Fly's private network: the operator trusting its own validators, which is what
# a checkpoint from "sources you trust" means for a node it runs itself. If no peer answers, it
# joins without one (fine while the chain is younger than the period; otherwise `join` refuses
# and the machine restarts to try again).
#
# Deliberate stops stay down (OPS-5): a validator exits 10 at --halt-height, 11 when the chain
# needs a newer binary, 12 when slashing protection sees its key signing elsewhere, 13 when a
# program faulted while it executed a certified block (protocol v2's programs: a quorum executed
# that block without a fault, so this node differs from them, and a restart would replay the block
# and fault again). Restarting would only stop again (or, for 12, risk a double-sign), so this
# script then idles instead of exiting: the machine stays up without the node and no restart
# policy loops it. Deploying a new image or `fly machine restart` starts the node again, once the
# operator has acted; for 12 the node itself also stays stopped (it records the stop in
# $home/double-sign-halt.json and exits 12 at every start until that file is deleted). Any other
# exit is passed on, so crashes restart as usual, and so does 14 (a thread the OS wouldn't start
# for a program: a restart cures it).
#
# BLOCKULA_DATA (/data), BLOCKULA_ETC (/etc/blockula) and BLOCKULA_BIN (blockula) move it off the
# image for tests (deploy/test-deploy.sh) and local rehearsals; run as a user other than root it
# doesn't change users.
set -eu
data=${BLOCKULA_DATA:-/data}
etc=${BLOCKULA_ETC:-/etc/blockula}
bin=${BLOCKULA_BIN:-blockula}
bind=${BIND:-::}
set -- --bind "$bind"
[ -n "${P2P_PRESET:-}" ] && set -- "$@" --p2p-preset "$P2P_PRESET"
[ -n "${CLIENT_IP_HEADER:-}" ] && set -- "$@" --client-ip-header "$CLIENT_IP_HEADER"
[ -n "${HALT_HEIGHT:-}" ] && set -- "$@" --halt-height "$HALT_HEIGHT"
[ -n "${NETWORK_HALTED_AT:-}" ] && set -- "$@" --network-halted-at "$NETWORK_HALTED_AT"
case "${ARCHIVE:-}" in
  1 | true) set -- "$@" --archive --full ;;
  "" | 0 | false) [ -n "${PRUNE_BLOCKS:-}" ] && set -- "$@" --prune-blocks "$PRUNE_BLOCKS" ;;
  *) echo "ARCHIVE must be 1 or 0, got $ARCHIVE" >&2; exit 1 ;;
esac
for url in ${PEER_HTTP:-}; do set -- "$@" --peer-http "$url"; done
for bot in $(printf '%s' "${PULSE_EXCLUDE:-}" | tr ',' ' '); do set -- "$@" --pulse-exclude "$bot"; done

if [ "$(id -u)" = 0 ]; then
  root=1
else
  root=""
fi
# Runs a command as the node user (root drops to `blockula`; anyone else stays who they are).
as_user() {
  if [ -n "$root" ]; then setpriv --reuid=blockula --regid=blockula --init-groups "$@"; else "$@"; fi
}
as_node() {
  if [ -n "$root" ]; then exec setpriv --reuid=blockula --regid=blockula --init-groups "$@"; else exec "$@"; fi
}
# A directory (mode 700) or file the node user owns.
mkhome() {
  if [ -n "$root" ]; then install -d -o blockula -g blockula -m 700 "$1"; else install -d -m 700 "$1"; fi
}
put() { # mode src dst
  if [ -n "$root" ]; then install -o blockula -g blockula -m "$1" "$2" "$3"; else install -m "$1" "$2" "$3"; fi
}

# TLS_PROXY: "caddy", or nothing ("fly" is nothing too: Fly's edge terminates TLS, and an
# operator who sets it on the machine to get back from Caddy must find the node starting).
# Settled before anything is written, so a machine that's misconfigured refuses at once.
tls=""
case "${TLS_PROXY:-}" in
  "" | 0 | false | off | fly) ;;
  caddy)
    [ -n "${TLS_DOMAIN:-}" ] || { echo "refusing to start: TLS_PROXY=caddy needs TLS_DOMAIN (the host name its certificate is for)" >&2; exit 1; }
    [ -n "${TLS_ACME_EMAIL:-}" ] || { echo "refusing to start: TLS_PROXY=caddy needs TLS_ACME_EMAIL (the Let's Encrypt account's contact)" >&2; exit 1; }
    # Both go into Caddy's configuration as they are: one host name, one address, nothing else.
    case "$TLS_DOMAIN" in
      *[!A-Za-z0-9.-]* | .* | *. | -* | *..*) echo "refusing to start: TLS_DOMAIN must be one host name, like chain.example.org, got $TLS_DOMAIN" >&2; exit 1 ;;
    esac
    # EXTRA_TLS_DOMAINS: optional, comma-separated bare host names, each served like TLS_DOMAIN
    # with / redirected to /wallet/ (deploy/hosted/Caddyfile.extra). Checked like TLS_DOMAIN.
    extra_sites=""
    oldifs=$IFS
    IFS=,
    for d in ${EXTRA_TLS_DOMAINS:-}; do
      IFS=$oldifs
      case "$d" in
        *[!A-Za-z0-9.-]* | "" | .* | *. | -* | *..*) echo "refusing to start: EXTRA_TLS_DOMAINS must be comma-separated host names, like wallet.example.org, got $EXTRA_TLS_DOMAINS" >&2; exit 1 ;;
      esac
      extra_sites="${extra_sites:+$extra_sites, }https://$d"
      IFS=,
    done
    IFS=$oldifs
    EXTRA_TLS_SITES=$extra_sites
    case "$TLS_ACME_EMAIL" in
      *[!A-Za-z0-9@._+-]* | *@*@* | @* | *@) echo "refusing to start: TLS_ACME_EMAIL must be one plain email address, got $TLS_ACME_EMAIL" >&2; exit 1 ;;
      *@*) ;;
      *) echo "refusing to start: TLS_ACME_EMAIL must be one plain email address, got $TLS_ACME_EMAIL" >&2; exit 1 ;;
    esac
    # A port Caddy can listen on as the unprivileged user: 1024 to 65535.
    case "${TLS_INTERNAL_PORT:=8443}" in
      *[!0-9]* | "" | 0* | ??????*) echo "refusing to start: TLS_INTERNAL_PORT must be a port from 1024 to 65535, got $TLS_INTERNAL_PORT" >&2; exit 1 ;;
    esac
    { [ "$TLS_INTERNAL_PORT" -ge 1024 ] && [ "$TLS_INTERNAL_PORT" -le 65535 ]; } || { echo "refusing to start: TLS_INTERNAL_PORT must be a port from 1024 to 65535, got $TLS_INTERNAL_PORT" >&2; exit 1; }
    # Whole seconds, at least 1: 0 would start a failing Caddy again without a pause, forever.
    for secs in "${TLS_RESTART_SECS:=2}" "${TLS_STOP_SECS:=10}"; do
      case "$secs" in
        *[!0-9]* | "" | 0* | ????*) echo "refusing to start: TLS_RESTART_SECS and TLS_STOP_SECS must be whole seconds from 1 to 999, got $secs" >&2; exit 1 ;;
      esac
    done
    tls=1
    ;;
  *) echo "TLS_PROXY must be caddy, fly or empty, got $TLS_PROXY" >&2; exit 1 ;;
esac
caddy_pid=""
# Starts Caddy in front of the node's HTTP port $1, and keeps it running. Called once the node is
# about to start (the validator key's variable is gone by then). Nothing here can stop the node:
# what's missing is reported and the node runs without TLS.
start_caddy() {
  [ -n "$tls" ] || return 0
  caddy=${CADDY:-caddy}
  caddyfile=${TLS_CADDYFILE:-/etc/caddy/Caddyfile}
  TLS_STORAGE=${TLS_STORAGE:-$data/caddy}
  command -v "$caddy" >/dev/null 2>&1 || { echo "⚠️  TLS_PROXY=caddy, but this image has no $caddy: running the node without TLS on $TLS_INTERNAL_PORT" >&2; return 0; }
  [ -f "$caddyfile" ] || { echo "⚠️  TLS_PROXY=caddy, but $caddyfile is missing: running the node without TLS on $TLS_INTERNAL_PORT" >&2; return 0; }
  mkhome "$TLS_STORAGE" || { echo "⚠️  can't make $TLS_STORAGE: running the node without TLS on $TLS_INTERNAL_PORT" >&2; return 0; }
  # Extra host names (EXTRA_TLS_DOMAINS): the Caddyfile plus deploy/hosted/Caddyfile.extra,
  # written where Caddy's user can read it. Without them Caddy reads the Caddyfile as it is.
  if [ -n "${extra_sites}" ]; then
    extrafile=$(dirname "$caddyfile")/Caddyfile.extra
    if [ -f "$extrafile" ] && cat "$caddyfile" "$extrafile" > "$TLS_STORAGE/Caddyfile" 2>/dev/null; then
      caddyfile=$TLS_STORAGE/Caddyfile
    else
      echo "⚠️  EXTRA_TLS_DOMAINS is set, but $extrafile can't be added: serving $TLS_DOMAIN only" >&2
    fi
  fi
  # The node listens on every address unless BIND names one; Caddy reaches it on loopback.
  case "$bind" in
    :: | 0.0.0.0) TLS_UPSTREAM=127.0.0.1:$1 ;;
    *:*) TLS_UPSTREAM="[$bind]:$1" ;;
    *) TLS_UPSTREAM=$bind:$1 ;;
  esac
  echo "🔒 caddy: HTTPS for $TLS_DOMAIN on :$TLS_INTERNAL_PORT (X25519MLKEM768 first), to the node at $TLS_UPSTREAM" >&2
  (
    # What the Caddyfile reads, exported here and not above: the node's environment is the
    # machine's, with nothing of Caddy's added.
    export TLS_DOMAIN TLS_ACME_EMAIL TLS_INTERNAL_PORT TLS_STORAGE TLS_UPSTREAM EXTRA_TLS_SITES
    # Caddy (or the pause before its next start) runs as this subshell's child, so a signal is
    # handled here at once. On a stop the child is told, and this subshell exits only when the
    # child has: whoever waits for it (stop_caddy) then knows Caddy is gone. Caddy closes its
    # connections within its grace_period (3 s); one still there after TLS_STOP_SECS is killed
    # by the watchdog, which USR1 calls off (a signal nothing here ignores).
    child=""
    stop() {
      trap '' INT TERM
      [ -n "$child" ] || exit 0
      kill -TERM "$child" 2>/dev/null || true
      (
        nap=""
        trap '[ -z "$nap" ] || kill "$nap" 2>/dev/null || true; exit 0' USR1
        sleep "$TLS_STOP_SECS" &
        nap=$!
        wait "$nap" || true
        kill -KILL "$child" 2>/dev/null || true
      ) &
      watchdog=$!
      wait "$child" 2>/dev/null || true
      kill -USR1 "$watchdog" 2>/dev/null || true
      wait "$watchdog" 2>/dev/null || true
      exit 0
    }
    trap stop INT TERM
    delay=$TLS_RESTART_SECS
    while :; do
      started=$(date +%s)
      if [ -n "$root" ]; then
        HOME=$TLS_STORAGE setpriv --reuid=blockula --regid=blockula --init-groups "$caddy" run --config "$caddyfile" --adapter caddyfile &
      else
        HOME=$TLS_STORAGE "$caddy" run --config "$caddyfile" --adapter caddyfile &
      fi
      child=$!
      code=0
      wait "$child" || code=$?
      child=""
      # One that ran a while starts again promptly; one that keeps failing is tried less often.
      [ $(($(date +%s) - started)) -lt 60 ] || delay=$TLS_RESTART_SECS
      echo "caddy exited $code: starting it again in ${delay}s (the node isn't affected)" >&2
      # The pause is the child meanwhile, so a stop ends it too (nothing is left sleeping).
      sleep "$delay" &
      child=$!
      wait "$child" || true
      child=""
      delay=$((delay * 2))
      [ "$delay" -le 60 ] || delay=60
    done
  ) &
  caddy_pid=$!
}
# Tells Caddy to stop without waiting for it: from a signal's trap, where the node is told at the
# same moment and is the one waited for.
signal_caddy() {
  [ -z "$caddy_pid" ] || kill -TERM "$caddy_pid" 2>/dev/null || true
}
# Stops Caddy and returns once it's gone (at most TLS_STOP_SECS later, see start_caddy). Always
# called before this script exits: it's process 1, and its exit kills whatever is left.
stop_caddy() {
  [ -n "$caddy_pid" ] || return 0
  kill -TERM "$caddy_pid" 2>/dev/null || true
  # `wait` returns early when a trapped signal arrives: wait until the subshell is really gone.
  while kill -0 "$caddy_pid" 2>/dev/null; do wait "$caddy_pid" 2>/dev/null || true; done
  caddy_pid=""
}

# Runs "$@" as a child with signals forwarded (to Caddy too, when it runs), and waits for it:
# its exit code is in $code.
supervise() {
  # Started directly (not through a function), so $! is the node itself and signals reach it.
  if [ -n "$root" ]; then setpriv --reuid=blockula --regid=blockula --init-groups "$@" & else "$@" & fi
  pid=$!
  trap 'kill -INT "$pid" 2>/dev/null || true; signal_caddy' INT
  trap 'kill -TERM "$pid" 2>/dev/null || true; signal_caddy' TERM
  code=0
  wait "$pid" || code=$?
  # `wait` returns early (above 128) when a trapped signal arrives: wait for the node itself.
  while kill -0 "$pid" 2>/dev/null; do code=0; wait "$pid" || code=$?; done
}

# Runs the node as a child (signals forwarded), and stays down after a deliberate stop.
run_node() {
  supervise "$@"
  case "$code" in
    10|11|12|13)
      case "$code" in
        10) why="it reached --halt-height (HALT_HEIGHT): unset it and restart once the network agrees to resume" ;;
        11) why="the chain needs a newer binary: deploy the release that supports it" ;;
        12) why="slashing protection saw this validator's key sign elsewhere: find the other instance (OPERATIONS.md), then delete $data/home/double-sign-halt.json and restart" ;;
        13) why="a program faulted while this node executed a certified block, which the validators that certified it executed without one: this node differs from them (binary, build, hardware). Find out why (OPERATIONS.md, Incident response) before restarting: a restart replays the block" ;;
      esac
      echo "blockula exited $code: staying down, $why" >&2
      # Idle until the machine is stopped or restarted (the node is down; nothing to forward).
      trap 'stop_caddy; exit 0' INT TERM
      while :; do sleep 3600 & wait $!; done
      ;;
  esac
  stop_caddy
  exit "$code"
}
# The public node: it replaces this script, as it always has. With Caddy beside it, it's a child
# instead (so stopping it stops Caddy), and its exit code is passed on all the same.
run_rpc() {
  [ -n "$tls" ] || as_node "$@"
  start_caddy "$port"
  supervise "$@"
  stop_caddy
  exit "$code"
}

# The validator key from VALIDATOR_KEY_B64 into $1 (a 32-byte hex seed), or a refusal.
seed_key() {
  key=$(printf '%s' "$VALIDATOR_KEY_B64" | base64 -d 2>/dev/null | tr -d ' \r\n') || key=""
  case "$key" in
    *[!0-9a-f]* | "") echo "refusing to start: VALIDATOR_KEY_B64 isn't a base64 validator.key (a 64-hex-digit seed)" >&2; exit 1 ;;
  esac
  [ "${#key}" -eq 64 ] || { echo "refusing to start: VALIDATOR_KEY_B64 isn't a base64 validator.key (a 64-hex-digit seed)" >&2; exit 1; }
  tmp="$1.tmp"
  (umask 077; printf '%s\n' "$key" > "$tmp")
  [ -z "$root" ] || chown blockula:blockula "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$1"
}

[ -z "$root" ] || chown blockula:blockula "$data"
case "${ROLE:-}" in
  validator)
    home=$data/home
    mkhome "$home"
    [ -f "$home/genesis.json" ] || put 644 "$etc/genesis.json" "$home/genesis.json"
    # A validator that joined after genesis advertises what `blockula validator init` wrote to
    # node.json (deploy/host-validator.sh ships it); a genesis validator has none.
    [ -f "$home/node.json" ] || [ ! -f "$etc/node.json" ] || put 644 "$etc/node.json" "$home/node.json"
    if [ ! -f "$home/validator.key" ]; then
      if [ -f "$home/.seeded" ] || [ -z "${VALIDATOR_KEY_B64:-}" ]; then
        echo "refusing to start: no validator key on this volume (keys are seeded once; never clone or scale a validator)" >&2
        exit 1
      fi
      seed_key "$home/validator.key"
      touch "$home/.seeded"
      echo "🔑 validator key seeded onto this volume" >&2
    fi
    # The node never sees the secret, whether or not it was used.
    unset VALIDATOR_KEY_B64
    start_caddy "${HTTP_PORT:-7070}"
    run_node "$bin" run --home "$home" ${HTTP_PORT:+--port "$HTTP_PORT"} "$@"
    ;;
  rpc)
    unset VALIDATOR_KEY_B64
    home=$data/full
    port=${HTTP_PORT:-7171}
    if [ -f "$home/join.json" ]; then
      run_rpc "$bin" run --home "$home" --port "$port" "$@"
    fi
    mkhome "$home"
    cp=${CHECKPOINT:-}
    if [ -z "$cp" ] && [ -n "${PEER_HTTP:-}" ] && [ -n "${GENESIS_HASH:-}" ]; then
      peers=""
      for url in $PEER_HTTP; do peers="$peers --peer $url"; done
      tries=${CHECKPOINT_TRIES:-6}
      while [ "$tries" -gt 0 ]; do
        # shellcheck disable=SC2086 # one --peer per URL
        if cp=$(as_user "$bin" checkpoint $peers --genesis-hash "$GENESIS_HASH"); then break; fi
        cp=""
        tries=$((tries - 1))
        [ "$tries" -eq 0 ] || sleep "${CHECKPOINT_RETRY_SECS:-10}"
      done
      if [ -n "$cp" ]; then
        echo "🔐 checkpoint $cp, as every PEER_HTTP node reports it" >&2
      else
        echo "⚠️  no checkpoint from PEER_HTTP ($PEER_HTTP): joining from the genesis alone (refused if the chain is older than the weak-subjectivity period)" >&2
      fi
    fi
    run_rpc "$bin" join --genesis "$etc/genesis.json" ${GENESIS_HASH:+--genesis-hash "$GENESIS_HASH"} ${cp:+--checkpoint "$cp"} --home "$home" --port "$port" "$@"
    ;;
  *) echo "set ROLE=validator or ROLE=rpc" >&2; exit 1 ;;
esac
