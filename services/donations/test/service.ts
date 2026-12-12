// The service end to end, offline: donations on a stand-in for Base become credited donations,
// linked wallets, and FANG sent once on a stand-in for the Blockula chain.
import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { publicConfig } from "../src/config.js";
import { verifyLedger } from "../src/ledger.js";
import { LinkError, linkMemo, linkMessage } from "../src/siwe.js";
import { CHAIN, baseAddress, booAddress } from "./fake.js";
import { world } from "./world.js";

const FANG = 10n ** 9n;
const friend = booAddress("friend");
const types = (w: ReturnType<typeof world>) => w.store.ledger().map((e) => e.type);
const sent = (w: ReturnType<typeof world>) => w.chain.sent.map((s) => [s.to, s.drops / FANG] as const);

/** A donor links their wallet to an account, as the wallet page would. */
async function linkWallet(w: ReturnType<typeof world>, wallet = privateKeyToAccount(generatePrivateKey()), account = friend) {
  const { nonce } = await w.links.nonce(account);
  const message = linkMessage({ domain: "blockula.app", uri: "https://blockula.app/donate", address: wallet.address, account, chain: CHAIN, nonce, issuedAt: new Date(w.now()) });
  await w.links.link({ message, signature: await wallet.signMessage({ message }), tx: w.chain.record(account, linkMemo(wallet.address, message)) });
  return wallet.address.toLowerCase();
}

test("a donation on Base becomes one credit and one send, and the ledger tells the whole story", async () => {
  const w = world();
  const wallet = await linkWallet(w);
  const log = w.base.donate(wallet, "25");
  w.base.mine(29);
  await w.service.tick();
  assert.deepEqual(sent(w), [], "29 confirmations: nothing yet");
  w.base.mine(1);
  await w.service.tick();
  assert.deepEqual(sent(w), [[friend, 3_000n]]);
  assert.deepEqual(types(w), ["config", "link", "donation", "credit", "payout"]);
  const [, , donation, credit, payout] = w.store.ledger().map((e) => JSON.parse(e.data));
  assert.equal(donation.base_tx, log.transactionHash);
  assert.deepEqual([credit.base_tx, credit.account, credit.usdc], [log.transactionHash, friend, "25"]);
  assert.deepEqual([payout.account, payout.tier, payout.fang], [friend, "t2", "3000"]);
  assert.equal(verifyLedger(w.store.ledger()), w.store.ledgerHead().hash);
});

test("replay: the same Base logs read twice give one credit and one send", async () => {
  const w = world();
  const wallet = await linkWallet(w);
  w.base.donate(wallet, "5");
  w.base.mine(30);
  await w.service.tick();
  for (let i = 0; i < 3; i++) {
    w.store.setCursor(w.cfg.startBlock, null); // read everything again
    await w.service.tick();
  }
  assert.equal(w.store.donations("credited").length, 1);
  assert.deepEqual(sent(w), [[friend, 500n]]);
  assert.equal(w.chain.signs, 1);
  assert.deepEqual(types(w), ["config", "link", "donation", "credit", "payout"]);
});

test("donate first, link later: the credit waits, then the tiers it reached are sent at once", async () => {
  const w = world();
  const wallet = privateKeyToAccount(generatePrivateKey());
  w.base.donate(wallet.address, "5");
  w.base.donate(wallet.address, "20");
  w.base.mine(30);
  await w.service.tick();
  assert.deepEqual(sent(w), []);
  assert.equal(w.service.wallet(wallet.address).usdc_waiting_for_a_link, "25");
  await linkWallet(w, wallet);
  await w.service.tick();
  assert.deepEqual(sent(w), [[friend, 3_000n]]);
  assert.equal(w.service.wallet(wallet.address).usdc_waiting_for_a_link, "0");
});

test("reorg before any send: the donation is dropped and nothing is sent for it", async () => {
  const w = world({ payouts: false });
  const wallet = await linkWallet(w);
  const log = w.base.donate(wallet, "100");
  w.base.mine(30);
  await w.service.tick();
  assert.equal(w.store.total(friend), 100_000_000n);
  assert.equal(w.store.payouts("planned").length, 1, "credited, and a send reserved, but sends are off");
  w.base.reorg(log.blockNumber);
  await w.service.tick();
  assert.equal(w.store.total(friend), 0n);
  assert.deepEqual(types(w), ["config", "link", "donation", "credit", "donation_dropped"]);
  assert.deepEqual(sent(w), []);
  assert.equal(w.store.payouts("planned").length, 0, "the send reserved for it was forgotten");
});

