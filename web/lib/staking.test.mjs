// Unit tests for web/lib/staking.ts: deduplicating validators, filtering/sorting for /stake,
// and ordering/summarizing unbonding entries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dedupeValidators, filterAndSortValidators, summarizeUnbonding } from "./staking.ts";

const F = 10n ** 9n;
const val = (address, opts = {}) => ({
  validator: { address, name: opts.name ?? null },
  owner: { address, name: opts.name ?? null },
  status: opts.status ?? "active",
  stake: (BigInt(opts.stake ?? 100) * F).toString(),
  stake_display: `${opts.stake ?? 100} FANG`,
  self_bond: (10n * F).toString(),
  self_bond_display: "10 FANG",
  commission_bps: opts.commission_bps ?? 500,
  commission_display: `${(opts.commission_bps ?? 500) / 100}%`,
  eligible: opts.eligible ?? true,
  jailed: opts.jailed ?? null,
  tombstoned_at: opts.tombstoned_at ?? null,
});

test("dedupeValidators preserves first occurrence across active, candidates, and jailed", () => {
  const a1 = val("boo1a", { name: "alpha.boo", status: "active", stake: 500 });
  const a1Dup = val("boo1a", { name: "alpha.boo", status: "candidate", stake: 500 });
  const b1 = val("boo1b", { name: "beta.boo", status: "candidate", stake: 200 });
  const j1 = val("boo1j", { name: "jailed.boo", status: "active", eligible: false, jailed: { at: 10, until: 100, reason: "downtime" } });
  const res = dedupeValidators({ active: [a1], candidates: [a1Dup, b1], jailed: [j1, a1Dup] });
  assert.deepEqual(res.map((v) => v.validator.address), ["boo1a", "boo1b", "boo1j"]);
  assert.equal(res[0].status, "active");
});

test("filterAndSortValidators filters by status/query and sorts by stake, commission, or name", () => {
  const list = [
    val("boo1z", { name: "zeta.boo", status: "active", stake: 300, commission_bps: 1000 }),
    val("boo1a", { name: "alpha.boo", status: "active", stake: 100, commission_bps: 200 }),
    val("boo1c", { name: "cand.boo", status: "candidate", stake: 400, commission_bps: 300 }),
    val("boo1j", { name: "jailed.boo", status: "active", stake: 900, commission_bps: 100, eligible: false, jailed: { at: 1, until: 50, reason: "missed" } }),
  ];

  // Default: eligible, stake_desc
  assert.deepEqual(filterAndSortValidators(list).map((v) => v.validator.address), ["boo1c", "boo1z", "boo1a"]);

  // Active only, lowest commission first
  assert.deepEqual(
    filterAndSortValidators(list, { filter: "active", sort: "commission_asc" }).map((v) => v.validator.address),
    ["boo1a", "boo1z"]
  );

  // Candidates only
  assert.deepEqual(
    filterAndSortValidators(list, { filter: "candidates" }).map((v) => v.validator.address),
    ["boo1c"]
  );

  // Jailed only
  assert.deepEqual(
    filterAndSortValidators(list, { filter: "jailed" }).map((v) => v.validator.address),
    ["boo1j"]
  );

  // Name sort + case-insensitive search by name or address
  assert.deepEqual(
    filterAndSortValidators(list, { filter: "eligible", sort: "name_asc" }).map((v) => v.validator.name),
    ["alpha.boo", "cand.boo", "zeta.boo"]
  );
  assert.deepEqual(
    filterAndSortValidators(list, { filter: "eligible", query: "ZET" }).map((v) => v.validator.address),
    ["boo1z"]
  );
  assert.deepEqual(
    filterAndSortValidators(list, { filter: "eligible", query: "boo1c" }).map((v) => v.validator.address),
    ["boo1c"]
  );
});

test("summarizeUnbonding puts ready entries first and tracks totals and next completion", () => {
  const entries = [
    { id: 3, validator: "boo1b", amount: (20n * F).toString(), completes_at: 500, ready: false },
    { id: 1, validator: "boo1a", amount: (5n * F).toString(), completes_at: 100, ready: true },
    { id: 2, validator: "boo1c", amount: (10n * F).toString(), completes_at: 151, ready: false },
    { id: 4, validator: "boo1d", amount: (7n * F).toString(), completes_at: 250, ready: false },
  ];

  // At height 150, completes_at 151 is ready (completes_at <= height + 1).
  const s = summarizeUnbonding(entries, 150);
  assert.equal(s.readyCount, 2);
  assert.equal(s.pendingCount, 2);
  assert.equal(s.readyTotal, 15n * F);
  assert.equal(s.pendingTotal, 27n * F);
  assert.equal(s.nextReadyAt, 250);
  assert.equal(s.nextBlocksLeft, 100);
  assert.deepEqual(s.ordered.map((e) => e.id), [1, 2, 4, 3]);
  assert.deepEqual(s.ordered.map((e) => e.isReady), [true, true, false, false]);
});
