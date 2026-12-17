// lib/ghost/status.ts (what /api/ghost means for the wallet) and lib/explorer/ledger.ts's reading
// of Ghost Mode's transactions, shaped like the node's own answers on a `dev --ghost` chain.
// Run with `npm test -w @blockula/web`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { counterparty, deltaFor, effectsOf, GHOST_KINDS, isUnsignedGhost } from "./explorer/ledger.ts";
import { GHOST_OFF, GHOST_WARNING, ghostInfo, ghostLive, isFingerprint, memoLine, poolFill, sameFingerprint } from "./ghost/status.ts";

const RAW = {
  active: true, paused: false, paused_from: null, pause_votes: 0, pause_threshold: 1,
  pool: "7992000000", pool_cap: "1000000000000000", frontier_size: 6, nullifiers: 6,
  canonical_fee: "4000000", canonical_fee_new_account: "104000000", verify_fee: "1000000", fee_grid: "1000000",
  anchor_window: 100, circuit_id: 1, instance: "ab".repeat(32), root: "cd".repeat(32),
};

test("the wording is the brief's", () => {
  assert.equal(GHOST_OFF, "Private transfers are not yet enabled on this network.");
  assert.equal(GHOST_WARNING, "Ghost Mode isn't audited, so it's for test chains only.");
});

test("/api/ghost reads field by field; anything else isn't an answer", () => {
  const g = ghostInfo(RAW);
  assert.equal(g.active, true);
  assert.equal(g.pool, 7_992_000_000n);
  assert.equal(g.fee, 4_000_000n);
  assert.equal(g.feeNewAccount, 104_000_000n);
  assert.equal(g.frontierSize, 6);
  for (const bad of [null, "on", {}, { ...RAW, active: "true" }, { ...RAW, pool: 7 }, { ...RAW, pool: "-1" }, { ...RAW, instance: "zz" }, { ...RAW, nullifiers: -1 }, { ...RAW, canonical_fee: undefined }]) assert.equal(ghostInfo(bad), null);
});

test("live only when the node says active, on a chain that isn't mainnet", () => {
  const on = ghostInfo(RAW), off = ghostInfo({ ...RAW, active: false });
  assert.equal(ghostLive(on, "blockula-dev"), true);
  assert.equal(ghostLive(off, "blockula-dev"), false);
  assert.equal(ghostLive(null, "blockula-dev"), false);
  assert.equal(ghostLive(on, undefined), false);
  assert.equal(ghostLive(on, "blockula-1"), false);
  // A paused pool is still on: its balances show, its controls don't.
  assert.equal(ghostLive(ghostInfo({ ...RAW, paused: true, paused_from: 9 }), "blockula-dev"), true);
});

test("a fingerprint matches whole, without case or outer spaces, and never in part", () => {
  const fp = "0c6b-0014-7911-bc21-6a72";
  assert.ok(isFingerprint(fp));
  assert.ok(sameFingerprint(fp, fp));
  assert.ok(sameFingerprint(`  ${fp.toUpperCase()}\n`, fp));
  for (const typed of ["", "0c6b", fp.slice(0, -1), fp.replaceAll("-", ""), fp.replace("0c6b", "0c6c"), `${fp}-0000`, fp.replaceAll("-", " ")]) assert.equal(sameFingerprint(typed, fp), false, typed);
  // What the node reported must be a fingerprint at all: an empty one matches nothing.
  assert.equal(sameFingerprint("", ""), false);
  assert.equal(sameFingerprint("x", "x"), false);
});

test("the pool's bar and a memo's line", () => {
  assert.equal(poolFill({ pool: 0n, poolCap: 0n }), 0);
  assert.equal(poolFill({ pool: 5n, poolCap: 10n }), 50);
  assert.equal(poolFill({ pool: 50n, poolCap: 10n }), 100);
  assert.equal(memoLine("a\nb c\u0000d"), "a b c d");
  assert.equal(memoLine("x".repeat(200)).length, 121);
});

// The node's /api/tx for each ghost kind (fields as a dev --ghost chain answered them).
const bob = { address: "boo1bob", name: "bob.boo", short: "boo1bo…" };
const carol = { address: "boo1carol", name: "carol.boo", short: "boo1ca…" };
const base = { status: "finalized", height: 14, memo: "", tip: "0", nonce: 0 };
const shield = { ...base, id: "s", kind: "shield", from: bob, to: null, amount: "10000000000", fee: "1400000", signer_key: "k", summary: "bob.boo shielded 10 FANG into Ghost Mode 👻" };
const transfer = { ...base, id: "p", kind: "private_transfer", from: null, to: null, amount: null, fee: "4000000", signer_key: null, summary: "👻 a ghost transaction happened (fee 0.004 FANG)" };
const unshield = { ...base, id: "u", kind: "unshield", from: null, to: carol, amount: "2000000000", fee: "4000000", signer_key: null, summary: "👻 2 FANG left Ghost Mode for carol.boo (fee 0.004 FANG)" };

test("tags 50 to 54 are the ghost kinds; two of them are unsigned", () => {
  assert.deepEqual([...GHOST_KINDS].sort(), ["ghost_pause", "private_transfer", "set_ghost_address", "shield", "unshield"]);
  assert.deepEqual(["shield", "private_transfer", "unshield", "set_ghost_address", "ghost_pause", "transfer"].map(isUnsignedGhost), [false, true, true, false, false, false]);
});

test("a private transfer shows its fee and invents no party and no amount", () => {
  const fx = effectsOf(transfer);
  // Only the pool (its fee) is touched: no account gains or loses.
  assert.equal(fx.changes.length, 1);
  assert.equal(fx.changes[0].delta, -4_000_000n);
  assert.ok(!("name" in fx.changes[0].who) || !/\.boo$/.test(fx.changes[0].who.name ?? ""));
  assert.equal(fx.burned, 4_000_000n);
  assert.match(fx.unseen ?? "", /hidden/);
  assert.equal(counterparty(transfer, bob.address), null);
  for (const who of [bob, carol]) assert.deepEqual(deltaFor(transfer, who.address).direction, "none");
});

test("an unshield pays its public recipient the public amount, from the pool", () => {
  const fx = effectsOf(unshield);
  const to = fx.changes.find((c) => c.who.address === carol.address);
  assert.equal(to.delta, 2_000_000_000n);
  const pool = fx.changes.find((c) => c.who.address !== carol.address);
  assert.equal(pool.delta, -2_004_000_000n);
  assert.equal(deltaFor(unshield, carol.address).direction, "in");
  assert.equal(deltaFor(unshield, carol.address).delta, 2_000_000_000n);
});

test("a shield is its sender's public spend", () => {
  const d = deltaFor(shield, bob.address);
  assert.equal(d.direction, "out");
  assert.equal(d.delta, -(10_000_000_000n + 1_400_000n));
});
