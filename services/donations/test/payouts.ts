// Thank-you sends, offline, against a stand-in for the Blockula chain (test/fake.ts): what is
// sent at each tier, that it is sent once whatever is replayed or crashes, the X starter, the
// caps and the circuit breaker.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TIERS, parseTiers } from "../src/config.js";
import type { Store } from "../src/db.js";
import { verifyLedger } from "../src/ledger.js";
import { quietLogger } from "../src/log.js";
import { Payouts, STARTER_MEMO, type PayoutOptions } from "../src/payouts.js";
import { FakeChain, baseAddress, booAddress, clock, credit, link, memoryStore } from "./fake.js";

const FANG = 10n ** 9n;
const OPTS: PayoutOptions = { tiers: parseTiers(DEFAULT_TIERS), starter: 10n * FANG, dailyCap: 50_000n * FANG, floor: 100n * FANG, enabled: true, anchor: false, waitMs: 0, failurePauseMs: 3_600_000 };

function setup(over: Partial<PayoutOptions> = {}, store: Store = memoryStore(), chain = new FakeChain(), now = clock()) {
  const payouts = new Payouts(store, chain, { ...OPTS, ...over }, quietLogger, now);
  return { store, chain, now, payouts };
}
/** A fresh engine over the same database and chain: the service after a restart. */
const restart = (s: { store: Store; chain: FakeChain; now: ReturnType<typeof clock> }, over: Partial<PayoutOptions> = {}) => setup(over, s.store, s.chain, s.now).payouts;
/** What ran on the chain, as [account, whole FANG]. */
const sent = (chain: FakeChain) => chain.sent.map((s) => [s.to, s.drops / FANG] as const);

const alice = booAddress("alice");
const bob = booAddress("bob");
const wallet = baseAddress("alice-wallet");
const wallet2 = baseAddress("alice-second-wallet");

test("crossing one tier sends that tier's FANG, once, with a fixed memo", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "4", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [], "under the first tier: nothing");
  credit(s.store, wallet, "1", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n]]);
  assert.equal(s.chain.sent[0].memo, `thanks:v1:${alice}:t1`);
  assert.ok(Buffer.byteLength(s.chain.sent[0].memo) < 256);
  const entry = s.store.ledger().at(-1)!;
  assert.equal(entry.type, "payout");
  const data = JSON.parse(entry.data);
  assert.deepEqual([data.account, data.kind, data.tier, data.fang, data.drops, data.memo], [alice, "tier", "t1", "500", "500000000000", `thanks:v1:${alice}:t1`]);
  assert.match(data.tx, /^[0-9a-f]{64}$/);
  verifyLedger(s.store.ledger());
});

test("crossing a higher tier sends the difference", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  await s.payouts.tick();
  credit(s.store, wallet, "20", s.now());
  await s.payouts.tick();
  credit(s.store, wallet, "75", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n], [alice, 2_500n], [alice, 12_000n]]);
  assert.deepEqual(s.chain.sent.map((x) => x.memo.split(":").at(-1)), ["t1", "t2", "t3"]);
});

test("crossing several tiers at once is one send; past the top tier nothing more is sent", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "30", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 3_000n]], "tiers 1 and 2 in one transfer");
  credit(s.store, wallet, "5000", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 3_000n], [alice, 12_000n]]);
  credit(s.store, wallet, "100000", s.now());
  await s.payouts.tick();
  await s.payouts.tick();
  assert.equal(s.chain.sent.length, 2, "the top tier is flat");
  assert.equal(s.store.tierDrops(alice), 15_000n * FANG);
});

test("donations add up across an account's linked wallets", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  link(s.store, wallet2, alice, s.now());
  credit(s.store, wallet, "3", s.now());
  credit(s.store, wallet2, "3", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n]], "3 + 3 from two wallets reaches the 5 USDC tier");
  credit(s.store, wallet2, "19", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n], [alice, 2_500n]]);
  // Another account's wallets are its own.
  link(s.store, baseAddress("bob-wallet"), bob, s.now());
  credit(s.store, baseAddress("bob-wallet"), "4", s.now());
  await s.payouts.tick();
  assert.equal(s.chain.sent.length, 2);
});

test("a donation from a wallet nobody linked waits as credit, for as long as it takes", async () => {
  const s = setup();
  credit(s.store, wallet, "100", s.now());
  await s.payouts.tick();
  s.now.advance(400 * 86_400_000);
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), []);
  assert.equal(s.store.pending(wallet), 100_000_000n, "more than a year later, still there");
  link(s.store, wallet, alice, s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 15_000n]]);
});

