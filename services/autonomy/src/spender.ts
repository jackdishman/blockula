/**
 * Deterministic Base USDC spending policy (docs/AUTONOMY.md "Spending controls").
 *
 * No model is in this path and no private key is loaded here. The guard accepts only a typed
 * `PaymentRequest` (payee id, amount, invoice hash, period), checks the pinned payee allowlist,
 * mode / ZERO-mode watchdog rules, halt switch, per-payment / daily / monthly caps, duplicate
 * invoice protection, and veto-window requirements, then records an approved spend atomically.
 *
 * Just like `XGuard`, two locks keep spending shut in Phase 0: `phase: 0` in config refuses
 * every request with `"shadow"`, and `CODE_SPEND_PHASE_CEILING = 0` refuses any config asking
 * for a higher phase until the code changes too.
 */
import { existsSync } from "node:fs";
import type { Mode } from "./budget.js";
import { PAYMENT_VETO_MS } from "./control.js";
import { isRecord, readJson, writeAtomic } from "./files.js";
import { formatUsd, parseUsd } from "./money.js";

/** Highest spending phase this build allows. Raising it requires a deliberate code change. */
export const CODE_SPEND_PHASE_CEILING = 0;

export const MAX_PAYMENT_MICRO = parseUsd("20.00");
export const MAX_DAILY_MICRO = parseUsd("25.00");
export const LARGE_SPEND_VETO_THRESHOLD_MICRO = parseUsd("50.00");
export const PRICE_MARGIN_NUM = 110n;
export const PRICE_MARGIN_DEN = 100n;
export const HOT_WALLET_MULT_NUM = 125n;
export const HOT_WALLET_MULT_DEN = 100n;

const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const INVOICE_HASH = /^sha256:[0-9a-f]{64}$/;
const PERIOD_MONTH = /^\d{4}-\d{2}$/;
const PAYEE_ID = /^[a-z0-9-]{1,40}$/;

export interface PinnedPayee {
  id: string;
  label: string;
  tier: number;
  /** Pinned Base 0x address (direct USDC payee or pinned owner reimbursement address). */
  address: string;
  /** Pinned monthly list price in micro-USD. */
  monthlyMicro: bigint;
  /** True when the vendor accepts USDC directly; false when reimbursing the owner's pinned address. */
  directUsdc: boolean;
}

export interface SpenderConfig {
  phase: number;
  payees: Readonly<Record<string, PinnedPayee>>;
}

export interface PaymentRequest {
  payeeId: string;
  amountMicro: bigint;
  /** `sha256:<64 hex>` of the canonical invoice or renewal record. Prevents duplicate payment. */
  invoiceHash: string;
  /** Billing month (`YYYY-MM`). */
  periodMonth: string;
  /** Number of months covered by this payment (default 1). */
  prepayMonths?: number;
}

export interface SpendContext {
  mode: Mode;
  halted: boolean;
  /** H: sum of monthly hosting obligations, micro-USD. */
  hostingMonthlyMicro: bigint;
  /** A(t): current monthly OpenRouter budget, micro-USD. */
  openrouterMonthlyMicro: bigint;
  /** Current Base ops hot wallet USDC balance, micro-USD. */
  hotWalletBalanceMicro: bigint;
  /** In ZERO mode, the single oldest-due Tier 1 obligation id allowed to be paid next. */
  nextDueTier1Id?: string;
}

export type SpendRefusalReason =
  | "shadow"
  | "phase_not_built"
  | "halted"
  | "invalid_request"
  | "unknown_payee"
  | "not_direct_usdc"
  | "mode_shed"
  | "zero_mode_order"
  | "per_payment_cap"
  | "daily_cap"
  | "monthly_cap"
  | "insufficient_hot_wallet"
  | "duplicate_invoice"
  | "counters_missing"
  | "counters_corrupt"
  | "clock_backwards"
  | "counter_write_failed";

