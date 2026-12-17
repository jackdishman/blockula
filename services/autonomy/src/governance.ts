/**
 * Co-governance engine: The Moon (North Star agent), The Bat (implementor), and people
 * (docs/AUTONOMY.md "Co-governance: The Moon, The Bat, and people").
 *
 * Code enforces every invariant:
 * - Host-access hard gates A1 to A5 (never overridden by rubric score or model opinion).
 * - Weighted feature-selection rubric with 5% donor advisory cap and passed on-chain proposal pinning.
 * - No-self-modification charter lock (neither agent may auto-merge edits to its own goals,
 *   guards, workflows, deploy scripts, dependencies, consensus, crypto, or state format).
 * - The Moon's alignment review runs on a different model provider than The Bat and logs a v1
 *   inference receipt into the hash-chained AuditLog before its verdict is used.
 * - M2 auto-merge requires >=2 human code owners, CI + replay + A1-A5 + The Moon approval,
 *   narrow allowlisted paths under 200 lines, and a 72-hour human veto window.
 */
import type { AuditData, AuditLog } from "./audit.js";
import { DAY_MS, HOUR_MS } from "./budget.js";
import type { ModelCaller } from "./drafter.js";
import { isRecord } from "./files.js";
import { parseUsd } from "./money.js";
import { makeReceipt, receiptDigest, type InferenceReceipt } from "./receipt.js";

export const DONOR_PREFERENCE_TTL_MS = 90 * DAY_MS;
export const DONOR_PREFERENCE_COOLDOWN_MS = 7 * DAY_MS;
export const M2_VETO_WINDOW_MS = 72 * HOUR_MS;
export const M2_MAX_LINES = 200;

/** Host-access hard gates A1 to A5 (docs/AUTONOMY.md). Any breach is a hard reject. */
export const HOST_LIMITS = {
  /** A1: validator memory strictly under 512 MB resident. */
  maxValidatorMemoryMb: 512,
  /** A2: validator disk fits a 3 GB volume half empty (1536 MB). */
  maxValidatorDiskMb: 1536,
  /** A3: full node disk growth strictly under 150 MB/day. */
  maxFullNodeDiskGrowthMbPerDay: 150,
  /** A4: validator upload strictly under 1.2 TB/month (1200 GB). */
  maxValidatorUploadGbPerMonth: 1200,
  /** A5: monthly cost of one validator at most 5.00 USD. */
  maxValidatorMonthlyUsdMicro: parseUsd("5.00"),
} as const;

export interface HostAccessMetrics {
  validatorMemoryMb: number;
  validatorDiskMb: number;
  fullNodeDiskGrowthMbPerDay: number;
  validatorUploadGbPerMonth: number;
  validatorMonthlyUsdMicro: bigint;
}

export type HostGateId = "A1" | "A2" | "A3" | "A4" | "A5";

export interface HostAccessCheck {
  ok: boolean;
  breaches: { gate: HostGateId; detail: string }[];
}

/** Deterministic A1 to A5 hard-gate check. */
export function checkHostAccessGates(m: HostAccessMetrics): HostAccessCheck {
  const breaches: { gate: HostGateId; detail: string }[] = [];
  if (!Number.isFinite(m.validatorMemoryMb) || m.validatorMemoryMb < 0 || m.validatorMemoryMb >= HOST_LIMITS.maxValidatorMemoryMb) {
    breaches.push({ gate: "A1", detail: `validator memory ${m.validatorMemoryMb} MB must be under ${HOST_LIMITS.maxValidatorMemoryMb} MB` });
  }
  if (!Number.isFinite(m.validatorDiskMb) || m.validatorDiskMb < 0 || m.validatorDiskMb > HOST_LIMITS.maxValidatorDiskMb) {
    breaches.push({ gate: "A2", detail: `validator disk ${m.validatorDiskMb} MB exceeds half of a 3 GB volume (${HOST_LIMITS.maxValidatorDiskMb} MB)` });
  }
  if (!Number.isFinite(m.fullNodeDiskGrowthMbPerDay) || m.fullNodeDiskGrowthMbPerDay < 0 || m.fullNodeDiskGrowthMbPerDay >= HOST_LIMITS.maxFullNodeDiskGrowthMbPerDay) {
    breaches.push({ gate: "A3", detail: `full node disk growth ${m.fullNodeDiskGrowthMbPerDay} MB/day must be under ${HOST_LIMITS.maxFullNodeDiskGrowthMbPerDay} MB/day` });
  }
  if (!Number.isFinite(m.validatorUploadGbPerMonth) || m.validatorUploadGbPerMonth < 0 || m.validatorUploadGbPerMonth >= HOST_LIMITS.maxValidatorUploadGbPerMonth) {
    breaches.push({ gate: "A4", detail: `validator upload ${m.validatorUploadGbPerMonth} GB/month must be under ${HOST_LIMITS.maxValidatorUploadGbPerMonth} GB/month` });
  }
  if (m.validatorMonthlyUsdMicro < 0n || m.validatorMonthlyUsdMicro > HOST_LIMITS.maxValidatorMonthlyUsdMicro) {
    breaches.push({ gate: "A5", detail: `validator monthly cost exceeds 5.00 USD` });
  }
  return { ok: breaches.length === 0, breaches };
}

