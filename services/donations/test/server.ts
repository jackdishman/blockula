// The HTTP API over the offline world (test/world.ts), on a loopback port the OS picks: the link
// flow as a wallet would drive it, the ledger as an auditor would fetch it, and what is refused.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseLedgerCsv, verifyLedger, type LedgerEntry } from "../src/ledger.js";
import { quietLogger } from "../src/log.js";
import { apiServer } from "../src/server.js";
import { linkMemo, linkMessage, unlinkMemo } from "../src/siwe.js";
import { CHAIN, booAddress } from "./fake.js";
import { world } from "./world.js";

const w = world();
const server = apiServer(w.service, { allowOrigins: ["https://blockula.app"], postsPerMinute: 30 }, quietLogger, w.now);
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

const get = async (path: string, headers: Record<string, string> = {}) => {
  const res = await fetch(url + path, { headers });
  return { status: res.status, headers: res.headers, text: await res.text() };
};
const post = async (path: string, body: unknown, raw = false) => {
  const res = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: raw ? (body as string) : JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};
const friend = booAddress("friend");
const wallet = privateKeyToAccount(generatePrivateKey());

test("GET /status answers with the cursor, the pause state and the caps", async () => {
  const res = await get("/status");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const s = JSON.parse(res.text);
  assert.deepEqual([s.service, s.base.next_block, s.sends.paused, s.sends.daily_cap_fang, s.rules.tiers.length], ["blockula-donations", 1000, null, "50000", 3]);
});

test("the link flow over HTTP: nonce, signature, record, link", async () => {
  const nonce = await post("/link/nonce", { account: friend });
  assert.equal(nonce.status, 200);
  const message = linkMessage({ domain: nonce.json.domains[0], uri: "https://blockula.app/donate", address: wallet.address, account: friend, chain: CHAIN, nonce: nonce.json.nonce, issuedAt: new Date(w.now()) });
  assert.ok(message.includes(nonce.json.statement) && nonce.json.resources.every((r: string) => message.includes(r)), "the nonce answer carries the message's fixed parts");
  const signature = await wallet.signMessage({ message });
  const tx = w.chain.record(friend, linkMemo(wallet.address, message));
  const wrong = await post("/link", { message, signature: signature.replace(/.$/, (c) => (c === "0" ? "1" : "0")), tx });
  assert.deepEqual([wrong.status, wrong.json.error], [400, "bad_signature"]);
  const linked = await post("/link", { message, signature, tx });
  assert.deepEqual([linked.status, linked.json], [200, { linked: true, base_address: wallet.address.toLowerCase(), account: friend, tx }]);
  const again = await post("/link", { message, signature, tx });
  assert.deepEqual([again.status, again.json.error], [409, "nonce_used"]);
});

test("a donation from the linked wallet shows on the account's page and in the ledger", async () => {
  w.base.donate(wallet.address, "5");
  w.base.mine(30);
  await w.service.tick();
  const account = JSON.parse((await get(`/account/${friend}`)).text);
  assert.deepEqual([account.usdc, account.tier, account.sends.length, account.sends[0].status], ["5", "t1", 1, "sent"]);
  const byWallet = JSON.parse((await get(`/wallet/${wallet.address}`)).text);
  assert.equal(byWallet.account, friend);
  assert.equal((await get("/account/friend.boo")).status, 400);
  assert.equal((await get("/wallet/0x123")).status, 400);
});

test("GET /ledger.json and /ledger.csv carry the same chain, and it verifies", async () => {
  const json = JSON.parse((await get("/ledger.json")).text) as { head: { seq: number; hash: string }; entries: (Omit<LedgerEntry, "data"> & { data: Record<string, unknown> })[] };
  assert.deepEqual(json.entries.map((e) => e.type), ["config", "link", "donation", "credit", "payout"]);
  assert.equal(json.entries[4].data.fang, "500");
  // `data` is served as an object; its canonical text is what the hash covers.
  const csvRes = await get("/ledger.csv");
  assert.match(csvRes.headers.get("content-type") ?? "", /text\/csv/);
  const entries = parseLedgerCsv(csvRes.text);
  assert.equal(verifyLedger(entries), json.head.hash);
  assert.deepEqual(entries.map((e) => [e.seq, e.hash]), json.entries.map((e) => [e.seq, e.hash]));
  assert.deepEqual(JSON.parse(entries[1].data), json.entries[1].data);
  // A reader who has the first three fetches the rest.
  const rest = JSON.parse((await get("/ledger.json?after=3")).text);
  assert.deepEqual(rest.entries.map((e: { seq: number }) => e.seq), [4, 5]);
  assert.equal((await get("/ledger.json?after=x")).status, 400);
});

test("POST /unlink ends the link by the account's record", async () => {
  const tx = w.chain.record(friend, unlinkMemo(wallet.address));
  const res = await post("/unlink", { tx });
  assert.deepEqual([res.status, res.json], [200, { linked: false, base_address: wallet.address.toLowerCase(), account: friend }]);
  assert.equal((await post("/unlink", { tx })).status, 404);
});

test("POST /x-starter reserves the starter for a verified X link", async () => {
  const none = await post("/x-starter", { account: friend });
  assert.deepEqual([none.status, none.json.error], [400, "no_x_link"]);
  w.chain.linkX(friend, "FriendOnX");
  const ok = await post("/x-starter", { account: friend });
  assert.deepEqual([ok.status, ok.json], [200, { status: "planned", handle: "FriendOnX" }]);
  assert.deepEqual((await post("/x-starter", { account: friend })).json, { status: "account_has_one" });
});

test("what isn't a request is refused with a JSON error", async () => {
  assert.equal((await get("/nope")).status, 404);
  assert.deepEqual((await post("/link", "{", true)).json.error, "bad_json");
  assert.deepEqual((await post("/link", "[1]", true)).json.error, "bad_json");
  assert.deepEqual((await post("/link/nonce", { account: "friend.boo" })).json.error, "bad_account");
  const big = await post("/link", { message: "x".repeat(40_000) });
  assert.deepEqual([big.status, big.json.error], [400, "too_large"]);
  assert.equal((await fetch(`${url}/status`, { method: "PUT" })).status, 405);
  assert.equal((await post("/status", {})).status, 404);
});

test("browsers from an allowed origin may call it; others get no CORS header", async () => {
  assert.equal((await get("/status", { origin: "https://blockula.app" })).headers.get("access-control-allow-origin"), "https://blockula.app");
  assert.equal((await get("/status", { origin: "https://evil.example" })).headers.get("access-control-allow-origin"), null);
  const preflight = await fetch(`${url}/link`, { method: "OPTIONS", headers: { origin: "https://blockula.app" } });
  assert.equal(preflight.status, 204);
});

test("POSTs are limited per client; reads are not", async () => {
  let limited = 0;
  for (let i = 0; i < 40; i++) if ((await post("/link/nonce", { account: friend })).status === 429) limited++;
  assert.ok(limited >= 10, `${limited} of 40 were limited`);
  assert.equal((await get("/status")).status, 200);
  w.now.advance(61_000);
  assert.equal((await post("/link/nonce", { account: friend })).status, 200);
});
