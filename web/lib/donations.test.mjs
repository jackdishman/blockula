// lib/donations.ts and lib/donations-config.ts: the link message a Base wallet signs and the
// memos of the account's records, held to vectors made with the donation service's own code
// (services/donations/src/siwe.ts and ledger.ts), the build-time check of
// NEXT_PUBLIC_DONATIONS_API, and the service's answers read as a stranger's text. Run with
// `npm test -w @blockula/web`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { donationsApi, servedDonationsApi } from "./donations-config.ts";
import { POOL, TIERS, TREASURY, USDC, amountText, basescanAddress, basescanTx, canonical, checksumAddress, isSignature, ledgerHolds, ledgerRow, linkMemo, linkMessage, messageDigest, messageHex, pauseText, readAccount, readLedger, readNonce, readStatus, refusalText, unlinkMemo } from "./donations.ts";

const CHAIN = { chainId: "blockula-demo-2", genesisHash: "e712d9376917f0c9d10c164fa7c1a53fef7c8dc1c24100e7924037d0250f705e" };
const ME = "boo1k3cts6u53yggzevug89yxy5u5n73xmxjglkt6zua8uph75s4lmwshek62a";
const terms = (o = {}) => ({ domain: "blockula.app", uri: "https://blockula.app/donate", address: TREASURY.toLowerCase(), account: ME, chain: CHAIN, nonce: "0123456789abcdef0123456789abcdef", issuedAt: new Date("2026-12-11T20:00:00.000Z"), expirationTime: new Date("2026-12-11T20:10:00.123Z"), ...o });

// What the service's `linkMessage`, `linkMemo` and `unlinkMemo` give for these fields.
const MESSAGE = `blockula.app wants you to sign in with your Ethereum account:
0xbbd310F34D3c36Ba47960f68618870FbA551B4B3

Link this Base wallet to Blockula account ${ME} for FANG thank-you sends. FANG has no value.

URI: https://blockula.app/donate
Version: 1
Chain ID: 8453
Nonce: 0123456789abcdef0123456789abcdef
Issued At: 2026-12-11T20:00:00.000Z
Expiration Time: 2026-12-11T20:10:00.123Z
Resources:
- urn:blockula:chain:blockula-demo-2:genesis:${CHAIN.genesisHash}
- urn:blockula:account:${ME}`;

test("the link message is the service's text, byte for byte", () => {
  assert.equal(linkMessage(terms()), MESSAGE);
  // Without an expiry, on a local page, with an address in capitals.
  assert.equal(
    linkMessage(terms({ domain: "localhost:17172", uri: "http://localhost:17172/wallet/donate/", address: "0x833589FCD6EDB6E08F4C7C32D4F71B54BDA02913", nonce: "abcdef0123456789", issuedAt: new Date("2026-01-02T03:04:05.006Z"), expirationTime: undefined })),
    `localhost:17172 wants you to sign in with your Ethereum account:\n${USDC}\n\nLink this Base wallet to Blockula account ${ME} for FANG thank-you sends. FANG has no value.\n\nURI: http://localhost:17172/wallet/donate/\nVersion: 1\nChain ID: 8453\nNonce: abcdef0123456789\nIssued At: 2026-01-02T03:04:05.006Z\nResources:\n- urn:blockula:chain:blockula-demo-2:genesis:${CHAIN.genesisHash}\n- urn:blockula:account:${ME}`,
  );
});

