// The Base watcher against a stand-in for Base (test/fake.ts): confirmations, the cursor, the
// exact filter, the two endpoints' cross-check, replays and reorganizations. No real endpoint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RpcError } from "../src/base.js";
import { TREASURY, USDC } from "../src/config.js";
import type { Donation, Store } from "../src/db.js";
import { verifyLedger } from "../src/ledger.js";
import { quietLogger } from "../src/log.js";
import { parseUsdc } from "../src/tiers.js";
import { DisagreeError, Watcher, type WatcherOptions } from "../src/watcher.js";
import type { BaseRpc } from "../src/base.js";
import { FakeBase, baseAddress, booAddress, clock, link, memoryStore } from "./fake.js";

const OPTS: WatcherOptions = { chainId: 8453, token: USDC.toLowerCase(), to: TREASURY.toLowerCase(), startBlock: 1000, confirmations: 30, window: 2000, reorgWatchBlocks: 200, minMicroUsdc: parseUsdc("1") };
const alice = baseAddress("alice");
const bob = baseAddress("bob");

function setup(over: Partial<WatcherOptions> = {}, decide: (d: Donation) => "dropped" | "flagged" = () => "dropped", rpcs?: (base: FakeBase) => [BaseRpc, BaseRpc], store: Store = memoryStore(), base = new FakeBase()) {
  const now = clock();
  const watcher = new Watcher(rpcs ? rpcs(base) : [base.rpc("a"), base.rpc("b")], store, { ...OPTS, ...over }, decide, quietLogger, now);
  return { base, store, watcher, now };
}
const credited = (store: Store) => store.donations("credited").map((d) => [d.from, d.microUsdc]);
const types = (store: Store) => store.ledger().map((e) => e.type);

test("a donation is credited once it has 30 confirmations, and not before", async () => {
  const { base, store, watcher } = setup();
  const log = base.donate(alice, "5");
  base.mine(29);
  await watcher.poll();
  assert.deepEqual(credited(store), [], "29 confirmations: not read yet");
  assert.equal(store.cursor()?.next, log.blockNumber, "the cursor stops under the unconfirmed block");
  base.mine(1);
  await watcher.poll();
  assert.deepEqual(credited(store), [[alice, 5_000_000n]]);
  assert.equal(store.cursor()?.next, log.blockNumber + 1);
  const [entry] = store.ledger();
  assert.equal(entry.type, "donation");
  assert.deepEqual(JSON.parse(entry.data), { base_tx: log.transactionHash, log_index: 3, base_address: alice, usdc: "5", micro_usdc: "5000000", block: log.blockNumber, block_hash: base.hash(log.blockNumber) });
});

test("the sender is the log's from (the token owner), in lowercase", async () => {
  const { base, store, watcher } = setup();
  base.donate(`0x${alice.slice(2).toUpperCase()}`, "7.25");
  base.mine(30);
  await watcher.poll();
  assert.deepEqual(credited(store), [[alice, 7_250_000n]]);
});

test("transfers under the minimum are not recorded at all", async () => {
  const { base, store, watcher } = setup();
  base.donate(alice, "0.999999");
  base.donate(bob, "1");
  base.donate(alice, "0.5");
  base.mine(30);
  await watcher.poll();
  assert.deepEqual(credited(store), [[bob, 1_000_000n]]);
  assert.equal(store.donations("seen").length + store.donations("dropped").length, 0);
  assert.equal(store.pending(alice), 0n, "and they never add up to anything");
});

test("only USDC's own Transfer to the treasury counts", async () => {
  // An honest endpoint filters by token, topic and recipient: lookalikes never come back.
  const { base, store, watcher } = setup();
  base.donate(alice, "100", { token: baseAddress("fake-usdc") });
  base.donate(alice, "100", { to: baseAddress("someone-else") });
  base.mine(30);
  await watcher.poll();
  assert.deepEqual(credited(store), []);
  assert.equal(base.calls.eth_getLogs, 2);
});

