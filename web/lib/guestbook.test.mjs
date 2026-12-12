// lib/explorer/guestbook.ts: the guestbook program's stored entries decoded, `sign`'s input encoded, which plain payments sign the guestbook, and memos made fit to show. Run with `npm test -w @blockula/web`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bookCount, bookCountPath, bookEntries, bookIsPruned, bookRangePath, decodeEntry, entryKey, entrySignature, GUESTBOOK_PROGRAM, guestbookProgram, MEMO_MAX, signaturesOf, signInput } from "./explorer/guestbook.ts";

const BOOK = "boo1book";
const who = (address, name = null) => ({ address, name, short: address });
const pay = (id, from, to, o = {}) => ({ id, summary: "", kind: "transfer", status: "finalized", error: null, height: 10, from: who(from), to: who(to), amount: "100000000", amount_display: "0.1 FANG", memo: "", ...o });

test("a signature is a finalized transfer that paid the book's account from someone else", () => {
  const txs = [
    pay("a", "boo1vlad", BOOK, { memo: "hi" }),
    pay("b", BOOK, "boo1mina", { memo: "it sent this" }),
    pay("c", "boo1lucy", BOOK, { status: "failed", error: "insufficient balance" }),
    pay("d", "boo1lucy", BOOK, { status: "pending", height: null }),
    pay("e", "boo1lucy", BOOK, { kind: "register_name" }),
    pay("f", "boo1lucy", "boo1other"),
    pay("g", "boo1mina", BOOK),
    pay("a", "boo1vlad", BOOK, { memo: "hi" }),
  ];
  assert.deepEqual(signaturesOf(txs, BOOK).map((s) => s.id), ["a", "g"], "in order, each once");
});

test("memos are text with nothing hidden, cut short", () => {
  const [hostile, sneaky, long, none] = signaturesOf(
    [
      pay("1", "boo1x", BOOK, { memo: '<img src=x onerror="alert(1)">' }),
      pay("2", "boo1x", BOOK, { memo: "a‮b\u0007\nc" }),
      pay("3", "boo1x", BOOK, { memo: "z".repeat(250) }),
      pay("4", "boo1x", BOOK, { memo: undefined }),
    ],
    BOOK,
  );
  assert.equal(hostile.memo, '<img src=x onerror="alert(1)">', "markup is left for React to escape");
  assert.equal(sneaky.memo, "a b c");
  assert.equal([...long.memo].length, MEMO_MAX + 1);
  assert.ok(long.memo.endsWith("…"));
  assert.equal(none.memo, "");
});

test("the book is pruned when the node's history starts after the name was registered", () => {
  assert.equal(bookIsPruned(1_320_483, 75_548, true), true, "a pruning node, at the end of its history");
  assert.equal(bookIsPruned(1_320_483, 75_548, false), false, "more pages to load: not at the end yet");
  assert.equal(bookIsPruned(1, 75_548, true), false, "an archive node holds everything");
  assert.equal(bookIsPruned(1, undefined, true), false, "an archive node that doesn't say when the name was registered");
  assert.equal(bookIsPruned(undefined, 75_548, true), false, "the node didn't say");
});