// ---- Donor advisory signal (capped at 5% of total rubric score) ----

export interface DonorPreference {
  account: string;
  candidateId: string;
  /** Credited cumulative USDC donations in micro-USD. */
  cumulativeUsdcMicro: bigint;
  /** Account Soul (whole or fractional, >= 0). */
  soul: number;
  linked: boolean;
  flagged: boolean;
  /** Timestamp when the preference was recorded. */
  recordedAt: number;
}

/**
 * Advisory weight for one donor preference (docs/AUTONOMY.md "Donor input"):
 *   w = min(10, sqrt(cumulative USDC))
 *   weight = w * (1 + min(1, Soul / 20))
 * Flagged, unlinked, expired (>90 days) or zero-donation accounts get 0.
 * Returned as an integer scaled by 1000 (milli-weight, max 20_000) for deterministic math.
 */
export function donorMilliWeight(pref: DonorPreference, now: number): number {
  if (!pref.linked || pref.flagged || pref.cumulativeUsdcMicro <= 0n) return 0;
  if (pref.recordedAt > now || now - pref.recordedAt > DONOR_PREFERENCE_TTL_MS) return 0;
  const usdc = Number(pref.cumulativeUsdcMicro) / 1_000_000;
  const base = Math.min(10, Math.sqrt(usdc));
  const soul = Number.isFinite(pref.soul) && pref.soul > 0 ? pref.soul : 0;
  const blend = 1 + Math.min(1, soul / 20);
  return Math.floor(base * blend * 1000);
}

/** Aggregates active donor preferences into a 0..5 advisory score per candidate (5% channel cap). */
export function donorScoresByCandidate(preferences: readonly DonorPreference[], now: number): Record<string, number> {
  // One standing preference per account: keep the newest valid record per account.
  const latestByAccount = new Map<string, DonorPreference>();
  for (const p of preferences) {
    const prev = latestByAccount.get(p.account);
    if (prev === undefined || p.recordedAt > prev.recordedAt) latestByAccount.set(p.account, p);
  }
  const totals = new Map<string, number>();
  let maxTotal = 0;
  for (const p of latestByAccount.values()) {
    const w = donorMilliWeight(p, now);
    if (w <= 0) continue;
    const next = (totals.get(p.candidateId) ?? 0) + w;
    totals.set(p.candidateId, next);
    if (next > maxTotal) maxTotal = next;
  }
  const scores: Record<string, number> = {};
  if (maxTotal === 0) return scores;
  for (const [id, total] of totals) {
    // Scaled 0..5 (rounded down to 2 decimal places as integer hundredths, then /100 -> 0..5).
    scores[id] = Math.floor((total * 500) / maxTotal) / 100;
  }
  return scores;
}

// ---- Weighted feature-selection rubric ----

export type RiskTier = "low" | "medium" | "high" | "critical";

const RISK_PENALTY_PCT: Record<RiskTier, number> = {
  low: 10,
  medium: 20,
  high: 30,
  critical: 40,
};

