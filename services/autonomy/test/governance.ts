// Co-governance tests: The Moon (North Star agent), The Bat (implementor), and human sovereignty.
// Covers A1-A5 hard gates, 5% donor cap + Soul blend, passed on-chain proposal pinning,
// charter no-self-modification lock, receipted Moon review, separate-provider enforcement, and M1/M2 gates.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AuditLog, parseLog, verifyLog } from "../src/audit.js";
import { DAY_MS } from "../src/budget.js";
import {
  DONOR_PREFERENCE_TTL_MS,
  M2_VETO_WINDOW_MS,
  buildMoonReviewPrompt,
  checkHostAccessGates,
  donorMilliWeight,
  donorScoresByCandidate,
  evaluatePrGate,
  isHumanOnlyPath,
  isM2AutoMergePath,
  rankCandidates,
  reviewWithMoon,
  scoreCandidate,
  type BatSubmission,
  type CandidateFeature,
  type DonorPreference,
  type HostAccessMetrics,
} from "../src/governance.js";
import { parseUsd } from "../src/money.js";
import { verifyReceipt } from "../src/receipt.js";
import { tempDir } from "./fake.js";

const T0 = Date.parse("2026-12-16T12:00:00Z");

const GOOD_HOST: HostAccessMetrics = {
  validatorMemoryMb: 220,
  validatorDiskMb: 900,
  fullNodeDiskGrowthMbPerDay: 82,
  validatorUploadGbPerMonth: 180,
  validatorMonthlyUsdMicro: parseUsd("5.00"),
};

test("A1 to A5 host-access hard gates pass inside limits and reject any single breach", () => {
  assert.equal(checkHostAccessGates(GOOD_HOST).ok, true);
  assert.deepEqual(checkHostAccessGates({ ...GOOD_HOST, validatorMemoryMb: 512 }).breaches.map((b) => b.gate), ["A1"]);
  assert.deepEqual(checkHostAccessGates({ ...GOOD_HOST, validatorDiskMb: 1537 }).breaches.map((b) => b.gate), ["A2"]);
  assert.deepEqual(checkHostAccessGates({ ...GOOD_HOST, fullNodeDiskGrowthMbPerDay: 150 }).breaches.map((b) => b.gate), ["A3"]);
  assert.deepEqual(checkHostAccessGates({ ...GOOD_HOST, validatorUploadGbPerMonth: 1200 }).breaches.map((b) => b.gate), ["A4"]);
  assert.deepEqual(checkHostAccessGates({ ...GOOD_HOST, validatorMonthlyUsdMicro: parseUsd("5.01") }).breaches.map((b) => b.gate), ["A5"]);
});

test("donor weight applies sqrt cap, Soul blend, 90-day expiry, and zero for flagged/unlinked accounts", () => {
  const base: DonorPreference = {
    account: "boo1alice",
    candidateId: "feat-a",
    cumulativeUsdcMicro: parseUsd("100.00"), // sqrt(100) = 10 (at cap)
    soul: 20, // 1 + min(1, 20/20) = 2x -> 20_000 milli-weight
    linked: true,
    flagged: false,
    recordedAt: T0 - DAY_MS,
  };
  assert.equal(donorMilliWeight(base, T0), 20_000);
  // Donating 10,000 USDC still caps base w at 10.
  assert.equal(donorMilliWeight({ ...base, cumulativeUsdcMicro: parseUsd("10000.00") }, T0), 20_000);
  // 4 USDC with 0 Soul -> sqrt(4) = 2, blend 1 -> 2_000.
  assert.equal(donorMilliWeight({ ...base, cumulativeUsdcMicro: parseUsd("4.00"), soul: 0 }, T0), 2_000);
  // Flagged, unlinked, or expired (>90 days) -> 0.
  assert.equal(donorMilliWeight({ ...base, flagged: true }, T0), 0);
  assert.equal(donorMilliWeight({ ...base, linked: false }, T0), 0);
  assert.equal(donorMilliWeight({ ...base, recordedAt: T0 - DONOR_PREFERENCE_TTL_MS - 1 }, T0), 0);

  const scores = donorScoresByCandidate(
    [
      base,
      { ...base, account: "boo1bob", candidateId: "feat-b", cumulativeUsdcMicro: parseUsd("4.00"), soul: 0 },
    ],
    T0,
  );
  assert.equal(scores["feat-a"], 5);
  assert.equal(scores["feat-b"], 0.5);
});