test("replay: the same donations processed again give one send", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "25", s.now());
  await s.payouts.tick();
  for (let i = 0; i < 3; i++) await s.payouts.tick();
  await restart(s).tick();
  s.payouts.plan();
  assert.deepEqual(sent(s.chain), [[alice, 3_000n]]);
  assert.equal(s.chain.signs, 1);
  assert.equal(s.store.ledger().filter((e) => e.type === "payout").length, 1);
});

test("the database refuses a second send for an account and a tier", () => {
  const s = setup();
  const row = { account: alice, slot: "t1", kind: "tier" as const, drops: 500n * FANG, memo: "m" };
  assert.equal(s.store.plan(row, 0), true);
  assert.equal(s.store.plan(row, 0), false);
  assert.equal(s.store.plan({ ...row, drops: 1n }, 0), false);
  assert.equal(s.store.payouts("planned").length, 1);
  assert.equal(s.store.plan({ ...row, account: bob }, 0), true, "another account's tier is its own");
  // Two services racing on one plan: both reserve, one row; both try to store a signature, one does.
  const [p] = s.store.payouts("planned");
  s.store.signed(p.id, { tx: "a", txJson: "{}", nonce: 0, validUntil: 9, day: "2026-12-11" });
  assert.throws(() => s.store.signed(p.id, { tx: "b", txJson: "{}", nonce: 1, validUntil: 9, day: "2026-12-11" }), /rebroadcast, never signed again/);
  assert.equal(s.store.payout(p.id)?.tx, "a");
});

test("a crash between signing and broadcasting: the same bytes are rebroadcast, never signed again", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  s.chain.mode = "lost"; // signed and stored; the broadcast never reaches the node
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), []);
  const [stored] = s.store.payouts("signed");
  assert.ok(stored.txJson, "the signed transaction was stored before it left");
  assert.equal(s.chain.posted[0], stored.txJson);
  assert.equal(s.payouts.pause()?.reason, "unsettled");

  // The service restarts, and the node answers again.
  s.chain.mode = "ok";
  const again = restart(s);
  await again.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n]]);
  assert.equal(s.chain.signs, 1, "one signature, ever");
  assert.deepEqual(new Set(s.chain.posted), new Set([stored.txJson]), "every broadcast was the same bytes");
  assert.ok(s.chain.posted.length >= 2);
  assert.equal(again.pause(), null);
  assert.equal(s.store.payouts("paid")[0].tx, stored.tx);
});

test("a broadcast that arrived but timed out is found, not sent again", async () => {
  const s = setup({}, memoryStore(), new FakeChain());
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  s.chain.mode = "arrives_but_times_out";
  await s.payouts.tick();
  await restart(s).tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n]]);
  assert.equal(s.chain.signs, 1);
  assert.equal(s.store.payouts("paid").length, 1);
});

test("no send is signed on top of an unsettled one", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  link(s.store, baseAddress("bob-wallet"), bob, s.now());
  credit(s.store, wallet, "5", s.now());
  credit(s.store, baseAddress("bob-wallet"), "5", s.now());
  s.chain.mode = "lost";
  await s.payouts.tick();
  await s.payouts.tick();
  assert.equal(s.chain.signs, 1, "bob's send waits for alice's to settle");
  s.chain.mode = "ok";
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n], [bob, 500n]]);
});

test("a send is signed again only once its transaction can never run: expired with its nonce unused", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  s.chain.mode = "lost";
  await s.payouts.tick();
  const first = s.store.payouts("signed")[0];
  s.chain.height = first.validUntil!; // still inside its window: it could run
  await s.payouts.tick();
  assert.equal(s.chain.signs, 1);
  assert.equal(s.store.payouts("signed")[0].tx, first.tx);
  s.chain.height = first.validUntil! + 1; // past it, nonce unused: it never ran and never will
  s.chain.mode = "ok";
  await s.payouts.tick();
  assert.equal(s.chain.signs, 2);
  assert.deepEqual(sent(s.chain), [[alice, 500n]], "paid once, by the second signature");
  assert.equal(s.store.payouts("paid")[0].attempts, 1);
  assert.notEqual(s.store.payouts("paid")[0].tx, first.tx);
});

test("a send that failed in a block is void, and signed again", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  s.chain.mode = "fails_in_block";
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), []);
  assert.equal(s.store.payouts("planned").length, 1, "back to planned: the same row, not a second one");
  s.chain.mode = "ok";
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n]]);
  assert.equal(s.chain.signs, 2);
});