export type SpendDecision =
  | {
      allowed: true;
      payee: PinnedPayee;
      amountMicro: bigint;
      invoiceHash: string;
      needsVetoWindow: boolean;
      vetoWindowMs: number;
    }
  | {
      allowed: false;
      reason: SpendRefusalReason;
      detail: string;
    };

interface SpendCounters {
  v: 1;
  day: string;
  month: string;
  spentTodayMicro: string;
  spentMonthMicro: string;
  /** Recent paid invoice hashes so one invoice can never be paid twice. */
  paidInvoices: string[];
  lastSeenAt: number;
}

const MAX_TIER: Record<Mode, number> = { GREEN: 4, YELLOW: 4, RED: 2, ZERO: 1 };

/** Maximum USDC the Base ops hot wallet should hold: 1.25 * H. */
export const maxHotWalletMicro = (hostingMonthlyMicro: bigint): bigint => (hostingMonthlyMicro * HOT_WALLET_MULT_NUM) / HOT_WALLET_MULT_DEN;

/** Monthly spend cap: H + A(t) + 10%. */
export const monthlySpendCapMicro = (hostingMonthlyMicro: bigint, openrouterMonthlyMicro: bigint): bigint =>
  ((hostingMonthlyMicro + openrouterMonthlyMicro) * PRICE_MARGIN_NUM) / PRICE_MARGIN_DEN;

/** Per-payment cap for one payee: min(20 USDC, pinned monthly price + 10%). */
export function perPaymentCapMicro(payee: PinnedPayee): bigint {
  const pinnedPlus10 = (payee.monthlyMicro * PRICE_MARGIN_NUM) / PRICE_MARGIN_DEN;
  return pinnedPlus10 < MAX_PAYMENT_MICRO ? pinnedPlus10 : MAX_PAYMENT_MICRO;
}

/** Validates a spender config object strictly (no silent defaults, rejects zero addresses). */
export function parseSpenderConfig(raw: unknown): SpenderConfig {
  if (!isRecord(raw) || raw.v !== 1) throw new Error("spender config must be {\"v\":1,…}");
  if (typeof raw.phase !== "number" || !Number.isSafeInteger(raw.phase) || raw.phase < 0) throw new Error("spender config needs a non-negative integer phase");
  if (!Array.isArray(raw.payees)) throw new Error("spender config needs a payees array");
  const payees: Record<string, PinnedPayee> = {};
  for (const p of raw.payees) {
    if (!isRecord(p)) throw new Error("each payee must be an object");
    if (typeof p.id !== "string" || !PAYEE_ID.test(p.id) || Object.hasOwn(payees, p.id)) throw new Error(`invalid or duplicate payee id ${JSON.stringify(p.id)}`);
    if (typeof p.label !== "string" || p.label.length === 0) throw new Error(`payee ${p.id} needs a label`);
    if (typeof p.tier !== "number" || !Number.isInteger(p.tier) || p.tier < 1 || p.tier > 4) throw new Error(`payee ${p.id} needs tier 1 to 4`);
    if (typeof p.address !== "string" || !EVM_ADDR.test(p.address) || p.address.toLowerCase() === ZERO_ADDR) throw new Error(`payee ${p.id} needs a non-zero 0x Base address`);
    if (typeof p.directUsdc !== "boolean") throw new Error(`payee ${p.id} needs directUsdc boolean`);
    const monthlyMicro = parseUsd(p.monthlyUsd);
    payees[p.id] = { id: p.id, label: p.label, tier: p.tier, address: p.address, monthlyMicro, directUsdc: p.directUsdc };
  }
  return { phase: raw.phase, payees };
}