test("rubric caps donor influence at 5%, pins passed on-chain proposals, and hard-rejects A1-A5 breaches", () => {
  const useful: CandidateFeature = {
    id: "useful",
    title: "Improve MCP onboarding speed",
    scores: { usefulness: 5, growth: 4, accessibility: 5, community: 4, donorAdvisory: 0 },
    riskTier: "low",
    projectedHostMetrics: GOOD_HOST,
  };
  const donorOnly: CandidateFeature = {
    id: "donor-only",
    title: "Cosmetic feature backed only by donors",
    scores: { usefulness: 1, growth: 1, accessibility: 3, community: 0, donorAdvisory: 5 },
    riskTier: "low",
    projectedHostMetrics: GOOD_HOST,
  };
  const onChainPassed: CandidateFeature = {
    id: "prop-7",
    title: "Passed governance proposal #7",
    passedProposalId: 7,
    scores: { usefulness: 2, growth: 2, accessibility: 5, community: 2, donorAdvisory: 0 },
    riskTier: "medium",
    projectedHostMetrics: GOOD_HOST,
  };
  const ramBloater: CandidateFeature = {
    id: "bloater",
    title: "High-RAM index",
    scores: { usefulness: 5, growth: 5, accessibility: 5, community: 5, donorAdvisory: 5 },
    riskTier: "low",
    projectedHostMetrics: { ...GOOD_HOST, validatorMemoryMb: 700 },
  };
  const coreNoSignoff: CandidateFeature = {
    id: "core-change",
    title: "Consensus tweak",
    touchesCriticalCore: true,
    humanDesignSignOff: false,
    scores: { usefulness: 5, growth: 5, accessibility: 5, community: 5, donorAdvisory: 0 },
    riskTier: "low",
    projectedHostMetrics: GOOD_HOST,
  };

  // Verify donorAdvisory channel never exceeds 250 milli-points (5% of 5000).
  const sDonor = scoreCandidate(donorOnly);
  assert.equal(sDonor.breakdown.donorAdvisory, 250);
  assert.ok(scoreCandidate(useful).totalMilliPoints > sDonor.totalMilliPoints);

  const ranked = rankCandidates([donorOnly, ramBloater, useful, coreNoSignoff, onChainPassed], [], T0);
  // Passed proposal pins first, then highest rubric eligible candidate (useful), then donor-only;
  // ineligible items (bloater, core-change) drop to the bottom.
  assert.deepEqual(
    ranked.map((r) => [r.id, r.eligible]),
    [
      ["prop-7", true],
      ["useful", true],
      ["donor-only", true],
      ["bloater", false],
      ["core-change", false],
    ],
  );
});

test("no-self-modification charter lock blocks autonomy policy, workflows, dependencies, and core protocol from M2", () => {
  for (const p of [
    "docs/AUTONOMY.md",
    "services/autonomy/src/governance.ts",
    "services/autonomy/src/control.ts",
    "services/autonomy/src/spender.ts",
    "services/autonomy/src/xguard.ts",
    "services/autonomy/config/obligations.json",
    ".github/workflows/ci.yml",
    "deploy/autonomy/Dockerfile",
    "scripts/release.sh",
    "node/src/consensus.rs",
    "sdk-ts/src/tx.ts",
    "package.json",
    "services/autonomy/package.json",
    "node/Cargo.toml",
  ]) {
    assert.equal(isHumanOnlyPath(p), true, p);
    assert.equal(isM2AutoMergePath(p), false, p);
  }
  // Narrow M2 allowlist permits ordinary docs and tests (not AUTONOMY.md).
  for (const p of ["docs/PLAYGROUND.md", "services/autonomy/test/money.ts", "web/lib/v1.test.mjs"]) {
    assert.equal(isHumanOnlyPath(p), false, p);
    assert.equal(isM2AutoMergePath(p), true, p);
  }
  // Non-doc, non-test app code is not human-only, but still requires human merge (not M2 auto-merge).
  assert.equal(isHumanOnlyPath("web/components/site/ProjectSite.tsx"), false);
  assert.equal(isM2AutoMergePath("web/components/site/ProjectSite.tsx"), false);
});

