#!/usr/bin/env bash
# Tests scripts/check-release-key-ids.sh on fixtures: copies of the five files that hold the
# release key id, edited the way the key ceremony edits them (and the ways it could go wrong).
# The fixtures start from this checkout's files with the key id taken out, so the test is the same
# before and after the ceremony.
#   bash scripts/test-check-release-key-ids.sh
set -euo pipefail
cd "$(dirname "$0")/.."
CHECK=$PWD/scripts/check-release-key-ids.sh
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
FILES="node/src/release_cli.rs scripts/install.sh mcp/src/release.ts SECURITY.md docs/OPERATIONS.md"
K=$(printf 'ab%.0s' $(seq 32))
OTHER=$(printf 'cd%.0s' $(seq 32))
TEST_KEY=7a5bbac18c21113d1468145462b95b6fb30bcc241a43b2a4174cb84dbd6792ac # seed 0x5e × 32 (published)
pass=0

# edit FILE SED…: in place, and the edit must have changed something.
edit() {
  local f=$1; shift
  cp "$f" "$f.before" && sed -E "$@" "$f.before" > "$f"
  if cmp -s "$f" "$f.before"; then echo "✗ fixture edit changed nothing in $f: $*" >&2; exit 1; fi
  rm "$f.before"
}
# set_* DIR ID: one copy of the key id ("" for none), as the ceremony's PR writes it.
set_rs() { edit "$1/node/src/release_cli.rs" -e "/^#\[cfg\(not\(feature = \"test-release-key\"\)\)\]$/{n;s/^pub const BUILTIN_KEY_ID: &str = \"[^\"]*\";$/pub const BUILTIN_KEY_ID: \&str = \"$2\";/;}" ; }
set_sh() { edit "$1/scripts/install.sh" -e "s/^BUILTIN_KEY_ID=\"[^\"]*\"$/BUILTIN_KEY_ID=\"$2\"/"; }
set_ts() { edit "$1/mcp/src/release.ts" -e "s/^export const RELEASE_KEY_ID = \"[^\"]*\";$/export const RELEASE_KEY_ID = \"$2\";/"; }
set_sec() { edit "$1/SECURITY.md" -e "s/Release key id: (\*not generated yet\*|\`[^\`]*\`)/Release key id: \`$2\`/"; }
set_ops() { edit "$1/docs/OPERATIONS.md" -e "s/\*\*Release key id:\*\* (\*not generated yet\*|\`[^\`]*\`)/**Release key id:** \`$2\`/"; }
unset_sec() { edit "$1/SECURITY.md" -e "s/Release key id: \`[^\`]*\`/Release key id: *not generated yet*/"; }
unset_ops() { edit "$1/docs/OPERATIONS.md" -e "s/\*\*Release key id:\*\* \`[^\`]*\`/**Release key id:** *not generated yet*/"; }

# The base fixture: this checkout's files, with no key id anywhere (whatever they hold today).
mkdir -p "$T/base/node/src" "$T/base/scripts" "$T/base/mcp/src" "$T/base/docs"
for f in $FILES; do cp "$f" "$T/base/$f"; done
set_rs "$T/base" "$K" && set_sh "$T/base" "$K" && set_ts "$T/base" "$K" && set_sec "$T/base" "$K" && set_ops "$T/base" "$K"
cp -R "$T/base" "$T/set"
set_rs "$T/base" "" && set_sh "$T/base" "" && set_ts "$T/base" ""
unset_sec "$T/base" && unset_ops "$T/base"

# fixture NAME FROM: a fresh copy of the "base" (no key) or "set" (key $K everywhere) fixture.
fixture() { rm -rf "${T:?}/$1" && cp -R "$T/$2" "$T/$1" && F=$T/$1; }
# expect NAME passes|fails PATTERN
expect() {
  local out code=0
  out=$(bash "$CHECK" "$F" 2>&1) || code=$?
  if { [ "$2" = passes ] && [ $code != 0 ]; } || { [ "$2" = fails ] && [ $code = 0 ]; }; then
    printf '✗ %s: expected the check to %s (exit %s)\n%s\n' "$1" "${2%es}" "$code" "$out" >&2; exit 1
  fi
  if ! printf '%s' "$out" | grep -qF -- "$3"; then printf '✗ %s: output lacks "%s"\n%s\n' "$1" "$3" "$out" >&2; exit 1; fi
  pass=$((pass + 1)); echo "✓ $1"
}