/** Initializes the spend counter file once, by hand. Refuses to overwrite existing counters. */
export function initSpendCounters(path: string, now: number = Date.now()): void {
  if (existsSync(path)) throw new Error(`${path} exists: spend counters are never reset by code`);
  const iso = new Date(now).toISOString();
  const c: SpendCounters = { v: 1, day: iso.slice(0, 10), month: iso.slice(0, 7), spentTodayMicro: "0", spentMonthMicro: "0", paidInvoices: [], lastSeenAt: now };
  writeAtomic(path, JSON.stringify(c, null, 2) + "\n");
}

function parseCounters(raw: unknown): SpendCounters {
  const bad = new Error("corrupt");
  if (!isRecord(raw) || raw.v !== 1) throw bad;
  if (typeof raw.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.day) || typeof raw.month !== "string" || !/^\d{4}-\d{2}$/.test(raw.month)) throw bad;
  if (typeof raw.spentTodayMicro !== "string" || !/^\d{1,18}$/.test(raw.spentTodayMicro)) throw bad;
  if (typeof raw.spentMonthMicro !== "string" || !/^\d{1,18}$/.test(raw.spentMonthMicro)) throw bad;
  if (!Array.isArray(raw.paidInvoices) || !raw.paidInvoices.every((h) => typeof h === "string" && INVOICE_HASH.test(h))) throw bad;
  if (typeof raw.lastSeenAt !== "number" || !Number.isSafeInteger(raw.lastSeenAt) || raw.lastSeenAt < 0) throw bad;
  return {
    v: 1,
    day: raw.day,
    month: raw.month,
    spentTodayMicro: raw.spentTodayMicro,
    spentMonthMicro: raw.spentMonthMicro,
    paidInvoices: raw.paidInvoices as string[],
    lastSeenAt: raw.lastSeenAt,
  };
}

export interface SpendGuardOptions {
  config: SpenderConfig;
  counterPath: string;
  now?: () => number;
  /** For tests only. Defaults to `CODE_SPEND_PHASE_CEILING` (0). */
  phaseCeiling?: number;
}

export class SpendGuard {
  private readonly now: () => number;
  private readonly ceiling: number;

  constructor(private readonly opts: SpendGuardOptions) {
    this.now = opts.now ?? Date.now;
    this.ceiling = opts.phaseCeiling ?? CODE_SPEND_PHASE_CEILING;
  }

