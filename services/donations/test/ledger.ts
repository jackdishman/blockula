// The public ledger, offline: the hash chain, what breaks it, the CSV, and the database's own
// refusal to change an entry.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.js";
import { LEDGER_GENESIS, canonical, entryHash, ledgerCsv, parseLedgerCsv, verifyLedger, type LedgerEntry } from "../src/ledger.js";
import { memoryStore } from "./fake.js";

function filled(): Store {
  const s = memoryStore();
  s.append("config", { tiers: [{ id: "t1", min_usdc: "5", fang: "500" }], pool: "boo1pool" }, 1_000);
  s.append("donation", { base_tx: "0xaa", log_index: 3, base_address: "0xdonor", usdc: "5", micro_usdc: "5000000", block: 12, block_hash: "0xbb" }, 2_000);
  s.append("link", { base_address: "0xdonor", account: "boo1friend", tx: "cc", message: 'line one\nline "two", with a comma', signature: "0x01", signature_kind: "eoa" }, 3_000);
  s.append("payout", { account: "boo1friend", kind: "tier", tier: "t1", handle: null, fang: "500", drops: "500000000000", tx: "dd", height: 9, memo: "thanks:v1:boo1friend:t1" }, 4_000);
  return s;
}

test("canonical JSON sorts keys and has one text per value", () => {
  assert.equal(canonical({ b: 1, a: "x", c: [{ z: null, y: "q" }] }), '{"a":"x","b":1,"c":[{"y":"q","z":null}]}');
  assert.equal(canonical({ a: 1, b: 2 }), canonical({ b: 2, a: 1 }));
  assert.throws(() => canonical({ a: 1.5 }), /whole number/);
  assert.throws(() => canonical({ a: 2 ** 60 }), /whole number/);
});

test("each entry holds the hash of the one before", () => {
  const entries = filled().ledger();
  assert.deepEqual(entries.map((e) => e.seq), [1, 2, 3, 4]);
  assert.equal(entries[0].prev, LEDGER_GENESIS);
  for (let i = 1; i < entries.length; i++) assert.equal(entries[i].prev, entries[i - 1].hash);
  // The hash is what the documentation says: SHA-256 over prev, seq, at, type and data, one a line.
  const e = entries[1];
  assert.equal(e.hash, createHash("sha256").update(`${e.prev}\n${e.seq}\n${e.at}\n${e.type}\n${e.data}`).digest("hex"));
  assert.equal(e.hash, entryHash(e.prev, e.seq, e.at, e.type, e.data));
  assert.equal(verifyLedger(entries), entries[3].hash);
});

test("the head is the newest entry's number and hash", () => {
  const s = memoryStore();
  assert.deepEqual(s.ledgerHead(), { seq: 0, hash: LEDGER_GENESIS });
  const e = s.append("config", { a: "b" }, 5);
  assert.deepEqual(s.ledgerHead(), { seq: 1, hash: e.hash });
});

test("any change to a published ledger breaks the chain", () => {
  const entries = filled().ledger();
  const change = (i: number, patch: Partial<LedgerEntry>) => entries.map((e, n) => (n === i ? { ...e, ...patch } : e));
  assert.throws(() => verifyLedger(change(1, { data: entries[1].data.replace('"5"', '"50"') })), /entry 2's hash doesn't match/);
  assert.throws(() => verifyLedger(change(1, { at: 2_001 })), /entry 2's hash doesn't match/);
  assert.throws(() => verifyLedger(change(3, { type: "anchor" })), /entry 4's hash doesn't match/);
  assert.throws(() => verifyLedger([entries[0], entries[2], entries[3]]), /gap/);
  assert.throws(() => verifyLedger([entries[1], entries[0]]), /gap/);
  // An entry rewritten with its own hash recomputed: the next one no longer points at it.
  const forged = { ...entries[1], data: '{"usdc":"500"}' };
  forged.hash = entryHash(forged.prev, forged.seq, forged.at, forged.type, forged.data);
  assert.throws(() => verifyLedger(change(1, forged)), /entry 3 doesn't hold the hash of entry 2/);
  // A reader who keeps yesterday's head checks only what came after.
  assert.equal(verifyLedger(entries.slice(2), { seq: 2, hash: entries[1].hash }), entries[3].hash);
  assert.throws(() => verifyLedger(entries.slice(2), { seq: 2, hash: "0".repeat(64) }), /doesn't hold the hash/);
});

test("the CSV carries what the hash covers, and reads back to the same chain", () => {
  const entries = filled().ledger();
  const csv = ledgerCsv(entries);
  const lines = csv.split("\r\n");
  assert.equal(lines[0], "seq,at,time,type,account,base_address,usdc,fang,tx,data,prev,hash");
  assert.match(lines[2], /^"2","2000","1970-01-01T00:00:02.000Z","donation","","0xdonor","5","","0xaa",/);
  assert.match(csv, /"4","4000","[^"]+","payout","boo1friend","","","500","dd",/);
  // Quotes, commas and line breaks inside a field survive.
  const back = parseLedgerCsv(csv);
  assert.deepEqual(back, entries.map((e) => ({ ...e })));
  assert.equal(verifyLedger(back), entries[3].hash);
  assert.match(JSON.parse(back[2].data).message, /line one\nline "two", with a comma/);
  assert.throws(() => parseLedgerCsv("a,b\r\n1,2\r\n"), /first line names other columns/);
});

test("the database refuses to change or remove a ledger entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "donations-ledger."));
  try {
    const path = join(dir, "d.sqlite");
    const s = new Store(path, 8453);
    s.append("config", { a: "b" }, 1);
    s.close();
    const raw = new DatabaseSync(path);
    assert.throws(() => raw.exec("UPDATE ledger SET data = '{}' WHERE seq = 1"), /append-only/);
    assert.throws(() => raw.exec("DELETE FROM ledger"), /append-only/);
    raw.close();
    const again = new Store(path, 8453);
    assert.equal(again.ledger().length, 1, "and it is all there after a reopen");
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one service a database: a second can't open a file the first holds", () => {
  const dir = mkdtempSync(join(tmpdir(), "donations-lock."));
  try {
    const path = join(dir, "d.sqlite");
    const first = new Store(path, 8453, { exclusive: true });
    first.append("config", { a: "b" }, 1);
    assert.throws(() => new Store(path, 8453, { exclusive: true }), /in use by another donation service/);
    first.close();
    new Store(path, 8453, { exclusive: true }).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