fixture agree-empty base
expect "agree-empty: no key id anywhere" passes "not generated yet, in all five places"
fixture agree-set set
expect "agree-set: the same key id in all five places" passes "release key id: $K in all five places"

# mismatch: any one copy left out, or holding another key.
for copy in rs sh ts; do
  fixture "mismatch-missing-$copy" set && "set_$copy" "$F" ""
  expect "mismatch: $copy left empty, the rest set" fails "the release key id copies differ"
  fixture "mismatch-other-$copy" set && "set_$copy" "$F" "$OTHER"
  expect "mismatch: $copy holds another key id" fails "the release key id copies differ"
  fixture "mismatch-only-$copy" base && "set_$copy" "$F" "$K"
  expect "mismatch: only $copy filled in" fails "the release key id copies differ"
done
for doc in sec ops; do
  fixture "mismatch-unset-$doc" set && "unset_$doc" "$F"
  expect "mismatch: key id built in, $doc still says not generated yet" fails "the release key id copies differ"
  fixture "mismatch-other-$doc" set && "set_$doc" "$F" "$OTHER"
  expect "mismatch: $doc names another key id" fails "the release key id copies differ"
  fixture "mismatch-only-$doc" base && "set_$doc" "$F" "$K"
  expect "mismatch: $doc names a key id nothing builds in" fails "the release key id copies differ"
done
fixture stale-text set && echo 'The release key is not generated yet.' >> "$F/SECURITY.md"
expect "a key id is set, SECURITY.md still says not generated yet elsewhere" fails 'still says the release key is "not generated yet"'

# malformed: every copy agrees, on something that isn't a key id.
for bad in "${K%??}" "${K}ab" "$(printf %s "$K" | tr a-f A-F)" "${K%?}g"; do
  fixture malformed set
  set_rs "$F" "$bad" && set_sh "$F" "$bad" && set_ts "$F" "$bad" && set_sec "$F" "$bad" && set_ops "$F" "$bad"
  expect "malformed: '${bad:0:6}…' (${#bad} characters) in all five places" fails "isn't a release key id (64 lowercase hex characters)"
done
fixture malformed-one set && set_sh "$F" "abc"
expect "malformed: install.sh holds 'abc'" fails "isn't a release key id"
fixture no-doc-statement set && edit "$F/SECURITY.md" -e 's/Release key id: /The key id is /'
expect "SECURITY.md doesn't state the key id" fails 'expected one "Release key id: …", found 0'
fixture doc-plain set && edit "$F/SECURITY.md" -e "s/Release key id: \`$K\`/Release key id: $K/"
expect "SECURITY.md states the key id outside backticks" fails "isn't followed by a key id in backticks"
fixture two-lines set && echo 'BUILTIN_KEY_ID="'"$OTHER"'"' >> "$F/scripts/install.sh"
expect "install.sh sets BUILTIN_KEY_ID twice" fails "expected one BUILTIN_KEY_ID"
fixture rs-not-literal set && edit "$F/node/src/release_cli.rs" -e "s/^pub const BUILTIN_KEY_ID: &str = \"$K\";$/pub const BUILTIN_KEY_ID: \&str = TEST_RELEASE_KEY_ID;/"
expect "release_cli.rs builds in the test key by name" fails "isn't a string literal"
fixture rs-test-literal set && edit "$F/node/src/release_cli.rs" -e "s/^pub const BUILTIN_KEY_ID: &str = TEST_RELEASE_KEY_ID;$/pub const BUILTIN_KEY_ID: \&str = \"$K\";/"
expect "release_cli.rs's test-release-key build holds a literal" fails "must be TEST_RELEASE_KEY_ID"