test("reorg after a send: flagged in the ledger, nothing taken back, nothing more sent", async () => {
  const w = world();
  const wallet = await linkWallet(w);
  const log = w.base.donate(wallet, "100");
  w.base.mine(30);
  await w.service.tick();
  assert.deepEqual(sent(w), [[friend, 15_000n]]);
  w.base.reorg(log.blockNumber);
  await w.service.tick();
  await w.service.tick();
  assert.deepEqual(sent(w), [[friend, 15_000n]]);
  assert.deepEqual(types(w), ["config", "link", "donation", "credit", "payout", "donation_flagged"]);
  const flag = JSON.parse(w.store.ledger().at(-1)!.data);
  assert.deepEqual([flag.base_tx, flag.account, flag.usdc], [log.transactionHash, friend, "100"]);
  assert.equal(w.store.total(friend), 0n);
  // A new donation of 100 owes 15,000 again, which the account already has: nothing more.
  w.base.donate(wallet, "100");
  w.base.mine(30);
  await w.service.tick();
  assert.equal(w.chain.sent.length, 1);
  verifyLedger(w.store.ledger());
});

test("while sends are paused by the cap, donations are still credited", async () => {
  const w = world({ dailyCap: 600n * FANG });
  const a = await linkWallet(w, undefined, booAddress("a"));
  const b = await linkWallet(w, undefined, booAddress("b"));
  w.base.donate(a, "5");
  w.base.donate(b, "5");
  w.base.mine(30);
  await w.service.tick();
  assert.equal(w.chain.sent.length, 1);
  assert.equal(w.payouts.pause()?.reason, "daily_cap");
  w.base.donate(b, "95");
  w.base.mine(30);
  await w.service.tick();
  assert.equal(w.store.total(booAddress("b")), 100_000_000n, "crediting goes on");
  assert.equal(w.chain.sent.length, 1, "sends don't");
  const status = w.service.status() as { sends: { paused: { reason: string }; sent_today_fang: string; daily_cap_fang: string }; totals: { usdc: string } };
  assert.deepEqual([status.sends.paused.reason, status.sends.sent_today_fang, status.sends.daily_cap_fang, status.totals.usdc], ["daily_cap", "500", "600", "105"]);
});