test("nonce used but the transaction can't be shown: nothing is signed, every send waits for a person", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  link(s.store, baseAddress("bob-wallet"), bob, s.now());
  credit(s.store, wallet, "5", s.now());
  s.chain.mode = "arrives_but_times_out";
  s.chain.amnesia = true; // it ran, but this node can't show it
  await s.payouts.tick();
  credit(s.store, baseAddress("bob-wallet"), "5", s.now());
  s.chain.mode = "ok";
  for (let i = 0; i < 3; i++) await s.payouts.tick();
  s.chain.height += 1_000; // even long past its window
  await restart(s).tick();
  assert.equal(s.chain.signs, 1, "never signed again on a guess");
  assert.equal(s.chain.sent.length, 1, "it had in fact paid");
  const [stuck] = s.store.payouts("signed");
  assert.equal(stuck.unclear, true);
  assert.match(stuck.note ?? "", /may have paid/);
  assert.equal(s.payouts.pause()?.reason, "unsettled");
  // A person looks it up on a node that keeps every block and says it ran.
  assert.throws(() => s.payouts.resolve(stuck.id, "paid"), /needs the block/);
  s.payouts.resolve(stuck.id, "paid", 101);
  assert.throws(() => s.payouts.resolve(stuck.id, "void"), /isn't waiting/);
  s.chain.amnesia = false;
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n], [bob, 500n]]);
  assert.equal(s.payouts.pause(), null);
  assert.equal(s.store.ledger().filter((e) => e.type === "payout").length, 2);
});

test("a changed tier table never takes back, and pays the difference for tiers not sent", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  link(s.store, baseAddress("bob-wallet"), bob, s.now());
  credit(s.store, wallet, "30", s.now());
  credit(s.store, baseAddress("bob-wallet"), "5", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 3_000n], [bob, 500n]]);

  // Lowered: alice was sent 3,000 and the table now says 1,000 for her total. Nothing moves.
  const lower = parseTiers([{ id: "t1", minUsdc: "5", fang: "100" }, { id: "t2", minUsdc: "25", fang: "1000" }, { id: "t3", minUsdc: "100", fang: "2000" }]);
  await restart(s, { tiers: lower }).tick();
  assert.equal(s.chain.sent.length, 2);
  credit(s.store, wallet, "70", s.now()); // alice reaches the top tier, worth less than she has
  await restart(s, { tiers: lower }).tick();
  assert.equal(s.chain.sent.length, 2, "no send, and nothing negative");

  // Raised: bob has tier 1 already (no top-up for it), and gets the new total at the next tier.
  const raised = parseTiers([{ id: "t1", minUsdc: "5", fang: "600" }, { id: "t2", minUsdc: "25", fang: "4000" }, { id: "t3", minUsdc: "100", fang: "20000" }]);
  await restart(s, { tiers: raised }).tick();
  assert.deepEqual(sent(s.chain).slice(2), [[alice, 17_000n]], "alice: 20,000 at the top tier less the 3,000 she has; bob: tier 1 was sent");
  credit(s.store, baseAddress("bob-wallet"), "20", s.now());
  await restart(s, { tiers: raised }).tick();
  assert.deepEqual(sent(s.chain).slice(3), [[bob, 3_500n]]);
  assert.equal(s.store.tierDrops(bob), 4_000n * FANG);
});

test("a planned send whose donation was dropped before signing is forgotten", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  s.payouts.plan();
  assert.equal(s.store.payouts("planned").length, 1);
  const [d] = s.store.donations("credited");
  assert.equal(s.payouts.reorgOutcome(d), "dropped", "planned, not signed: no send depended on it");
  s.store.reorged(d, "dropped", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), []);
  assert.equal(s.store.payouts("planned").length, 0);
});

test("reorg after a send: the watcher is told to flag it, and no further send follows", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  credit(s.store, wallet, "20", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 3_000n]]);
  const [five, twenty] = s.store.donations("credited");
  assert.equal(s.payouts.reorgOutcome(twenty), "flagged", "without the 20, only 500 would have been owed");
  s.store.reorged(twenty, "flagged", s.now());
  assert.equal(s.payouts.reorgOutcome(five), "flagged", "without the 5 either, nothing would have been");
  await s.payouts.tick();
  assert.equal(s.chain.sent.length, 1, "nothing is taken back, and nothing more is sent");
  assert.equal(s.store.ledger().at(-1)!.type, "donation_flagged");
  // A reorg of a donation that changed no send is a plain drop.
  link(s.store, baseAddress("bob-wallet"), bob, s.now());
  credit(s.store, baseAddress("bob-wallet"), "30", s.now());
  await s.payouts.tick();
  credit(s.store, baseAddress("bob-wallet"), "1", s.now());
  s.store.attribute(s.now());
  assert.equal(s.payouts.reorgOutcome(s.store.donations("credited").at(-1)!), "dropped", "30 of bob's 31 USDC still owe what he was sent");
});

