// Linking a Base wallet to a Blockula account, offline: both halves must hold. The Base side is
// a real signature checked by viem over a stand-in for Base; the Blockula side is a stand-in for
// the node's /api/tx and /api/account.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, custom, serializeErc6492Signature } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { Links, selfRecord } from "../src/links.js";
import { LinkError, linkMemo, linkMessage, unlinkMemo, viemVerifier } from "../src/siwe.js";
import { verifyLedger } from "../src/ledger.js";
import { CHAIN, FakeBase, FakeChain, baseAddress, booAddress, clock, credit, memoryStore } from "./fake.js";

function setup(opts: { maxWallets?: number } = {}) {
  const now = clock();
  const store = memoryStore();
  const chain = new FakeChain();
  const base = new FakeBase();
  const rpc = base.rpc("base");
  let baseDown = false;
  const verifier = viemVerifier(
    createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }) => {
            if (baseDown) throw new Error("connection refused");
            return rpc.request(method, params ?? []);
          },
        },
        { retryCount: 0 },
      ),
    }),
  );
  const links = new Links(store, chain, verifier, { domains: ["blockula.app"], maxWallets: opts.maxWallets ?? 5, nonceTtlMs: 600_000 }, now);
  /** The message a wallet would build from a nonce answer. */
  const message = (address: string, account: string, nonce: string) => linkMessage({ domain: "blockula.app", uri: "https://blockula.app/donate", address, account, chain: CHAIN, nonce, issuedAt: new Date(now()) });
  /** A whole, honest link attempt by an ordinary account. */
  const linkEoa = async (wallet: PrivateKeyAccount, account: string) => {
    const { nonce } = await links.nonce(account);
    const m = message(wallet.address, account, nonce);
    const signature = await wallet.signMessage({ message: m });
    return links.link({ message: m, signature, tx: chain.record(account, linkMemo(wallet.address, m)) });
  };
  return { now, store, chain, base, links, message, linkEoa, down: (d: boolean) => void (baseDown = d) };
}

const refuses = (p: Promise<unknown>, status: number, code: string, what?: string) => assert.rejects(p, (e: unknown) => e instanceof LinkError && e.status === status && e.code === code, what);
const donor = () => privateKeyToAccount(generatePrivateKey());
const friend = booAddress("friend");

test("a nonce is issued for one account, with the fixed parts of the message", async () => {
  const { links, now } = setup();
  const n = await links.nonce(friend);
  assert.match(n.nonce, /^[0-9a-f]{32}$/);
  assert.equal(n.expires_at, new Date(now() + 600_000).toISOString(), "good for 10 minutes");
  assert.equal(n.account, friend);
  assert.equal(n.chain_id, 8453);
  assert.equal(n.statement, `Link this Base wallet to Blockula account ${friend} for FANG thank-you sends. FANG has no value.`);
  assert.deepEqual(n.resources, [`urn:blockula:chain:blockula-test:genesis:${CHAIN.genesisHash}`, `urn:blockula:account:${friend}`]);
  assert.notEqual((await links.nonce(friend)).nonce, n.nonce);
  await refuses(links.nonce("friend.boo"), 400, "bad_account");
  await refuses(links.nonce(friend.replace(/^boo1/, "tboo1")), 400, "bad_account");
  await refuses(links.nonce(undefined), 400, "bad_account");
});

test("both halves hold: the wallet is linked, and the ledger publishes the proof", async () => {
  const { store, linkEoa } = setup();
  const wallet = donor();
  const l = await linkEoa(wallet, friend);
  assert.equal(l.baseAddress, wallet.address.toLowerCase());
  assert.equal(l.account, friend);
  assert.equal(store.activeLink(wallet.address.toLowerCase())?.account, friend);
  const [entry] = store.ledger();
  assert.equal(entry.type, "link");
  const data = JSON.parse(entry.data);
  assert.deepEqual([data.base_address, data.account, data.tx, data.signature_kind], [wallet.address.toLowerCase(), friend, l.tx, "eoa"]);
  assert.match(data.message, /wants you to sign in with your Ethereum account/);
  assert.match(data.signature, /^0x[0-9a-f]{130}$/, "anyone can check the signature again from the ledger");
});