export interface CandidateFeature {
  id: string;
  title: string;
  /** Security reports always pre-empt and stay human-only. */
  isSecurityReport?: boolean;
  /** Passed on-chain governance proposal id that binds both The Moon and The Bat. */
  passedProposalId?: number | null;
  /** Touches consensus, signing bytes, state format, crypto, or release tooling. */
  touchesCriticalCore?: boolean;
  /** Explicit human design sign-off for critical core work. */
  humanDesignSignOff?: boolean;
  /** Rubric scores, each 0 to 5. */
  scores: {
    usefulness: number;
    growth: number;
    accessibility: number;
    community: number;
    /** Optional override; normally computed from `donorScoresByCandidate` (0 to 5). */
    donorAdvisory?: number;
  };
  riskTier: RiskTier;
  projectedHostMetrics: HostAccessMetrics;
}

export interface ScoredCandidate {
  id: string;
  title: string;
  eligible: boolean;
  humanOnly: boolean;
  pinnedByProposal: number | null;
  needsHumanDesignSignOff: boolean;
  hostAccess: HostAccessCheck;
  /** Exact score in basis-points-like integer milli-points (max 5000 before penalty, i.e. 5.000). */
  totalMilliPoints: number;
  /** Breakdown in milli-points for public weekly reports. */
  breakdown: {
    usefulness: number;
    growth: number;
    accessibility: number;
    community: number;
    donorAdvisory: number;
    riskPenalty: number;
  };
  rejectReasons: string[];
}

function clampScore(v: number, name: string): number {
  if (!Number.isFinite(v) || v < 0 || v > 5) throw new Error(`rubric score ${name} must be between 0 and 5`);
  return v;
}

/**
 * Computes the deterministic rubric score for one candidate.
 * Weights (docs/AUTONOMY.md):
 *   Usefulness 30%, Growth 20%, Accessibility 20%, Community 15%, Donor advisory 5%,
 *   Cost/risk penalty -10% to -40% (applied against max 5.000 = 5000 milli-points).
 */
export function scoreCandidate(c: CandidateFeature, donorAdvisoryOverride?: number): ScoredCandidate {
  const rejectReasons: string[] = [];
  const hostAccess = checkHostAccessGates(c.projectedHostMetrics);
  if (!hostAccess.ok) {
    for (const b of hostAccess.breaches) rejectReasons.push(`${b.gate}: ${b.detail}`);
  }
  const effectiveRisk: RiskTier = c.touchesCriticalCore ? "critical" : c.riskTier;
  const needsHumanDesignSignOff = Boolean(c.touchesCriticalCore && !c.humanDesignSignOff);
  if (needsHumanDesignSignOff) {
    rejectReasons.push("critical core change requires human design sign-off before The Bat may implement it");
  }
  const humanOnly = Boolean(c.isSecurityReport);
  if (humanOnly) {
    rejectReasons.push("security reports are human-only and pre-empt the queue");
  }

  const u = clampScore(c.scores.usefulness, "usefulness");
  const g = clampScore(c.scores.growth, "growth");
  const a = clampScore(c.scores.accessibility, "accessibility");
  const comm = clampScore(c.scores.community, "community");
  const donor = clampScore(donorAdvisoryOverride ?? c.scores.donorAdvisory ?? 0, "donorAdvisory");

  // 1 point = 1000 milli-points. Weights sum to 100% (30+20+20+15+5 = 100), so max gross = 5000.
  const usefulness = Math.round(u * 300);
  const growth = Math.round(g * 200);
  const accessibility = Math.round(a * 200);
  const community = Math.round(comm * 150);
  const donorAdvisory = Math.round(donor * 50); // hard 5% channel cap (max 250 of 5000)
  const gross = usefulness + growth + accessibility + community + donorAdvisory;
  const riskPenalty = Math.round((gross * RISK_PENALTY_PCT[effectiveRisk]) / 100);
  const totalMilliPoints = gross - riskPenalty;

  const eligible = !humanOnly && hostAccess.ok && !needsHumanDesignSignOff;
  return {
    id: c.id,
    title: c.title,
    eligible,
    humanOnly,
    pinnedByProposal: c.passedProposalId ?? null,
    needsHumanDesignSignOff,
    hostAccess,
    totalMilliPoints,
    breakdown: { usefulness, growth, accessibility, community, donorAdvisory, riskPenalty },
    rejectReasons,
  };
}

/**
 * Ranks candidates for the weekly public list:
 * 1. Eligible items come before rejected/human-only items.
 * 2. Passed on-chain governance proposals pin above ordinary rubric items (lowest proposal id first).
 * 3. Highest deterministic totalMilliPoints first, tie-broken by id.
 */
