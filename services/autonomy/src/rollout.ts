/**
 * Rollout exit-criteria tracker (docs/AUTONOMY.md "Rollout" and "Retiring owner approval").
 *
 * Tracks objective evidence required before promoting Phase 0 -> 1 -> 2 -> 3 and Posting
 * P0 -> P1 -> P2 -> P3, and enforces automatic downgrade on any incident or rule breach.
 */
import type { AuditData, AuditLog } from "./audit.js";
import { DAY_MS, type Mode } from "./budget.js";
import { isRecord, readJson, writeAtomic } from "./files.js";
import type { PostingPhase } from "./poster.js";

export type AutonomyPhase = 0 | 1 | 2 | 3;

export interface RolloutState {
  v: 1;
  phase: AutonomyPhase;
  postingPhase: PostingPhase;
  phaseEnteredAt: number;
  postingPhaseEnteredAt: number;
  // P0 shadow draft streak: 30 consecutive drafts, >=95% approved unedited, 0 lint escapes, 0 fact errors.
  p0DraftsReviewed: number;
  p0ApprovedUnedited: number;
  p0LintEscapes: number;
  p0FactErrors: number;
  // P1 veto window stats: 60 posts, <=1 veto per 30, 0 rule-breach deletions.
  p1Posts: number;
  p1Vetoes: number;
  p1RuleBreachDeletions: number;
  // P2 short window stats: 90 days, veto rate < 2%, clean monthly audit of 20 posts.
  p2Posts: number;
  p2Vetoes: number;
  p2CleanMonthlyAuditPosts: number;
  // Billing & runway stats.
  shadowBillingCyclesMatched: number;
  shadowBillingErrors: number;
  phase1CleanRenewalCycles: number;
  phase1VetoesForCause: number;
  greenRunwaySince: number | null;
  securityIncidents: number;
  capBreaches: number;
  humanCodeOwners: number;
  multisigLive: boolean;
}

export function initialRolloutState(now: number): RolloutState {
  return {
    v: 1,
    phase: 0,
    postingPhase: 0,
    phaseEnteredAt: now,
    postingPhaseEnteredAt: now,
    p0DraftsReviewed: 0,
    p0ApprovedUnedited: 0,
    p0LintEscapes: 0,
    p0FactErrors: 0,
    p1Posts: 0,
    p1Vetoes: 0,
    p1RuleBreachDeletions: 0,
    p2Posts: 0,
    p2Vetoes: 0,
    p2CleanMonthlyAuditPosts: 0,
    shadowBillingCyclesMatched: 0,
    shadowBillingErrors: 0,
    phase1CleanRenewalCycles: 0,
    phase1VetoesForCause: 0,
    greenRunwaySince: null,
    securityIncidents: 0,
    capBreaches: 0,
    humanCodeOwners: 1,
    multisigLive: false,
  };
}

export function loadRolloutState(path: string, now: number): RolloutState {
  const raw = readJson(path);
  if (raw === undefined) return initialRolloutState(now);
  if (!isRecord(raw) || raw.v !== 1 || typeof raw.phase !== "number" || typeof raw.postingPhase !== "number") {
    throw new Error("rollout state file is corrupt");
  }
  return raw as unknown as RolloutState;
}

export function saveRolloutState(path: string, state: RolloutState): void {
  writeAtomic(path, JSON.stringify(state, null, 2) + "\n");
}

export interface ExitCheck {
  ready: boolean;
  missing: string[];
}

/** Evaluates Posting P0 -> P1, P1 -> P2, or P2 -> P3 exit criteria. */
export function checkPostingExit(s: RolloutState, now: number): ExitCheck {
  const missing: string[] = [];
  if (s.postingPhase === 0) {
    if (s.p0DraftsReviewed < 30) missing.push(`need 30 consecutive shadow drafts (at ${s.p0DraftsReviewed})`);
    if (s.p0DraftsReviewed > 0 && s.p0ApprovedUnedited * 100 < s.p0DraftsReviewed * 95) {
      missing.push(`need >=95% approved unedited (at ${s.p0ApprovedUnedited}/${s.p0DraftsReviewed})`);
    }
    if (s.p0LintEscapes > 0) missing.push(`${s.p0LintEscapes} linter escape(s) recorded`);
    if (s.p0FactErrors > 0) missing.push(`${s.p0FactErrors} fact error(s) recorded`);
    return { ready: missing.length === 0, missing };
  }
  if (s.postingPhase === 1) {
    if (s.p1Posts < 60) missing.push(`need 60 P1 posts (at ${s.p1Posts})`);
    const allowedVetoes = Math.floor(s.p1Posts / 30);
    if (s.p1Vetoes > allowedVetoes) missing.push(`vetoes (${s.p1Vetoes}) exceed 1 per 30 posts (${allowedVetoes})`);
    if (s.p1RuleBreachDeletions > 0) missing.push(`${s.p1RuleBreachDeletions} rule-breach deletion(s)`);
    return { ready: missing.length === 0, missing };
  }
  if (s.postingPhase === 2) {
    const days = Math.floor((now - s.postingPhaseEnteredAt) / DAY_MS);
    if (days < 90) missing.push(`need 90 days in P2 (at ${days} days)`);
    if (s.p2Posts === 0 || s.p2Vetoes * 100 >= s.p2Posts * 2) missing.push(`need veto rate under 2% (${s.p2Vetoes}/${s.p2Posts})`);
    if (s.p2CleanMonthlyAuditPosts < 20) missing.push(`need clean monthly audit of 20 posts (at ${s.p2CleanMonthlyAuditPosts})`);
    return { ready: missing.length === 0, missing };
  }
  return { ready: false, missing: ["already at P3"] };
}

