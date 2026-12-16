// Donor preferences, Hunt executor, GitHub sandbox, weekly report, and 2-of-3 multisig plan tests. Offline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AuditLog, verifyLog } from "../src/audit.js";
import { parseBotAccountConfig } from "../src/bot-account.js";
import { DAY_MS, loadObligations } from "../src/budget.js";
import { collectDonorPreferences, parseDonorPreferenceMemo } from "../src/donor-prefs.js";
import { formatMoonReviewBody, httpGitHubClient } from "../src/github.js";
import { CODE_HUNT_PHASE_CEILING, HuntExecutor } from "../src/hunts.js";
import { parseUsd } from "../src/money.js";
import { checkMultisigReadiness, loadMultisigPlan } from "../src/multisig-plan.js";
import { initialRolloutState } from "../src/rollout.js";
import { runWeeklyCycle } from "../src/weekly.js";
import { tempDir } from "./fake.js";

const PACKAGE = new URL("..", import.meta.url).pathname;
const T0 = Date.parse("2026-12-16T12:00:00Z");

test("donor preference parser enforces fixed format, 7-day cooldown, and 90-day lapse", () => {
  const published = new Set(["feat-a", "feat-b"]);
  assert.equal(parseDonorPreferenceMemo("pref:v1:feat-a", published), "feat-a");
  assert.equal(parseDonorPreferenceMemo("pref:v1:unknown", published), null);
  assert.equal(parseDonorPreferenceMemo("please build feat-a", published), null);

  const accounts = new Map([
    ["boo1alice", { account: "boo1alice", cumulativeUsdcMicro: parseUsd("50"), soul: 10, linked: true, flagged: false }],
    ["boo1stale", { account: "boo1stale", cumulativeUsdcMicro: parseUsd("50"), soul: 10, linked: true, flagged: false }],
  ]);
  const prefs = collectDonorPreferences({
    memos: [
      { account: "boo1alice", memo: "pref:v1:feat-a", at: T0 - 10 * DAY_MS },
      // Within 7-day cooldown -> ignored.
      { account: "boo1alice", memo: "pref:v1:feat-b", at: T0 - 5 * DAY_MS },
      // Older than 90 days -> lapsed.
      { account: "boo1stale", memo: "pref:v1:feat-b", at: T0 - 95 * DAY_MS },
    ],
    accounts,
    publishedCandidateIds: published,
    now: T0,
  });
  assert.equal(prefs.length, 1);
  assert.equal(prefs[0].account, "boo1alice");
  assert.equal(prefs[0].candidateId, "feat-a");
});

test("HuntExecutor stays locked at phase 0 and enforces caps and human-merger rule when enabled", async () => {
  const tmp = tempDir("autonomy-hunts-");
  try {
    assert.equal(CODE_HUNT_PHASE_CEILING, 0);
    const { caps } = parseBotAccountConfig(JSON.parse(readFileSync(join(PACKAGE, "config", "bot-account.json"), "utf8")));
    const log = new AuditLog(join(tmp.dir, "audit.jsonl"), () => T0);
    const chain = {
      async createHunt() {
        return { txId: "tx-open-1", huntId: 12 };
      },
      async awardHunt() {
        return { txId: "tx-award-1" };
      },
    };
    const h0 = new HuntExecutor({ phase: 0, caps, chain, auditLog: log });
    assert.equal((await h0.openHunt({ issueNumber: 1, title: "Fix", amountFang: "500", balanceFang: "5000", openHunts: 0, halted: false })).status, "refused");

    const h1 = new HuntExecutor({ phase: 1, caps, chain, auditLog: log, phaseCeiling: 1 });
    const opened = await h1.openHunt({ issueNumber: 1, title: "Fix", amountFang: "500", balanceFang: "21000", openHunts: 0, halted: false });
    assert.equal(opened.status, "submitted");
    if (opened.status === "submitted") assert.equal(opened.excessFang, "1000");

    const badAward = await h1.awardHunt({
      huntId: 12,
      recipient: "boo1dev",
      prNumber: 99,
      amountFang: "500",
      balanceFang: "20500",
      awardedLast30DaysFang: "0",
      prMergedByHumanMaintainer: true,
      mergerLogin: "blockula-bat[bot]",
      humanMaintainers: ["jackdishman"],
      halted: false,
    });
    assert.equal(badAward.status, "refused");
  } finally {
    tmp.done();
  }
});