// The live program's storage on blockula-demo-2 (GET /api/program/{address}/storage, read 2026-12-11): the four
// singletons and three of its six imported entries. Every live entry is an import, so the native ones below are made here.
const P = GUESTBOOK_PROGRAM.address;
const DISH = "boo1tzvyaqpxfy362zdrvnzvd3f6v56c439vcycfjn46fj9m5le898hsj6r9t4";
const DISH_HEX = "58984e80264923a509a364c4c6c53a65358ac4acc130994eba4c8bba7f2729ef";
const LIVE = [
  { key: "62", value: "2e51e1e7a41712f3407c60e905282e13db580f3086b4e3f4e77423d9e1d34da4" },
  { key: "63", value: "0600000000000000" },
  { key: "69", value: "9ea491307070c42cb83d789a993b6b738c9ed10c34d755dee7d8f0b2afe88068" },
  { key: "730000000000000001", value: "60ffaf2cd263c1eb9a9e9e2e59817897b5345ecdc49b2d8b8f2e169d63f46c32e53901000000000000e1f5050000000001c0384f11b35c4bedaa2618a805c7b2f0302a3d4ea31f44e5c08e93ab16d46c411072756e6e696e6720626c6f636b756c61" },
  { key: "730000000000000002", value: "8e7075ed488cc2f5aa9254426fa5309bb9c57318d4d0ffb052ed96b0e79e0341d44e01000000000000e1f5050000000001aeb355d68ab63336adc127a6a689aa7747d243c953a6195aca687b5ce1911fc730636c617564652c2072756e6e696e67206f6e2061207261737062657272792070692c20776173206865726520f09fa687" },
  { key: "730000000000000005", value: `${DISH_HEX}e57615000000000000e1f5050000000001713eaf32a92b86f166cf2febecfc3f3fc6ef2a77cc8dd649f3b4f79d7385102700` },
  { key: "78", value: "01" },
];
const hex = (text) => Buffer.from(text, "utf8").toString("hex");
const u64le = (n) => Buffer.from(new BigUint64Array([BigInt(n)]).buffer).toString("hex");
/** A native entry's value: signer, height, amount, flags 0, memo length, memo. */
const native = (memo, { height = 1_408_200, amount = 100_000_000 } = {}) => `${DISH_HEX}${u64le(height)}${u64le(amount)}00${(hex(memo).length / 2).toString(16).padStart(2, "0")}${hex(memo)}`;

test("the program's stored entries decode: imported ones with the transaction they came from", () => {
  const entries = bookEntries(LIVE, P);
  assert.deepEqual(entries.map((e) => e.index), [1, 2, 5], "only the entries, in the order given");
  assert.deepEqual(entries[2], { index: 5, signer: DISH, height: 1_406_693, amount: "100000000", imported: true, origin_tx: "713eaf32a92b86f166cf2febecfc3f3fc6ef2a77cc8dd649f3b4f79d73851027", memo: "" }, "an import with an empty memo; the signer is an address with the program's prefix");
  assert.equal(entries[0].memo, "running blockula");
  assert.equal(entries[0].height, 80_357);
  assert.equal(entries[1].memo, "claude, running on a raspberry pi, was here 🦇", "a memo is UTF-8");
  assert.equal(entries[1].origin_tx, "aeb355d68ab63336adc127a6a689aa7747d243c953a6195aca687b5ce1911fc7");
  assert.equal(bookCount(LIVE), 6);
  assert.equal(bookCount([{ key: "63", value: "06" }]), null);
  assert.equal(bookCount(undefined), null);
});

test("a native entry has no origin transaction", () => {
  const key = entryKey(6);
  assert.equal(key, "730000000000000006");
  assert.deepEqual(decodeEntry({ key, value: native("hello") }, "boo"), { index: 6, signer: DISH, height: 1_408_200, amount: "100000000", imported: false, origin_tx: null, memo: "hello" });
  assert.equal(decodeEntry({ key, value: native("") }, "boo").memo, "", "signed without a word");
  assert.equal(decodeEntry({ key, value: native("é".repeat(100)) }, "boo").memo, "é".repeat(100), "200 bytes, the longest");
  assert.equal(decodeEntry({ key, value: native("a\u202eb\u0007\nc") }, "boo").memo, "a b c", "nothing hidden");
  assert.equal(decodeEntry({ key, value: native("x", { amount: 2_500_000_000 }) }, "boo").amount, "2500000000");
  assert.deepEqual(entrySignature(decodeEntry({ key, value: native("hi") }, "boo")).from, { address: DISH, name: null, short: "boo1tzvyaq…j6r9t4" });
});

