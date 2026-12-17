/**
 * One shadow run: read the treasury balance, compute the runway and the bill queue, build draft
 * posts, lint and fact-check them, ask the X guard (which refuses: shadow), record everything in
 * the audit log, and write `report.json` and `report.md`.
 *
 * A shadow run pays nothing, posts nothing, signs nothing and sends no transaction. Its only
 * network use is reads: four JSON-RPC read methods on Base and GETs of a node's `/api`.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AuditLog, type AuditData } from "./audit.js";
import { readBalance, type BalanceReading, type BaseRpc } from "./base.js";
import { computeBudget, isoDay, parseBudgetState, type Budget, type Obligation } from "./budget.js";
import { buildDrafts, type Draft } from "./drafts.js";
import { FactChecker, type FactCheckResult } from "./factcheck.js";
import { buildFactPack, readRepoFacts, type FactPack, type NodeClient } from "./facts.js";
import { isRecord, readJson, writeAtomic } from "./files.js";
import { closerOf, lint, weightedLength, type Violation } from "./linter.js";
import { formatUsd } from "./money.js";
import { renderReport } from "./report.js";
import { XGuard } from "./xguard.js";

export interface AutonomyConfig {
  chainId: string;
  /** The nodes the fact check reads. The first also fills the fact pack, and the second says which pulse windows it holds whole. Fewer than two fails every chain claim. */
  nodes: string[];
  base: { chainId: number; rpcs: string[]; treasury: string; usdc: string; confirmations: number };
  post: { addressAllowlist: string[] };
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

export function parseAutonomyConfig(raw: unknown): AutonomyConfig {
  if (!isRecord(raw) || raw.v !== 1) throw new Error("the autonomy config must be {\"v\":1,…}");
  if (typeof raw.chainId !== "string" || raw.chainId === "") throw new Error("the autonomy config needs chainId");
  if (!strings(raw.nodes)) throw new Error("the autonomy config needs nodes, a list of URLs");
  const b = raw.base;
  if (!isRecord(b) || typeof b.chainId !== "number" || !strings(b.rpcs) || typeof b.treasury !== "string" || typeof b.usdc !== "string" || typeof b.confirmations !== "number") throw new Error("the autonomy config needs base: chainId, rpcs, treasury, usdc, confirmations");
  const post = isRecord(raw.post) && strings(raw.post.addressAllowlist) ? { addressAllowlist: raw.post.addressAllowlist } : { addressAllowlist: [] };
  return { chainId: raw.chainId, nodes: raw.nodes, base: { chainId: b.chainId, rpcs: b.rpcs, treasury: b.treasury, usdc: b.usdc, confirmations: b.confirmations }, post };
}

export interface CloserHistory {
  v: 1;
  closers: string[];
}

/** The closers of posts the owner marked as posted. A missing file is an empty history; a broken one throws. */
export function readCloserHistory(path: string): string[] {
  const raw = readJson(path);
  if (raw === undefined) return [];
  if (!isRecord(raw) || raw.v !== 1 || !strings(raw.closers)) throw new Error(`the closer history (${path}) isn't one this package wrote`);
  return raw.closers;
}

export interface DraftReport {
  id: string;
  template: string;
  text: string;
  weightedLength: number;
  closer: string;
  claims: Draft["claims"];
  lint: Violation[];
  factCheck: FactCheckResult;
  /** Passed the linter and the fact check. Nothing is posted either way. */
  passes: boolean;
  xGuard: { allowed: boolean; reason: string };
}

export interface ShadowReport {
  v: 1;
  phase: 0;
  at: string;
  paid: "0";
  posted: 0;
  transactionsSent: 0;
  balance: { usdc: string; microUsdc: string; block: number; blockHash: string; endpoints: string[] } | null;
  balanceError: string | null;
  budget: ReturnType<typeof budgetJson> | null;
  factPack: FactPack;
  drafts: DraftReport[];
  draftsPassing: number;
  draftsFailing: number;
  xGuard: ReturnType<XGuard["status"]>;
  audit: { path: string; entries: number; head: string };
}

const day = (ms: number | null) => (ms === null ? null : isoDay(ms));

