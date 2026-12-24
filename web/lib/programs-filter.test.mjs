// Unit tests for web/lib/programs-filter.ts: filtering, searching, and sorting deployed programs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { filterAndSortPrograms } from "./programs-filter.ts";

const F = 10n ** 9n;
const row = (address, opts = {}) => ({
  address,
  creator: { address: opts.creatorAddr ?? "boo1creator", name: opts.creatorName ?? null },
  created_at: opts.created_at ?? 10,
  wasm_hash: opts.wasm_hash ?? "aa".repeat(32),
  interface_hash: opts.interface_hash ?? "bb".repeat(32),
  version: opts.version ?? 1,
  accepts_transfers: opts.accepts_transfers ?? false,
  balance: (BigInt(opts.balance ?? 0) * F).toString(),
  balance_display: `${opts.balance ?? 0} FANG`,
  items: opts.items ?? 0,
});

test("filterAndSortPrograms filters by capabilities/state, searches by address/creator/hash, and sorts", () => {
  const rows = [
    row("boo1p1", { creatorName: "alice.boo", created_at: 100, balance: 50, items: 2, accepts_transfers: true, wasm_hash: "11".repeat(32) }),
    row("boo1p2", { creatorName: "bob.boo", created_at: 200, balance: 0, items: 10, accepts_transfers: false, wasm_hash: "22".repeat(32) }),
    row("boo1p3", { creatorName: "carol.boo", created_at: 150, balance: 250, items: 0, accepts_transfers: true, interface_hash: "33".repeat(32) }),
  ];

  // Default: newest first
  assert.deepEqual(filterAndSortPrograms(rows).map((r) => r.address), ["boo1p2", "boo1p3", "boo1p1"]);

  // Filters
  assert.deepEqual(filterAndSortPrograms(rows, { filter: "accepts_transfers" }).map((r) => r.address), ["boo1p3", "boo1p1"]);
  assert.deepEqual(filterAndSortPrograms(rows, { filter: "has_balance" }).map((r) => r.address), ["boo1p3", "boo1p1"]);
  assert.deepEqual(filterAndSortPrograms(rows, { filter: "has_storage" }).map((r) => r.address), ["boo1p2", "boo1p1"]);

  // Sorts
  assert.deepEqual(filterAndSortPrograms(rows, { sort: "balance_desc" }).map((r) => r.address), ["boo1p3", "boo1p1", "boo1p2"]);
  assert.deepEqual(filterAndSortPrograms(rows, { sort: "storage_desc" }).map((r) => r.address), ["boo1p2", "boo1p1", "boo1p3"]);

  // Search by creator, address, wasm_hash, interface_hash
  assert.deepEqual(filterAndSortPrograms(rows, { query: "ALICE" }).map((r) => r.address), ["boo1p1"]);
  assert.deepEqual(filterAndSortPrograms(rows, { query: "222222" }).map((r) => r.address), ["boo1p2"]);
  assert.deepEqual(filterAndSortPrograms(rows, { query: "333333" }).map((r) => r.address), ["boo1p3"]);
  assert.deepEqual(filterAndSortPrograms(rows, { query: "boo1p1" }).map((r) => r.address), ["boo1p1"]);
});