test("records that aren't entries are ignored", () => {
  const good = native("hello");
  const imported = LIVE[5].value;
  const bad = [
    { key: "730000000000000006", value: good.slice(0, -2) }, // a byte short of its memo length
    { key: "730000000000000006", value: `${good}00` }, // a byte over
    { key: "730000000000000006", value: good.slice(0, 96) + "02" + good.slice(98) }, // a flag bit that isn't "imported"
    { key: "730000000000000006", value: imported.slice(0, 98) }, // imported, cut before its origin tx
    { key: "730000000000000006", value: good.slice(0, 80) }, // too short for any entry
    { key: "730000000000000006", value: "zz" },
    { key: "730000000000000006", value: `${DISH_HEX}${u64le(1)}${u64le(1)}00c9${"61".repeat(201)}` }, // a memo over 200 bytes
    { key: "7300000000000006", value: good }, // a short key
    { key: "740000000000000006", value: good }, // another prefix
    { key: "73ffffffffffffffff", value: good }, // an index no page could show
    { key: "730000000000000006" },
    null,
    "730000000000000006",
  ];
  for (const e of bad) assert.equal(decodeEntry(e, "boo"), null, JSON.stringify(e));
  assert.deepEqual(bookEntries(bad, P), []);
  assert.deepEqual(bookEntries(null, P), []);
  assert.deepEqual(bookEntries({ entries: [] }, P), []);
});

test("the book is read from the program's storage, a range of indexes at a time", () => {
  assert.equal(bookCountPath(P), `/program/${P}/storage?after=62&limit=1`);
  assert.equal(bookRangePath(P, 0, 6), `/program/${P}/storage?after=73&limit=6`, "from the first entry: after the bare prefix");
  assert.equal(bookRangePath(P, 300, 325), `/program/${P}/storage?after=73000000000000012b&limit=25`);
});

test("sign's input is the memo's byte count (u32 LE), then its UTF-8 bytes", () => {
  assert.equal(signInput(""), "00000000");
  assert.equal(signInput("hello"), "0500000068656c6c6f");
  assert.equal(signInput("🦇"), "04000000f09fa687");
  assert.equal(signInput("a".repeat(200)), `c8000000${"61".repeat(200)}`);
  assert.throws(() => signInput("a".repeat(201)), /at most 200 bytes/);
  assert.throws(() => signInput("é".repeat(101)), /202/, "bytes, not characters");
});

test("the program is pinned to its chain: the chain id and the whole genesis hash", () => {
  const { chainId, genesisHash } = GUESTBOOK_PROGRAM;
  assert.equal(guestbookProgram(chainId, genesisHash), GUESTBOOK_PROGRAM);
  assert.equal(guestbookProgram(chainId, genesisHash.toUpperCase()), GUESTBOOK_PROGRAM);
  assert.equal(guestbookProgram(chainId, genesisHash.replace(/^./, "0")), null, "the same id on another genesis");
  assert.equal(guestbookProgram("blockula-dev", genesisHash), null);
  assert.equal(guestbookProgram(chainId, undefined), null);
  assert.match(GUESTBOOK_PROGRAM.versionDigest, /^[0-9a-f]{64}$/);
});

test("plain payments the program's book already holds aren't signatures again", () => {
  const txs = [
    pay("fwd", P, BOOK, { memo: "the program forwarding a sign's value" }),
    pay("call", "boo1vlad", BOOK, { kind: "call_program" }),
    pay("713e", "boo1dish", BOOK),
    pay("plain", "boo1mina", BOOK, { memo: "the old way" }),
  ];
  assert.deepEqual(signaturesOf(txs, BOOK, { from: P, ids: ["713e"] }).map((s) => s.id), ["plain"]);
  assert.deepEqual(signaturesOf(txs, BOOK).map((s) => s.id), ["fwd", "713e", "plain"], "without a program, as before");
});
