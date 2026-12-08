#!/usr/bin/env bash
# The Blockula release key ceremony (docs/OPERATIONS.md "Release key ceremony"): generates the
# ML-DSA-65 release key on the offline signing machine, into a directory on the mounted encrypted
# drive, and prints its key id and the edits that publish it. It never prints the key's seed, and
# nothing here reads the key file except `blockula`. Beside the key it leaves the key's revocation
# statement, signed now (revocation.txt, revocation.txt.sig): what you publish if the key is ever
# compromised, and can still publish if every copy of the key is lost. It isn't secret, but
# publishing it ends the key, so it stays offline until then.
#
# It needs only bash, the system tools and a `blockula` you verified before carrying it over
# (docs/OPERATIONS.md "To an offline machine"): no checkout, no npm tree. Carry this one file over
# with the binary, and note both SHA-256s in the ceremony issue.
#
#   release-key-ceremony.sh --out /Volumes/RELEASE-A            generate release-key.json there
#   release-key-ceremony.sh --check /Volumes/RELEASE-B/release-key.json --key-id <id>
#                                                               a copy (or the key, months later)
#                                                               still is that key and still signs
#   release-key-ceremony.sh --test-key [--out DIR]              a dry run with a throwaway key
#
# Options:
#   --out DIR          an existing directory for the key file (the encrypted drive's mount point).
#                      The key file (and revocation.txt, revocation.txt.sig) must not exist yet:
#                      a key is never overwritten.
#   --name FILE        the key file's name in DIR [release-key.json]
#   --bin PATH         the blockula to use [blockula on PATH]
#   --check FILE       check an existing key file instead of generating one (with --key-id)
#   --key-id ID        the key id --check must find
#   --allow-network    go on although a network interface looks up (the check is best-effort)
#   --test-key         dry run: a throwaway key, in a temporary directory that's removed (or in
#                      --out DIR, where it's left for you to look at). Never embed its key id.
set -euo pipefail
umask 077

OUT= NAME=release-key.json BIN= CHECK= WANT_ID= ALLOW_NET= TEST=
# A key id: 64 lowercase hex characters, spelled out (a range like a-f takes in other characters
# under some locales).
HEX64='^[0123456789abcdef]{64}$'
usage() { sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; }
die() { echo "✗ $*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case $1 in
    --out) [ $# -ge 2 ] || die "--out needs a directory"; OUT=$2; shift 2 ;;
    --name) [ $# -ge 2 ] || die "--name needs a file name"; NAME=$2; shift 2 ;;
    --bin) [ $# -ge 2 ] || die "--bin needs a path"; BIN=$2; shift 2 ;;
    --check) [ $# -ge 2 ] || die "--check needs a key file"; CHECK=$2; shift 2 ;;
    --key-id) [ $# -ge 2 ] || die "--key-id needs a key id"; WANT_ID=$2; shift 2 ;;
    --allow-network) ALLOW_NET=1; shift ;;
    --test-key | --dry-run) TEST=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown argument $1 (--help)" ;;
  esac