test("GitHub client enforces fork-only PRs, refuses .github edits, and posts block-only Moon reviews", async () => {
  const calls: { url: string; method: string; body?: string }[] = [];
  const gh = httpGitHubClient({
    repo: "jackdishman/blockula",
    getToken: () => "ghp_secret_test",
    fetch: (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      return new Response(JSON.stringify({ id: 77, number: 305, html_url: "https://github.com/jackdishman/blockula/pull/305" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
  });

  // Same-owner PR refused.
  await assert.rejects(
    gh.openForkPr({ headOwner: "jackdishman", headBranch: "feat", baseBranch: "main", title: "t", body: "b", changedFiles: ["docs/PLAYGROUND.md"] }),
    /fork only/,
  );
  // .github workflow edit refused.
  await assert.rejects(
    gh.openForkPr({ headOwner: "blockula-bat", headBranch: "feat", baseBranch: "main", title: "t", body: "b", changedFiles: [".github/workflows/ci.yml"] }),
    /refused from modifying/,
  );
  const pr = await gh.openForkPr({ headOwner: "blockula-bat", headBranch: "feat", baseBranch: "main", title: "t", body: "b", changedFiles: ["docs/PLAYGROUND.md"] });
  assert.equal(pr.number, 305);

  const review = {
    verdict: { decision: "reject" as const, alignedObjectives: [], hostAccessOk: false, reasons: ["A1 exceeded"] },
    moonProvider: "openrouter/google",
    moonModel: "moon/1",
    receipt: { v: 1 as const, model: "moon/1", provider: "openrouter/google", promptHash: `sha256:${"a".repeat(64)}`, outputHash: `sha256:${"b".repeat(64)}`, paramsHash: `sha256:${"c".repeat(64)}`, at: T0, requestId: "r1" },
    receiptDigest: `sha256:${"f".repeat(64)}`,
    parseError: null,
    overriddenByCode: true,
  };
  assert.match(formatMoonReviewBody(review), /The Moon alignment review: `REJECT`/);
  await gh.postMoonReview(305, review);
  const lastBody = JSON.parse(calls.at(-1)!.body!) as { event: string };
  assert.equal(lastBody.event, "REQUEST_CHANGES");
});

test("weekly cycle writes clean report and multisig readiness checks checked-in plan and isolation", () => {
  const tmp = tempDir("autonomy-weekly-");
  try {
    const auditPath = join(tmp.dir, "audit.jsonl");
    const log = new AuditLog(auditPath, () => T0);
    const obligations = loadObligations(join(PACKAGE, "config", "obligations.json"));
    const report = runWeeklyCycle({
      now: T0,
      candidates: [
        {
          id: "u3-docs",
          title: "Shorten MCP setup",
          scores: { usefulness: 5, growth: 4, accessibility: 5, community: 4 },
          riskTier: "low",
          projectedHostMetrics: { validatorMemoryMb: 200, validatorDiskMb: 800, fullNodeDiskGrowthMbPerDay: 80, validatorUploadGbPerMonth: 100, validatorMonthlyUsdMicro: parseUsd("5.00") },
        },
      ],
      donorMemos: [],
      donorAccounts: new Map(),
      balanceMicro: parseUsd("21.15"),
      obligations,
      halt: { halted: false, reason: "running", at: null, signed: false },
      heartbeat: { alive: true, lastAt: T0, ageMs: 0, reason: "current" },
      rollout: initialRolloutState(T0),
      outDir: tmp.dir,
      auditLog: log,
    });
    assert.equal(report.ranked.length, 1);
    assert.equal(verifyLog(auditPath).entries, 1);
    const md = readFileSync(join(tmp.dir, "weekly-report.md"), "utf8");
    assert.ok(!/[–—]/.test(md));
    assert.match(md, /The Moon/);

    // Checked-in multisig.json is still planned (not ready yet).
    const plan = loadMultisigPlan(join(PACKAGE, "config", "multisig.json"));
    const r = checkMultisigReadiness(plan);
    assert.equal(r.baseReady, false);
    assert.equal(r.blockulaReady, false);

    // Complete 2-of-3 passes unless Signer 2 shares VM B ops hot wallet.
    const full = {
      ...plan,
      signers: [
        { id: 1, holder: "owner", status: "ok", blockula: { owner_key_id: "a".repeat(64) }, base_signer_address: "0x1111111111111111111111111111111111111111" },
        { id: 2, holder: "bot", status: "ok", blockula: { owner_key_id: "b".repeat(64) }, base_signer_address: "0x2222222222222222222222222222222222222222" },
        { id: 3, holder: "third", status: "ok", blockula: { owner_key_id: "c".repeat(64) }, base_signer_address: "0x3333333333333333333333333333333333333333" },
      ],
    };
    assert.equal(checkMultisigReadiness(full, { opsHotWalletAddress: "0x9999999999999999999999999999999999999999" }).baseReady, true);
    assert.equal(checkMultisigReadiness(full, { opsHotWalletAddress: "0x2222222222222222222222222222222222222222" }).baseReady, false);
  } finally {
    tmp.done();
  }
});
