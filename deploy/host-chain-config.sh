# shellcheck shell=bash
# The Fly machine configuration deploy/host-chain.sh deploys, as a function of its settings
# (sourced by host-chain.sh; deploy/test-deploy.sh checks it offline). It prints TOML.
#
# Reads: APP, REGION, VERSION, SHA256 (the release archive's), DOMAIN, HOSTED_DIR, VM_MEMORY,
# TLS_PROXY (caddy or fly), TLS_ACME_EMAIL (with caddy), and the optional PEER_HTTP,
# PULSE_EXCLUDE, EXTRA_TLS_DOMAINS and WEBAUTHN_RELATED_ORIGINS.
#
# Who terminates HTTPS on 443 is TLS_PROXY's choice (docs/PQ-TRANSPORT.md, "Public RPC"):
#   caddy  Fly passes 443 through as raw TCP, with a PROXY v2 header carrying the client's
#          address, to Caddy on 8443 in the machine (deploy/entrypoint.sh starts it,
#          deploy/hosted/Caddyfile configures it). Caddy offers X25519MLKEM768 first.
#   fly    Fly's edge terminates TLS (classical key exchange only, when last measured) and hands
#          the node plain HTTP: the configuration from before Caddy, and the way back from it.
# Either way ports 80 and 7070 reach the node through Fly's HTTP handler, p2p is 30300, and the
# machine's only health check is the node's /api/status on 7070: Caddy has none, so a TLS or
# certificate failure never restarts a validator.

# The port Caddy listens on in the machine (deploy/entrypoint.sh's TLS_INTERNAL_PORT default).
HOST_CHAIN_TLS_PORT=8443

# Settles TLS_PROXY and checks what it needs; prints a refusal and returns 1 otherwise.
host_chain_tls_settings() {
  # DOMAIN goes into the machine's configuration and (as TLS_DOMAIN) Caddy's verbatim: one host
  # name, whoever terminates TLS. No wildcard: the certificate is for this one name.
  case "${DOMAIN:-}" in
    *[!A-Za-z0-9.-]* | "" | .* | *. | -* | *..*) echo "DOMAIN is a bare host name, like chain.example.org, not ${DOMAIN:-nothing}" >&2; return 1 ;;
    *.*) ;;
    *) echo "DOMAIN is a bare host name, like chain.example.org, not $DOMAIN" >&2; return 1 ;;
  esac
  TLS_PROXY=${TLS_PROXY:-caddy}
  case "$TLS_PROXY" in
    fly) return 0 ;;
    caddy) ;;
    *) echo "TLS_PROXY is caddy (TLS in the machine, X25519MLKEM768 first) or fly (Fly's edge), not $TLS_PROXY" >&2; return 1 ;;
  esac
  # Optional extra host names, comma-separated (Caddy serves each like DOMAIN).
  if [ -n "${EXTRA_TLS_DOMAINS:-}" ]; then
    case "$EXTRA_TLS_DOMAINS" in
      *[!a-z0-9.,-]* | ,* | *, | *,,* | .* | *..*) echo "EXTRA_TLS_DOMAINS is comma-separated bare host names, like wallet.example.org, not $EXTRA_TLS_DOMAINS" >&2; return 1 ;;
    esac
  fi
  # Optional WebAuthn related origins, comma-separated https origins (node's /.well-known/webauthn).
  if [ -n "${WEBAUTHN_RELATED_ORIGINS:-}" ]; then
    case "$WEBAUTHN_RELATED_ORIGINS" in
      *[!a-z0-9:/.,-]*) echo "WEBAUTHN_RELATED_ORIGINS is comma-separated https origins, like https://wallet.example.org, not $WEBAUTHN_RELATED_ORIGINS" >&2; return 1 ;;
    esac
    local o
    local oifs=$IFS
    IFS=,
    for o in $WEBAUTHN_RELATED_ORIGINS; do
      case "$o" in
        https://?*) case "${o#https://}" in *[!a-z0-9.-]*) IFS=$oifs; echo "WEBAUTHN_RELATED_ORIGINS is comma-separated https origins, like https://wallet.example.org, not $WEBAUTHN_RELATED_ORIGINS" >&2; return 1 ;; esac ;;
        *) IFS=$oifs; echo "WEBAUTHN_RELATED_ORIGINS is comma-separated https origins, like https://wallet.example.org, not $WEBAUTHN_RELATED_ORIGINS" >&2; return 1 ;;
      esac
    done
    IFS=$oifs
  fi
  if [ -z "${TLS_ACME_EMAIL:-}" ]; then
    echo "TLS_ACME_EMAIL is required: the contact address of the Let's Encrypt account that issues $DOMAIN's certificate (or TLS_PROXY=fly for Fly's edge TLS, without post-quantum key exchange)" >&2
    return 1
  fi
  # It goes into the machine's configuration and Caddy's verbatim: one plain address.
  case "$TLS_ACME_EMAIL" in
    *[!A-Za-z0-9@._+-]* | *@*@* | @* | *@) echo "TLS_ACME_EMAIL must be one plain email address, got $TLS_ACME_EMAIL" >&2; return 1 ;;
    *@*) ;;
    *) echo "TLS_ACME_EMAIL must be one plain email address, got $TLS_ACME_EMAIL" >&2; return 1 ;;
  esac
}