done
case $NAME in */* | .* | "") die "--name is a file name in --out's directory, got '$NAME'" ;; esac
if [ -n "$CHECK" ]; then
  [ -z "$OUT" ] && [ -z "$TEST" ] || die "--check checks an existing key file: it takes --key-id, not --out or --test-key"
  [[ $WANT_ID =~ $HEX64 ]] || die "--check needs --key-id <the release key id, 64 lowercase hex characters>"
  [ -f "$CHECK" ] || die "no key file at $CHECK"
else
  [ -z "$WANT_ID" ] || die "--key-id goes with --check"
  [ -n "$OUT" ] || [ -n "$TEST" ] || die "give --out <a directory on the mounted encrypted drive> (or --test-key for a dry run; --help)"
fi

if [ -z "$BIN" ]; then BIN=$(command -v blockula || true); fi
[ -n "$BIN" ] && [ -x "$BIN" ] || die "no blockula to run: put the verified binary on PATH or pass --bin"
VERSION=$("$BIN" --version) || die "$BIN doesn't run here"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

step() { echo; echo "── $*"; }

# 1. Offline? Best-effort: a default route (IPv4 or IPv6, which is also how a tunnel shows), or an
# interface other than loopback that's up. Each listing is read to its end (awk, not grep -q): a
# reader that stops at the first match can kill the writer, and under pipefail that would read as
# "offline".
online() {
  if command -v ip > /dev/null 2>&1; then
    [ -z "$(ip route show default 2> /dev/null)" ] || return 0
    [ -z "$(ip -6 route show default 2> /dev/null)" ] || return 0
    if ip -o link show up 2> /dev/null | awk '!/ lo:/ && /state UP/ { up = 1 } END { exit !up }'; then return 0; fi
    return 1
  fi
  if command -v route > /dev/null 2>&1; then
    if route -n get default > /dev/null 2>&1; then return 0; fi
    if route -n get -inet6 default > /dev/null 2>&1; then return 0; fi
  fi
  if command -v ifconfig > /dev/null 2>&1 && ifconfig 2> /dev/null | awk '/status: active/ { up = 1 } END { exit !up }'; then return 0; fi
  return 1
}
step "1. The machine"
echo "$VERSION ($BIN)"
if command -v sha256sum > /dev/null 2>&1; then echo "SHA-256 of that binary: $(sha256sum "$BIN" | cut -d' ' -f1)"
elif command -v shasum > /dev/null 2>&1; then echo "SHA-256 of that binary: $(shasum -a 256 "$BIN" | cut -d' ' -f1)"; fi
echo "  Compare it with the one you wrote down when you verified the binary, before going on."
if online; then
  if [ -n "$TEST" ]; then echo "(a network interface is up: fine for a dry run, never for the real ceremony)"
  elif [ -n "$ALLOW_NET" ]; then echo "⚠️  A network interface looks up, and you passed --allow-network. The release key must never be on a machine that's online."
  else die "a network interface looks up. The release key is generated and used only on a machine that's offline: unplug the cable, turn Wi-Fi and Bluetooth off, and run this again. (If this check is wrong about this machine, --allow-network goes on.)"; fi
else
  echo "✓ no network interface looks up (a best-effort check: you know whether this machine is offline)"
fi

step "2. This blockula signs the known-answer vector"
"$BIN" release selftest

# sign_and_verify KEYFILE ID: the key signs a throwaway file, and the signature verifies against
# ID and against nothing else. The file's first line makes it nothing a release, a rotation or a
# revocation could be.
sign_and_verify() {
  local key=$1 id=$2 f=$WORK/ceremony-test.txt
  printf '# blockula-release-key-ceremony test\n%s  ceremony-test\n' "$(printf '0%.0s' $(seq 64))" > "$f"
  "$BIN" release sign --key "$key" "$f" > "$f.sig" 2> /dev/null || die "the key couldn't sign a test file"
  grep -q "\"key_id\":\"$id\"" "$f.sig" || die "the test signature doesn't carry key id $id"
  # (A pin file of the ceremony's own, which doesn't exist: this machine's pin isn't consulted.)
  "$BIN" release verify --key-id "$id" --pin-file "$WORK/no-pin" --sig "$f.sig" "$f" > /dev/null 2>&1 || die "the test signature doesn't verify against key id $id"
  echo "tampered" >> "$f"
  if "$BIN" release verify --key-id "$id" --pin-file "$WORK/no-pin" --sig "$f.sig" "$f" > /dev/null 2>&1; then die "a changed file verified under the test signature"; fi
  rm -f "$f" "$f.sig"
  echo "✓ the key signed a test file, the signature verifies against $id, and a changed file doesn't"
}
# key_id_of KEYFILE: prints the key id, and only that.
key_id_of() {
  local id
  id=$("$BIN" release keyid --key "$1") || die "couldn't read the key id of $1"
  [[ $id =~ $HEX64 ]] || die "blockula release keyid didn't print a key id"
  printf '%s\n' "$id"
}
# private FILE: the file is the owner's alone (mode 600).
mode_of() { stat -c %a "$1" 2> /dev/null || stat -f %Lp "$1" 2> /dev/null || echo unknown; }
private() {
  local mode
  mode=$(mode_of "$1")
  [ "$mode" = 600 ] || die "$1 has mode $mode, not 600"
}

if [ -n "$CHECK" ]; then
  step "3. The key file $CHECK"
  ID=$(key_id_of "$CHECK")
  [ "$ID" = "$WANT_ID" ] || die "$CHECK is key $ID, not $WANT_ID: this isn't a copy of the release key"
  echo "✓ it's release key $ID"
  private "$CHECK" && echo "✓ mode 600"
  step "4. It signs"
  sign_and_verify "$CHECK" "$ID"
  REV=$(dirname "$CHECK")/revocation.txt
  step "5. The revocation statement beside it"
  if [ -f "$REV" ] && [ -f "$REV.sig" ]; then
    "$BIN" release verify --revocation "$REV" --revocation-sig "$REV.sig" > "$WORK/rev.out" 2>&1 || die "$REV doesn't verify"
    grep -qF "revokes release key $ID," "$WORK/rev.out" || die "$REV revokes another key than $ID"
    echo "✓ $REV is a revocation of $ID, signed by it (still unpublished, as it should be)"
  else
    echo "⚠️  no revocation.txt and revocation.txt.sig beside $CHECK: if this key is ever lost, nothing can revoke it. Sign one while you have the key (docs/OPERATIONS.md \"If the release key is lost or compromised\")."
  fi
  echo
  echo "✓ $CHECK is a working copy of release key $ID."
  exit 0
fi

if [ -n "$TEST" ] && [ -z "$OUT" ]; then OUT=$WORK/drive && mkdir "$OUT"; fi
[ -d "$OUT" ] || die "--out $OUT isn't an existing directory: mount the encrypted drive first (this script doesn't create it, so a typo can't put the key on the system disk)"
KEY=$OUT/$NAME
REV=$OUT/revocation.txt
for f in "$KEY" "$REV" "$REV.sig"; do
  [ ! -e "$f" ] && [ ! -L "$f" ] || die "$f exists already: a key is never overwritten. If the ceremony was interrupted, look at what's there before removing anything"
done

# The drive's filesystem must keep file modes (ext4, APFS; not exFAT or FAT), checked before there's
# a key: on one that doesn't, the key file would be readable by every account on this machine.
# A mode must change when it's set and read back as set, both ways: a FAT drive mounted with
# fmask=0077 shows every file as 600 whatever chmod says, and some refuse chmod outright.
PROBE=$OUT/.ceremony-probe-$$
(set -o noclobber && : > "$PROBE") || die "can't write to $OUT"
chmod 640 "$PROBE" 2> /dev/null || true
probe_wide=$(mode_of "$PROBE")
chmod 600 "$PROBE" 2> /dev/null || true
probe_mode=$(mode_of "$PROBE")
rm -f "$PROBE"
[ "$probe_wide" = 640 ] && [ "$probe_mode" = 600 ] || die "$OUT doesn't keep file modes (a new file there has mode $probe_wide after chmod 640 and $probe_mode after chmod 600): format the encrypted drive with a filesystem that does (ext4, APFS), not exFAT or FAT. No key was generated"

step "3. Generating the key into $KEY"
[ -z "$TEST" ] || echo "(DRY RUN: a throwaway key. Never embed or publish its key id.)"
# keygen prints the key file (address and seed) on stdout: it goes into the file and nowhere else.
# noclobber: the redirect fails if the file appeared meanwhile.
if ! (set -o noclobber && "$BIN" keygen > "$KEY"); then
  # (Only an empty file is removed: never anything that could be a key.)
  if [ -f "$KEY" ] && [ ! -s "$KEY" ]; then rm -f "$KEY"; fi
  die "blockula keygen failed, or $KEY appeared meanwhile; no key was generated"
fi
chmod 600 "$KEY"
private "$KEY"
[ -s "$KEY" ] || die "$KEY is empty"
sync 2> /dev/null || true
echo "✓ written, mode 600 (the seed was never shown; don't open the file to look)"

step "4. Its key id"
ID=$(key_id_of "$KEY")
echo "Release key id: $ID"

step "5. It signs"
sign_and_verify "$KEY" "$ID"

step "6. Its revocation statement, signed now and kept for the day it's needed"
# The statement can't be signed once the key is gone, so it's signed while the key is at hand.
(set -o noclobber && printf '# blockula-release-key-revocation\nrevoked %s\n' "$ID" > "$REV") || die "couldn't write $REV"
(set -o noclobber && "$BIN" release sign --key "$KEY" "$REV" > "$REV.sig" 2> /dev/null) || die "couldn't sign $REV"
"$BIN" release verify --revocation "$REV" --revocation-sig "$REV.sig" > /dev/null || die "the revocation statement doesn't verify"
chmod 600 "$REV" "$REV.sig"
# Again, now that the statement is written too: all three files are on the drive before it's unmounted.
sync 2> /dev/null || true
echo "✓ $REV and $REV.sig: a revocation of $ID, signed by it"
echo "  Publishing them ends this key for every operator who records them. Keep them offline."

step "7. What to do now"
if [ -n "$TEST" ]; then
  echo "DRY RUN: this was a throwaway key. The steps below are what the real ceremony prints; don't do them with $ID."
  echo
fi
cat << EOF
a. Write the key id down on paper, and in the ceremony issue once you're back online:
     $ID

b. Make the second copy, on the second encrypted drive (it will live somewhere else). With both
   drives mounted:
     cp -p "$KEY" "$REV" "$REV.sig" <second drive>/
   then check the copy itself, by signing with it:
     "$0" --check "<second drive>/$NAME" --key-id $ID
   Put revocation.txt and revocation.txt.sig (never the key) on a third stick too, for a third
   place: they're what you publish if both drives are ever gone.
   Unmount both drives before this machine is ever online again. No third copy of the key, nothing unencrypted,
   nothing in a password manager, a cloud drive or a GitHub secret.

c. The embed PR (on an online machine; the key never leaves the drives). Exactly these edits:
     node/src/release_cli.rs   under #[cfg(not(feature = "test-release-key"))]:
         pub const BUILTIN_KEY_ID: &str = "$ID";
     scripts/install.sh
         BUILTIN_KEY_ID="$ID"
     mcp/src/release.ts
         export const RELEASE_KEY_ID = "$ID";
     SECURITY.md               "Verifying releases": after "Release key id:", in place of the placeholder
         \`$ID\`
     docs/OPERATIONS.md        "The release key": after "**Release key id:**", in place of the placeholder
         \`$ID\`
     (and reword the sentences beside them that say the key doesn't exist yet)
   Then, in the checkout:
     scripts/check-release-key-ids.sh
   It must print this key id for all five places. CI runs it too.

d. Publish the key id where GitHub has no say, from your own accounts, and check that each shows
   the same 64 characters: the website, the operators' channel, the project's social accounts.

e. Sign the first release with it (docs/OPERATIONS.md "How a release is made", step 4), and put
   the periodic check in your calendar (docs/OPERATIONS.md "Release key ceremony").
EOF