test("donations made before the link count for the account once it links", async () => {
  const { store, linkEoa, now } = setup();
  const wallet = donor();
  credit(store, wallet.address, "5", now());
  credit(store, wallet.address, "20", now());
  assert.equal(store.pending(wallet.address.toLowerCase()), 25_000_000n, "waiting, with no account");
  assert.equal(store.total(friend), 0n);
  await linkEoa(wallet, friend);
  assert.equal(store.total(friend), 25_000_000n);
  assert.equal(store.pending(wallet.address.toLowerCase()), 0n);
  assert.deepEqual(store.ledger().map((e) => e.type), ["donation", "donation", "link", "credit", "credit"]);
  verifyLedger(store.ledger());
});

test("a nonce is single use, expires after 10 minutes, and is bound to its account", async () => {
  const { links, chain, message, now } = setup();
  const wallet = donor();
  const { nonce } = await links.nonce(friend);
  const m = message(wallet.address, friend, nonce);
  const signature = await wallet.signMessage({ message: m });
  const tx = chain.record(friend, linkMemo(wallet.address, m));
  await links.link({ message: m, signature, tx });
  // The same message again, even with a fresh record: the nonce is spent.
  await refuses(links.link({ message: m, signature, tx: chain.record(friend, linkMemo(wallet.address, m)) }), 409, "nonce_used");
  await refuses(links.link({ message: m, signature, tx }), 409, "nonce_used");

  // A nonce issued for one account doesn't link another.
  const other = booAddress("mallory");
  const forFriend = (await links.nonce(friend)).nonce;
  const stolen = message(wallet.address, other, forFriend);
  await refuses(links.link({ message: stolen, signature: await wallet.signMessage({ message: stolen }), tx: chain.record(other, linkMemo(wallet.address, stolen)) }), 400, "bad_nonce");

  // A nonce nobody issued.
  const made = message(wallet.address, friend, "f".repeat(32));
  await refuses(links.link({ message: made, signature: await wallet.signMessage({ message: made }), tx: chain.record(friend, linkMemo(wallet.address, made)) }), 400, "bad_nonce");

  // Ten minutes later.
  const second = donor();
  const late = (await links.nonce(friend)).nonce;
  const lateMessage = message(second.address, friend, late);
  const lateSignature = await second.signMessage({ message: lateMessage });
  const lateTx = chain.record(friend, linkMemo(second.address, lateMessage));
  now.advance(600_000);
  await refuses(links.link({ message: lateMessage, signature: lateSignature, tx: lateTx }), 400, "nonce_expired");
});

test("the Base half: only the wallet's own signature over this message links it", async () => {
  const { links, chain, message, store } = setup();
  const wallet = donor();
  const thief = donor();
  const { nonce } = await links.nonce(friend);
  const m = message(wallet.address, friend, nonce);
  const tx = chain.record(friend, linkMemo(wallet.address, m));
  await refuses(links.link({ message: m, signature: await thief.signMessage({ message: m }), tx }), 400, "bad_signature", "someone who doesn't control the wallet");
  await refuses(links.link({ message: m, signature: 7, tx }), 400, "bad_signature");
  await refuses(links.link({ message: m, signature: "0x", tx }), 400, "bad_signature");
  assert.equal(store.activeLink(wallet.address.toLowerCase()), null);
  // A failed attempt doesn't spend the nonce.
  await links.link({ message: m, signature: await wallet.signMessage({ message: m }), tx });
});

test("the account's half: only its own owner-signed record for this wallet and message links it", async () => {
  const { links, chain, message } = setup();
  const wallet = donor();
  const { nonce } = await links.nonce(friend);
  const m = message(wallet.address, friend, nonce);
  const signature = await wallet.signMessage({ message: m });
  const memo = linkMemo(wallet.address, m);
  const attempt = (tx: unknown) => links.link({ message: m, signature, tx });
  chain.owners.set(friend, [`owner-of-${friend}`]);

  await refuses(attempt("ab".repeat(32)), 400, "bad_record", "no such transaction");
  await refuses(attempt("not a tx id"), 400, "bad_tx");
  await refuses(attempt(chain.record(friend, memo, { status: "pending" })), 400, "bad_record", "not finalized");
  await refuses(attempt(chain.record(friend, memo, { status: "failed", error: "insufficient balance" })), 400, "bad_record", "it failed");
  await refuses(attempt(chain.record(friend, memo, { kind: "register_name" })), 400, "bad_record", "not a transfer");
  // Someone else pays the account with the memo: a payment is never a record.
  await refuses(attempt(chain.record(friend, memo, { from: { address: booAddress("mallory") } })), 400, "bad_record");
  // The account pays someone else with the memo.
  await refuses(attempt(chain.record(friend, memo, { to: { address: booAddress("mallory") } })), 400, "bad_record");
  // A session key (an agent's budget) can send transfers, memo included: it doesn't speak for the account.
  await refuses(attempt(chain.record(friend, memo, { signer_key: "a-session-key" })), 400, "bad_record", "signed by a session key");
  // A record for another wallet, or for another message of this wallet.
  await refuses(attempt(chain.record(friend, linkMemo(baseAddress("another-wallet"), m))), 400, "bad_record");
  await refuses(attempt(chain.record(friend, linkMemo(wallet.address, `${m} `))), 400, "bad_record");
  await refuses(attempt(chain.record(friend, `${memo} and more`)), 400, "bad_record");
  // An owner key that was since removed from the account stops counting.
  const good = chain.record(friend, memo);
  chain.owners.set(friend, ["a-newer-key"]);
  await refuses(attempt(good), 400, "bad_record");
  chain.owners.set(friend, [`owner-of-${friend}`]);
  await attempt(good);
});