test("an endpoint that answers with a log outside the filter is refused whole", async () => {
  const lookalikes: [string, (log: Record<string, unknown>) => Record<string, unknown>][] = [
    ["isn't the token's", (l) => ({ ...l, address: baseAddress("fake-usdc") })],
    ["isn't to the treasury", (l) => ({ ...l, topics: [(l.topics as string[])[0], (l.topics as string[])[1], `0x${"0".repeat(24)}${baseAddress("thief").slice(2)}`] })],
    ["isn't a Transfer", (l) => ({ ...l, topics: [`0x${"8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925"}`, ...(l.topics as string[]).slice(1)] })],
    ["isn't a Transfer", (l) => ({ ...l, topics: [...(l.topics as string[]), `0x${"0".repeat(64)}`] })],
    ["was removed", (l) => ({ ...l, removed: true })],
    ["is outside the blocks asked for", (l) => ({ ...l, blockNumber: "0x1" })],
    ["has no amount", (l) => ({ ...l, data: "0x" })],
  ];
  for (const [why, lie] of lookalikes) {
    const liar = (base: FakeBase) => base.rpc("liar", (method, result) => (method === "eth_getLogs" ? (result as Record<string, unknown>[]).map(lie) : result));
    const { base, store, watcher } = setup({}, undefined, (b) => [liar(b), liar(b)]);
    base.donate(alice, "100");
    base.mine(30);
    await assert.rejects(watcher.poll(), (e: unknown) => e instanceof RpcError && e.message.includes(why), why);
    assert.equal(store.cursor(), null, "nothing recorded, cursor not moved");
    assert.deepEqual(credited(store), []);
  }
});

test("the same logs twice give one credit", async () => {
  const { base, store, watcher } = setup();
  base.donate(alice, "5");
  base.donate(bob, "25");
  base.mine(30);
  await watcher.poll();
  await watcher.poll();
  // Read everything again from the start, as after a restored cursor.
  store.setCursor(OPTS.startBlock, null);
  await watcher.poll();
  assert.deepEqual(credited(store), [[alice, 5_000_000n], [bob, 25_000_000n]]);
  assert.deepEqual(types(store), ["donation", "donation"]);
});

test("the database refuses the same (chain, tx, log index) twice", () => {
  const store = memoryStore();
  const log = { txHash: "0xaa", logIndex: 1, blockNumber: 5, blockHash: "0xbb", from: alice, microUsdc: 5_000_000n };
  assert.equal(store.ingest([log, log], 6, "0xbb", 0), 1);
  assert.equal(store.ingest([log], 6, "0xbb", 0), 0);
  assert.equal(store.ingest([{ ...log, logIndex: 2 }], 6, "0xbb", 0), 1, "another log of the same transaction is another donation");
  assert.equal(store.donations("seen").length, 2);
});

test("the cursor is kept in the database: a restarted watcher goes on from it", async () => {
  const first = setup();
  first.base.donate(alice, "5");
  first.base.mine(30);
  await first.watcher.poll();
  const next = first.store.cursor()!.next;
  const logsBefore = first.base.calls.eth_getLogs;
  first.base.donate(bob, "25");
  first.base.mine(30);
  const second = setup({}, undefined, undefined, first.store, first.base);
  await second.watcher.poll();
  assert.equal(first.base.calls.eth_getLogs, logsBefore + 2, "one window, asked of both endpoints");
  assert.ok(second.store.cursor()!.next > next);
  assert.deepEqual(credited(second.store), [[alice, 5_000_000n], [bob, 25_000_000n]]);
});

test("long ranges are read in windows", async () => {
  const { base, store, watcher } = setup({ window: 100 });
  base.donate(alice, "5");
  base.mine(450);
  base.donate(bob, "5");
  base.mine(30);
  await watcher.poll();
  assert.deepEqual(credited(store), [[alice, 5_000_000n], [bob, 5_000_000n]]);
  assert.equal(base.calls.eth_getLogs, 2 * 5, "five windows of at most 100 blocks");
  assert.equal(store.cursor()?.next, base.head - 30 + 1);
});

test("both endpoints must be on Base", async () => {
  const { base, watcher, store } = setup({}, undefined, (b) => [b.rpc("a"), b.rpc("other-chain", (m, r) => (m === "eth_chainId" ? "0x1" : r))]);
  base.donate(alice, "5");
  base.mine(30);
  await assert.rejects(watcher.poll(), /other-chain is on chain 1, not 8453/);
  assert.equal(store.cursor(), null);
});

