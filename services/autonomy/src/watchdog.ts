/**
 * Deterministic ZERO-mode and health watchdog (docs/AUTONOMY.md "At ZERO", "Security model").
 *
 * Holds NO model and NO spend/post keys. Inspects the halt kill switch, 30-day owner heartbeat,
 * and treasury runway, computes the effective operating permissions, identifies the oldest-due
 * Tier 1 bill and any services at risk of lapsing, and produces deterministic public status and
 * X alert text whenever halted or in ZERO mode.
 */
import { computeBudget, type Budget, type BudgetState, type Mode, type Obligation } from "./budget.js";
import { capModeByHeartbeat, type HaltStatus, type HeartbeatStatus } from "./control.js";
import { formatUsd } from "./money.js";
import { formatWatchdogAlert } from "./x-control.js";

export interface WatchdogReport {
  at: string;
  halted: boolean;
  haltReason: string;
  heartbeatAlive: boolean;
  heartbeatReason: string;
  budgetMode: Mode;
  effectiveMode: Mode;
  coverMonths: string;
  allowPosting: boolean;
  allowOpenRouter: boolean;
  allowPrWork: boolean;
  allowNonTier1Spend: boolean;
  allowTier1Spend: boolean;
  nextDueTier1Id: string | null;
  lapses: string[];
  xAlert: string | null;
  budget: Budget;
  nextBudgetState: BudgetState;
}

/** Runs one pure watchdog evaluation. */
export function runWatchdog(input: {
  now: number;
  balanceMicro: bigint;
  obligations: readonly Obligation[];
  prevBudgetState?: BudgetState;
  halt: HaltStatus;
  heartbeat: HeartbeatStatus;
}): WatchdogReport {
  const { budget, state } = computeBudget({
    balanceMicro: input.balanceMicro,
    obligations: input.obligations,
    now: input.now,
    prev: input.prevBudgetState,
  });

  const effectiveMode = capModeByHeartbeat(budget.mode, input.heartbeat);
  const halted = input.halt.halted;
  const zero = effectiveMode === "ZERO";

  const tier1Bills = budget.bills.filter((b) => b.tier === 1 && b.amountMicro > 0n);
  const nextDueTier1Id = tier1Bills[0]?.id ?? null;
  const lapses = budget.bills.filter((b) => b.action === "unfunded" || b.action === "shed").map((b) => b.id);

  const allowTier1Spend = !halted;
  const allowNonTier1Spend = !halted && !zero;
  const allowPosting = !halted && !zero;
  const allowOpenRouter = !halted && !zero && effectiveMode !== "RED" && budget.openrouter.monthlyMicro > 0n;
  const allowPrWork = !halted && !zero;

  const needsAlert = halted || zero;
  const xAlert = needsAlert ? formatWatchdogAlert({ mode: effectiveMode, coverMonths: budget.coverMonths, halted, lapses }) : null;

  return {
    at: new Date(input.now).toISOString(),
    halted,
    haltReason: input.halt.reason,
    heartbeatAlive: input.heartbeat.alive,
    heartbeatReason: input.heartbeat.reason,
    budgetMode: budget.mode,
    effectiveMode,
    coverMonths: budget.coverMonths,
    allowPosting,
    allowOpenRouter,
    allowPrWork,
    allowNonTier1Spend,
    allowTier1Spend,
    nextDueTier1Id,
    lapses,
    xAlert,
    budget,
    nextBudgetState: state,
  };
}

/** Renders a concise plain-English watchdog status summary (no em/en dashes). */
export function renderWatchdogStatus(r: WatchdogReport): string {
  const lines = [
    "# Autonomy watchdog status",
    "",
    `- Checked at: ${r.at}`,
    `- Kill switch: ${r.halted ? `HALTED (${r.haltReason})` : "clear"}`,
    `- Owner heartbeat: ${r.heartbeatAlive ? "current" : `expired or missing (${r.heartbeatReason})`}`,
    `- Treasury balance: ${formatUsd(r.budget.balanceMicro)} USDC (${r.coverMonths} months cover)`,
    `- Budget mode: ${r.budgetMode} (effective mode: ${r.effectiveMode})`,
    `- Permissions: tier1_spend=${r.allowTier1Spend}, non_tier1_spend=${r.allowNonTier1Spend}, posting=${r.allowPosting}, openrouter=${r.allowOpenRouter}, pr_work=${r.allowPrWork}`,
    `- Next due tier 1 bill: ${r.nextDueTier1Id ?? "none"}`,
    `- Services unfunded or shed: ${r.lapses.length > 0 ? r.lapses.join(", ") : "none"}`,
  ];
  if (r.xAlert) lines.push("", "Planned X alert:", "", `> ${r.xAlert}`);
  return lines.join("\n") + "\n";
}