export function rankCandidates(candidates: readonly CandidateFeature[], preferences: readonly DonorPreference[], now: number): ScoredCandidate[] {
  const donorScores = donorScoresByCandidate(preferences, now);
  return candidates
    .map((c) => scoreCandidate(c, donorScores[c.id] ?? c.scores.donorAdvisory ?? 0))
    .sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      const aPinned = a.pinnedByProposal !== null;
      const bPinned = b.pinnedByProposal !== null;
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      if (aPinned && bPinned && a.pinnedByProposal !== b.pinnedByProposal) return a.pinnedByProposal! - b.pinnedByProposal!;
      if (a.totalMilliPoints !== b.totalMilliPoints) return b.totalMilliPoints - a.totalMilliPoints;
      return a.id.localeCompare(b.id);
    });
}

// ---- No-self-modification charter lock & M2 allowlist ----

const CHARTER_AND_HUMAN_ONLY_PATTERNS: readonly RegExp[] = [
  /^docs\/AUTONOMY\.md$/,
  /^services\/autonomy\/config\//,
  /^services\/autonomy\/src\/(control|spender|xguard|governance|hunt-guard)\.ts$/,
  /^\.github\//,
  /^scripts\//,
  /^deploy\//,
  /^node\/src\/(consensus|crypto|state|types|chain|governance)/,
  /^sdk-ts\/src\/(tx|proof)\.ts$/,
  /(^|\/)(package\.json|package-lock\.json|Cargo\.toml|Cargo\.lock|rust-toolchain\.toml|deny\.toml)$/,
];

const M2_ALLOWLIST_PATTERNS: readonly RegExp[] = [
  /^docs\/.+\.md$/,
  /(^|\/)test\/.+/,
  /\.test\.[cm]?[jt]sx?$/,
  /(^|\/)(i18n|locales)\/.+/,
];

