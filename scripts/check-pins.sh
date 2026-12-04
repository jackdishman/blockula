#!/usr/bin/env bash
# Supply-chain lint, run by CI (OPS-7). Fails when something can change under us without a commit:
#   - a GitHub Action referenced by tag or branch instead of a full commit SHA (+ "# vX.Y.Z")
#   - a container image without an @sha256 digest (Dockerfile, compose, workflow containers)
#   - a rust image whose version differs from rust-toolchain.toml
#   - a cargo build/test/clippy/run/install without --locked
#   - cargo features in a release, reproduction or image build, or a manifest that turns the test
#     release key's feature on by itself
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0
bad() { echo "✗ $*" >&2; fail=1; }

shopt -s nullglob
workflows=(.github/workflows/*.yml .github/workflows/*.yaml)

# Actions: owner/repo[/path]@<40 hex> # <version>. Local (./) actions are fine.
while IFS= read -r line; do
  [ -n "$line" ] || continue
  ref=$(printf '%s' "$line" | sed -E 's/^[^:]+:[0-9]+:[[:space:]]*-?[[:space:]]*uses:[[:space:]]*//')
  case $ref in
    ./*) ;;
    docker://*@sha256:*) ;;
    *@[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*" # "*)
      sha=${ref#*@}; sha=${sha%% *}
      [[ $sha =~ ^[0-9a-f]{40}$ ]] || bad "action not pinned to a full SHA: $line" ;;
    *) bad "action not pinned to a commit SHA with a version comment: $line" ;;
  esac
done < <(grep -nE '^[[:space:]]*-?[[:space:]]*uses:' "${workflows[@]}" /dev/null | sed 's/^\([^:]*:[0-9]*\):/\1:/' || true)

# Images: every FROM / image: / container: / RELEASE_IMAGE carries a digest.
while read -r where image; do
  [ -n "${image:-}" ] || continue
  [[ $image =~ @sha256:[0-9a-f]{64}$ ]] || bad "image not pinned by digest: $where $image"
done < <( {
  grep -nE '^FROM ' deploy/Dockerfile | sed -E 's/^([0-9]+):FROM ([^ ]+).*/deploy\/Dockerfile:\1 \2/'
  grep -nE '^FROM ' deploy/hosted/Dockerfile | sed -E 's/^([0-9]+):FROM ([^ ]+).*/deploy\/hosted\/Dockerfile:\1 \2/'
  grep -nE '^(RELEASE|WALLET)_IMAGE=' scripts/reproduce-release.sh | sed -E 's/^([0-9]+):[A-Z]+_IMAGE=/scripts\/reproduce-release.sh:\1 /'
  grep -noE '(image|container): *"?[^"}, ]+' deploy/monitoring/docker-compose.yml "${workflows[@]}" /dev/null \
    | grep -vF "\${{" | sed -E 's/^([^:]+:[0-9]+):(image|container): *"?/\1 /'
} || true)

