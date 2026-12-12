// The service on a real chain: a throwaway `blockula dev` node (test/dev-chain.sh starts and
// stops it; BLOCKULA_RPC points here), with Base stood in for by two in-process JSON-RPC servers.
// Real keys, real transactions, real FANG moved on that chain only:
//
//   - a pool account from the faucet, and a session key on it with a limit (the SDK's
//     keyGrant / addSessionKey flow); the pool's own key is refused as the service's key;
//   - a Base wallet linked over the HTTP API with a real signature and the account's real record;
//   - donations fed as Base logs; the thank-you sends land once, signed by the session key;
//   - the X starter, the daily anchor, an unlink, and the ledger checked against the chain.
//
// Nothing here reaches a real Base endpoint, X or a shared chain.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Wallet, formatFang, parseFang, xLinkCode, xPostRef, type Tx } from "@blockula/sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import { createKey, readSeed } from "../src/keys.js";
import { verifyLedger, type LedgerEntry } from "../src/ledger.js";
import { jsonLogger } from "../src/log.js";
import { build } from "../src/run.js";
import { apiServer } from "../src/server.js";
import { linkMemo, linkMessage, unlinkMemo } from "../src/siwe.js";
import { FakeBase, baseAddress } from "./fake.js";

const RPC = process.env.BLOCKULA_RPC;
if (!RPC || /:(7070|30300|3000)(\/|$)/.test(RPC)) throw new Error("set BLOCKULA_RPC to the throwaway dev chain test/dev-chain.sh starts (never port 7070, 30300 or 3000)");
const client = new Client(RPC);
const status = await client.status();
assert.equal(status.faucet, true, "this test needs a dev chain with a faucet");
const dir = mkdtempSync(join(tmpdir(), "donations-dev."));
const servers: Server[] = [];
const listen = (s: Server) => new Promise<string>((done) => s.listen(0, "127.0.0.1", () => (servers.push(s), done(`http://127.0.0.1:${(s.address() as AddressInfo).port}`))));
const ok = (what: string) => console.log(`✓ ${what}`);
const balance = async (account: string) => BigInt((await client.account(account)).balance);
/** FANG (drops) the chain says `from` sent `account` in finalized transfers: read from the node, not from the service. */
const receivedFrom = async (account: string, from: string) => {
  const { txs } = await client.history(account, { limit: 100 });
  return txs.filter((t) => t.kind === "transfer" && t.status === "finalized" && !t.error && t.from?.address === from && t.to?.address === account).reduce((n, t) => n + BigInt(t.amount), 0n);
};

