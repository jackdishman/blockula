#!/usr/bin/env bash
# The release key id is written down in five places, and they must say the same thing: either the
# key doesn't exist yet (every copy empty, the documents say "not generated yet"), or every copy is
# the same 64 hex characters. Run by CI (ops job) on every PR, so the key ceremony's PR
# (docs/OPERATIONS.md "Release key ceremony") can't fill in some copies and not others, and nobody
# can change one copy alone afterwards.
#   - node/src/release_cli.rs   BUILTIN_KEY_ID (the real build's, not the test-release-key one)
#   - scripts/install.sh        BUILTIN_KEY_ID
#   - mcp/src/release.ts        RELEASE_KEY_ID
#   - SECURITY.md               "Release key id: `<id>`"       or "Release key id: *not generated yet*"
#   - docs/OPERATIONS.md        "**Release key id:** `<id>`"   or "**Release key id:** *not generated yet*"
# It also refuses the published test keys (their seeds are in this repository) as the release key.
#   scripts/check-release-key-ids.sh [ROOT]     (ROOT: a tree to check instead of this checkout;
#                                                scripts/test-check-release-key-ids.sh passes fixtures)
set -euo pipefail
# Byte-wise matching: [0-9a-f] means those 16 characters, whatever locale the caller has.
export LC_ALL=C
ROOT=${1:-$(cd "$(dirname "$0")/.." && pwd)}
cd "$ROOT"
fail=0
bad() { echo "✗ $*" >&2; fail=1; }

RS=node/src/release_cli.rs
SH=scripts/install.sh
TS=mcp/src/release.ts
SEC=SECURITY.md
OPS=docs/OPERATIONS.md
for f in $RS $SH $TS $SEC $OPS; do [ -f "$f" ] || { echo "✗ $ROOT has no $f" >&2; exit 1; }; done

# one FILE WHAT LINES: the single line that holds a copy, or nothing (and a complaint).
one() {
  local n
  n=$(printf '%s' "$3" | grep -c . || true)
  [ "$n" = 1 ] || { bad "$1: expected one $2, found $n"; return 1; }
}
# quoted LINE: what's between the line's first pair of double quotes.
quoted() { printf '%s\n' "$1" | sed -E 's/^[^"]*"([^"]*)".*$/\1/'; }

# release_cli.rs: the constant under #[cfg(not(feature = "test-release-key"))]. The other one
# (the test build's) must stay the named test key, never a literal.
rs_lines=$(awk '
  prev == "#[cfg(not(feature = \"test-release-key\"))]" && /^pub const BUILTIN_KEY_ID: &str = / { print }
  { prev = $0 }' $RS)
rs_id=
if one $RS 'BUILTIN_KEY_ID under #[cfg(not(feature = "test-release-key"))]' "$rs_lines"; then
  if printf '%s\n' "$rs_lines" | grep -qxE 'pub const BUILTIN_KEY_ID: &str = "[^"]*";'; then rs_id=$(quoted "$rs_lines")
  else bad "$RS: BUILTIN_KEY_ID isn't a string literal: $rs_lines"; rs_id=invalid; fi
fi
[ "$(grep -c '^pub const BUILTIN_KEY_ID: &str = ' $RS || true)" = 2 ] || bad "$RS: expected two BUILTIN_KEY_ID definitions (the real build's and the test-release-key build's)"
grep -qx 'pub const BUILTIN_KEY_ID: &str = TEST_RELEASE_KEY_ID;' $RS || bad "$RS: the test-release-key build's BUILTIN_KEY_ID must be TEST_RELEASE_KEY_ID"

# Every assignment to it, however it's written (indented, single-quoted, unquoted, after export or
# a ;), except the one line that normalizes it. There must be one, and it must be the plain form.
sh_lines=$(grep -E '(^|[[:space:];])BUILTIN_KEY_ID=' $SH | grep -vxF 'BUILTIN_KEY_ID=$(hex_key "$BUILTIN_KEY_ID")' || true)
sh_id=
if one $SH 'BUILTIN_KEY_ID="…" line' "$sh_lines"; then
  if printf '%s\n' "$sh_lines" | grep -qxE 'BUILTIN_KEY_ID="[^"]*"'; then sh_id=$(quoted "$sh_lines")
  else bad "$SH: BUILTIN_KEY_ID isn't a plain double-quoted string: $sh_lines"; sh_id=invalid; fi
fi

# Every assignment or definition of it (not a comparison, not BLOCKULA_RELEASE_KEY_ID).
ts_lines=$(grep -E '(^|[^A-Za-z0-9_])RELEASE_KEY_ID[[:space:]]*(:[^=]*)?=([^=]|$)' $TS || true)
ts_id=
if one $TS 'RELEASE_KEY_ID = "…" line' "$ts_lines"; then
  if printf '%s\n' "$ts_lines" | grep -qxE 'export const RELEASE_KEY_ID = "[^"]*";'; then ts_id=$(quoted "$ts_lines")
  else bad "$TS: RELEASE_KEY_ID isn't a string literal: $ts_lines"; ts_id=invalid; fi
fi

# doc FILE LABEL LABEL_REGEX: the key id the document states after LABEL ("" for "not generated
# yet", "invalid" with a complaint for anything else, empty backticks included: only the words say
# there's no key).
doc() {
  local file=$1 label=$2 hits n rest
  n=$(grep -oE -- "$3" "$file" | grep -c . || true)
  if [ "$n" != 1 ]; then echo "✗ $file: expected one \"$label …\", found $n" >&2; echo invalid; return; fi
  hits=$(grep -oE -- "$3 (\*not generated yet\*|\`[^\`]+\`)" "$file" || true)
  rest=${hits#"$label "}
  case $rest in
    '*not generated yet*') echo "" ;;
    '`'*'`') rest=${rest#\`}; printf '%s\n' "${rest%\`}" ;;
    *) echo "✗ $file: \"$label\" isn't followed by a key id in backticks or *not generated yet*" >&2; echo invalid ;;
  esac
}
sec_id=$(doc $SEC 'Release key id:' 'Release key id:')
ops_id=$(doc $OPS '**Release key id:**' '\*\*Release key id:\*\*')
if [ "$sec_id" = invalid ] || [ "$ops_id" = invalid ]; then fail=1; fi