# Empty backticks aren't "not generated yet": with no key built in, they'd read as agreement.
for doc in sec ops; do
  fixture "empty-backticks-$doc" base && "set_$doc" "$F" ""
  expect "empty backticks in $doc, no key id built in" fails "isn't followed by a key id in backticks"
  fixture "empty-backticks-set-$doc" set && "set_$doc" "$F" ""
  expect "empty backticks in $doc, a key id built in" fails "isn't followed by a key id in backticks"
done
# A second assignment, however it's written, is seen (and the first one isn't the only one read).
for line in "  BUILTIN_KEY_ID=\"$OTHER\"" "BUILTIN_KEY_ID='$OTHER'" "BUILTIN_KEY_ID=$OTHER" "export BUILTIN_KEY_ID=$OTHER" "true;BUILTIN_KEY_ID=$OTHER"; do
  for from in base set; do
    fixture reassigned-sh $from && printf '%s\n' "$line" >> "$F/scripts/install.sh"
    expect "install.sh ($from) also has: ${line:0:24}…" fails "expected one BUILTIN_KEY_ID"
  done
done
fixture sh-single-quoted set && edit "$F/scripts/install.sh" -e "s/^BUILTIN_KEY_ID=\"$K\"$/BUILTIN_KEY_ID='$K'/"
expect "install.sh's BUILTIN_KEY_ID is single-quoted" fails "isn't a plain double-quoted string"
for line in "RELEASE_KEY_ID=\"$OTHER\";" "  RELEASE_KEY_ID  = \"$OTHER\";" "export let RELEASE_KEY_ID: string = \"$OTHER\";"; do
  fixture reassigned-ts set && printf '%s\n' "$line" >> "$F/mcp/src/release.ts"
  expect "release.ts also has: ${line:0:24}…" fails "expected one RELEASE_KEY_ID"
done
fixture ts-no-space set && edit "$F/mcp/src/release.ts" -e "s/^export const RELEASE_KEY_ID = /export const RELEASE_KEY_ID=/"
expect "release.ts's RELEASE_KEY_ID isn't written as a plain literal" fails "isn't a string literal"
fixture ts-compared set && echo 'if (RELEASE_KEY_ID === process.env.BLOCKULA_RELEASE_KEY_ID) {}' >> "$F/mcp/src/release.ts"
expect "release.ts compares RELEASE_KEY_ID elsewhere: not an assignment" passes "release key id: $K in all five places"
fixture stale-text-capital set && echo 'Not Generated Yet: the release key.' >> "$F/docs/OPERATIONS.md"
expect "a key id is set, OPERATIONS.md says Not Generated Yet" fails 'still says the release key is "not generated yet"'
# The caller's locale doesn't widen what a key id is.
fixture locale set
set_rs "$F" "${K%?}B" && set_sh "$F" "${K%?}B" && set_ts "$F" "${K%?}B" && set_sec "$F" "${K%?}B" && set_ops "$F" "${K%?}B"
for loc in en_US.UTF-8 C; do
  out=$(LC_ALL=$loc LANG=$loc bash "$CHECK" "$F" 2>&1) && { echo "✗ an upper-case key id passed under LC_ALL=$loc" >&2; exit 1; }
  printf '%s' "$out" | grep -qF "isn't a release key id" || { printf '✗ LC_ALL=%s: %s\n' "$loc" "$out" >&2; exit 1; }
  pass=$((pass + 1)); echo "✓ an upper-case key id is refused under LC_ALL=$loc"
done

# The published test key, agreed on everywhere, is still not a release key.
fixture test-key set
set_rs "$F" "$TEST_KEY" && set_sh "$F" "$TEST_KEY" && set_ts "$F" "$TEST_KEY" && set_sec "$F" "$TEST_KEY" && set_ops "$F" "$TEST_KEY"
expect "the published test key in all five places" fails "a published test key"

# And this checkout itself.
F=$PWD
expect "this checkout" passes "in all five places"

echo "✓ check-release-key-ids.sh: $pass cases"