test("the X starter: once per account and once per handle, ever", async () => {
  const s = setup();
  assert.equal(s.payouts.starter(alice, "BlockulaChain"), "planned");
  assert.equal(s.payouts.starter(alice, "BlockulaChain"), "account_has_one");
  assert.equal(s.payouts.starter(alice, "another_handle"), "account_has_one", "a second handle doesn't earn the account a second");
  assert.equal(s.payouts.starter(bob, "blockulachain"), "handle_has_one", "X ignores case: the same handle on another account");
  assert.equal(s.payouts.starter(bob, "BLOCKULACHAIN"), "handle_has_one");
  await s.payouts.tick();
  assert.deepEqual(s.chain.sent, [{ to: alice, drops: 10n * FANG, memo: STARTER_MEMO }]);
  // After it is paid, and after a restart, still once.
  assert.equal(restart(s).starter(alice, "BlockulaChain"), "account_has_one");
  assert.equal(restart(s).starter(bob, "BlockulaChain"), "handle_has_one");
  assert.equal(s.payouts.starter(bob, "bobs_handle"), "planned");
  await s.payouts.tick();
  assert.equal(s.chain.sent.length, 2);
  const data = JSON.parse(s.store.ledger().find((e) => e.type === "payout")!.data);
  assert.deepEqual([data.kind, data.tier, data.handle, data.fang, data.memo], ["x-starter", null, "blockulachain", "10", "thanks:v1:x-starter"]);
});

test("the X starter is separate from tiers, and its amount is a setting", async () => {
  const s = setup({ starter: 25n * FANG });
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  s.payouts.starter(alice, "alice_x");
  await s.payouts.tick();
  assert.deepEqual(new Set(sent(s.chain).map(([, f]) => f)), new Set([500n, 25n]), "the starter doesn't count against the tier");
  assert.equal(setup({ starter: 0n }).payouts.starter(alice, "alice_x"), "off");
});

test("the database refuses a second X starter for an account or a handle", () => {
  const s = setup();
  const row = (account: string, handle: string) => ({ account, slot: "x-starter", kind: "x-starter" as const, handle, drops: 10n * FANG, memo: STARTER_MEMO });
  assert.equal(s.store.plan(row(alice, "h"), 0), true);
  assert.equal(s.store.plan(row(alice, "other"), 0), false, "UNIQUE (account, x-starter)");
  assert.equal(s.store.plan(row(bob, "h"), 0), false, "UNIQUE (handle, x-starter)");
  assert.equal(s.store.plan(row(bob, "bobs"), 0), true);
});

test("the daily cap pauses sends until the next UTC day; crediting goes on", async () => {
  const s = setup({ dailyCap: 3_200n * FANG });
  s.now.set("2026-12-11T22:00:00Z");
  const carol = booAddress("carol");
  for (const [w, a, usdc] of [["a", alice, "25"], ["b", bob, "5"], ["c", carol, "5"]] as const) {
    link(s.store, baseAddress(w), a, s.now());
    credit(s.store, baseAddress(w), usdc, s.now());
  }
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 3_000n]], "3,000 fits under 3,200; the next 500 doesn't");
  const pause = s.payouts.pause()!;
  assert.equal(pause.reason, "daily_cap");
  assert.equal(new Date(pause.until!).toISOString(), "2026-12-12T00:00:00.000Z");
  assert.equal(s.payouts.sentToday(), 3_000n * FANG);
  // Donations are still credited and planned meanwhile.
  credit(s.store, baseAddress("a"), "100", s.now());
  await s.payouts.tick();
  assert.equal(s.chain.sent.length, 1);
  assert.equal(s.store.total(alice), 125_000_000n);
  // The next day, sends resume up to the cap again.
  s.now.set("2026-12-12T00:00:01Z");
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain).slice(1), [[bob, 500n], [carol, 500n]]);
  assert.equal(s.payouts.pause()?.reason, "daily_cap", "alice's 12,000 is over a whole day's cap: it waits");
  assert.equal(s.payouts.sentToday(), 1_000n * FANG);
});

