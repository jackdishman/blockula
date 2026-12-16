// Deterministic Base USDC spender policy tests: phase locks, allowlist, caps, mode/ZERO
// watchdog, duplicate invoices, veto window trigger, and fail-closed counters. Offline.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PAYMENT_VETO_MS } from "../src/control.js";
import { parseUsd } from "../src/money.js";
import {
  CODE_SPEND_PHASE_CEILING,
  SpendGuard,
  initSpendCounters,
  maxHotWalletMicro,
  monthlySpendCapMicro,
  parseSpenderConfig,
  perPaymentCapMicro,
  type SpendContext,
} from "../src/spender.js";
import { tempDir } from "./fake.js";

const T0 = Date.parse("2026-12-16T12:00:00Z");
const H = parseUsd("38.90");
const INV1 = `sha256:${"a".repeat(64)}`;
const INV2 = `sha256:${"b".repeat(64)}`;
const INV3 = `sha256:${"c".repeat(64)}`;

const RAW_CFG = (phase: number) => ({
  v: 1,
  phase,
  payees: [
    { id: "fly-demo", label: "Fly demo validator", tier: 1, address: "0x1111111111111111111111111111111111111111", monthlyUsd: "5.00", directUsdc: true },
    { id: "agentgates-a", label: "Agentgates VM A", tier: 1, address: "0x2222222222222222222222222222222222222222", monthlyUsd: "14.40", directUsdc: true },
    { id: "agentgates-b", label: "Agentgates VM B", tier: 2, address: "0x2222222222222222222222222222222222222222", monthlyUsd: "14.40", directUsdc: true },
    { id: "porkbun", label: "Porkbun domain", tier: 3, address: "0x3333333333333333333333333333333333333333", monthlyUsd: "3.00", directUsdc: true },
    { id: "card-only", label: "Card-only vendor", tier: 3, address: "0x5555555555555555555555555555555555555555", monthlyUsd: "3.00", directUsdc: false },
    { id: "large-host", label: "Hypothetical 25 USD host", tier: 1, address: "0x4444444444444444444444444444444444444444", monthlyUsd: "25.00", directUsdc: true },
  ],
});

const CTX = (overrides: Partial<SpendContext> = {}): SpendContext => ({
  mode: "YELLOW",
  halted: false,
  hostingMonthlyMicro: H,
  openrouterMonthlyMicro: 0n,
  hotWalletBalanceMicro: maxHotWalletMicro(H),
  ...overrides,
});

