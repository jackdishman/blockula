#!/usr/bin/env bash
# Checks a hosted chain's HTTPS after a deploy (deploy/host-chain.sh with Caddy terminating TLS,
# docs/PQ-TRANSPORT.md "Public RPC"): the hybrid key exchange X25519MLKEM768 is negotiated when a
# client offers it, classical X25519 still works for one that doesn't, and the paths that didn't
# change still answer (the port 80 redirect, the API and wallet over HTTPS, plain HTTP on 7070).
#
#   deploy/verify-pq-tls.sh demo.blockula.app
#
# Needs OpenSSL 3.5 or newer (the first with X25519MLKEM768; macOS's own openssl is LibreSSL,
# which has no such group) and curl. It only reads: run it by hand, never from CI. Each handshake
# gets 15 seconds where there's a `timeout` (coreutils; `gtimeout` from Homebrew's) to hold it to
# that; without one, a port 443 that accepts and never answers has to be interrupted by hand.
set -euo pipefail
host=${1:?usage: deploy/verify-pq-tls.sh <domain>}

openssl version | grep -qE '^OpenSSL (3\.([5-9]|[1-9][0-9])|[4-9]|[1-9][0-9])' || {
  echo "needs OpenSSL 3.5 or newer, for -groups X25519MLKEM768 (this is: $(openssl version))" >&2
  exit 1
}

limit=()
for t in timeout gtimeout; do
  if command -v "$t" >/dev/null 2>&1; then limit=("$t" 15); break; fi
done
[ ${#limit[@]} -gt 0 ] || echo "(no timeout or gtimeout here: a handshake that hangs has to be interrupted by hand)" >&2

handshake() {
  ${limit[@]+"${limit[@]}"} openssl s_client -connect "$host:443" -servername "$host" -groups "$1" </dev/null 2>/dev/null || true
}

# The group a handshake offering $1 ended on. OpenSSL names it in "Negotiated TLS1.3 group: X"
# (always for a hybrid group) or, for a classical one in some versions, only in
# "Peer Temp Key: X25519, 253 bits".
group_of() {
  handshake "$1" | tr -d '\r' | awk -F': *' '
    /Negotiated TLS1\.3 group:/ { negotiated = $2 }
    /Peer Temp Key/ { temp = $2; sub(/,.*/, "", temp) }
    END { if (negotiated != "") print negotiated; else print temp }'
}

expect_group() {
  local offered=$1 want=$2 got
  got=$(group_of "$offered")
  if [ "$got" = "$want" ]; then
    echo "ok  group $want when offering $offered"
  else
    echo "FAIL group when offering $offered: got '${got:-<none>}', want $want" >&2
    exit 1
  fi
}

expect_group X25519MLKEM768 X25519MLKEM768
expect_group X25519 X25519
expect_group X25519MLKEM768:X25519 X25519MLKEM768

proto=$(handshake X25519MLKEM768 | awk -F': *' '/^ *Protocol *:/ {print $2; exit}' | tr -d '\r')
[ "$proto" = "TLSv1.3" ] || { echo "FAIL protocol: got '${proto:-<none>}', want TLSv1.3" >&2; exit 1; }
echo "ok  protocol TLSv1.3"

loc=$(curl -sSI --max-time 10 "http://$host/" | tr -d '\r' | awk 'tolower($1)=="location:" {print $2; exit}')
case "$loc" in
  "https://$host/" | "https://$host") echo "ok  http→https redirect" ;;
  *) echo "FAIL redirect: got '${loc:-<none>}', want https://$host/" >&2; exit 1 ;;
esac

curl -fsS --max-time 10 "https://$host/api/health" >/dev/null
echo "ok  https://$host/api/health"
curl -fsS --max-time 10 "https://$host/api/status" | grep -q chain_id
echo "ok  https://$host/api/status"
code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "https://$host/wallet/")
case "$code" in
  200|301|302|308) echo "ok  https://$host/wallet/ ($code)" ;;
  *) echo "FAIL /wallet/ http $code" >&2; exit 1 ;;
esac
curl -fsS --max-time 10 "http://$host:7070/api/health" >/dev/null
echo "ok  http://$host:7070/api/health (plaintext sync port)"

echo "all checks passed for $host"