test("selfRecord follows xRecordOf's rules", () => {
  const t = { id: "a", kind: "transfer", status: "finalized", error: null, height: 5, from: { address: friend }, to: { address: friend }, signer_key: "k", memo: "m" };
  assert.deepEqual(selfRecord(t, friend, ["k"]), { memo: "m", height: 5 });
  assert.equal(selfRecord(t, friend, []), null);
  assert.equal(selfRecord(t, booAddress("other"), ["k"]), null);
  assert.equal(selfRecord({ ...t, error: "x" }, friend, ["k"]), null);
  assert.equal(selfRecord({ ...t, memo: 7 }, friend, ["k"]), null);
  assert.equal(selfRecord(null, friend, ["k"]), null);
});

test("a record makes one link: it can't be handed in again", async () => {
  const { links, chain, message } = setup();
  const wallet = donor();
  const first = (await links.nonce(friend)).nonce;
  const m = message(wallet.address, friend, first);
  const tx = chain.record(friend, linkMemo(wallet.address, m));
  await links.link({ message: m, signature: await wallet.signMessage({ message: m }), tx });
  const second = (await links.nonce(friend)).nonce;
  const m2 = message(wallet.address, friend, second);
  await refuses(links.link({ message: m2, signature: await wallet.signMessage({ message: m2 }), tx }), 409, "tx_used");
});

test("one Base address, one account: a newer link replaces the older, and counted donations stay put", async () => {
  const { store, linkEoa, now } = setup();
  const wallet = donor();
  const address = wallet.address.toLowerCase();
  const second = booAddress("second-account");
  credit(store, address, "100", now());
  await linkEoa(wallet, friend);
  await refuses(linkEoa(wallet, friend), 409, "already_linked");
  await linkEoa(wallet, second);
  assert.equal(store.activeLink(address)?.account, second);
  assert.deepEqual(store.activeLinks(friend), []);
  // The 100 USDC was counted for the first account and stays there: it can't be counted twice.
  assert.equal(store.total(friend), 100_000_000n);
  assert.equal(store.total(second), 0n);
  credit(store, address, "5", now());
  store.attribute(now());
  assert.equal(store.total(second), 5_000_000n, "what comes later goes to the new account");
  const unlink = store.ledger().find((e) => e.type === "unlink")!;
  assert.deepEqual(JSON.parse(unlink.data), { base_address: address, account: friend, tx: null, reason: "replaced" });
});

test("an account links at most five wallets", async () => {
  const { store, linkEoa, links, chain } = setup();
  const wallets = [donor(), donor(), donor(), donor(), donor()];
  for (const w of wallets) await linkEoa(w, friend);
  assert.equal(store.activeLinks(friend).length, 5);
  await refuses(linkEoa(donor(), friend), 409, "too_many_wallets");
  // Another account is not affected, and unlinking one makes room.
  await linkEoa(donor(), booAddress("someone-else"));
  await links.unlink({ tx: chain.record(friend, unlinkMemo(wallets[0].address)) });
  await linkEoa(donor(), friend);
  assert.equal(store.activeLinks(friend).length, 5);
});