test("while Base can't be read, nothing new is signed, but a signed send is still settled", async () => {
  const w = world();
  const wallet = await linkWallet(w);
  w.base.donate(wallet, "5");
  w.base.mine(30);
  w.chain.mode = "lost";
  await w.service.tick(); // signed and stored, broadcast lost
  assert.equal(w.store.payouts("signed").length, 1);
  w.base.donate(wallet, "20");
  w.base.mine(30);
  w.baseDown(true);
  w.chain.mode = "ok";
  await w.service.tick();
  assert.deepEqual(sent(w), [[friend, 500n]], "the stored bytes went out and settled");
  assert.equal(w.chain.signs, 1, "and nothing new was signed on donations that weren't read");
  assert.match(String((w.service.status() as { base: { error: string } }).base.error), /didn't answer/);
  w.baseDown(false);
  await w.service.tick();
  assert.deepEqual(sent(w), [[friend, 500n], [friend, 2_500n]]);
});

test("the X starter: a verified link gets 10 FANG once; an unverified one gets nothing", async () => {
  const w = world();
  const refuses = (p: Promise<unknown>, status: number, code: string) => assert.rejects(p, (e: unknown) => e instanceof LinkError && e.status === status && e.code === code);
  await refuses(w.service.xStarter(friend), 400, "no_x_link");
  await refuses(w.service.xStarter("friend.boo"), 400, "bad_account");
  w.chain.linkX(friend, "FriendOnX", false);
  await refuses(w.service.xStarter(friend), 400, "x_not_verified");
  await w.service.tick();
  assert.deepEqual(sent(w), [], "a record without its post earns nothing");
  w.chain.linkX(friend, "FriendOnX");
  assert.deepEqual(await w.service.xStarter(friend), { status: "planned", handle: "FriendOnX" });
  await w.service.tick();
  assert.deepEqual(w.chain.sent, [{ to: friend, drops: 10n * FANG, memo: "thanks:v1:x-starter" }]);
  // Once per account: asked again, linked to another handle, or after unlinking and linking again.
  const checks = w.chain.xChecks;
  assert.deepEqual(await w.service.xStarter(friend), { status: "account_has_one" });
  w.chain.linkX(friend, "AnotherHandle");
  assert.deepEqual(await w.service.xStarter(friend), { status: "account_has_one" });
  assert.equal(w.chain.xChecks, checks, "X isn't asked for an account that already had it");
  // Once per handle: the same X account moved to another Blockula account.
  const second = booAddress("second");
  w.chain.linkX(second, "friendonx");
  await refuses(w.service.xStarter(second), 409, "handle_has_one");
  await w.service.tick();
  assert.equal(w.chain.sent.length, 1);
  // It is for linking, with or without a donation: no Base wallet was linked here.
  assert.equal(w.store.activeLinks(friend).length, 0);
});

test("the X starter can be switched off", async () => {
  const w = world({ xStarter: 0n });
  w.chain.linkX(friend, "FriendOnX");
  await assert.rejects(w.service.xStarter(friend), (e: unknown) => e instanceof LinkError && e.code === "starter_off");
});

test("the rules are written to the ledger when they change, and only then", () => {
  const w = world();
  assert.deepEqual(types(w), ["config"]);
  const rules = JSON.parse(w.store.ledger()[0].data);
  assert.deepEqual(rules.tiers, [{ id: "t1", min_usdc: "5", fang: "500" }, { id: "t2", min_usdc: "25", fang: "3000" }, { id: "t3", min_usdc: "100", fang: "15000" }]);
  assert.deepEqual([rules.treasury, rules.usdc, rules.base_chain_id, rules.confirmations, rules.min_usdc, rules.x_starter_fang, rules.daily_cap_fang, rules.max_wallets], ["0xbbd310f34d3c36ba47960f68618870fba551b4b3", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", 8453, 30, "1", "10", "50000", 5]);
  assert.equal(JSON.stringify(rules).includes("key-a"), false, "no endpoint URL is ever published");
  w.service.recordConfig(publicConfig(w.cfg, CHAIN), w.now());
  assert.deepEqual(types(w), ["config"], "a restart with the same rules writes nothing");
  w.service.recordConfig(publicConfig({ ...w.cfg, dailyCap: 1n * FANG }, CHAIN), w.now());
  assert.deepEqual(types(w), ["config", "config"]);
});

test("/status is small, read-only, and names no secret", () => {
  const w = world();
  const status = w.service.status();
  const text = JSON.stringify(status);
  assert.ok(text.length < 4_000);
  assert.equal(text.includes("key-a") || text.includes("key-b"), false, "endpoint URLs are shown by host only");
  const s = status as { base: { endpoints: string[]; treasury: string; next_block: number; confirmations: number }; blockula: { pool: string; chain_id: string }; sends: { enabled: boolean; paused: unknown; floor_fang: string }; rules: { tiers: unknown[] }; ledger: { seq: number } };
  assert.deepEqual(s.base.endpoints, ["base-a.example", "base-b.example"]);
  assert.deepEqual([s.base.next_block, s.base.confirmations, s.blockula.pool, s.blockula.chain_id, s.sends.enabled, s.sends.paused, s.sends.floor_fang, s.rules.tiers.length, s.ledger.seq], [1000, 30, w.chain.pool, "blockula-test", true, null, "100", 3, 1]);
});

test("an account's page: its total, tier, wallets and sends", async () => {
  const w = world();
  const wallet = await linkWallet(w);
  w.base.donate(wallet, "30");
  w.base.mine(30);
  await w.service.tick();
  const page = w.service.account(friend) as { usdc: string; tier: string; fang_owed: string; wallets: { base_address: string }[]; sends: { tier: string; fang: string; status: string; tx: string }[] };
  assert.deepEqual([page.usdc, page.tier, page.fang_owed, page.wallets.map((x) => x.base_address)], ["30", "t2", "3000", [wallet]]);
  assert.deepEqual(page.sends.map((p) => [p.tier, p.fang, p.status]), [["t2", "3000", "sent"]]);
  assert.match(page.sends[0].tx, /^[0-9a-f]{64}$/);
  assert.deepEqual(w.service.wallet(wallet), { base_address: wallet, account: friend, usdc_waiting_for_a_link: "0" });
  assert.deepEqual(w.service.wallet(baseAddress("stranger")), { base_address: baseAddress("stranger"), account: null, usdc_waiting_for_a_link: "0" });
  assert.throws(() => w.service.account("friend.boo"), LinkError);
});
