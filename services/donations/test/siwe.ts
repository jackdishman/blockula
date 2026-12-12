// The link message and its signature, offline: the exact text, what is refused in it, the memo,
// and the three ways a signature is checked (an ordinary account by key recovery; a smart wallet
// through ERC-1271 and an undeployed one through ERC-6492, both with a stand-in for Base's
// eth_call).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, custom, keccak256, serializeErc6492Signature, stringToBytes } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { LinkError, linkMemo, linkMessage, parseBaseMemo, readLinkMessage, unlinkMemo, viemVerifier, type LinkTerms } from "../src/siwe.js";
import { CHAIN, FakeBase, baseAddress, booAddress } from "./fake.js";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const donor = privateKeyToAccount(generatePrivateKey());
const account = booAddress("friend");
const terms = (over: Partial<LinkTerms> = {}): LinkTerms => ({ domain: "blockula.app", uri: "https://blockula.app/donate", address: donor.address, account, chain: CHAIN, nonce: "0123456789abcdef0123456789abcdef", issuedAt: new Date(NOW), ...over });
const expect = { domains: ["blockula.app"], chain: CHAIN, prefix: "boo", now: NOW };
const refused = (message: unknown, pattern: RegExp, what?: string) => assert.throws(() => readLinkMessage(message, expect), (e: unknown) => e instanceof LinkError && e.status === 400 && pattern.test(e.message), what);

/** A verifier over a real viem client whose transport is the stand-in for Base. */
function verifierOver(base: FakeBase) {
  const rpc = base.rpc("base");
  return viemVerifier(createPublicClient({ transport: custom({ request: ({ method, params }) => rpc.request(method, params ?? []) }) }));
}

test("the message is EIP-4361 text that names the account, the chain and the nonce", () => {
  assert.equal(
    linkMessage(terms({ expirationTime: new Date(NOW + 600_000) })),
    [
      "blockula.app wants you to sign in with your Ethereum account:",
      donor.address,
      "",
      `Link this Base wallet to Blockula account ${account} for FANG thank-you sends. FANG has no value.`,
      "",
      "URI: https://blockula.app/donate",
      "Version: 1",
      "Chain ID: 8453",
      "Nonce: 0123456789abcdef0123456789abcdef",
      "Issued At: 2026-12-11T12:00:00.000Z",
      "Expiration Time: 2026-12-11T12:10:00.000Z",
      "Resources:",
      `- urn:blockula:chain:blockula-test:genesis:${CHAIN.genesisHash}`,
      `- urn:blockula:account:${account}`,
    ].join("\n"),
  );
});

test("a well-formed message reads back to its wallet, account, nonce and digest", () => {
  const message = linkMessage(terms());
  assert.deepEqual(readLinkMessage(message, expect), { address: donor.address.toLowerCase(), account, nonce: "0123456789abcdef0123456789abcdef", digest: keccak256(stringToBytes(message)).slice(2, 34) });
  // A lowercase address in the terms still gives the checksummed message.
  assert.equal(linkMessage(terms({ address: donor.address.toLowerCase() })), message);
});