function budgetJson(b: Budget) {
  return {
    hostingOnly: b.hostingOnly,
    balanceUsd: formatUsd(b.balanceMicro),
    hostingMonthlyUsd: formatUsd(b.hostingMonthlyMicro),
    coverMonths: b.coverMonths,
    rawMode: b.rawMode,
    mode: b.mode,
    pending: b.pending === null ? null : { mode: b.pending.mode, since: new Date(b.pending.since).toISOString(), appliesAt: new Date(b.pendingAppliesAt!).toISOString() },
    yellowAtUsd: formatUsd(b.yellowAtMicro),
    greenAtUsd: formatUsd(b.greenAtMicro),
    bills: b.bills.map((x) => ({ id: x.id, service: x.service, tier: x.tier, amountUsd: formatUsd(x.amountMicro), due: day(x.due), payOn: day(x.payOn), action: x.action, shortUsd: formatUsd(x.shortMicro), reason: x.reason })),
    wouldPayUsd: formatUsd(b.wouldPayMicro),
    heldUsd: formatUsd(b.heldMicro),
    paidUsd: formatUsd(b.paidMicro),
    openrouter: {
      surplusUsd: formatUsd(b.openrouter.surplusMicro),
      rawUsd: formatUsd(b.openrouter.rawMicro),
      capUsd: formatUsd(b.openrouter.capMicro),
      targetUsd: formatUsd(b.openrouter.targetMicro),
      monthlyUsd: formatUsd(b.openrouter.monthlyMicro),
      dailyUsd: formatUsd(b.openrouter.dailyMicro),
      burstUsd: formatUsd(b.openrouter.burstMicro),
    },
  };
}

export interface ShadowDeps {
  now: number;
  config: AutonomyConfig;
  obligations: readonly Obligation[];
  /** The two Base endpoints, or `null` when two aren't configured (the balance then goes unread). */
  baseRpcs: readonly [BaseRpc, BaseRpc] | null;
  nodes: readonly NodeClient[];
  repoRoot: string;
  outDir: string;
  stateDir: string;
  xGuardConfigPath: string;
}

export const statePaths = (stateDir: string) => ({ audit: join(stateDir, "audit.jsonl"), budget: join(stateDir, "budget-state.json"), closers: join(stateDir, "closer-history.json"), xCounters: join(stateDir, "x-guard-counters.json") });