# Each copy: empty, or 64 lowercase hex.
check() {
  case $2 in
    "" | invalid) ;;
    *) [[ $2 =~ ^[0-9a-f]{64}$ ]] || bad "$1: \"$2\" isn't a release key id (64 lowercase hex characters)" ;;
  esac
}
check "$RS BUILTIN_KEY_ID" "$rs_id"
check "$SH BUILTIN_KEY_ID" "$sh_id"
check "$TS RELEASE_KEY_ID" "$ts_id"
check "$SEC" "$sec_id"
check "$OPS" "$ops_id"

# All the same.
show() { if [ -z "$1" ]; then echo "(none)"; else echo "$1"; fi; }
if [ "$rs_id" != "$sh_id" ] || [ "$rs_id" != "$ts_id" ] || [ "$rs_id" != "$sec_id" ] || [ "$rs_id" != "$ops_id" ]; then
  bad "the release key id copies differ; the key ceremony fills in all five together (docs/OPERATIONS.md \"Release key ceremony\"):
    $RS BUILTIN_KEY_ID: $(show "$rs_id")
    $SH BUILTIN_KEY_ID: $(show "$sh_id")
    $TS RELEASE_KEY_ID: $(show "$ts_id")
    $SEC: $(show "$sec_id")
    $OPS: $(show "$ops_id")"
fi

# The documents don't say "not generated yet" anywhere once there's a key (or the reverse: the
# check above already refuses a document that names a key the code doesn't build in).
if [ -n "$rs_id" ] && [ "$rs_id" != invalid ]; then
  for f in $SEC $OPS; do
    if grep -inF 'not generated yet' "$f" >&2; then bad "$f still says the release key is \"not generated yet\" (above), but a key id is built in"; fi
  done
fi

# The published test keys can never be the release key: the runbook test's (seed 0x5e × 32,
# TEST_RELEASE_KEY_ID) and the known-answer vector's (seed 0x07 × 32, VECTOR_KEY_ID).
for name in TEST_RELEASE_KEY_ID VECTOR_KEY_ID; do
  test_id=$(grep -E "^pub const $name: &str = \"[0-9a-f]{64}\";\$" $RS | sed -E 's/.*"([0-9a-f]{64})".*/\1/' || true)
  [ -n "$test_id" ] || { bad "$RS: no $name to compare against"; continue; }
  for id in "$rs_id" "$sh_id" "$ts_id" "$sec_id" "$ops_id"; do
    [ "$id" != "$test_id" ] || { bad "the release key id is $name ($test_id): a published test key, which anyone can sign with"; break; }
  done
done

[ $fail = 0 ] || exit 1
if [ -z "$rs_id" ]; then echo "✓ release key id: not generated yet, in all five places (release_cli.rs, install.sh, mcp release.ts, SECURITY.md, OPERATIONS.md)"
else echo "✓ release key id: $rs_id in all five places (release_cli.rs, install.sh, mcp release.ts, SECURITY.md, OPERATIONS.md)"; fi
