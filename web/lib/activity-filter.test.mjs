// lib/explorer/activity-filter.ts: account activity filtering. Run with `npm test -w @blockula/web`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { distinctKinds, filterAccountTxs, txKindOf } from "./explorer/activity-filter.ts";

const F = 1_000_000_000n;
const label = (name) => ({ address: `boo1${name}`, name: `${name}.boo`, short: `boo1${name}…` });
const vlad = label("vlad");
const mina = label("mina");
const val = label("val");

const sample = [
  { id: "tx-send-1", summary: "vlad.boo sent 10 FANG to mina.boo", status: "finalized", height: 10, kind: "transfer", from: vlad, to: mina, amount: String(10n * F), fee: "4000", signer_key: "k-agent", memo: "garlic bread" },
  { id: "tx-recv-2", summary: "mina.boo sent 5 FANG to vlad.boo", status: "finalized", height: 11, kind: "transfer", from: mina, to: vlad, amount: String(5n * F), fee: "4000", memo: "thanks" },
  { id: "tx-stake-3", summary: "vlad.boo delegated 20 FANG to val.boo", status: "finalized", height: 12, kind: "delegate", from: vlad, to: val, amount: String(20n * F), fee: "4000", signer_key: "k-owner" },
  { id: "tx-vote-4", summary: "vlad.boo voted aye on proposal #2", status: "finalized", height: 13, action: { type: "vote", proposal_id: 2 }, from: vlad, fee: "4000", signer_key: "k-owner" },
];

test("txKindOf and distinctKinds normalize and sort unique kinds", () => {
  assert.equal(txKindOf(sample[0]), "transfer");
  assert.equal(txKindOf(sample[3]), "vote");
  assert.deepEqual(distinctKinds(sample), ["delegate", "transfer", "vote"]);
});

test("filterAccountTxs filters by direction, signer key, action kind, and search query", () => {
  assert.deepEqual(
    filterAccountTxs(sample, "boo1vlad", { filter: { by: "in" } }).map((t) => t.id),
    ["tx-recv-2"],
  );
  assert.deepEqual(
    filterAccountTxs(sample, "boo1vlad", { filter: { by: "key", key: "k-agent" } }).map((t) => t.id),
    ["tx-send-1"],
  );
  assert.deepEqual(
    filterAccountTxs(sample, "boo1vlad", { filter: { by: "all" }, kind: "delegate" }).map((t) => t.id),
    ["tx-stake-3"],
  );
  assert.deepEqual(
    filterAccountTxs(sample, "boo1vlad", { filter: { by: "all" }, query: "GARLIC" }).map((t) => t.id),
    ["tx-send-1"],
  );
  assert.deepEqual(
    filterAccountTxs(sample, "boo1vlad", { filter: { by: "all" }, query: "tx-vote-4" }).map((t) => t.id),
    ["tx-vote-4"],
  );
  assert.deepEqual(
    filterAccountTxs(sample, "boo1vlad", { filter: { by: "out" }, kind: "transfer", query: "mina" }).map((t) => t.id),
    ["tx-send-1"],
  );
});