test("the floor pauses sends until the pool is topped up", async () => {
  const s = setup({ floor: 100n * FANG });
  s.chain.balance = 550n * FANG;
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [], "500 from 550 would leave 50, under the floor of 100");
  assert.equal(s.payouts.pause()?.reason, "floor");
  assert.equal(s.chain.signs, 0, "nothing was signed");
  s.chain.balance = 10_000n * FANG;
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n]]);
  assert.equal(s.payouts.pause(), null);
});

test("three sends in a row that could never run pause sends for an hour", async () => {
  const s = setup();
  for (const w of ["a", "b", "c", "d"]) {
    link(s.store, baseAddress(w), booAddress(w), s.now());
    credit(s.store, baseAddress(w), "5", s.now());
  }
  s.chain.mode = "fails_in_block";
  await s.payouts.tick();
  assert.equal(s.chain.signs, 3);
  const pause = s.payouts.pause()!;
  assert.equal(pause.reason, "failures");
  assert.equal(pause.until, s.now() + 3_600_000);
  await s.payouts.tick();
  assert.equal(s.chain.signs, 3, "paused");
  s.chain.mode = "ok";
  s.now.advance(3_600_001);
  await s.payouts.tick();
  assert.equal(s.chain.sent.length, 4);
  assert.equal(s.payouts.pause(), null);
});

test("a send the node refuses (the session key's own limit) is never doubled", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  s.chain.mode = "refuse";
  await s.payouts.tick();
  await s.payouts.tick();
  assert.equal(s.chain.signs, 1, "refused, but its window is open: the same bytes, no new signature");
  assert.match(s.store.payouts("signed")[0].note ?? "", /refused: session key limit reached/);
  s.chain.height += s.chain.validFor + 1;
  await s.payouts.tick(); // past its window, nonce unused: void, and signed again (refused again)
  assert.equal(s.chain.signs, 2);
  assert.deepEqual(sent(s.chain), []);
  s.chain.mode = "ok";
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n]]);
});

test("sends wait while the node isn't ready, the key isn't a session key, or they are switched off", async () => {
  const s = setup();
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  s.chain.down = { reason: "node", detail: "halted" };
  await s.payouts.tick();
  assert.equal(s.payouts.pause()?.reason, "node");
  s.chain.down = { reason: "key", detail: "the key file holds an owner key" };
  await s.payouts.tick();
  assert.equal(s.payouts.pause()?.reason, "key");
  assert.equal(s.chain.signs, 0);
  s.chain.down = null;
  const off = restart(s, { enabled: false });
  await off.tick();
  assert.equal(off.pause()?.reason, "disabled");
  assert.equal(s.store.payouts("planned").length, 1, "still planned");
  // Base couldn't be read this round: nothing new is signed either.
  await s.payouts.tick(false);
  assert.equal(s.chain.signs, 0);
  await s.payouts.tick();
  assert.deepEqual(sent(s.chain), [[alice, 500n]]);
  assert.equal(s.payouts.pause(), null);
});

test("the ledger head anchor is off by default; on, it is a 0-value record once a day", async () => {
  const off = setup();
  link(off.store, wallet, alice, off.now());
  credit(off.store, wallet, "5", off.now());
  await off.payouts.tick();
  assert.equal(off.chain.sent.length, 1);

  const s = setup({ anchor: true });
  link(s.store, wallet, alice, s.now());
  credit(s.store, wallet, "5", s.now());
  await s.payouts.tick();
  const anchor = s.chain.sent.find((x) => x.drops === 0n)!;
  // The head when it was planned: the last entry before the round's own payout.
  const head = s.store.ledger().filter((e) => e.type !== "payout" && e.type !== "anchor").at(-1)!;
  assert.deepEqual([anchor.to, anchor.memo], [s.chain.pool, `ledger:v1:${head.seq}:${head.hash}`], "the pool sends itself 0 with the head in the memo");
  assert.ok(Buffer.byteLength(anchor.memo) < 256);
  assert.equal(s.store.ledger().at(-1)!.type, "anchor");
  credit(s.store, wallet, "20", s.now());
  await s.payouts.tick();
  await s.payouts.tick();
  assert.equal(s.chain.sent.filter((x) => x.drops === 0n).length, 1, "once a day");
  s.now.advance(86_400_000);
  await s.payouts.tick();
  assert.equal(s.chain.sent.filter((x) => x.drops === 0n).length, 2);
  assert.equal(s.payouts.sentToday(), 0n, "an anchor moves nothing and counts for nothing");
  verifyLedger(s.store.ledger());
});
