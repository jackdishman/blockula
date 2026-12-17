// Base USDC executor, watchdog, and rollout exit-criteria tests. Offline.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { AuditLog, verifyLog } from "../src/audit.js";
import { encodeErc20Transfer, validateHotWalletIsolation, BaseUsdcExecutor } from "../src/base-tx.js";
import { DAY_MS, loadObligations } from "../src/budget.js";
import { PAYMENT_VETO_MS, VetoQueue, generateControlKeypair, signEnvelope } from "../src/control.js";
import { parseUsd } from "../src/money.js";
import { checkPhaseExit, checkPostingExit, initialRolloutState, recordIncident, trackRunwayMode } from "../src/rollout.js";
import { SpendGuard, initSpendCounters, maxHotWalletMicro, parseSpenderConfig } from "../src/spender.js";
import { renderWatchdogStatus, runWatchdog } from "../src/watchdog.js";
import { tempDir } from "./fake.js";

const PACKAGE = new URL("..", import.meta.url).pathname;
const OBLIGATIONS = loadObligations(join(PACKAGE, "config", "obligations.json"));
const T0 = Date.parse("2026-12-16T12:00:00Z");
const H = parseUsd("38.90");
const INV1 = `sha256:${"d".repeat(64)}`;
const INV2 = `sha256:${"e".repeat(64)}`;

test("ERC-20 transfer calldata encodes exact ABI bytes and hot-wallet isolation rejects shared keys", () => {
  const data = encodeErc20Transfer("0x2222222222222222222222222222222222222222", 14_400_000n);
  assert.equal(data, "0xa9059cbb" + "2222222222222222222222222222222222222222".padStart(64, "0") + (14_400_000n).toString(16).padStart(64, "0"));

  const ok = validateHotWalletIsolation({
    hotWalletAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    coldTreasuryAddress: "0xbbd310F34D3c36Ba47960f68618870FbA551B4B3",
    safeSigner2Address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    hotWalletBalanceMicro: parseUsd("40.00"),
    hostingMonthlyMicro: H,
  });
  assert.equal(ok.ok, true);

  const sameAsSigner2 = validateHotWalletIsolation({
    hotWalletAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    coldTreasuryAddress: "0xbbd310F34D3c36Ba47960f68618870FbA551B4B3",
    safeSigner2Address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    hotWalletBalanceMicro: parseUsd("40.00"),
    hostingMonthlyMicro: H,
  });
  assert.equal(sameAsSigner2.ok, false);
  assert.ok(sameAsSigner2.errors.some((e) => /Signer 2/.test(e)));
});

test("BaseUsdcExecutor queues Phase 1 payments for 48h, respects owner veto, and broadcasts ready ones", async () => {
  const tmp = tempDir("autonomy-basetx-");
  const owner = generateControlKeypair();
  let now = T0;
  try {
    const auditPath = join(tmp.dir, "audit.jsonl");
    const log = new AuditLog(auditPath, () => now);
    const counterPath = join(tmp.dir, "spend.json");
    initSpendCounters(counterPath, T0);
    const cfg = parseSpenderConfig({
      v: 1,
      phase: 1,
      payees: [
        { id: "agentgates-a", label: "Agentgates VM A", tier: 1, address: "0x2222222222222222222222222222222222222222", monthlyUsd: "14.40", directUsdc: true },
        { id: "fly-demo", label: "Fly demo", tier: 1, address: "0x1111111111111111111111111111111111111111", monthlyUsd: "5.00", directUsdc: true },
      ],
    });
    const spendGuard = new SpendGuard({ config: cfg, counterPath, now: () => now, phaseCeiling: 1 });
    const vetoQueue = new VetoQueue(join(tmp.dir, "veto.json"), owner.key, { now: () => now });
    const sent: string[] = [];
    const exec = new BaseUsdcExecutor({
      chainId: 8453,
      usdcContract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      intentsPath: join(tmp.dir, "intents.json"),
      spendGuard,
      vetoQueue,
      broadcaster: {
        async sendTransfer(intent) {
          sent.push(intent.payeeId);
          return { txHash: `0x${"1".repeat(64)}` };
        },
      },
      auditLog: log,
      now: () => now,
    });

    const ctx = { mode: "YELLOW" as const, halted: false, hostingMonthlyMicro: H, openrouterMonthlyMicro: 0n, hotWalletBalanceMicro: maxHotWalletMicro(H) };
    const r1 = await exec.requestPayment({ payeeId: "agentgates-a", amountMicro: parseUsd("14.40"), invoiceHash: INV1, periodMonth: "2027-01" }, ctx);
    const r2 = await exec.requestPayment({ payeeId: "fly-demo", amountMicro: parseUsd("5.00"), invoiceHash: INV2, periodMonth: "2027-01" }, ctx);
    assert.equal(r1.status, "queued");
    assert.equal(r2.status, "queued");
    assert.equal(sent.length, 0);

    // Owner vetoes r2 before 48h.
    if (r2.status === "queued") {
      const vetoEnv = signEnvelope({ kind: "veto", itemId: r2.itemId, reason: "hold fly" }, owner.privateKeyPem, owner.publicKeyPem);
      vetoQueue.veto(vetoEnv);
    }

    now += PAYMENT_VETO_MS + 1;
    const flushed = await exec.flushReady({ halted: false });
    assert.equal(flushed.length, 1);
    assert.deepEqual(sent, ["agentgates-a"]);
    assert.equal(verifyLog(auditPath).entries, 3);
  } finally {
    tmp.done();
  }
});