test("The Moon logs a verifiable v1 inference receipt and enforces separate-provider and A1-A5 code overrides", async () => {
  const tmp = tempDir("autonomy-moon-");
  try {
    const auditPath = join(tmp.dir, "audit.jsonl");
    const log = new AuditLog(auditPath, () => T0);

    const sub: BatSubmission = {
      prNumber: 301,
      specId: "spec-playground-docs",
      implementorProvider: "anthropic",
      changedFiles: ["docs/PLAYGROUND.md"],
      linesChanged: 42,
      summary: "Clarify MCP first-tx walkthrough steps",
      objectivesTargeted: ["U3"],
      projectedHostMetrics: GOOD_HOST,
      ciPassed: true,
      replayPassed: true,
    };

    const approveOutput = JSON.stringify({
      decision: "approve",
      alignedObjectives: ["U3"],
      hostAccessOk: true,
      reasons: ["Directly improves U3 onboarding time with zero validator footprint impact."],
    });
    const params = { max_tokens: 512, temperature: "0" };

    const review = await reviewWithMoon({
      submission: sub,
      callMoon: async () => ({ model: "moon/reviewer-1", provider: "openrouter/google", output: approveOutput, params, requestId: "moon-1" }),
      auditLog: log,
      now: () => T0,
    });

    assert.equal(review.verdict.decision, "approve");
    assert.equal(review.overriddenByCode, false);

    // Receipt verifies against the exact prompt, output, params, and digest.
    const check = verifyReceipt(review.receipt, {
      prompt: buildMoonReviewPrompt(sub),
      output: approveOutput,
      params,
      digest: review.receiptDigest,
    });
    assert.equal(check.ok, true);

    // Audit log recorded the receipt in its hash chain.
    const entries = parseLog(readFileSync(auditPath, "utf8"));
    assert.equal(entries[0].type, "moon_review_receipt");
    assert.equal(verifyLog(auditPath).entries, 1);

    // M2 gate with >=2 human code owners enters 72-hour veto window.
    const m2 = evaluatePrGate({ submission: sub, moonReview: review, mergePhase: "M2", humanCodeOwners: 2, halted: false });
    assert.equal(m2.status, "m2_veto_window");
    if (m2.status === "m2_veto_window") assert.equal(m2.vetoWindowMs, M2_VETO_WINDOW_MS);

    // M2 with only 1 human code owner falls back to human merge.
    const m2OneOwner = evaluatePrGate({ submission: sub, moonReview: review, mergePhase: "M2", humanCodeOwners: 1, halted: false });
    assert.equal(m2OneOwner.status, "needs_human_merge");

    // Same provider between The Moon and The Bat is blocked.
    const sameProvider = evaluatePrGate({
      submission: { ...sub, implementorProvider: "openrouter/google" },
      moonReview: review,
      mergePhase: "M2",
      humanCodeOwners: 2,
      halted: false,
    });
    assert.equal(sameProvider.status, "blocked");
    assert.ok(sameProvider.reasons.some((r) => /different model provider/.test(r)));

    // Charter edit (docs/AUTONOMY.md) never enters M2 auto-merge even when Moon approves.
    const charterPr = evaluatePrGate({
      submission: { ...sub, changedFiles: ["docs/AUTONOMY.md"] },
      moonReview: review,
      mergePhase: "M2",
      humanCodeOwners: 2,
      halted: false,
    });
    assert.equal(charterPr.status, "needs_human_merge");

    // Even if The Moon mistakenly approves a PR breaching A1 RAM limit, code overrides to reject.
    const bloatedSub: BatSubmission = { ...sub, prNumber: 302, projectedHostMetrics: { ...GOOD_HOST, validatorMemoryMb: 600 } };
    const overridden = await reviewWithMoon({
      submission: bloatedSub,
      callMoon: async () => ({ model: "moon/reviewer-1", provider: "openrouter/google", output: approveOutput, params, requestId: "moon-2" }),
      auditLog: log,
      now: () => T0 + 1,
    });
    assert.equal(overridden.verdict.decision, "reject");
    assert.equal(overridden.overriddenByCode, true);
    assert.equal(evaluatePrGate({ submission: bloatedSub, moonReview: overridden, mergePhase: "M1", humanCodeOwners: 2, halted: false }).status, "blocked");
    assert.equal(verifyLog(auditPath).entries, 2);
  } finally {
    tmp.done();
  }
});