/** Normalizes a repo-relative path for policy checks. Throws on path traversal. */
export function normalizeRepoFile(file: string): string {
  const clean = file.replace(/\\/g, "/").replace(/^\.\//, "");
  if (clean === "" || clean.startsWith("/") || clean.split("/").includes("..")) {
    throw new Error(`invalid repository file path ${JSON.stringify(file)}`);
  }
  return clean;
}

/** True when a file is part of the charter, security guards, workflows, dependencies, or core protocol. */
export function isHumanOnlyPath(file: string): boolean {
  const clean = normalizeRepoFile(file);
  return CHARTER_AND_HUMAN_ONLY_PATTERNS.some((re) => re.test(clean));
}

/** True when a file is eligible for M2 narrow auto-merge (and not on the human-only charter list). */
export function isM2AutoMergePath(file: string): boolean {
  const clean = normalizeRepoFile(file);
  if (isHumanOnlyPath(clean)) return false;
  return M2_ALLOWLIST_PATTERNS.some((re) => re.test(clean));
}

// ---- The Moon's receipted alignment review ----

export type MoonDecision = "approve" | "revise" | "reject";

export interface BatSubmission {
  prNumber: number;
  specId: string;
  /** Provider name that produced The Bat's PR (must differ from The Moon's provider). */
  implementorProvider: string;
  changedFiles: readonly string[];
  linesChanged: number;
  /** Short factual summary of the PR (from structured spec/diff stats, never untrusted PR comments). */
  summary: string;
  objectivesTargeted: readonly string[];
  projectedHostMetrics: HostAccessMetrics;
  ciPassed: boolean;
  replayPassed: boolean;
  humanDesignSignOff?: boolean;
}

export interface MoonVerdict {
  decision: MoonDecision;
  alignedObjectives: string[];
  hostAccessOk: boolean;
  reasons: string[];
}

export interface MoonReviewOutcome {
  verdict: MoonVerdict;
  moonProvider: string;
  moonModel: string;
  receipt: InferenceReceipt;
  receiptDigest: string;
  parseError: string | null;
  overriddenByCode: boolean;
}

/** Deterministic prompt for The Moon's alignment review (no untrusted user comments). */
export function buildMoonReviewPrompt(sub: BatSubmission): string {
  const payload = {
    northStar: "The most useful chain that an ordinary person can still contribute to and host. Growth that pushes a validator off a 5 USD machine counts as a regression.",
    prNumber: sub.prNumber,
    specId: sub.specId,
    changedFiles: sub.changedFiles.map(normalizeRepoFile),
    linesChanged: sub.linesChanged,
    summary: sub.summary,
    objectivesTargeted: sub.objectivesTargeted,
    projectedHostMetrics: {
      validatorMemoryMb: sub.projectedHostMetrics.validatorMemoryMb,
      validatorDiskMb: sub.projectedHostMetrics.validatorDiskMb,
      fullNodeDiskGrowthMbPerDay: sub.projectedHostMetrics.fullNodeDiskGrowthMbPerDay,
      validatorUploadGbPerMonth: sub.projectedHostMetrics.validatorUploadGbPerMonth,
      validatorMonthlyUsdMicro: sub.projectedHostMetrics.validatorMonthlyUsdMicro.toString(),
    },
    ciPassed: sub.ciPassed,
    replayPassed: sub.replayPassed,
  };
  return [
    "You are The Moon, Blockula's North Star alignment reviewer. You can only approve, request revisions, or reject; you never write code or merge.",
    "Return JSON only: {\"decision\":\"approve\"|\"revise\"|\"reject\",\"alignedObjectives\":string[],\"hostAccessOk\":boolean,\"reasons\":string[]}.",
    "",
    JSON.stringify(payload, null, 2),
  ].join("\n");
}

function parseMoonVerdict(output: string): MoonVerdict {
  let raw: unknown;
  try {
    raw = JSON.parse(output);
  } catch {
    throw new Error("The Moon returned non-JSON output");
  }
  if (!isRecord(raw)) throw new Error("verdict must be a JSON object");
  if (raw.decision !== "approve" && raw.decision !== "revise" && raw.decision !== "reject") {
    throw new Error("verdict decision must be approve, revise, or reject");
  }
  if (!Array.isArray(raw.alignedObjectives) || !raw.alignedObjectives.every((s) => typeof s === "string")) {
    throw new Error("verdict alignedObjectives must be a list of strings");
  }
  if (typeof raw.hostAccessOk !== "boolean") throw new Error("verdict hostAccessOk must be a boolean");
  if (!Array.isArray(raw.reasons) || raw.reasons.length === 0 || !raw.reasons.every((s) => typeof s === "string" && s.length > 0)) {
    throw new Error("verdict needs at least one reason string");
  }
  return {
    decision: raw.decision,
    alignedObjectives: raw.alignedObjectives as string[],
    hostAccessOk: raw.hostAccessOk,
    reasons: raw.reasons as string[],
  };
}

/**
 * Runs The Moon's alignment review over a PR from The Bat, logs a v1 inference receipt into
 * `auditLog`, and enforces deterministic overrides (any A1-A5 breach or parse failure rejects).
 */
export async function reviewWithMoon(opts: {
  submission: BatSubmission;
  callMoon: ModelCaller;
  auditLog: AuditLog;
  now?: () => number;
}): Promise<MoonReviewOutcome> {
  const prompt = buildMoonReviewPrompt(opts.submission);
  const res = await opts.callMoon(prompt);
  const at = (opts.now ?? Date.now)();
  const receipt = makeReceipt({
    model: res.model,
    provider: res.provider,
    prompt,
    output: res.output,
    params: res.params,
    at,
    requestId: res.requestId,
  });
  const digest = receiptDigest(receipt);

  // Record the inference receipt in the hash chain before parsing or acting on the verdict.
  opts.auditLog.append("moon_review_receipt", {
    pr_number: opts.submission.prNumber,
    spec_id: opts.submission.specId,
    digest,
    receipt: {
      v: receipt.v,
      model: receipt.model,
      provider: receipt.provider,
      promptHash: receipt.promptHash,
      outputHash: receipt.outputHash,
      paramsHash: receipt.paramsHash,
      at: receipt.at,
      requestId: receipt.requestId,
    },
  } as AuditData);

  const hostCheck = checkHostAccessGates(opts.submission.projectedHostMetrics);
  let verdict: MoonVerdict;
  let parseError: string | null = null;
  let overriddenByCode = false;

  try {
    verdict = parseMoonVerdict(res.output);
  } catch (e) {
    parseError = (e as Error).message;
    overriddenByCode = true;
    verdict = {
      decision: "reject",
      alignedObjectives: [],
      hostAccessOk: hostCheck.ok,
      reasons: [`fail closed: ${parseError}`],
    };
  }

  // Code, not a model, enforces A1-A5 hard gates.
  if (!hostCheck.ok && verdict.decision === "approve") {
    overriddenByCode = true;
    verdict = {
      decision: "reject",
      alignedObjectives: verdict.alignedObjectives,
      hostAccessOk: false,
      reasons: [...verdict.reasons, ...hostCheck.breaches.map((b) => `code override (${b.gate}): ${b.detail}`)],
    };
  }

  return {
    verdict,
    moonProvider: res.provider,
    moonModel: res.model,
    receipt,
    receiptDigest: digest,
    parseError,
    overriddenByCode,
  };
}

// ---- PR merge eligibility gate (M0 / M1 / M2) ----

export type MergePhase = "M0" | "M1" | "M2";

export type PrGateOutcome =
  | { status: "blocked"; reasons: string[] }
  | { status: "needs_human_merge"; reasons: string[]; humanOnlyFiles: string[] }
  | { status: "m2_veto_window"; vetoWindowMs: number; reasons: string[] };

/**
 * Deterministic PR merge gate combining The Bat's submission, CI + replay + A1-A5 checks,
 * The Moon's separate-provider verdict, the no-self-modification charter lock, and human merge rules.
 */
export function evaluatePrGate(input: {
  submission: BatSubmission;
  moonReview: MoonReviewOutcome;
  mergePhase: MergePhase;
  humanCodeOwners: number;
  halted: boolean;
}): PrGateOutcome {
  const { submission, moonReview } = input;
  const blocked: string[] = [];

  if (input.halted) blocked.push("kill switch active: all autonomous PR flow is halted");
  if (!submission.ciPassed) blocked.push("required CI checks did not pass");
  if (!submission.replayPassed) blocked.push("replay gate did not pass");

  const hostCheck = checkHostAccessGates(submission.projectedHostMetrics);
  if (!hostCheck.ok) {
    for (const b of hostCheck.breaches) blocked.push(`host-access gate ${b.gate} breached: ${b.detail}`);
  }

  if (moonReview.moonProvider.trim().toLowerCase() === submission.implementorProvider.trim().toLowerCase()) {
    blocked.push(`The Moon (${moonReview.moonProvider}) must run on a different model provider than The Bat (${submission.implementorProvider})`);
  }
  if (moonReview.verdict.decision !== "approve") {
    blocked.push(`The Moon verdict is ${moonReview.verdict.decision}: ${moonReview.verdict.reasons.join("; ")}`);
  }

  const files = submission.changedFiles.map(normalizeRepoFile);
  const humanOnlyFiles = files.filter(isHumanOnlyPath);

  if (blocked.length > 0) return { status: "blocked", reasons: blocked };

  if (humanOnlyFiles.length > 0) {
    return {
      status: "needs_human_merge",
      reasons: [`touches charter or human-only path(s): ${humanOnlyFiles.join(", ")}`],
      humanOnlyFiles,
    };
  }

  if (input.mergePhase !== "M2") {
    return {
      status: "needs_human_merge",
      reasons: [`merge phase ${input.mergePhase} requires human maintainer merge`],
      humanOnlyFiles: [],
    };
  }

  if (input.humanCodeOwners < 2) {
    return {
      status: "needs_human_merge",
      reasons: [`M2 auto-merge requires at least 2 human code owners (currently ${input.humanCodeOwners})`],
      humanOnlyFiles: [],
    };
  }

  if (!Number.isSafeInteger(submission.linesChanged) || submission.linesChanged <= 0 || submission.linesChanged >= M2_MAX_LINES) {
    return {
      status: "needs_human_merge",
      reasons: [`M2 auto-merge requires under ${M2_MAX_LINES} lines changed (got ${submission.linesChanged})`],
      humanOnlyFiles: [],
    };
  }

  const nonM2 = files.filter((f) => !isM2AutoMergePath(f));
  if (files.length === 0 || nonM2.length > 0) {
    return {
      status: "needs_human_merge",
      reasons: [`outside M2 narrow allowlist: ${nonM2.join(", ") || "no files"}`],
      humanOnlyFiles: [],
    };
  }

  return {
    status: "m2_veto_window",
    vetoWindowMs: M2_VETO_WINDOW_MS,
    reasons: ["CI, replay, A1-A5 gates and separate-provider Moon review all passed inside M2 allowlist"],
  };
}