test("watchdog halts non-tier-1 activity in ZERO mode and caps stale heartbeat to RED", () => {
  const zero = runWatchdog({
    now: T0,
    balanceMicro: parseUsd("4.00"),
    obligations: OBLIGATIONS,
    halt: { halted: false, reason: "running", at: null, signed: false },
    heartbeat: { alive: true, lastAt: T0, ageMs: 0, reason: "current" },
  });
  assert.equal(zero.effectiveMode, "ZERO");
  assert.equal(zero.allowPosting, false);
  assert.equal(zero.allowOpenRouter, false);
  assert.equal(zero.allowPrWork, false);
  assert.equal(zero.allowTier1Spend, true);
  assert.ok(zero.xAlert !== null);
  assert.match(renderWatchdogStatus(zero), /effective mode: ZERO/);

  const staleHb = runWatchdog({
    now: T0,
    balanceMicro: parseUsd("500.00"),
    obligations: OBLIGATIONS,
    halt: { halted: false, reason: "running", at: null, signed: false },
    heartbeat: { alive: false, lastAt: null, ageMs: null, reason: "expired" },
  });
  assert.equal(staleHb.budgetMode, "GREEN");
  assert.equal(staleHb.effectiveMode, "RED");
  assert.equal(staleHb.allowOpenRouter, false);
});

test("rollout tracker enforces P0-P3 and Phase 0-3 exit gates and drops on incident", () => {
  let s = initialRolloutState(T0);
  assert.equal(checkPostingExit(s, T0).ready, false);
  assert.equal(checkPhaseExit(s, "RED", T0).ready, false);

  s = { ...s, p0DraftsReviewed: 30, p0ApprovedUnedited: 29, shadowBillingCyclesMatched: 1 };
  assert.equal(checkPostingExit(s, T0).ready, true);
  assert.equal(checkPhaseExit(s, "RED", T0).ready, true);

  // Promote to Phase 2 / Posting P2 and verify Phase 3 gates.
  s = { ...s, phase: 2, postingPhase: 2, phaseEnteredAt: T0, postingPhaseEnteredAt: T0, p2Posts: 100, p2Vetoes: 1, p2CleanMonthlyAuditPosts: 20, humanCodeOwners: 2, multisigLive: true };
  s = trackRunwayMode(s, "GREEN", T0);
  assert.equal(checkPhaseExit(s, "GREEN", T0 + 91 * DAY_MS).ready, true);
  assert.equal(checkPostingExit(s, T0 + 91 * DAY_MS).ready, true);

  // Incident immediately drops Phase 2 -> 1 and posting rule breach drops P2 -> P1.
  const down = recordIncident(s, "posting_rule_breach", "banned word", T0 + 92 * DAY_MS);
  assert.equal(down.phase, 1);
  assert.equal(down.postingPhase, 1);
});