export async function runShadow(deps: ShadowDeps): Promise<ShadowReport> {
  const { now, config } = deps;
  const paths = statePaths(deps.stateDir);
  mkdirSync(deps.outDir, { recursive: true });
  mkdirSync(deps.stateDir, { recursive: true });
  const log = new AuditLog(paths.audit, () => now);
  log.append("run_start", { phase: 0, chain_id: config.chainId, treasury: config.base.treasury.toLowerCase() });

  // 1. The balance, read-only, from two endpoints that must agree.
  let reading: BalanceReading | null = null;
  let balanceError: string | null = null;
  try {
    if (deps.baseRpcs === null) throw new Error("two Base endpoints aren't configured: the balance was not read");
    reading = await readBalance(deps.baseRpcs, { chainId: config.base.chainId, token: config.base.usdc, holder: config.base.treasury, confirmations: config.base.confirmations });
    log.append("balance", { micro_usdc: reading.microUsdc.toString(), block: reading.block, block_hash: reading.blockHash, endpoints: reading.endpoints });
  } catch (e) {
    balanceError = (e as Error).message;
    log.append("balance_unread", { error: balanceError });
  }

  // 2. The runway, the bill queue and the OpenRouter budget. Nothing is paid.
  let budget: Budget | null = null;
  if (reading !== null) {
    const saved = readJson(paths.budget);
    const computed = computeBudget({ balanceMicro: reading.microUsdc, obligations: deps.obligations, now, prev: saved === undefined ? undefined : parseBudgetState(saved) });
    budget = computed.budget;
    writeAtomic(paths.budget, JSON.stringify(computed.state) + "\n");
    log.append("budget", budgetJson(budget) as unknown as AuditData);
  }

  // 3. The fact pack and the drafts. The second node only says whether it holds the pulse windows whole.
  const factPack: FactPack = deps.nodes.length === 0 ? { at: now, chain: null, repo: readRepoFacts(deps.repoRoot), errors: ["no node is configured"] } : await buildFactPack(deps.nodes[0], { chainId: config.chainId, repoRoot: deps.repoRoot, now, second: deps.nodes[1] });
  log.append("fact_pack", factPack as unknown as AuditData);

  // 4. Lint and fact-check each draft, and ask the guard. The guard refuses: shadow.
  const history = readCloserHistory(paths.closers);
  const checker = new FactChecker({ nodes: deps.nodes, chainId: config.chainId, repoRoot: deps.repoRoot });
  const guard = new XGuard({ configPath: deps.xGuardConfigPath, counterPath: paths.xCounters, now: () => now });
  const drafts: DraftReport[] = [];
  for (const d of buildDrafts(factPack)) {
    const violations = lint(d, { closerHistory: history, addressAllowlist: config.post.addressAllowlist });
    const factCheck = await checker.check(d);
    const decision = guard.authorize("post");
    if (decision.allowed) throw new Error("the X guard allowed a call during a shadow run: stopping");
    const r: DraftReport = { id: d.id, template: d.template, text: d.text, weightedLength: weightedLength(d.text), closer: closerOf(d.text), claims: d.claims, lint: violations, factCheck, passes: violations.length === 0 && factCheck.ok, xGuard: { allowed: false, reason: decision.reason } };
    drafts.push(r);
    log.append("draft", r as unknown as AuditData);
  }
  const xGuard = guard.status();
  log.append("x_guard", xGuard as unknown as AuditData);

  const report: ShadowReport = {
    v: 1,
    phase: 0,
    at: new Date(now).toISOString(),
    paid: "0",
    posted: 0,
    transactionsSent: 0,
    balance: reading === null ? null : { usdc: formatUsd(reading.microUsdc), microUsdc: reading.microUsdc.toString(), block: reading.block, blockHash: reading.blockHash, endpoints: reading.endpoints },
    balanceError,
    budget: budget === null ? null : budgetJson(budget),
    factPack,
    drafts,
    draftsPassing: drafts.filter((d) => d.passes).length,
    draftsFailing: drafts.filter((d) => !d.passes).length,
    xGuard,
    audit: { path: paths.audit, entries: 0, head: "" },
  };
  const body = JSON.stringify({ ...report, audit: undefined });
  const end = log.append("run_end", { report_sha256: createHash("sha256").update(body).digest("hex"), drafts_passing: report.draftsPassing, drafts_failing: report.draftsFailing, paid: "0", posted: 0, transactions_sent: 0 });
  report.audit = { path: paths.audit, entries: end.seq, head: end.hash };
  writeAtomic(join(deps.outDir, "report.json"), JSON.stringify(report, null, 2) + "\n", 0o644);
  writeAtomic(join(deps.outDir, "report.md"), renderReport(report), 0o644);
  return report;
}

/**
 * Records that the owner posted a draft by hand: its closer joins the history that later drafts
 * must differ from. Only a draft of the last report that passed can be marked.
 */
export function markPosted(outDir: string, stateDir: string, draftId: string, now: number = Date.now()): string {
  const report = readJson(join(outDir, "report.json")) as ShadowReport | undefined;
  if (report === undefined || !Array.isArray(report.drafts)) throw new Error(`there is no report in ${outDir}: run the shadow first`);
  const draft = report.drafts.find((d) => d.id === draftId);
  if (draft === undefined) throw new Error(`the last report has no draft ${JSON.stringify(draftId)}`);
  if (!draft.passes) throw new Error(`draft ${draftId} didn't pass: it isn't one to post`);
  const paths = statePaths(stateDir);
  const closers = readCloserHistory(paths.closers);
  const log = new AuditLog(paths.audit, () => now);
  const history: CloserHistory = { v: 1, closers: [...closers, draft.closer] };
  writeAtomic(paths.closers, JSON.stringify(history, null, 2) + "\n");
  log.append("closer_recorded", { draft: draft.id, text: draft.text, closer: draft.closer, posted_by: "owner, by hand" });
  return draft.closer;
}
