// lib/explorer/boos-filter.ts: /boos directory filtering. Run with `npm test -w @blockula/web`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { countDirectoryRoles, filterDirectoryAccounts } from "./explorer/boos-filter.ts";

const row = (addr, overrides = {}) => ({
  account: { address: addr, name: overrides.label ?? null, short: `${addr.slice(0, 8)}…` },
  names: overrides.names ?? [],
  balance: overrides.balance ?? "1000000000",
  balance_display: "1 FANG",
  transferable: overrides.balance ?? "1000000000",
  transferable_display: "1 FANG",
  last_active: overrides.last_active ?? 10,
  validator: overrides.validator ?? false,
  program: overrides.program ?? false,
  system: overrides.system ?? null,
});

const sample = [
  row("boo1vlad", { names: ["vlad.boo"], validator: true }),
  row("boo1prog", { program: true }),
  row("boo1treas", { system: "treasury", label: "Treasury" }),
  row("boo1anon", {}),
];

test("countDirectoryRoles tallies named, validators, programs, and system rows", () => {
  assert.deepEqual(countDirectoryRoles(sample), {
    total: 4,
    named: 1,
    validators: 1,
    programs: 1,
    system: 1,
  });
});

test("filterDirectoryAccounts filters by role and searches names, address, and system role", () => {
  assert.deepEqual(filterDirectoryAccounts(sample, { role: "named" }).map((r) => r.account.address), ["boo1vlad"]);
  assert.deepEqual(filterDirectoryAccounts(sample, { role: "validators" }).map((r) => r.account.address), ["boo1vlad"]);
  assert.deepEqual(filterDirectoryAccounts(sample, { role: "programs" }).map((r) => r.account.address), ["boo1prog"]);
  assert.deepEqual(filterDirectoryAccounts(sample, { role: "hide-system" }).map((r) => r.account.address), ["boo1vlad", "boo1prog", "boo1anon"]);
  assert.deepEqual(filterDirectoryAccounts(sample, { query: "@VLAD" }).map((r) => r.account.address), ["boo1vlad"]);
  assert.deepEqual(filterDirectoryAccounts(sample, { query: "treasury" }).map((r) => r.account.address), ["boo1treas"]);
  assert.deepEqual(filterDirectoryAccounts(sample, { role: "programs", query: "boo1prog" }).map((r) => r.account.address), ["boo1prog"]);
});