/** Evaluates overall rollout Phase 0 -> 1, 1 -> 2, or 2 -> 3 exit criteria. */
export function checkPhaseExit(s: RolloutState, currentMode: Mode, now: number): ExitCheck {
  const missing: string[] = [];
  if (s.phase === 0) {
    if (s.shadowBillingCyclesMatched < 1) missing.push("need 1 full shadow billing cycle matching real payments");
    if (s.shadowBillingErrors > 0) missing.push(`${s.shadowBillingErrors} shadow billing mismatch(es)`);
    const postCheck = checkPostingExit(s, now);
    if (s.postingPhase < 1 && !postCheck.ready) missing.push(...postCheck.missing.map((m) => `posting P0: ${m}`));
    return { ready: missing.length === 0, missing };
  }
  if (s.phase === 1) {
    if (s.phase1CleanRenewalCycles < 2) missing.push(`need 2 clean renewal cycles (at ${s.phase1CleanRenewalCycles})`);
    if (s.phase1VetoesForCause > 0) missing.push(`${s.phase1VetoesForCause} veto(es) for cause`);
    if (currentMode !== "YELLOW" && currentMode !== "GREEN") missing.push(`need runway YELLOW or better (currently ${currentMode})`);
    return { ready: missing.length === 0, missing };
  }
  if (s.phase === 2) {
    const days = Math.floor((now - s.phaseEnteredAt) / DAY_MS);
    if (days < 90) missing.push(`need 90 days in Phase 2 (at ${days} days)`);
    if (s.securityIncidents > 0) missing.push(`${s.securityIncidents} security incident(s)`);
    if (s.capBreaches > 0) missing.push(`${s.capBreaches} cap breach(es)`);
    const greenDays = s.greenRunwaySince === null ? 0 : Math.floor((now - s.greenRunwaySince) / DAY_MS);
    if (currentMode !== "GREEN" || greenDays < 30) missing.push(`need GREEN runway for 30 consecutive days (at ${greenDays} days)`);
    if (s.humanCodeOwners < 2) missing.push(`need at least 2 human code owners for Phase 3 M2 (at ${s.humanCodeOwners})`);
    if (!s.multisigLive) missing.push("2-of-3 treasury multisig is not live on chain yet");
    return { ready: missing.length === 0, missing };
  }
  return { ready: false, missing: ["already at Phase 3"] };
}

/** Updates consecutive GREEN runway tracking on each run. */
export function trackRunwayMode(s: RolloutState, mode: Mode, now: number): RolloutState {
  if (mode === "GREEN") {
    return { ...s, greenRunwaySince: s.greenRunwaySince ?? now };
  }
  return { ...s, greenRunwaySince: null };
}

/** Records a security incident, cap breach, or posting rule breach and drops phase immediately. */
export function recordIncident(
  s: RolloutState,
  kind: "security_incident" | "cap_breach" | "posting_rule_breach",
  detail: string,
  now: number,
  auditLog?: AuditLog,
): RolloutState {
  const nextPhase: AutonomyPhase = s.phase > 0 ? ((s.phase - 1) as AutonomyPhase) : 0;
  const nextPosting: PostingPhase = kind === "posting_rule_breach" && s.postingPhase > 1 ? 1 : s.postingPhase;
  const next: RolloutState = {
    ...s,
    phase: nextPhase,
    postingPhase: nextPosting,
    phaseEnteredAt: nextPhase !== s.phase ? now : s.phaseEnteredAt,
    postingPhaseEnteredAt: nextPosting !== s.postingPhase ? now : s.postingPhaseEnteredAt,
    securityIncidents: s.securityIncidents + (kind === "security_incident" ? 1 : 0),
    capBreaches: s.capBreaches + (kind === "cap_breach" ? 1 : 0),
    p1RuleBreachDeletions: s.p1RuleBreachDeletions + (kind === "posting_rule_breach" ? 1 : 0),
  };
  auditLog?.append("rollout_downgrade", { kind, detail, from_phase: s.phase, to_phase: nextPhase, to_posting_phase: nextPosting } as AuditData);
  return next;
}