host_chain_toml() {
  local peer_http_env pulse_exclude_env tls_env="" https_port tls_service=""
  peer_http_env=${PEER_HTTP:+"  PEER_HTTP = \"$PEER_HTTP\""}
  pulse_exclude_env=${PULSE_EXCLUDE:+"  PULSE_EXCLUDE = \"$PULSE_EXCLUDE\""}
  https_port='  [[services.ports]]
    port = 443
    handlers = ["tls", "http"]
'
  if [ "${TLS_PROXY:-caddy}" = caddy ]; then
    tls_env="
  TLS_PROXY = \"caddy\"
  TLS_DOMAIN = \"$DOMAIN\"
  TLS_ACME_EMAIL = \"$TLS_ACME_EMAIL\"${EXTRA_TLS_DOMAINS:+"
  EXTRA_TLS_DOMAINS = \"$EXTRA_TLS_DOMAINS\""}${WEBAUTHN_RELATED_ORIGINS:+"
  WEBAUTHN_RELATED_ORIGINS = \"$WEBAUTHN_RELATED_ORIGINS\""}"
    https_port=""
    tls_service="# HTTPS: 443 goes through Fly untouched (no tls handler), behind a PROXY v2 header with the
# client's address, to Caddy in the machine. No health check: Caddy isn't the machine's health.
[[services]]
  internal_port = $HOST_CHAIN_TLS_PORT
  protocol = \"tcp\"
  auto_stop_machines = \"off\"
  auto_start_machines = false
  min_machines_running = 1
  [[services.ports]]
    port = 443
    handlers = [\"proxy_proto\"]
    proxy_proto_options = { version = \"v2\" }
"
  fi
  cat <<TOML
app = "$APP"
primary_region = "$REGION"
swap_size_mb = 512
[build]
  [build.args]
    VERSION = "$VERSION"
    SHA256 = "$SHA256"
[env]
  ROLE = "validator"
  HTTP_PORT = "7070"
  P2P_PRESET = "public-nat"
  CLIENT_IP_HEADER = "fly-client-ip"
  BLOCKULA_LOG = "warn,blockula=info"$tls_env
$peer_http_env
$pulse_exclude_env
[mounts]
  source = "data"
  destination = "/data"
[[files]]
  guest_path = "/etc/blockula/genesis.json"
  local_path = "$HOSTED_DIR/genesis.json"
# The explorer and wallet: HTTPS at the domain, and plain HTTP on 7070, the address the genesis
# publishes for nodes that sync from this one.
[[services]]
  internal_port = 7070
  protocol = "tcp"
  auto_stop_machines = "off"
  auto_start_machines = false
  min_machines_running = 1
$https_port  [[services.ports]]
    port = 80
    handlers = ["http"]
    force_https = true
  [[services.ports]]
    port = 7070
    handlers = ["http"]
  [[services.http_checks]]
    path = "/api/status"
    interval = "30s"
    timeout = "5s"
    grace_period = "60s"
$tls_service[[services]]
  internal_port = 30300
  protocol = "tcp"
  auto_stop_machines = "off"
  auto_start_machines = false
  min_machines_running = 1
  [[services.ports]]
    port = 30300
[[restart]]
  policy = "on-failure"
  retries = 10
[metrics]
  port = 7070
  path = "/metrics"
[[vm]]
  size = "shared-cpu-1x"
  memory = "$VM_MEMORY"
TOML
}
