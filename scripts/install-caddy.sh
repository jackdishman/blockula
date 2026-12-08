#!/usr/bin/env bash
# Puts the Caddy the hosted image runs (deploy/hosted/Dockerfile's CADDY_VERSION, checked against
# its CADDY_SHA256) into a directory, for checks that want the real thing on PATH: with it there,
# deploy/test-deploy.sh has Caddy read deploy/hosted/Caddyfile. The archive is the linux/amd64 one
# the image uses, so this is for CI and Linux machines; nothing is installed outside the directory.
#
#   scripts/install-caddy.sh <dir>   # then: PATH=<dir>:$PATH bash deploy/test-deploy.sh
set -euo pipefail
dir=${1:?usage: scripts/install-caddy.sh <dir>}
# A relative <dir> is relative to where this was called from, not to the repository.
case "$dir" in /*) ;; *) dir=$PWD/$dir ;; esac
cd "$(dirname "$0")/.."
VERSION=$(sed -nE 's/^ARG CADDY_VERSION=//p' deploy/hosted/Dockerfile)
SHA256=$(sed -nE 's/^ARG CADDY_SHA256=//p' deploy/hosted/Dockerfile)
[[ $VERSION =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $SHA256 =~ ^[0-9a-f]{64}$ ]] || { echo "install-caddy: deploy/hosted/Dockerfile pins no Caddy version and sha256" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/caddy.tar.gz" "https://github.com/caddyserver/caddy/releases/download/$VERSION/caddy_${VERSION#v}_linux_amd64.tar.gz"
got=$(if command -v sha256sum >/dev/null; then sha256sum "$tmp/caddy.tar.gz"; else shasum -a 256 "$tmp/caddy.tar.gz"; fi | cut -d' ' -f1)
[ "$got" = "$SHA256" ] || { echo "install-caddy: Caddy $VERSION's archive is $got, not the pinned $SHA256" >&2; exit 1; }
tar -xzf "$tmp/caddy.tar.gz" -C "$tmp" caddy
install -d "$dir"
install -m 755 "$tmp/caddy" "$dir/caddy"
echo "✓ Caddy $VERSION ($SHA256) in $dir"