test("the two endpoints are cross-checked: a different block hash stops the cursor", async () => {
  let lying = true;
  const { base, store, watcher } = setup({}, undefined, (b) => [b.rpc("a"), b.rpc("b", (m, r) => (lying && m === "eth_getBlockByNumber" && r ? { ...(r as object), hash: `0x${"11".repeat(32)}` } : r))]);
  base.donate(alice, "5");
  base.mine(30);
  await assert.rejects(watcher.poll(), DisagreeError);
  assert.equal(store.cursor(), null);
  assert.deepEqual(credited(store), []);
  assert.match(watcher.state.lastError ?? "", /disagree on block/);
  lying = false;
  await watcher.poll();
  assert.deepEqual(credited(store), [[alice, 5_000_000n]], "once they agree, the donation is credited");
  assert.equal(watcher.state.lastError, null);
});

test("the two endpoints are cross-checked: different logs stop the cursor", async () => {
  const cases: [string, (logs: Record<string, unknown>[]) => unknown][] = [
    ["one endpoint leaves the donation out", () => []],
    ["one endpoint inflates the amount", (logs) => logs.map((l) => ({ ...l, data: `0x${(10n ** 12n).toString(16).padStart(64, "0")}` }))],
    ["one endpoint invents a donation", (logs) => [...logs, { ...logs[0], transactionHash: `0x${"22".repeat(32)}` }]],
  ];
  for (const [what, lie] of cases) {
    const { base, store, watcher } = setup({}, undefined, (b) => [b.rpc("a"), b.rpc("b", (m, r) => (m === "eth_getLogs" ? lie(r as Record<string, unknown>[]) : r))]);
    base.donate(alice, "5");
    base.mine(30);
    await assert.rejects(watcher.poll(), DisagreeError, what);
    assert.equal(store.cursor(), null, what);
    assert.equal(store.donations("seen").length + store.donations("credited").length, 0, what);
  }
});

test("the head is the lower of the two endpoints'", async () => {
  const { base, store, watcher } = setup({}, undefined, (b) => [b.rpc("a"), b.rpc("behind", (m, r) => (m === "eth_blockNumber" ? `0x${(Number(r) - 10).toString(16)}` : r))]);
  base.donate(alice, "5");
  base.mine(35);
  await watcher.poll();
  assert.deepEqual(credited(store), [], "30 confirmations by one endpoint, 25 by the other");
  base.mine(5);
  await watcher.poll();
  assert.equal(credited(store).length, 1);
});