# Toolchain parity: every rust image is the rust-toolchain.toml version.
channel=$(sed -nE 's/^channel = "([^"]+)"/\1/p' rust-toolchain.toml)
[[ $channel =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || bad "rust-toolchain.toml must pin an exact version, got '$channel'"
while IFS= read -r hit; do
  v=$(printf '%s' "$hit" | sed -E 's/.*rust:([0-9.]+)-.*/\1/')
  [ "$v" = "$channel" ] || bad "rust image $v != rust-toolchain.toml $channel: $hit"
done < <(grep -noE 'rust:[0-9][0-9.]*-[a-z]+' deploy/Dockerfile scripts/reproduce-release.sh "${workflows[@]}" /dev/null || true)
grep -qE 'rust:[0-9]' deploy/Dockerfile || bad "deploy/Dockerfile must build FROM a versioned rust image"

# The wallet every binary embeds is built (release.yml) and rebuilt (reproduce-release.sh) in one
# Node.js image: its export is only the same bytes there.
wallet_image=$(sed -nE 's/^WALLET_IMAGE=//p' scripts/reproduce-release.sh)
[ -n "$wallet_image" ] || bad "scripts/reproduce-release.sh has no WALLET_IMAGE"
while IFS= read -r hit; do
  [ "${hit#*container: }" = "\"$wallet_image\"" ] || bad "a node image in release.yml isn't WALLET_IMAGE ($wallet_image): $hit"
done < <(grep -nE 'container: *"node:' .github/workflows/release.yml || true)
[ "$(grep -cE 'container: *"node:' .github/workflows/release.yml)" -ge 2 ] || bad "release.yml's wallet and reproduce-wallet jobs must run in WALLET_IMAGE"

# The container embeds the same served-wallet export as release binaries.
while IFS= read -r image; do
  [ "$image" = "$wallet_image" ] || bad "Dockerfile's wallet image isn't WALLET_IMAGE ($wallet_image): $image"
done < <(sed -nE 's/^FROM (node:[^ ]+).*/\1/p' deploy/Dockerfile)
grep -qE '^FROM node:[^ ]+ AS wallet$' deploy/Dockerfile || bad "Dockerfile must build the served wallet in its pinned Node.js stage"

# The Ghost Mode prover's glue generator: scripts/install-wasm-bindgen.sh installs wasm-bindgen-cli's
# release binary by sha256, at exactly the version node/ghost-wasm/Cargo.toml pins the library at
# (the two must match, or the generated glue doesn't fit the .wasm), and CI builds with that one.
wb=$(sed -nE 's/^wasm-bindgen = "=([0-9]+\.[0-9]+\.[0-9]+)"$/\1/p' node/ghost-wasm/Cargo.toml)
[ -n "$wb" ] || bad "node/ghost-wasm/Cargo.toml must pin wasm-bindgen to an exact version (\"=x.y.z\")"
[ "$(sed -nE 's/^VERSION=//p' scripts/install-wasm-bindgen.sh)" = "$wb" ] || bad "scripts/install-wasm-bindgen.sh's VERSION isn't node/ghost-wasm/Cargo.toml's wasm-bindgen ($wb)"
grep -qE '^SHA256=[0-9a-f]{64}$' scripts/install-wasm-bindgen.sh || bad "scripts/install-wasm-bindgen.sh must pin the release's sha256"
grep -qF 'echo "$SHA256  $tmp/wasm-bindgen.tgz" | sha256sum -c -' scripts/install-wasm-bindgen.sh || bad "scripts/install-wasm-bindgen.sh must check the download against SHA256"
grep -qF 'scripts/install-wasm-bindgen.sh' .github/workflows/ci.yml || bad "ci.yml must install wasm-bindgen-cli with scripts/install-wasm-bindgen.sh"
grep -qF 'scripts/build-ghost-wasm.sh --check' .github/workflows/ci.yml || bad "ci.yml must run scripts/build-ghost-wasm.sh --check"
while IFS= read -r hit; do
  bad "wasm-bindgen-cli installed another way than scripts/install-wasm-bindgen.sh: $hit"
done < <(grep -nE 'cargo[[:space:]]+install[^#]*wasm-bindgen|releases/download/[^ ]*wasm-bindgen' "${workflows[@]}" /dev/null || true)

# The hosted chain's image (deploy/hosted/Dockerfile): both stages on a pinned base, and the Caddy
# that terminates its TLS is one release archive, by version and sha256 (the linux/amd64 line of
# that release's checksums), checked before it's unpacked. A bump changes the three lines here.
caddy_version=v2.11.9
caddy_sha256=5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb
[ "$(grep -cE '^FROM [^ ]+@sha256:[0-9a-f]{64}( AS [a-z]+)?$' deploy/hosted/Dockerfile)" = 2 ] || bad "deploy/hosted/Dockerfile must have two stages, each FROM an image pinned by digest"
[ "$(grep -cE '^FROM ' deploy/hosted/Dockerfile)" = 2 ] || bad "deploy/hosted/Dockerfile has a stage this check doesn't know"
[ "$(sed -nE 's/^ARG CADDY_VERSION=//p' deploy/hosted/Dockerfile)" = "$caddy_version" ] || bad "deploy/hosted/Dockerfile's CADDY_VERSION isn't $caddy_version"
[ "$(sed -nE 's/^ARG CADDY_SHA256=//p' deploy/hosted/Dockerfile)" = "$caddy_sha256" ] || bad "deploy/hosted/Dockerfile's CADDY_SHA256 isn't $caddy_version's ($caddy_sha256)"
# shellcheck disable=SC2016 # the Dockerfile's own text, not for this shell to expand
grep -qF 'https://github.com/caddyserver/caddy/releases/download/$CADDY_VERSION/caddy_${CADDY_VERSION#v}_linux_amd64.tar.gz' deploy/hosted/Dockerfile || bad "deploy/hosted/Dockerfile must fetch Caddy's official linux/amd64 release archive for CADDY_VERSION"
# shellcheck disable=SC2016
grep -qF 'echo "$CADDY_SHA256  /caddy.tar.gz" | sha256sum -c -' deploy/hosted/Dockerfile || bad "deploy/hosted/Dockerfile must check Caddy's archive against CADDY_SHA256"
# shellcheck disable=SC2016
grep -qF 'echo "$SHA256  /blockula.tar.gz" | sha256sum -c -' deploy/hosted/Dockerfile || bad "deploy/hosted/Dockerfile must check the release archive against SHA256"
# The image's build has that Caddy read the Caddyfile it ships.
grep -qF 'caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile' deploy/hosted/Dockerfile || bad "deploy/hosted/Dockerfile must have its Caddy read the Caddyfile at build time (caddy adapt)"
# scripts/install-caddy.sh (the same archive, for checks) takes both from the Dockerfile.
grep -qF "sed -nE 's/^ARG CADDY_SHA256=//p' deploy/hosted/Dockerfile" scripts/install-caddy.sh || bad "scripts/install-caddy.sh must take Caddy's sha256 from deploy/hosted/Dockerfile"
# shellcheck disable=SC2016
grep -qF '[ "$got" = "$SHA256" ] ||' scripts/install-caddy.sh || bad "scripts/install-caddy.sh must check the archive against that sha256"
while IFS= read -r hit; do
  bad "Caddy fetched or built another way than deploy/hosted/Dockerfile's pinned archive (scripts/install-caddy.sh for checks): $hit"
done < <(grep -nE 'caddyserver|xcaddy|install[^#]* caddy( |$)' "${workflows[@]}" deploy/*.sh deploy/Dockerfile deploy/bots/Dockerfile scripts/*.sh /dev/null | grep -vE '^scripts/(check-pins|install-caddy)\.sh:' || true)

# --locked on every cargo build/test/clippy/run/install in CI, scripts and the image.
while IFS= read -r hit; do
  printf '%s' "$hit" | grep -q -- '--locked' || bad "cargo without --locked: $hit"
done < <(grep -nE '(^|[^-])cargo (build|test|clippy|run|install)\b' "${workflows[@]}" scripts/*.sh deploy/*.sh deploy/Dockerfile /dev/null \
  | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#' | grep -vE 'echo |Build from source' || true)

# What ships is built with no cargo features: the release workflow, its build and reproduction
# scripts and the images. (`test-release-key` makes a binary trust the runbook test's published
# key, node/src/release_cli.rs.)
while IFS= read -r hit; do
  bad "a release or image build enables cargo features: $hit"
done < <(grep -nE -- '--(all-)?features|test-release-key' .github/workflows/release.yml scripts/release-build.sh scripts/reproduce-release.sh deploy/Dockerfile /dev/null 2>/dev/null || true)
# … nor by a manifest: test-release-key is named only where node/Cargo.toml defines it, so no
# `default = […]`, other feature or dependency turns it on in a plain `cargo build --release`
# (where the Rust tests that hold the built-in key to the real one are compiled out).
manifests=$(git ls-files -- Cargo.toml '*/Cargo.toml') || bad "git ls-files can't list the Cargo manifests"
while IFS= read -r hit; do
  bad "a manifest names test-release-key outside its definition (it could ship enabled): $hit"
done < <(for m in $manifests; do grep -nHF -- test-release-key "$m"; done | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#' | grep -vxE 'node/Cargo\.toml:[0-9]+:test-release-key = \[\]' || true)

# Every exactly pinned (`=`) crate is in Dependabot's solo consensus-and-crypto group, so its bumps
# never ride along in the weekly catch-all PR (audit F78).
group=$(grep -A1 -E '^[[:space:]]*consensus-and-crypto:' .github/dependabot.yml | sed -nE 's/.*patterns: *\[(.*)\].*/\1/p' | tr -d '" ' | tr ',' ' ')
[ -n "$group" ] || bad ".github/dependabot.yml has no consensus-and-crypto group patterns"
read -r -a pats <<< "$group" # (no pathname expansion: the patterns are globs)
while IFS= read -r crate; do
  [ -n "$crate" ] || continue
  hit=0
  for pat in "${pats[@]}"; do
    # shellcheck disable=SC2053 # glob match on purpose
    [[ $crate == $pat ]] && { hit=1; break; }
  done
  [ $hit = 1 ] || bad "$crate is pinned with = but isn't in dependabot.yml's consensus-and-crypto group"
done < <( {
  # The node, the Ghost Mode core, and the programs engine with its test guests (each its own
  # workspace and lockfile).
  for m in node/Cargo.toml node/ghost/Cargo.toml node/vm/Cargo.toml node/vm/guests/Cargo.toml node/vm/guests/*/Cargo.toml; do
    sed -nE 's/^([a-z0-9_-]+) *= *(\{ *version *= *)?"=[^"]+".*/\1/p' "$m"
  done
  # Table-form pins: `[dependencies.NAME]` followed by `version = "=…"`.
  awk '/^\[dependencies\./{n=$0; sub(/^\[dependencies\./, "", n); sub(/\].*/, "", n)} /^version *= *"=/{ if (n) print n } /^\[/ && !/^\[dependencies\./{n=""}' node/vendor/commonware-stream/Cargo.toml
} | grep -vx 'blockula-ghost' | sort -u)

[ $fail = 0 ] && echo "✓ pins: actions by SHA, images by digest, Caddy $caddy_version by sha256, rust $channel everywhere, cargo --locked, no features in what ships, exact crate pins in their own Dependabot group"
exit $fail