test("an unlink record ends the link: later donations stop counting", async () => {
  const { store, links, chain, linkEoa, now } = setup();
  const wallet = donor();
  const address = wallet.address.toLowerCase();
  credit(store, address, "5", now());
  await linkEoa(wallet, friend);
  const tx = chain.record(friend, unlinkMemo(wallet.address));
  const ended = await links.unlink({ tx });
  assert.equal(ended.status, "unlinked");
  assert.equal(store.activeLink(address), null);
  credit(store, address, "20", now());
  store.attribute(now());
  assert.equal(store.total(friend), 5_000_000n, "what was counted stays; what comes later waits");
  assert.equal(store.pending(address), 20_000_000n);
  assert.deepEqual(JSON.parse(store.ledger().at(-2)!.data), { base_address: address, account: friend, tx, reason: "record" });
  await refuses(links.unlink({ tx }), 404, "not_linked");
  // Linked again later: the old unlink record can't end the new link.
  await linkEoa(wallet, friend);
  await refuses(links.unlink({ tx }), 409, "stale_record");
  assert.equal(store.total(friend), 25_000_000n);
});

test("only the account's own owner-signed record unlinks", async () => {
  const { links, chain, linkEoa, store } = setup();
  const wallet = donor();
  await linkEoa(wallet, friend);
  const memo = unlinkMemo(wallet.address);
  const mallory = booAddress("mallory");
  await refuses(links.unlink({ tx: chain.record(mallory, memo) }), 404, "not_linked", "another account's record");
  await refuses(links.unlink({ tx: chain.record(friend, memo, { signer_key: "a-session-key" }) }), 400, "bad_record");
  await refuses(links.unlink({ tx: chain.record(friend, memo, { from: { address: mallory } }) }), 400, "bad_record");
  await refuses(links.unlink({ tx: chain.record(friend, linkMemo(wallet.address, "m")) }), 400, "bad_record", "a link record isn't an unlink");
  await refuses(links.unlink({ tx: "ab".repeat(32) }), 400, "bad_record");
  await refuses(links.unlink({}), 400, "bad_tx");
  assert.equal(store.activeLink(wallet.address.toLowerCase())?.account, friend);
});

test("smart wallets link through ERC-1271, and undeployed ones through ERC-6492 (mocked)", async () => {
  const { links, chain, base, message, store } = setup();
  for (const [word, kind, signature] of [
    ["deployed", "erc1271", `0x${"5a".repeat(320)}`],
    ["counterfactual", "erc6492", serializeErc6492Signature({ address: baseAddress("factory") as `0x${string}`, data: "0xc0ffee", signature: `0x${"6c".repeat(200)}` })],
  ] as const) {
    const wallet = baseAddress(word);
    const { nonce } = await links.nonce(friend);
    const m = message(wallet, friend, nonce);
    const tx = chain.record(friend, linkMemo(wallet, m));
    await refuses(links.link({ message: m, signature, tx }), 400, "bad_signature", "the wallet doesn't accept it yet");
    base.wallets.set(wallet, signature);
    await links.link({ message: m, signature, tx });
    assert.equal(JSON.parse(store.ledger().at(-1)!.data).signature_kind, kind);
  }
  assert.equal(store.activeLinks(friend).length, 2);
});

test("when Base can't be asked, a smart wallet's link waits: the nonce stays usable", async () => {
  const { links, chain, base, message, down } = setup();
  const wallet = baseAddress("deployed");
  const signature = `0x${"5a".repeat(320)}`;
  base.wallets.set(wallet, signature);
  const { nonce } = await links.nonce(friend);
  const m = message(wallet, friend, nonce);
  const tx = chain.record(friend, linkMemo(wallet, m));
  down(true);
  await refuses(links.link({ message: m, signature, tx }), 503, "base_unavailable");
  down(false);
  await links.link({ message: m, signature, tx });
});

test("in the database: one active link per Base address, and a nonce spent once", () => {
  const store = memoryStore();
  const add = (account: string, n: number) => {
    store.newNonce(`n${n}`, account, 10, 0);
    return () => store.addLink({ baseAddress: "0xaa", account, tx: `t${n}`, txHeight: n, message: "m", signature: "0x", signatureKind: "eoa", nonce: `n${n}` }, 1);
  };
  add(friend, 1)();
  const second = add(booAddress("b"), 2);
  second(); // replaces the first, in one transaction
  assert.equal(store.activeLink("0xaa")?.account, booAddress("b"));
  assert.throws(second, /already used/, "the same nonce again is refused, and nothing changes");
  assert.equal(store.ledger().filter((e) => e.type === "link").length, 2);
  assert.equal(store.activeLinks(friend).length, 0);
});