test("an endpoint that is down records nothing, and the next poll goes on", async () => {
  let down = true;
  const { base, store, watcher } = setup({}, undefined, (b) => [
    b.rpc("a"),
    {
      name: "b",
      request: async (m, p) => {
        if (down) throw new RpcError("b", "didn't answer");
        return b.rpc("b").request(m, p);
      },
    },
  ]);
  base.donate(alice, "5");
  base.mine(30);
  await assert.rejects(watcher.poll(), /didn't answer/);
  assert.deepEqual(credited(store), []);
  down = false;
  await watcher.poll();
  assert.equal(credited(store).length, 1);
});

test("block-hash recheck: a block replaced between reading and crediting isn't credited", async () => {
  let base!: FakeBase;
  let reorged = false;
  // Right after both endpoints served the logs, the donation's block is replaced without it.
  const rpcs = (b: FakeBase): [BaseRpc, BaseRpc] => [
    b.rpc("a"),
    b.rpc("b", (m, r) => {
      if (m === "eth_getLogs" && !reorged) {
        reorged = true;
        queueMicrotask(() => base.reorg(log.blockNumber));
      }
      return r;
    }),
  ];
  const s = setup({}, undefined, rpcs);
  base = s.base;
  const log = base.donate(alice, "100");
  base.mine(30);
  await s.watcher.poll();
  assert.deepEqual(credited(s.store), [], "seen, then gone before the second look");
  assert.equal(s.store.donations("dropped").length, 1);
  assert.deepEqual(types(s.store), [], "it never reached the ledger");
  assert.equal(s.store.cursor()?.next, log.blockNumber, "and its block is read again");
  await s.watcher.poll();
  assert.deepEqual(credited(s.store), []);
});

test("a reorganization that keeps the transaction keeps the donation", async () => {
  let base!: FakeBase;
  let reorged = false;
  const rpcs = (b: FakeBase): [BaseRpc, BaseRpc] => [
    b.rpc("a"),
    b.rpc("b", (m, r) => {
      if (m === "eth_getLogs" && !reorged) {
        reorged = true;
        queueMicrotask(() => base.reorg(log.blockNumber, { keep: true }));
      }
      return r;
    }),
  ];
  const s = setup({}, undefined, rpcs);
  base = s.base;
  const log = base.donate(alice, "100");
  base.mine(30);
  await s.watcher.poll();
  assert.deepEqual(credited(s.store), []);
  await s.watcher.poll();
  assert.deepEqual(credited(s.store), [[alice, 100_000_000n]], "read again from its new block");
  assert.equal(s.store.donations("credited")[0].blockHash, base.hash(log.blockNumber));
  assert.deepEqual(types(s.store), ["donation"]);
});

test("reorg after crediting, before any send: the donation is dropped", async () => {
  const { base, store, watcher, now } = setup();
  const account = booAddress("alice");
  link(store, alice, account, now());
  const log = base.donate(alice, "100");
  base.mine(30);
  await watcher.poll();
  store.attribute(now());
  assert.equal(store.total(account), 100_000_000n);
  base.reorg(log.blockNumber);
  await watcher.poll();
  assert.equal(store.total(account), 0n, "it no longer counts");
  assert.equal(store.donations("dropped").length, 1);
  assert.deepEqual(types(store), ["link", "donation", "credit", "donation_dropped"]);
  const dropped = JSON.parse(store.ledger()[3].data);
  assert.equal(dropped.base_tx, log.transactionHash);
  assert.equal(dropped.account, account);
  verifyLedger(store.ledger());
});

test("reorg after a send: the donation is flagged in the ledger, and nothing is taken back", async () => {
  const { base, store, watcher } = setup({}, () => "flagged");
  const log = base.donate(alice, "100");
  base.mine(30);
  await watcher.poll();
  base.reorg(log.blockNumber);
  await watcher.poll();
  assert.equal(store.donations("flagged").length, 1);
  assert.deepEqual(types(store), ["donation", "donation_flagged"]);
  assert.equal(JSON.parse(store.ledger()[1].data).base_tx, log.transactionHash);
});

test("a credited donation whose transaction lands again in the replacing block keeps its credit", async () => {
  const { base, store, watcher } = setup();
  const log = base.donate(alice, "100");
  base.mine(30);
  await watcher.poll();
  const before = store.donations("credited")[0].blockHash;
  base.reorg(log.blockNumber, { keep: true });
  await watcher.poll(); // the blocks under the cursor changed: they are read again
  assert.deepEqual(credited(store), [[alice, 100_000_000n]]);
  assert.notEqual(store.donations("credited")[0].blockHash, before);
  assert.equal(store.donations("credited")[0].blockHash, base.hash(log.blockNumber), "it is watched under its new block now");
  assert.deepEqual(types(store), ["donation"], "one row, one entry: the UNIQUE key held");
});

test("a reorganization under the cursor is noticed and read again", async () => {
  const { base, store, watcher } = setup();
  base.mine(60);
  await watcher.poll();
  const next = store.cursor()!.next;
  // The last block read is replaced by one holding a donation.
  base.reorg(next - 1);
  base.logs.push({ ...base.donate(alice, "5"), blockNumber: next - 1 });
  base.logs.splice(-2, 1);
  base.mine(30);
  await watcher.poll();
  assert.deepEqual(credited(store), [[alice, 5_000_000n]]);
});

test("credited donations are rechecked until they are deep enough, then left alone", async () => {
  const { base, store, watcher } = setup({ reorgWatchBlocks: 100 });
  base.donate(alice, "5");
  base.mine(30);
  await watcher.poll();
  assert.equal(store.watched().length, 1);
  base.mine(50);
  await watcher.poll();
  assert.equal(store.watched().length, 1, "80 deep: still watched");
  base.mine(20);
  await watcher.poll();
  assert.equal(store.watched().length, 0, "100 deep: final");
  base.reorg(1001);
  await watcher.poll().catch(() => undefined);
  assert.equal(store.donations("credited").length, 1, "a final donation is never dropped");
});