try {
  // ---- Base, stood in for: two endpoints over one fake chain
  const base = new FakeBase();
  const baseServer = () =>
    createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
        base
          .rpc("base")
          .request(method, params)
          .then((result) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result })))
          .catch((e: Error) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: e.message } })));
      });
    });
  const baseRpcs = [await listen(baseServer()), await listen(baseServer())];

  // ---- X, stood in for: post 20 is by @DonorOnX and holds whatever `posted` is
  let posted = "";
  const endpoint = `${await listen(
    createServer((req, res) => {
      const id = xPostRef(new URL(req.url ?? "", "http://x").searchParams.get("url") ?? "").id;
      if (id !== "20") return void res.writeHead(404).end("{}");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: "https://x.com/DonorOnX/status/20", author_url: "https://x.com/DonorOnX", html: `<blockquote class="twitter-tweet"><p lang="en" dir="ltr">${posted.replace(/\n/g, "<br>")}</p>&mdash; Donor (@DonorOnX)</blockquote>` }));
    }),
  )}/oembed`;

  // ---- the pool: an account from the faucet, its owner key kept away from the service
  const owner = Wallet.generate(client);
  for (let i = 0; i < 3; i++) await owner.faucet();
  const pool = owner.account;
  ok(`a pool account from the faucet: ${pool} (${formatFang(await balance(pool))})`);

  const config = (over: Record<string, unknown> = {}) => {
    const path = join(dir, `config-${Object.keys(over).join("-") || "main"}.json`);
    writeFileSync(
      path,
      JSON.stringify({
        rpc: RPC,
        pool,
        dir,
        baseRpcs,
        startBlock: 1000,
        tiers: [
          { id: "t1", minUsdc: "5", fang: "5" },
          { id: "t2", minUsdc: "25", fang: "30" },
          { id: "t3", minUsdc: "100", fang: "150" },
        ],
        xStarterFang: "1",
        dailyCapFang: "190",
        floorFang: "10",
        anchor: true,
        ...over,
      }),
    );
    return loadConfig(path, {});
  };
  const cfg = config();
  const log = jsonLogger(() => undefined);

  // ---- the service's key: made in a 0600 file, then given a budget by the pool's owner
  assert.equal(createKey(cfg.keyFile), true);
  const sessionKey = Wallet.fromSeed(readSeed(cfg.keyFile), client);
  chmodSync(cfg.keyFile, 0o644);
  await assert.rejects(build(cfg, log), /can be read by other users/);
  chmodSync(cfg.keyFile, 0o600);
  ok("a key file other users can read is refused at startup");

  // The pool's own key, or any owner key of it, is never accepted as the service's key.
  const ownerKeyFile = join(dir, "owner-key.json");
  writeFileSync(ownerKeyFile, JSON.stringify({ v: 1, seed: owner.seedHex }), { mode: 0o600 });
  await assert.rejects(build(config({ keyFile: ownerKeyFile }), log), /signs only with a session key/);
  const second = Wallet.generate(client);
  await owner.addOwnerKey(await second.keyGrant(pool), "second owner key");
  const secondKeyFile = join(dir, "second-owner-key.json");
  writeFileSync(secondKeyFile, JSON.stringify({ v: 1, seed: second.seedHex }), { mode: 0o600 });
  await assert.rejects(build(config({ keyFile: secondKeyFile, db: join(dir, "x.sqlite") }), log), /holds an owner key of the pool account/);
  ok("an owner key of the pool is refused as the service's key");

  const height = (await client.status()).height;
  await owner.addSessionKey(await sessionKey.keyGrant(pool), "donations", { limit: "200", periodBlocks: 86_400, expiresInBlocks: 3_000 });
  ok(`a session key on the pool, limited to 200 FANG a day by the chain (added at block ${height})`);

  // ---- the service
  const { service, store, keyId } = await build(cfg, log, { x: { endpoint }, waitMs: 20_000 });
  assert.equal(keyId, sessionKey.keyId);
  const api = await listen(apiServer(service, { allowOrigins: [] }, log));
  const post = async (path: string, body: unknown) => {
    const res = await fetch(api + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const get = async (path: string) => (await (await fetch(api + path)).json()) as Record<string, any>;

  // ---- a donor: a Blockula account and a Base wallet
  const user = Wallet.generate(client);
  await user.faucet();
  const account = user.account;
  const wallet = privateKeyToAccount(generatePrivateKey());
  /** The account's record: a transfer of 0 to itself with `memo`, signed by `signer`. */
  const record = async (memo: string, signer: Wallet = user) => (await client.submit(await signer.build({ type: "transfer", to: account, amount: "0" }, memo))).id as string;

  // A donation before the link waits as credit.
  base.donate(wallet.address, "5");
  base.mine(30);
  await service.tick();
  assert.equal((await get(`/wallet/${wallet.address}`)).usdc_waiting_for_a_link, "5");

  const nonce = (await post("/link/nonce", { account })).json;
  const message = linkMessage({ domain: nonce.domains[0], uri: `https://${nonce.domains[0]}/donate`, address: wallet.address, account, chain: { chainId: status.chain_id, genesisHash: status.genesis_hash }, nonce: nonce.nonce, issuedAt: new Date() });
  const signature = await wallet.signMessage({ message });
  const memo = linkMemo(wallet.address, message);

  // A session key on the donor's account can send the same transfer: it isn't the account's record.
  const agent = Wallet.generate(client);
  await user.addSessionKey(await agent.keyGrant(account), "agent", { limit: "5", periodBlocks: 1_000, expiresInBlocks: 2_000 });
  agent.account = account;
  const sneaky = await post("/link", { message, signature, tx: await record(memo, agent) });
  assert.deepEqual([sneaky.status, sneaky.json.error], [400, "bad_record"]);
  // Someone else paying the account with the memo isn't one either.
  const stranger = Wallet.generate(client);
  await stranger.faucet();
  const paid = await stranger.send(account, "1", { memo });
  assert.deepEqual((await post("/link", { message, signature, tx: paid.id })).json.error, "bad_record");
  ok("a session key's record and a stranger's payment with the memo don't link");

  const linked = await post("/link", { message, signature, tx: await record(memo) });
  assert.deepEqual([linked.status, linked.json.linked, linked.json.account], [200, true, account]);
  ok(`linked Base wallet ${wallet.address} to ${account}`);

  // ---- the waiting 5 USDC now reaches tier 1: 5 FANG lands, once
  const got = () => receivedFrom(account, pool);
  assert.equal(await got(), 0n);
  await service.tick();
  assert.equal(await got(), parseFang("5"));
  const [first] = store.payouts("paid").filter((p) => p.kind === "tier");
  const tx1 = await client.tx(first.tx!);
  assert.deepEqual([tx1.status, tx1.from.address, tx1.to.address, tx1.amount, tx1.memo, tx1.signer_key], ["finalized", pool, account, parseFang("5").toString(), `thanks:v1:${account}:t1`, sessionKey.keyId]);
  ok(`tier 1: ${tx1.summary} (memo ${tx1.memo}, signed by the session key)`);

  // Replays: the same logs read again, more rounds, and the stored bytes sent again.
  for (let i = 0; i < 2; i++) {
    store.setCursor(cfg.startBlock, null);
    await service.tick();
  }
  await client.post(JSON.parse(first.txJson!) as Tx).catch(() => undefined);
  await service.tick();
  assert.equal(await got(), parseFang("5"), "still 5 FANG");
  assert.equal(store.payouts("paid").filter((p) => p.kind === "tier").length, 1);
  ok("replayed logs and a rebroadcast of the same bytes paid nothing more");

  // ---- 20 more USDC crosses tier 2: the difference (30 - 5) lands
  base.donate(wallet.address, "20");
  base.mine(30);
  await service.tick();
  assert.equal(await got(), parseFang("30"));
  ok("tier 2: the difference of 25 FANG landed");

  // ---- a second wallet (a smart wallet, ERC-1271 stood in for) takes the account to the top tier
  const smart = baseAddress("smart-wallet");
  const nonce2 = (await post("/link/nonce", { account })).json;
  const message2 = linkMessage({ domain: nonce2.domains[0], uri: `https://${nonce2.domains[0]}/donate`, address: smart, account, chain: { chainId: status.chain_id, genesisHash: status.genesis_hash }, nonce: nonce2.nonce, issuedAt: new Date() });
  const signature2 = `0x${"5a".repeat(320)}`;
  base.wallets.set(smart, signature2);
  assert.equal((await post("/link", { message: message2, signature: signature2, tx: await record(linkMemo(smart, message2)) })).status, 200);
  base.donate(smart, "80");
  base.mine(30);
  await service.tick();
  assert.equal(await got(), parseFang("150"));
  base.donate(smart, "1000");
  base.mine(30);
  await service.tick();
  assert.equal(await got(), parseFang("150"), "the top tier is flat");
  ok("two linked wallets add up: the top tier's 150 FANG in all, and nothing past it");

  // ---- the X starter: 1 FANG for a verified X link, once
  posted = `Verifying my Blockula account\n\n${xLinkCode({ chainId: status.chain_id, genesisHash: status.genesis_hash }, account, "DonorOnX")}`;
  assert.equal((await post("/x-starter", { account })).json.error, "no_x_link");
  await user.linkX("DonorOnX", "https://x.com/DonorOnX/status/20");
  assert.deepEqual((await post("/x-starter", { account })).json, { status: "planned", handle: "DonorOnX" });
  await service.tick();
  assert.equal(await got(), parseFang("151"));
  assert.deepEqual((await post("/x-starter", { account })).json, { status: "account_has_one" });
  await service.tick();
  assert.equal(await got(), parseFang("151"));
  ok("the X starter landed once");

  // ---- the anchor: the ledger's head in a 0-value memo from the pool, signed by the session key
  const anchor = store.payouts("paid").find((p) => p.kind === "anchor");
  assert.ok(anchor, "an anchor was sent");
  const anchorTx = await client.tx(anchor.tx!);
  assert.deepEqual([anchorTx.status, anchorTx.from.address, anchorTx.to.address, anchorTx.amount, anchorTx.signer_key], ["finalized", pool, pool, "0", sessionKey.keyId]);
  assert.match(anchorTx.memo, /^ledger:v1:\d+:[0-9a-f]{64}$/);
  const [, , seq, head] = anchorTx.memo.split(":");
  assert.equal(store.ledger(Number(seq) - 1, 1)[0].hash, head, "the memo holds a real ledger head");
  ok(`anchor: ${anchorTx.memo.slice(0, 40)}…`);

  // ---- the daily cap: 150 + 1 sent of 190; a send of 50 would pass it, so sends pause and crediting goes on
  const user2 = Wallet.generate(client);
  await user2.faucet();
  const wallet2 = privateKeyToAccount(generatePrivateKey());
  const nonce3 = (await post("/link/nonce", { account: user2.account })).json;
  const message3 = linkMessage({ domain: nonce3.domains[0], uri: `https://${nonce3.domains[0]}/donate`, address: wallet2.address, account: user2.account, chain: { chainId: status.chain_id, genesisHash: status.genesis_hash }, nonce: nonce3.nonce, issuedAt: new Date() });
  const record3 = (await client.submit(await user2.build({ type: "transfer", to: user2.account, amount: "0" }, linkMemo(wallet2.address, message3)))).id;
  assert.equal((await post("/link", { message: message3, signature: await wallet2.signMessage({ message: message3 }), tx: record3 })).status, 200);
  base.donate(wallet2.address, "100");
  base.mine(30);
  await service.tick();
  const st = await get("/status");
  assert.equal(st.sends.paused.reason, "daily_cap");
  assert.equal(await receivedFrom(user2.account, pool), 0n, "nothing sent past the cap");
  assert.equal((await get(`/account/${user2.account}`)).usdc, "100", "but the donation is credited");
  assert.deepEqual([st.sends.key.role, st.sends.key.limit], ["session", "200 FANG"]);
  ok(`the daily cap paused sends (${st.sends.sent_today_fang} of ${st.sends.daily_cap_fang} FANG today); crediting went on`);

  // ---- unlink by the account's record
  const unlinked = await post("/unlink", { tx: await record(unlinkMemo(wallet.address)) });
  assert.deepEqual([unlinked.status, unlinked.json.linked], [200, false]);
  ok("unlinked by the account's record");

  // ---- the public ledger: its chain verifies, and every send in it is a finalized transfer on the chain
  const ledger = await get("/ledger.json");
  const entries: LedgerEntry[] = ledger.entries.map((e: any) => ({ ...e, data: JSON.stringify(sortKeys(e.data)) }));
  assert.equal(verifyLedger(entries), ledger.head.hash);
  const sends = ledger.entries.filter((e: any) => e.type === "payout");
  assert.deepEqual(sends.map((e: any) => [e.data.kind, e.data.tier, e.data.fang]), [["tier", "t1", "5"], ["tier", "t2", "25"], ["tier", "t3", "120"], ["x-starter", null, "1"]]);
  for (const e of sends) {
    const t = await client.tx(e.data.tx);
    assert.deepEqual([t.status, t.from.address, t.to.address, t.amount, t.memo], ["finalized", pool, e.data.account, e.data.drops, e.data.memo]);
  }
  const types = ledger.entries.map((e: any) => e.type);
  for (const type of ["config", "donation", "link", "credit", "payout", "anchor", "unlink"]) assert.ok(types.includes(type), `the ledger has a ${type} entry`);
  assert.match(await (await fetch(`${api}/ledger.csv`)).text(), /^seq,at,time,type,/);
  ok(`the ledger's ${entries.length} entries verify, and its ${sends.length} sends are finalized transfers from the pool`);

  // What the pool paid in all: 151 FANG, and fees.
  const spent = parseFang("300") - (await balance(pool));
  assert.ok(spent >= parseFang("151") && spent < parseFang("152"), `the pool spent ${formatFang(spent)}`);
  store.close();
  console.log(`\nAll good: the pool sent 151 FANG in ${sends.length} sends on ${status.chain_id} at ${RPC}.`);
} finally {
  for (const s of servers) s.close();
  rmSync(dir, { recursive: true, force: true });
}

/** An object with its keys sorted, all the way down: the ledger's canonical form. */
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}
