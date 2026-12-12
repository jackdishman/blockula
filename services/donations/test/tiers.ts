// The tier engine, offline: pure functions over integers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TIERS, parseTiers } from "../src/config.js";
import { checkTiers, fangText, formatUsdc, nextSend, owed, parseUsdc, tierFor, type Tier } from "../src/tiers.js";

const FANG = 10n ** 9n;
const tiers = parseTiers(DEFAULT_TIERS);
const usdc = parseUsdc;
/** What a send would be, in whole FANG (0 when nothing). */
const send = (table: readonly Tier[], total: string, paid = 0n, sent: string[] = []) => {
  const s = nextSend(table, usdc(total), paid * FANG, new Set(sent));
  return s.send ? { tier: s.tier.id, fang: s.amount / FANG } : s.why;
};

test("amounts are integers: USDC in micro-USDC, FANG in drops", () => {
  assert.equal(usdc("5"), 5_000_000n);
  assert.equal(usdc("2.5"), 2_500_000n);
  assert.equal(usdc("0.000001"), 1n);
  assert.equal(formatUsdc(2_500_000n), "2.5");
  assert.equal(formatUsdc(100_000_000n), "100");
  assert.equal(fangText(15_000n * FANG), "15000");
  assert.equal(fangText(1_500_000_000n), "1.5");
  for (const bad of ["", "5.", ".5", "1e3", "-1", "5.0000001", " 5", "5 USDC"]) assert.throws(() => usdc(bad), /isn't an amount of USDC/, bad);
  assert.throws(() => usdc(5 as unknown as string), /isn't an amount of USDC/, "a number is refused: no floats");
});

test("the default table: 5 -> 500, 25 -> 3,000, 100 -> 15,000", () => {
  assert.deepEqual(tiers.map((t) => [t.id, formatUsdc(t.minUsdc), fangText(t.fang)]), [["t1", "5", "500"], ["t2", "25", "3000"], ["t3", "100", "15000"]]);
});

test("owed is the highest tier reached, and nothing under the first", () => {
  assert.equal(tierFor(tiers, usdc("4.999999")), null);
  assert.equal(owed(tiers, 0n), 0n);
  assert.equal(owed(tiers, usdc("4.999999")), 0n);
  assert.equal(owed(tiers, usdc("5")), 500n * FANG);
  assert.equal(owed(tiers, usdc("24.999999")), 500n * FANG);
  assert.equal(owed(tiers, usdc("25")), 3_000n * FANG);
  assert.equal(owed(tiers, usdc("99.99")), 3_000n * FANG);
  assert.equal(owed(tiers, usdc("100")), 15_000n * FANG);
});

test("crossing one tier sends that tier", () => {
  assert.equal(send(tiers, "4"), "below_first_tier");
  assert.deepEqual(send(tiers, "5"), { tier: "t1", fang: 500n });
  assert.deepEqual(send(tiers, "7.5"), { tier: "t1", fang: 500n });
});

test("crossing a higher tier sends the difference", () => {
  // 5 USDC, then 20 more: tier 1, then tier 2 as 3,000 - 500.
  assert.deepEqual(send(tiers, "25", 500n, ["t1"]), { tier: "t2", fang: 2_500n });
  assert.deepEqual(send(tiers, "100", 3_000n, ["t1", "t2"]), { tier: "t3", fang: 12_000n });
});

test("crossing several tiers at once is one send for the sum", () => {
  assert.deepEqual(send(tiers, "30"), { tier: "t2", fang: 3_000n });
  assert.deepEqual(send(tiers, "100"), { tier: "t3", fang: 15_000n });
  assert.deepEqual(send(tiers, "100", 500n, ["t1"]), { tier: "t3", fang: 14_500n });
});

test("the top tier is flat: more donations past it send nothing", () => {
  assert.deepEqual(send(tiers, "1000000"), { tier: "t3", fang: 15_000n });
  assert.equal(send(tiers, "1000000", 15_000n, ["t3"]), "nothing_owed");
  assert.equal(send(tiers, "100.01", 15_000n, ["t1", "t2", "t3"]), "nothing_owed");
});

test("nothing is sent twice for the same total", () => {
  assert.equal(send(tiers, "5", 500n, ["t1"]), "nothing_owed");
  assert.equal(send(tiers, "24", 500n, ["t1"]), "nothing_owed");
});

test("a changed table never takes anything back", () => {
  // Lowered amounts: an account that was sent 3,000 at tier 2 keeps it and is owed nothing more.
  const lower = parseTiers([{ id: "t1", minUsdc: "5", fang: "100" }, { id: "t2", minUsdc: "25", fang: "1000" }, { id: "t3", minUsdc: "100", fang: "2000" }]);
  assert.equal(send(lower, "30", 3_000n, ["t2"]), "nothing_owed");
  assert.equal(send(lower, "100", 3_000n, ["t2"]), "nothing_owed", "paid is already above the new top tier: nothing, and nothing negative");
  // Raised thresholds: an account that no longer reaches a tier it was sent keeps what it has.
  const dearer = parseTiers([{ id: "t1", minUsdc: "50", fang: "500" }, { id: "t2", minUsdc: "250", fang: "3000" }]);
  assert.equal(send(dearer, "30", 3_000n, ["t2"]), "below_first_tier");
});

test("a changed table sends the difference for tiers not sent yet", () => {
  // Lowered thresholds: 12 USDC now reaches a new tier.
  const cheaper = parseTiers([{ id: "t1", minUsdc: "5", fang: "500" }, { id: "t1b", minUsdc: "10", fang: "1000" }, { id: "t2", minUsdc: "25", fang: "3000" }]);
  assert.deepEqual(send(cheaper, "12", 500n, ["t1"]), { tier: "t1b", fang: 500n });
  // Raised amounts: the next tier an account reaches pays up to the new total.
  const raised = parseTiers([{ id: "t1", minUsdc: "5", fang: "600" }, { id: "t2", minUsdc: "25", fang: "4000" }, { id: "t3", minUsdc: "100", fang: "20000" }]);
  assert.deepEqual(send(raised, "25", 500n, ["t1"]), { tier: "t2", fang: 3_500n });
  // A tier taken out of the table: the tiers left still pay by their own ids.
  const fewer = parseTiers([{ id: "t1", minUsdc: "5", fang: "500" }, { id: "t3", minUsdc: "100", fang: "15000" }]);
  assert.deepEqual(send(fewer, "100", 3_000n, ["t1", "t2"]), { tier: "t3", fang: 12_000n });
});

test("one send per account and tier id: a raised amount isn't topped up for a tier already sent", () => {
  const raised = parseTiers([{ id: "t1", minUsdc: "5", fang: "600" }, { id: "t2", minUsdc: "25", fang: "3000" }]);
  assert.equal(send(raised, "5", 500n, ["t1"]), "tier_already_sent");
  // The operator gives the tier a new id to send the difference.
  const renamed = parseTiers([{ id: "t1-600", minUsdc: "5", fang: "600" }, { id: "t2", minUsdc: "25", fang: "3000" }]);
  assert.deepEqual(send(renamed, "5", 500n, ["t1"]), { tier: "t1-600", fang: 100n });
});

test("a tier table must be non-decreasing in both columns", () => {
  const t = (id: string, minUsdc: string, fang: string) => ({ id, minUsdc, fang });
  assert.throws(() => parseTiers([]), /at least one tier/);
  assert.throws(() => parseTiers([t("a", "25", "500"), t("b", "5", "3000")]), /minUsdc must be above/);
  assert.throws(() => parseTiers([t("a", "5", "500"), t("b", "5", "3000")]), /minUsdc must be above/, "the same threshold twice");
  assert.throws(() => parseTiers([t("a", "5", "3000"), t("b", "25", "500")]), /fang can't be under/);
  assert.throws(() => parseTiers([t("a", "0", "500")]), /minUsdc must be above 0/);
  assert.throws(() => parseTiers([t("a", "5", "0")]), /fang must be above 0/);
  assert.throws(() => parseTiers([t("a", "5", "500"), t("a", "25", "3000")]), /share the id/);
  assert.throws(() => parseTiers([t("Tier 1", "5", "500")]), /a tier's id/);
  assert.throws(() => parseTiers([{ id: "a", minUsdc: 5, fang: "500" }]), /minUsdc is an amount of USDC as text/);
  assert.throws(() => parseTiers([{ id: "a", minUsdc: "5", fang: 500 }]), /fang is an amount of FANG as text/);
  assert.throws(() => parseTiers([{ id: "a", minUsdc: "5", fang: "500", bonus: "1" }]), /doesn't know: bonus/);
  // Equal FANG at two tiers is allowed (non-decreasing), and sends nothing at the second.
  const flat = parseTiers([t("a", "5", "500"), t("b", "25", "500")]);
  checkTiers(flat);
  assert.equal(send(flat, "25", 500n, ["a"]), "nothing_owed");
});
