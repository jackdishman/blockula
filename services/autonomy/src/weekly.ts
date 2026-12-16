/**
 * Weekly public co-governance report renderer and runner
 * (docs/AUTONOMY.md "Co-governance: The Moon, The Bat, and people").
 *
 * Combines donor preferences (5% cap), deterministic rubric ranking (with A1-A5 hard gates and
 * passed on-chain proposal pinning), watchdog status, and rollout exit progress into a
 * publishable markdown + JSON report logged into `AuditLog`.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AuditData, AuditLog } from "./audit.js";
import type { BudgetState, Obligation } from "./budget.js";
import type { HaltStatus, HeartbeatStatus } from "./control.js";
import { collectDonorPreferences, type DonorAccountRecord, type RawPreferenceMemoRecord } from "./donor-prefs.js";
import { writeAtomic } from "./files.js";
import { rankCandidates, type CandidateFeature, type ScoredCandidate } from "./governance.js";
import { checkPhaseExit, checkPostingExit, trackRunwayMode, type ExitCheck, type RolloutState } from "./rollout.js";
import { renderWatchdogStatus, runWatchdog, type WatchdogReport } from "./watchdog.js";

export interface WeeklyReport {
  v: 1;
  at: string;
  ranked: ScoredCandidate[];
  watchdog: WatchdogReport;
  rollout: RolloutState;
  phaseExit: ExitCheck;
  postingExit: ExitCheck;
}

const fmtMilli = (m: number) => (m / 1000).toFixed(3);

/** Renders the weekly public co-governance report as plain-English markdown (no em/en dashes). */
export function renderWeeklyReport(r: WeeklyReport): string {
  const out: string[] = [
    "# Weekly autonomy and co-governance report",
    "",
    `Generated at ${r.at}. North Star agent: The Moon. Implementor: The Bat. FANG has no value.`,
    "",
    "## Ranked feature backlog",
    "",
    "| # | Candidate | Eligible | Pinned | Score | U (30%) | G (20%) | A (20%) | Comm (15%) | Donor (5%) | Penalty | Notes |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];

  r.ranked.forEach((c, idx) => {
    const notes = c.rejectReasons.length > 0 ? c.rejectReasons.join("; ") : "eligible";
    out.push(
      `| ${idx + 1} | ${c.id} (${c.title.replace(/\|/g, "\\|")}) | ${c.eligible ? "yes" : "no"} | ${c.pinnedByProposal === null ? "" : `proposal #${c.pinnedByProposal}`} | ${fmtMilli(c.totalMilliPoints)} | ${fmtMilli(c.breakdown.usefulness)} | ${fmtMilli(c.breakdown.growth)} | ${fmtMilli(c.breakdown.accessibility)} | ${fmtMilli(c.breakdown.community)} | ${fmtMilli(c.breakdown.donorAdvisory)} | -${fmtMilli(c.breakdown.riskPenalty)} | ${notes.replace(/\|/g, "\\|")} |`,
    );
  });

  out.push(
    "",
    "## Rollout progress",
    "",
    `- Overall phase: ${r.rollout.phase} (${r.phaseExit.ready ? "ready to advance" : `blocked: ${r.phaseExit.missing.join("; ")}`})`,
    `- Posting phase: P${r.rollout.postingPhase} (${r.postingExit.ready ? "ready to advance" : `blocked: ${r.postingExit.missing.join("; ")}`})`,
    "",
    renderWatchdogStatus(r.watchdog).trimEnd(),
    "",
  );
  return out.join("\n");
}

/** Runs one complete weekly cycle, logs its digest into AuditLog, and writes JSON + Markdown reports. */
export function runWeeklyCycle(input: {
  now: number;
  candidates: readonly CandidateFeature[];
  donorMemos: readonly RawPreferenceMemoRecord[];
  donorAccounts: ReadonlyMap<string, DonorAccountRecord>;
  balanceMicro: bigint;
  obligations: readonly Obligation[];
  prevBudgetState?: BudgetState;
  halt: HaltStatus;
  heartbeat: HeartbeatStatus;
  rollout: RolloutState;
  outDir: string;
  auditLog: AuditLog;
}): WeeklyReport {
  const publishedIds = new Set(input.candidates.map((c) => c.id));
  const prefs = collectDonorPreferences({
    memos: input.donorMemos,
    accounts: input.donorAccounts,
    publishedCandidateIds: publishedIds,
    now: input.now,
  });
  const ranked = rankCandidates(input.candidates, prefs, input.now);
  const watchdog = runWatchdog({
    now: input.now,
    balanceMicro: input.balanceMicro,
    obligations: input.obligations,
    prevBudgetState: input.prevBudgetState,
    halt: input.halt,
    heartbeat: input.heartbeat,
  });
  const rollout = trackRunwayMode(input.rollout, watchdog.effectiveMode, input.now);
  const phaseExit = checkPhaseExit(rollout, watchdog.effectiveMode, input.now);
  const postingExit = checkPostingExit(rollout, input.now);

  const report: WeeklyReport = {
    v: 1,
    at: new Date(input.now).toISOString(),
    ranked,
    watchdog,
    rollout,
    phaseExit,
    postingExit,
  };

  mkdirSync(input.outDir, { recursive: true });
  const jsonText = JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
  const mdText = renderWeeklyReport(report);
  writeAtomic(join(input.outDir, "weekly-report.json"), jsonText, 0o644);
  writeAtomic(join(input.outDir, "weekly-report.md"), mdText, 0o644);

  const sha = createHash("sha256").update(jsonText).digest("hex");
  input.auditLog.append("weekly_report", {
    candidates: ranked.length,
    eligible: ranked.filter((c) => c.eligible).length,
    effective_mode: watchdog.effectiveMode,
    halted: watchdog.halted,
    phase: rollout.phase,
    posting_phase: rollout.postingPhase,
    report_sha256: sha,
  } as AuditData);

  return report;
}