test("phase 0 and CODE_SPEND_PHASE_CEILING keep live spending locked", () => {
  const tmp = tempDir("autonomy-spend-");
  const counterPath = join(tmp.dir, "spend.json");
  try {
    assert.equal(CODE_SPEND_PHASE_CEILING, 0);
    const g0 = new SpendGuard({ config: parseSpenderConfig(RAW_CFG(0)), counterPath, now: () => T0 });
    const d0 = g0.authorize({ payeeId: "agentgates-a", amountMicro: parseUsd("14.40"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX());
    assert.equal(d0.allowed, false);
    assert.equal(d0.reason, "shadow");

    // Asking for phase 1 without raising CODE_SPEND_PHASE_CEILING is refused.
    const g1 = new SpendGuard({ config: parseSpenderConfig(RAW_CFG(1)), counterPath, now: () => T0 });
    const d1 = g1.authorize({ payeeId: "agentgates-a", amountMicro: parseUsd("14.40"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX());
    assert.equal(d1.allowed, false);
    assert.equal(d1.reason, "phase_not_built");
  } finally {
    tmp.done();
  }
});

test("config rejects zero addresses and caps compute exact micro-USD formulas", () => {
  assert.throws(() => parseSpenderConfig({ v: 1, phase: 0, payees: [{ id: "bad", label: "x", tier: 1, address: "0x0000000000000000000000000000000000000000", monthlyUsd: "5.00", directUsdc: true }] }), /non-zero/);
  assert.equal(maxHotWalletMicro(H), parseUsd("48.625"));
  assert.equal(monthlySpendCapMicro(H, parseUsd("10.00")), parseUsd("53.79"));
  const cfg = parseSpenderConfig(RAW_CFG(1));
  assert.equal(perPaymentCapMicro(cfg.payees["fly-demo"]), parseUsd("5.50"));
  assert.equal(perPaymentCapMicro(cfg.payees["large-host"]), parseUsd("20.00"));
});

test("Phase 1 enforces allowlist, caps, halt switch, duplicate invoice, and 48h veto window", () => {
  const tmp = tempDir("autonomy-spend-p1-");
  const counterPath = join(tmp.dir, "spend.json");
  let now = T0;
  try {
    const g = new SpendGuard({ config: parseSpenderConfig(RAW_CFG(1)), counterPath, now: () => now, phaseCeiling: 1 });
    // Fails closed if counter file does not exist.
    const missing = g.authorize({ payeeId: "agentgates-a", amountMicro: parseUsd("14.40"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX());
    assert.equal(missing.allowed, false);
    assert.equal(missing.reason, "counters_missing");

    initSpendCounters(counterPath, T0);
    assert.throws(() => initSpendCounters(counterPath, T0), /never reset/);

    // Halted refuses everything.
    const halted = g.authorize({ payeeId: "agentgates-a", amountMicro: parseUsd("14.40"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX({ halted: true }));
    assert.equal(halted.allowed, false);
    assert.equal(halted.reason, "halted");

    // Unknown payee refused.
    const unk = g.authorize({ payeeId: "attacker", amountMicro: parseUsd("1.00"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX());
    assert.equal(unk.allowed, false);
    assert.equal(unk.reason, "unknown_payee");

    // Non-direct-USDC vendor is held under direct-USDC-only policy.
    const cardOnly = g.authorize({ payeeId: "card-only", amountMicro: parseUsd("3.00"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX());
    assert.equal(cardOnly.allowed, false);
    assert.equal(cardOnly.reason, "not_direct_usdc");

    // Above pinned+10% refused.
    const over = g.authorize({ payeeId: "fly-demo", amountMicro: parseUsd("5.51"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX());
    assert.equal(over.allowed, false);
    assert.equal(over.reason, "per_payment_cap");

    // Valid payment in Phase 1 succeeds and mandates a 48h veto window.
    const ok1 = g.authorize({ payeeId: "agentgates-a", amountMicro: parseUsd("14.40"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX());
    assert.equal(ok1.allowed, true);
    assert.equal(ok1.needsVetoWindow, true);
    assert.equal(ok1.vetoWindowMs, PAYMENT_VETO_MS);

    // Same invoice hash cannot be paid twice.
    const dup = g.authorize({ payeeId: "agentgates-a", amountMicro: parseUsd("14.40"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX());
    assert.equal(dup.allowed, false);
    assert.equal(dup.reason, "duplicate_invoice");

    // Second large payment same day trips 25 USDC daily cap (14.40 + 14.40 = 28.80 > 25).
    const daily = g.authorize({ payeeId: "agentgates-b", amountMicro: parseUsd("14.40"), invoiceHash: INV2, periodMonth: "2027-01" }, CTX());
    assert.equal(daily.allowed, false);
    assert.equal(daily.reason, "daily_cap");

    // Smaller payment same day fits (14.40 + 5.00 = 19.40 <= 25).
    const ok2 = g.authorize({ payeeId: "fly-demo", amountMicro: parseUsd("5.00"), invoiceHash: INV2, periodMonth: "2027-01" }, CTX());
    assert.equal(ok2.allowed, true);

    // Clock going backwards fails closed.
    now = T0 - 1000;
    const back = g.authorize({ payeeId: "porkbun", amountMicro: parseUsd("3.00"), invoiceHash: INV3, periodMonth: "2027-01" }, CTX());
    assert.equal(back.allowed, false);
    assert.equal(back.reason, "clock_backwards");

    // Corrupt counter file fails closed.
    now = T0 + 1000;
    writeFileSync(counterPath, "{corrupt");
    const corrupt = g.authorize({ payeeId: "porkbun", amountMicro: parseUsd("3.00"), invoiceHash: INV3, periodMonth: "2027-01" }, CTX());
    assert.equal(corrupt.allowed, false);
    assert.equal(corrupt.reason, "counters_corrupt");
  } finally {
    tmp.done();
  }
});

test("mode gating and ZERO-mode watchdog allow only oldest-due Tier 1 bill", () => {
  const tmp = tempDir("autonomy-spend-mode-");
  const counterPath = join(tmp.dir, "spend.json");
  try {
    initSpendCounters(counterPath, T0);
    const g = new SpendGuard({ config: parseSpenderConfig(RAW_CFG(2)), counterPath, now: () => T0, phaseCeiling: 2 });

    // RED sheds tier 3.
    const redT3 = g.authorize({ payeeId: "porkbun", amountMicro: parseUsd("3.00"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX({ mode: "RED" }));
    assert.equal(redT3.allowed, false);
    assert.equal(redT3.reason, "mode_shed");

    // ZERO sheds tier 2 and enforces oldest-due Tier 1 order.
    const zeroT2 = g.authorize({ payeeId: "agentgates-b", amountMicro: parseUsd("14.40"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX({ mode: "ZERO", nextDueTier1Id: "fly-demo" }));
    assert.equal(zeroT2.allowed, false);
    assert.equal(zeroT2.reason, "mode_shed");

    const zeroWrongOrder = g.authorize({ payeeId: "agentgates-a", amountMicro: parseUsd("14.40"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX({ mode: "ZERO", nextDueTier1Id: "fly-demo" }));
    assert.equal(zeroWrongOrder.allowed, false);
    assert.equal(zeroWrongOrder.reason, "zero_mode_order");

    const zeroOk = g.authorize({ payeeId: "fly-demo", amountMicro: parseUsd("5.00"), invoiceHash: INV1, periodMonth: "2027-01" }, CTX({ mode: "ZERO", nextDueTier1Id: "fly-demo" }));
    assert.equal(zeroOk.allowed, true);
    // Phase 2 routine renewal of 1 month does not need a veto window, whereas prepay > 1 month does.
    assert.equal(zeroOk.needsVetoWindow, false);

    const prepay = g.authorize({ payeeId: "agentgates-a", amountMicro: parseUsd("14.40"), invoiceHash: INV2, periodMonth: "2027-01", prepayMonths: 2 }, CTX({ mode: "GREEN" }));
    assert.equal(prepay.allowed, true);
    assert.equal(prepay.needsVetoWindow, true);
  } finally {
    tmp.done();
  }
});