  /**
   * Authorizes one typed payment request. Counts an approved spend before returning so a caller
   * that crashes after authorization cannot exceed daily/monthly caps or double-pay an invoice.
   */
  authorize(req: PaymentRequest, ctx: SpendContext): SpendDecision {
    const refuse = (reason: SpendRefusalReason, detail: string): SpendDecision => ({ allowed: false, reason, detail });
    const { config } = this.opts;

    if (config.phase === 0) return refuse("shadow", "phase 0: no payment is made");
    if (config.phase > this.ceiling) return refuse("phase_not_built", `config asks for phase ${config.phase}, build ceiling is ${this.ceiling}`);
    if (ctx.halted) return refuse("halted", "kill switch active: all spending is halted");

    if (!PAYEE_ID.test(req.payeeId) || req.amountMicro <= 0n || !INVOICE_HASH.test(req.invoiceHash) || !PERIOD_MONTH.test(req.periodMonth)) {
      return refuse("invalid_request", "payment request must have valid payeeId, positive amountMicro, sha256 invoiceHash and YYYY-MM periodMonth");
    }
    const prepayMonths = req.prepayMonths ?? 1;
    if (!Number.isInteger(prepayMonths) || prepayMonths < 1 || prepayMonths > 12) {
      return refuse("invalid_request", "prepayMonths must be a whole number from 1 to 12");
    }

    const payee = Object.hasOwn(config.payees, req.payeeId) ? config.payees[req.payeeId] : undefined;
    if (payee === undefined) return refuse("unknown_payee", `${JSON.stringify(req.payeeId)} is not on the pinned payee allowlist`);
    if (!payee.directUsdc) return refuse("not_direct_usdc", `${payee.id} does not accept USDC directly: held under direct-USDC-only policy`);

    // Mode & ZERO-mode watchdog rules.
    if (payee.tier > MAX_TIER[ctx.mode]) {
      return refuse("mode_shed", `mode ${ctx.mode} pays tiers 1 to ${MAX_TIER[ctx.mode]} only (payee is tier ${payee.tier})`);
    }
    if (ctx.mode === "ZERO" && ctx.nextDueTier1Id !== undefined && payee.id !== ctx.nextDueTier1Id) {
      return refuse("zero_mode_order", `mode ZERO pays oldest-due tier 1 bill (${ctx.nextDueTier1Id}) first`);
    }

    // Per-payment cap and hot wallet balance check.
    const payCap = perPaymentCapMicro(payee);
    if (req.amountMicro > payCap) {
      return refuse("per_payment_cap", `${formatUsd(req.amountMicro)} USD exceeds per-payment cap of ${formatUsd(payCap)} USD for ${payee.id}`);
    }
    if (req.amountMicro > ctx.hotWalletBalanceMicro) {
      return refuse("insufficient_hot_wallet", `hot wallet balance (${formatUsd(ctx.hotWalletBalanceMicro)} USD) is below ${formatUsd(req.amountMicro)} USD`);
    }

    // Fail-closed counter read.
    let c: SpendCounters;
    try {
      const raw = readJson(this.opts.counterPath);
      if (raw === undefined) return refuse("counters_missing", "spend counter file is missing");
      c = parseCounters(raw);
    } catch {
      return refuse("counters_corrupt", "spend counter file is corrupt");
    }

    const now = this.now();
    if (!Number.isSafeInteger(now) || now < c.lastSeenAt) return refuse("clock_backwards", "clock moved behind last spend timestamp");
    const iso = new Date(now).toISOString();
    const [day, month] = [iso.slice(0, 10), iso.slice(0, 7)];
    if (day < c.day || month < c.month) return refuse("clock_backwards", "clock moved behind counter date");
    if (c.paidInvoices.includes(req.invoiceHash)) return refuse("duplicate_invoice", `invoice ${req.invoiceHash} was already authorized`);

    const spentToday = day === c.day ? BigInt(c.spentTodayMicro) : 0n;
    const spentMonth = month === c.month ? BigInt(c.spentMonthMicro) : 0n;
    const nextToday = spentToday + req.amountMicro;
    const nextMonth = spentMonth + req.amountMicro;

    if (nextToday > MAX_DAILY_MICRO) {
      return refuse("daily_cap", `would bring daily spend to ${formatUsd(nextToday)} USD (cap ${formatUsd(MAX_DAILY_MICRO)} USD)`);
    }
    const monthCap = monthlySpendCapMicro(ctx.hostingMonthlyMicro, ctx.openrouterMonthlyMicro);
    if (nextMonth > monthCap) {
      return refuse("monthly_cap", `would bring monthly spend to ${formatUsd(nextMonth)} USD (cap ${formatUsd(monthCap)} USD)`);
    }

    const needsVetoWindow = config.phase === 1 || req.amountMicro > LARGE_SPEND_VETO_THRESHOLD_MICRO || prepayMonths > 1;

    const next: SpendCounters = {
      v: 1,
      day,
      month,
      spentTodayMicro: nextToday.toString(),
      spentMonthMicro: nextMonth.toString(),
      paidInvoices: [...c.paidInvoices.slice(-499), req.invoiceHash],
      lastSeenAt: now,
    };
    try {
      writeAtomic(this.opts.counterPath, JSON.stringify(next, null, 2) + "\n");
    } catch {
      return refuse("counter_write_failed", "spend counters could not be written");
    }

    return {
      allowed: true,
      payee,
      amountMicro: req.amountMicro,
      invoiceHash: req.invoiceHash,
      needsVetoWindow,
      vetoWindowMs: needsVetoWindow ? PAYMENT_VETO_MS : 0,
    };
  }
}
