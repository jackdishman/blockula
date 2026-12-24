// lib/send.ts: Send's form checks before Review. Amounts stay strings in FANG; the fee and a
// first payment's opening burn are counted once the wallet has priced them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { looksLikePayLink, sendAmountProblem, sendTotal } from "./send.ts";

const F = 1_000_000_000n;
const base = { available: 100n * F, locked: 0n, pending: 0n, lockedWhy: "by a vote or vesting", fee: null, opening: 0n, fresh: false };

test("looksLikePayLink: a URL or a /send? query, never a name or address", () => {
  assert.equal(looksLikePayLink("alice.boo"), false);
  assert.equal(looksLikePayLink("tboo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"), false);
  assert.equal(looksLikePayLink("https://wallet.example/send?to=alice.boo&amount=1"), true);
  assert.equal(looksLikePayLink("http://localhost:3000/send?to=alice.boo"), true);
  assert.equal(looksLikePayLink("/send?to=alice.boo&amount=1"), true);
  assert.equal(looksLikePayLink("  "), false);
});

test("sendAmountProblem: empty is fine, zero and junk are not, and the balance still wins first", () => {
  assert.deepEqual(sendAmountProblem({ ...base, amount: "" }), { drops: null, error: null });
  assert.equal(sendAmountProblem({ ...base, amount: "0" }).error, "Enter more than zero.");
  assert.equal(sendAmountProblem({ ...base, amount: "1.1234567891" }).error, "Use a number like 1 or 0.25 (up to 9 decimals).");
  assert.equal(sendAmountProblem({ ...base, amount: "1,5" }).error, "Use a number like 1 or 0.25 (up to 9 decimals).");
  assert.match(sendAmountProblem({ ...base, amount: "101" }).error, /^You only have 100 FANG\.$/);
  assert.match(sendAmountProblem({ ...base, amount: "60", available: 50n * F, locked: 50n * F, lockedWhy: "by your vote on proposal #2 until about 21:15" }).error, /locked by your vote on proposal #2/);
  assert.match(sendAmountProblem({ ...base, amount: "60", available: 50n * F, pending: 10n * F }).error, /after your pending transactions/);
});

test("sendAmountProblem: once the fee is known, the total has to fit, including opening a new account", () => {
  const fee = 50_000n;
  // The whole balance, with nothing left for the fee: refused on the form, not at Review.
  assert.match(sendAmountProblem({ ...base, amount: "100", fee }).error, /^You can send up to 99\.99995 FANG now, after the fee\.$/);
  assert.equal(sendAmountProblem({ ...base, amount: "99.99995", fee }).error, null);
  // A first payment: 0.1 FANG to open, and at least 0.01 FANG.
  const opening = 100_000_000n;
  assert.equal(sendAmountProblem({ ...base, amount: "0.001", fee, opening, fresh: true }).error, "A first payment must be at least 0.01 FANG.");
  assert.equal(sendAmountProblem({ ...base, amount: "0.01", fee, opening, fresh: true }).error, null);
  assert.match(sendAmountProblem({ ...base, amount: "99.9", fee, opening, fresh: true }).error, /after the fee and opening their account/);
  assert.equal(sendAmountProblem({ ...base, amount: "99.89995", fee, opening, fresh: true }).error, null);
  // Fee unknown: the form still lets Review price it, as it always did.
  assert.equal(sendAmountProblem({ ...base, amount: "100", fee: null }).error, null);
  assert.equal(sendTotal(F, fee, opening), F + fee + opening);
});