test("a message for another site, chain or account is refused", () => {
  refused(linkMessage(terms({ domain: "evil.example", uri: "https://evil.example/" })), /is for evil\.example, not this service/);
  refused(linkMessage(terms({ uri: "https://evil.example/donate" })), /URI that isn't an https page of its domain/);
  refused(linkMessage(terms({ uri: "http://blockula.app/donate" })), /URI that isn't an https page/);
  refused(linkMessage(terms()).replace("Chain ID: 8453", "Chain ID: 1"), /is for chain 1, not Base/);
  refused(linkMessage(terms({ chain: { chainId: "blockula-test", genesisHash: "cd".repeat(32) } })), /isn't for this chain/, "the same chain id, another genesis");
  refused(linkMessage(terms({ chain: { chainId: "blockula-other", genesisHash: CHAIN.genesisHash } })), /isn't for this chain/);
  refused(linkMessage(terms({ account: "alice.boo" })), /doesn't name a Blockula account's address/, "a name is not an address");
  refused(linkMessage(terms({ account: account.replace(/^boo1/, "tboo1") })), /doesn't name a Blockula account's address/, "another chain's prefix");
});

test("a message that is expired, from the future or not this service's text is refused", () => {
  refused(linkMessage(terms({ expirationTime: new Date(NOW - 1) })), /has expired/);
  refused(linkMessage(terms({ issuedAt: new Date(NOW + 6 * 60_000) })), /dated in the future/);
  const message = linkMessage(terms());
  refused(message.replace("FANG has no value.", "FANG has no value. Also send 100 FANG to mallory."), /isn't the link message as this service writes it/);
  refused(message.replace(`for FANG thank-you sends`, "for anything"), /isn't the link message as this service writes it/);
  refused(`${message}\n- urn:blockula:account:${booAddress("mallory")}`, /two resources/);
  refused(message.replace("Version: 1", "Version: 2"), /isn't version 1/);
  refused(`${message}\nextra`, /isn't a Sign-In with Ethereum message/);
  refused(message.replace("Issued At:", "Request ID: x\nIssued At:"), /isn't a Sign-In with Ethereum message/);
  refused(message.replace("Resources:", "Request ID: 7\nResources:"), /fields this service doesn't use/);
  refused("hello", /isn't a Sign-In with Ethereum message/);
  refused(42, /isn't text/);
  refused(message + " ".repeat(2_000), /at most 2,000 characters/);
});

test("the record's memo names the wallet and the first 16 bytes of the message's Keccak-256", () => {
  const message = linkMessage(terms());
  const memo = linkMemo(donor.address, message);
  assert.equal(memo, `base-link:v1:${donor.address.toLowerCase()}:${keccak256(stringToBytes(message)).slice(2, 34)}`);
  assert.ok(Buffer.byteLength(memo) < 256, "well under the chain's 256-byte memo limit");
  assert.deepEqual(parseBaseMemo(memo), { type: "link", address: donor.address.toLowerCase(), digest: memo.slice(-32) });
  assert.deepEqual(parseBaseMemo(`base-link:v1:${donor.address}:${memo.slice(-32)}`), { type: "link", address: donor.address.toLowerCase(), digest: memo.slice(-32) }, "a checksummed address reads the same");
  assert.deepEqual(parseBaseMemo(unlinkMemo(donor.address)), { type: "unlink", address: donor.address.toLowerCase() });
  for (const other of [`${memo} `, `x${memo}`, memo.slice(0, -1), `base-link:v2:${memo.slice(13)}`, "base-unlink:v1:0x123", "x-link:v1:handle:20", "", null, 7]) assert.equal(parseBaseMemo(other), null);
});

test("an ordinary account's signature is checked by key recovery, with no call to Base", async () => {
  const base = new FakeBase();
  const verifier = verifierOver(base);
  const message = linkMessage(terms());
  const signature = await donor.signMessage({ message });
  assert.equal(await verifier.verify(donor.address, message, signature), "eoa");
  assert.equal(await verifier.verify(donor.address.toLowerCase(), message, signature), "eoa");
  assert.equal(base.calls.eth_call, undefined);
});

test("a signature by another key, or over another message, isn't the wallet's", async () => {
  const base = new FakeBase();
  const verifier = verifierOver(base);
  const message = linkMessage(terms());
  const other = privateKeyToAccount(generatePrivateKey());
  assert.equal(await verifier.verify(donor.address, message, await other.signMessage({ message })), null);
  assert.equal(await verifier.verify(donor.address, message, await donor.signMessage({ message: `${message} ` })), null);
  assert.equal(await verifier.verify(donor.address, message, "0x"), null);
  assert.equal(await verifier.verify(donor.address, message, "not hex"), null);
  assert.equal(await verifier.verify(donor.address, message, `0x${"00".repeat(9_000)}`), null, "an oversized signature is refused unasked");
});

test("a smart wallet's signature is checked by the wallet on Base (ERC-1271, mocked)", async () => {
  const base = new FakeBase();
  const verifier = verifierOver(base);
  const wallet = baseAddress("smart-wallet");
  const message = linkMessage(terms({ address: wallet }));
  // A passkey wallet's signature: not 65 bytes, and nothing a key recovery could check.
  const signature = `0x${"5a".repeat(320)}`;
  base.wallets.set(wallet, signature);
  assert.equal(await verifier.verify(wallet, message, signature), "erc1271");
  assert.equal(base.calls.eth_call, 1, "one read-only call");
  assert.equal(await verifier.verify(wallet, message, `0x${"5b".repeat(320)}`), null, "a signature the wallet doesn't accept");
  assert.equal(await verifier.verify(baseAddress("not-a-wallet"), message, signature), null);
});

test("a smart wallet with a 65-byte signature still goes to the wallet when recovery doesn't match", async () => {
  const base = new FakeBase();
  const verifier = verifierOver(base);
  const wallet = baseAddress("owner-key-wallet");
  const message = linkMessage(terms({ address: wallet }));
  const signature = await donor.signMessage({ message }); // the wallet's owner signs; the wallet's address is not the owner's
  base.wallets.set(wallet, signature);
  assert.equal(await verifier.verify(wallet, message, signature), "erc1271");
});

test("a smart wallet that isn't deployed yet is checked through ERC-6492 (mocked)", async () => {
  const base = new FakeBase();
  const verifier = verifierOver(base);
  const wallet = baseAddress("counterfactual-wallet");
  const message = linkMessage(terms({ address: wallet }));
  const signature = serializeErc6492Signature({ address: baseAddress("factory") as `0x${string}`, data: "0xc0ffee", signature: `0x${"6c".repeat(200)}` });
  base.wallets.set(wallet, signature);
  assert.equal(await verifier.verify(wallet, message, signature), "erc6492");
  assert.equal(base.calls.eth_call, 1);
  const forged = serializeErc6492Signature({ address: baseAddress("factory") as `0x${string}`, data: "0xc0ffee", signature: `0x${"6d".repeat(200)}` });
  assert.equal(await verifier.verify(wallet, message, forged), null);
});

test("when Base can't be asked, the verifier says so instead of answering", async () => {
  const verifier = viemVerifier(
    createPublicClient({
      transport: custom(
        {
          request: async () => {
            throw new Error("connection refused");
          },
        },
        { retryCount: 0 },
      ),
    }),
  );
  await assert.rejects(verifier.verify(baseAddress("smart-wallet"), "m", `0x${"5a".repeat(320)}`));
});