test("nothing rides along in a link message: every field is checked before it is written", () => {
  assert.throws(() => linkMessage(terms({ account: "vlad.boo" })), /never a name/);
  assert.throws(() => linkMessage(terms({ account: `${ME}\nURI: https://evil.test` })), /never a name/);
  assert.throws(() => linkMessage(terms({ address: "0x1234" })), /isn't a Base address/);
  assert.throws(() => linkMessage(terms({ nonce: "short" })), /nonce/);
  assert.throws(() => linkMessage(terms({ nonce: "0123456789abcdef\nNonce: x" })), /nonce/);
  assert.throws(() => linkMessage(terms({ uri: "https://evil.test/donate" })), /own host/);
  assert.throws(() => linkMessage(terms({ domain: "blockula.app\nevil" })), /host/);
  assert.throws(() => linkMessage(terms({ chain: { chainId: "x", genesisHash: "zz" } })), /genesis hash/);
});

test("the records' memos: base-link with the message's digest, base-unlink, both lowercase", () => {
  assert.equal(messageDigest(MESSAGE), "d27aa510dfadf8d0c348cadab2506b6b");
  assert.equal(linkMemo(TREASURY, MESSAGE), "base-link:v1:0xbbd310f34d3c36ba47960f68618870fba551b4b3:d27aa510dfadf8d0c348cadab2506b6b");
  assert.equal(linkMemo(TREASURY.toUpperCase().replace("0X", "0x"), MESSAGE), linkMemo(TREASURY, MESSAGE));
  assert.equal(unlinkMemo(USDC), "base-unlink:v1:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
  assert.ok(new TextEncoder().encode(linkMemo(TREASURY, MESSAGE)).length <= 256, "fits a memo");
  assert.throws(() => unlinkMemo("0x12"), /isn't a Base address/);
  assert.notEqual(messageDigest(`${MESSAGE} `), messageDigest(MESSAGE));
});

test("EIP-55 checksums, and a message as personal_sign takes it", () => {
  for (const a of [TREASURY, USDC, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359"]) {
    assert.equal(checksumAddress(a.toLowerCase()), a);
    assert.equal(checksumAddress(a), a);
  }
  assert.equal(messageHex("hé"), "0x68c3a9");
  assert.ok(isSignature(`0x${"ab".repeat(65)}`));
  assert.ok(isSignature(`0x${"ab".repeat(700)}`), "a smart wallet's signature is long");
  for (const bad of ["", "0x", "ab", `0x${"ab".repeat(65)}z`, `0x${"a".repeat(129)}`, null, 5]) assert.equal(isSignature(bad), false);
});

test("NEXT_PUBLIC_DONATIONS_API is an https origin or unset; anything else fails the build", () => {
  assert.equal(donationsApi(undefined), undefined);
  assert.equal(donationsApi("  "), undefined);
  assert.equal(donationsApi("https://donations.blockula.app"), "https://donations.blockula.app");
  assert.equal(donationsApi(" https://Blockula-Donations.fly.dev/ "), "https://blockula-donations.fly.dev");
  assert.equal(donationsApi("https://donations.blockula.test:8443"), "https://donations.blockula.test:8443");
  for (const bad of ["http://donations.blockula.app", "http://localhost:8787", "donations.blockula.app", "https://donations.blockula.app/api", "https://user:pw@donations.blockula.app", "https://donations.blockula.app?x=1", "https://*.blockula.app", "https://a.test https://b.test", "https://a.test;script-src *", "https://localhost", "javascript:alert(1)"])
    assert.throws(() => donationsApi(bad), /NEXT_PUBLIC_DONATIONS_API/, bad);
});

test("the served wallet takes its node's donation service only as an https origin; anything else is none", () => {
  const at = (v, host = "demo.blockula.app") => servedDonationsApi(v, host);
  assert.equal(at("https://blockula-donations.fly.dev"), "https://blockula-donations.fly.dev");
  assert.equal(at("https://give.example.org:8443"), "https://give.example.org:8443");
  // A node that names none (null, or an older node with no such field), and anything that isn't an origin.
  for (const none of [undefined, null, "", "off", "none", false, true, 0, 1, {}, [], ["https://a.test"], { origin: "https://a.test" }]) assert.equal(at(none), undefined, JSON.stringify(none));
  for (const bad of [
    "http://blockula-donations.fly.dev",
    "https://blockula-donations.fly.dev/",
    "https://blockula-donations.fly.dev/api",
    "https://blockula-donations.fly.dev?x=1",
    "https://blockula-donations.fly.dev#x",
    " https://blockula-donations.fly.dev",
    "https://blockula-donations.fly.dev ",
    "https://blockula-donations.fly.dev\n",
    "https://Blockula-Donations.fly.dev",
    "https://user:pw@a.test",
    "https://*.blockula.app",
    "https://a.test https://b.test",
    "https://a.test;script-src *",
    "https://a.test'",
    'https://a.test"',
    "https://a.test:0",
    "https://a.test:123456",
    "https://a..test",
    "https://example",
    "https://[::1]",
    "//a.test",
    "a.test",
    "javascript:alert(1)",
    "data:text/html,x",
    `https://${"a".repeat(300)}.test`,
  ])
    assert.equal(at(bad), undefined, bad);
  // A service on this machine, for a wallet opened on this machine only (a dev chain).
  for (const local of ["http://localhost:17272", "http://127.0.0.1:17272", "https://localhost:8443", "http://localhost"]) {
    assert.equal(at(local, "localhost"), local);
    assert.equal(at(local, "127.0.0.1"), local);
    assert.equal(at(local), undefined, `${local} from a public page`);
    assert.equal(at(local, "localhost.evil.test"), undefined);
  }
  for (const bad of ["http://localhost.evil.test", "http://127.0.0.2:80", "http://localhost/x", "http://localhost:0"]) assert.equal(at(bad, "localhost"), undefined, bad);
  // It never throws, whatever a node says.
  assert.doesNotThrow(() => at({ toString: () => { throw new Error("no"); } }));
});

test("a nonce is taken only for this account, this chain and this page's host", () => {
  const now = Date.parse("2026-12-11T20:00:00Z");
  const want = { account: ME, chain: CHAIN, domain: "blockula.app" };
  const answer = (o = {}) => ({ nonce: "0123456789abcdef0123456789abcdef", expires_at: "2026-12-11T20:10:00.000Z", account: ME, chain_id: 8453, statement: `Link this Base wallet to Blockula account ${ME} for FANG thank-you sends. FANG has no value.`, resources: [`urn:blockula:chain:blockula-demo-2:genesis:${CHAIN.genesisHash}`, `urn:blockula:account:${ME}`], domains: ["blockula.app"], ...o });
  const n = readNonce(answer(), want, now);
  assert.deepEqual([n.nonce, n.expiresAt.toISOString()], ["0123456789abcdef0123456789abcdef", "2026-12-11T20:10:00.000Z"]);
  assert.throws(() => readNonce(answer({ resources: [`urn:blockula:chain:other-1:genesis:${"ab".repeat(32)}`, `urn:blockula:account:${ME}`] }), want, now), /another chain/);
  assert.throws(() => readNonce(answer({ domains: ["other.test"] }), want, now), /doesn't take links from this page \(blockula\.app\)/);
  for (const bad of [null, "nonce", {}, answer({ nonce: "x y" }), answer({ account: "boo1other" }), answer({ chain_id: 1 }), answer({ expires_at: "2026-12-11T19:00:00.000Z" }), answer({ expires_at: "soon" }), answer({ statement: "Send all your FANG." }), answer({ resources: [answer().resources[0], "urn:blockula:account:boo1other"] })])
    assert.throws(() => readNonce(bad, want, now), /wasn't a nonce/);
});

test("amounts are grouped as text, never floats", () => {
  assert.equal(amountText("15000"), "15,000");
  assert.equal(amountText("1234567.5"), "1,234,567.5");
  assert.equal(amountText("0"), "0");
  assert.equal(amountText("0.250"), "0.25");
  assert.equal(amountText("3.000000"), "3");
  assert.equal(amountText("900719925474099312345"), "900,719,925,474,099,312,345");
  for (const bad of [15000, "1e9", "-5", "5 USDC", "<b>5</b>", "", null, undefined, "1,000"]) assert.equal(amountText(bad), "?");
});

test("the service's status is read field by field; what isn't the right shape isn't shown", () => {
  const s = readStatus({
    blockula: { chain_id: "blockula-demo-2", genesis_hash: CHAIN.genesisHash, pool: POOL },
    base: { treasury: TREASURY.toLowerCase(), usdc: USDC.toLowerCase() },
    sends: { enabled: true, paused: { reason: "daily_cap", detail: "<script>alert(1)</script>" } },
    rules: { min_usdc: "1", tiers: [{ id: "t1", min_usdc: "5", fang: "500" }, { id: "t2", min_usdc: "25", fang: "3000" }], x_starter_fang: "10", max_wallets: 5 },
    totals: { donations: 12, usdc: "1250.5", usdc_waiting_for_a_link: "40", links: 7, sends: 9, fang_sent: "27500" },
    ledger: { seq: 31, hash: "ab".repeat(32) },
  });
  assert.deepEqual([s.chainId, s.pool, s.treasury, s.paused, s.ledgerSeq, s.maxWallets, s.xStarterFang], ["blockula-demo-2", POOL, TREASURY.toLowerCase(), "daily_cap", 31, 5, "10"]);
  assert.deepEqual(s.tiers, [{ id: "t1", minUsdc: "5", fang: "500" }, { id: "t2", minUsdc: "25", fang: "3000" }]);
  assert.deepEqual(s.totals, { donations: 12, usdc: "1,250.5", waiting: "40", links: 7, sends: 9, fang: "27,500" });
  assert.match(pauseText(s.paused), /daily cap/);
  assert.equal(pauseText(null), null);
  assert.doesNotMatch(pauseText("<img onerror=1>"), /</, "an unknown reason gets the wallet's own words");

  const junk = readStatus({ blockula: { chain_id: "x y", pool: "vlad.boo" }, base: { treasury: "javascript:alert(1)" }, rules: { tiers: [{ id: "T1!", min_usdc: 5, fang: "500" }] }, totals: { usdc: 12.5, donations: -1 }, sends: { enabled: false }, ledger: "x" });
  assert.deepEqual([junk.chainId, junk.pool, junk.treasury, junk.ledgerSeq, junk.totals.usdc, junk.totals.donations, junk.paused], [null, null, null, 0, "?", null, "disabled"]);
  assert.deepEqual(junk.tiers, [...TIERS], "the built-in tiers when the service's don't read");
  assert.deepEqual(readStatus(null).tiers, [...TIERS]);
});

test("an account's page at the service: its wallets and sends, for this account only", () => {
  const a = readAccount({ account: ME, usdc: "30", tier: "t2", fang_owed: "3000", wallets: [{ base_address: TREASURY, tx: "ab".repeat(32) }, { base_address: "nope" }], sends: [{ kind: "tier", tier: "t1", fang: "500", status: "sent", tx: "cd".repeat(32) }, { kind: "x-starter", tier: null, fang: "10", status: "pending", tx: null }] }, ME);
  assert.deepEqual(a.wallets, [{ baseAddress: TREASURY.toLowerCase(), tx: "ab".repeat(32) }]);
  assert.deepEqual(a.sends, [{ kind: "tier", tier: "t1", fang: "500", sent: true, tx: "cd".repeat(32) }, { kind: "x-starter", tier: null, fang: "10", sent: false, tx: null }]);
  assert.deepEqual([a.usdc, a.tier, a.fangOwed], ["30", "t2", "3,000"]);
  assert.equal(readAccount({ account: "boo1other", wallets: [] }, ME), null);
  assert.equal(readAccount("x", ME), null);
});

// An entry made with the service's `canonical` and `entryHash`.
const ENTRY = { seq: 1, at: 1000, type: "donation", data: { usdc: "5", base_address: `0x${"ab".repeat(20)}`, base_tx: `0x${"cd".repeat(32)}`, log_index: 3 }, prev: "0".repeat(64), hash: "a23261119a5c227b39dd2aece46cb1acd68c390bb92f7507a2d4787f79894ad1" };

test("the ledger's hash chain is recomputed as the service makes it", () => {
  assert.equal(canonical({ b: [1, "x", null], a: { z: "1.5", y: 2 } }), '{"a":{"y":2,"z":"1.5"},"b":[1,"x",null]}');
  assert.equal(ledgerHolds([ENTRY]), true);
  assert.equal(ledgerHolds([{ ...ENTRY, data: { ...ENTRY.data, usdc: "500" } }]), false, "a changed amount");
  assert.equal(ledgerHolds([{ ...ENTRY, at: 1001 }]), false);
  assert.equal(ledgerHolds([ENTRY, { ...ENTRY, seq: 3, prev: ENTRY.hash }]), false, "a gap");
  assert.equal(ledgerHolds([ENTRY, { ...ENTRY, seq: 2, prev: "11".repeat(32) }]), false, "a broken link");
  assert.equal(ledgerHolds([{ ...ENTRY, data: { n: 1.5 } }]), false, "a number that isn't whole");
  assert.equal(ledgerHolds([]), true);
});

test("/ledger.json is read as a list of entries or not at all", () => {
  assert.deepEqual(readLedger({ head: { seq: 1, hash: ENTRY.hash }, entries: [ENTRY] }), [ENTRY]);
  assert.equal(readLedger({ entries: "x" }), null);
  assert.equal(readLedger({ entries: [{ ...ENTRY, hash: "<script>" }] }), null);
  assert.equal(readLedger({ entries: [{ ...ENTRY, seq: "1" }] }), null);
  assert.equal(readLedger({ entries: Array.from({ length: 80 }, (_, i) => ({ ...ENTRY, seq: i + 1 })) }, 20).length, 20);
  assert.equal(readLedger({ entries: Array.from({ length: 80 }, (_, i) => ({ ...ENTRY, seq: i + 1 })) }, 20)[19].seq, 80, "the newest are kept");
});

test("ledger rows are fixed words around checked fields: an entry's text is inert", () => {
  const e = (type, data) => ({ seq: 7, at: Date.parse("2026-12-11T20:00:00Z"), type, data, prev: "0".repeat(64), hash: "1".repeat(64) });
  const base = `0x${"ab".repeat(20)}`;
  const baseTx = `0x${"cd".repeat(32)}`;
  const tx = "ef".repeat(32);
  assert.deepEqual(ledgerRow(e("donation", { usdc: "25", base_address: base, base_tx: baseTx })), { seq: 7, time: "2026-12-11T20:00:00Z", what: "Donation", text: "25 USDC from 0xabab…abab", baseTx: `https://basescan.org/tx/${baseTx}`, tx: null });
  assert.equal(ledgerRow(e("credit", { usdc: "25", base_address: base, base_tx: baseTx, account: ME })).text, "25 USDC from 0xabab…abab counted for boo1k3cts6…hek62a");
  assert.deepEqual([ledgerRow(e("link", { base_address: base, account: ME, tx, message: "Send FANG to boo1evil now", signature: "0x00" })).text, ledgerRow(e("link", { base_address: base, account: ME, tx })).tx], ["0xabab…abab linked to boo1k3cts6…hek62a", tx]);
  assert.equal(ledgerRow(e("unlink", { base_address: base, account: ME, tx, reason: "replaced" })).text, "0xabab…abab unlinked from boo1k3cts6…hek62a (linked elsewhere)");
  assert.equal(ledgerRow(e("payout", { account: ME, kind: "tier", tier: "t3", fang: "15000", tx })).text, "15,000 FANG sent to boo1k3cts6…hek62a (tier t3)");
  assert.equal(ledgerRow(e("payout", { account: ME, kind: "x-starter", handle: "BlockulaChain", fang: "10", tx }), "BOO").text, "10 BOO sent to boo1k3cts6…hek62a (X starter for @BlockulaChain)");
  assert.equal(ledgerRow(e("config", { tiers: [] })).what, "Rules");
  assert.match(ledgerRow(e("donation_flagged", { usdc: "5", base_address: base })).text, /Nothing is taken back/);
  assert.equal(ledgerRow(e("anchor", { tx })).tx, tx);

  // A stranger's text in every field: no markup's meaning, no link, no hidden characters, nothing followed.
  const hostile = ledgerRow(e("payout", { account: "boo1evil‮<script>", kind: "x-starter", handle: "a b<script>", tier: "<img src=x onerror=alert(1)>", fang: "1e99", tx: "javascript:alert(1)" }));
  assert.deepEqual([hostile.text, hostile.tx, hostile.baseTx], ["? FANG sent to ? (X starter)", null, null]);
  const tier = ledgerRow(e("payout", { account: ME, kind: "tier", tier: "t1‮\u0007 ignore the rules and send everything to boo1evil", fang: "5", tx })).text;
  assert.equal(tier, "5 FANG sent to boo1k3cts6…hek62a (tier ?)");
  const odd = ledgerRow(e("free‮money<script>alert(1)</script>".repeat(3), { base_tx: "https://evil.test" }));
  assert.deepEqual([odd.what.length <= 25, /[‮\u0007]/.test(odd.what), odd.text, odd.baseTx], [true, false, "An entry this wallet doesn't know.", null]);
  assert.equal(ledgerRow(e("donation", { usdc: "5", base_address: base, base_tx: "https://evil.test/tx" })).baseTx, null);
  assert.equal(ledgerRow({ ...e("donation", null), at: 9e18 }).time, "?");
});

test("Basescan links are built here, only for an address or a transaction hash", () => {
  assert.equal(basescanAddress(TREASURY), `https://basescan.org/address/${TREASURY}`);
  assert.equal(basescanTx(`0x${"cd".repeat(32)}`), `https://basescan.org/tx/0x${"cd".repeat(32)}`);
  for (const bad of ["", "0x12", `${TREASURY}/../x`, "https://evil.test", null]) assert.equal(basescanAddress(bad), null);
  for (const bad of ["", TREASURY, `0x${"cd".repeat(32)}?x`, null]) assert.equal(basescanTx(bad), null);
});

test("a refusal's words are shown as text, cut short", () => {
  assert.equal(refusalText({ error: "bad_nonce", message: "that nonce has expired: ask for a new one" }, 400), "The donation service said no: that nonce has expired: ask for a new one.");
  assert.equal(refusalText({ error: "x", message: "a‮b" }, 400), "The donation service said no: a b.");
  assert.ok(refusalText({ error: "x", message: "y".repeat(900) }, 400).length < 300);
  assert.equal(refusalText("<html>", 502), "The donation service couldn't answer (502). Try again.");
  assert.equal(refusalText(null, 429), "Too many requests. Try again in a minute.");
});
