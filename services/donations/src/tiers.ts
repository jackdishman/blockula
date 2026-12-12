/**
 * The tier engine: pure functions over integers. USDC is counted in micro-USDC (6 decimals, as
 * the token does) and FANG in drops (9 decimals). Nothing here is a float.
 *
 * A tier table says how much FANG an account is owed in all once its donations add up to a
 * threshold: `fang` is a cumulative total, never an increment. So for an account whose donations
 * add up to `total` and that was already sent `paid`:
 *
 *   owed(total) = fang of the highest tier whose minUsdc <= total   (0 under the first tier)
 *   send        = owed(total) - paid                                 (nothing when that is <= 0)
 *
 * Crossing two tiers at once is one send for the sum. The top tier is flat: more donations past it
 * send nothing more. A table that changed never takes anything back: when `paid` is already at or
 * above `owed`, the send is nothing.
 *
 * A tier is known by its `id`, which the operator chooses and never reuses for another tier. One
 * send is ever signed for an account and a tier id (the ledger's UNIQUE key), so changing the
 * amount of a tier does not send its difference to accounts that already got that tier; they
 * catch up when they reach a higher one. A new id is a new tier.
 */

const USDC_DECIMALS = 6;
/** Micro-USDC in one USDC. */
export const MICRO_PER_USDC = 10n ** BigInt(USDC_DECIMALS);

export interface Tier {
  /** The tier's name in the ledger and in memos: 1 to 16 of `a-z 0-9 -`. */
  id: string;
  /** Cumulative donations, in micro-USDC, from which this tier applies. */
  minUsdc: bigint;
  /** Cumulative FANG owed at this tier, in drops. */
  fang: bigint;
}

const TIER_ID = /^[a-z0-9][a-z0-9-]{0,15}$/;

/** USDC text ("5", "2.5") as micro-USDC. Throws on anything else. */
export function parseUsdc(text: string): bigint {
  if (typeof text !== "string" || !/^\d{1,15}(\.\d{1,6})?$/.test(text)) throw new Error(`${JSON.stringify(text)} isn't an amount of USDC, like "5" or "2.5"`);
  const [whole, frac = ""] = text.split(".");
  return BigInt(whole) * MICRO_PER_USDC + BigInt(frac.padEnd(USDC_DECIMALS, "0"));
}

/** Micro-USDC as USDC text, without trailing zeros. */
export function formatUsdc(micro: bigint): string {
  const whole = micro / MICRO_PER_USDC;
  const frac = (micro % MICRO_PER_USDC).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Drops as FANG text without a unit ("500", "2.5"): how the ledger writes amounts. */
export function fangText(drops: bigint): string {
  const whole = drops / 1_000_000_000n;
  const frac = (drops % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/**
 * Throws unless `tiers` is a usable table: at least one tier, ids well formed and distinct,
 * thresholds above 0 and rising, FANG above 0 and never falling.
 */
export function checkTiers(tiers: readonly Tier[]): void {
  if (!Array.isArray(tiers) || tiers.length === 0) throw new Error("the tier table needs at least one tier");
  const ids = new Set<string>();
  let prev: Tier | undefined;
  for (const t of tiers) {
    if (typeof t.id !== "string" || !TIER_ID.test(t.id)) throw new Error(`a tier's id is 1 to 16 of a-z, 0-9 and "-": ${JSON.stringify(t.id)}`);
    if (ids.has(t.id)) throw new Error(`two tiers share the id ${t.id}`);
    ids.add(t.id);
    if (typeof t.minUsdc !== "bigint" || t.minUsdc <= 0n) throw new Error(`tier ${t.id}: minUsdc must be above 0`);
    if (typeof t.fang !== "bigint" || t.fang <= 0n) throw new Error(`tier ${t.id}: fang must be above 0`);
    if (prev && t.minUsdc <= prev.minUsdc) throw new Error(`tier ${t.id}: minUsdc must be above tier ${prev.id}'s (thresholds rise down the table)`);
    if (prev && t.fang < prev.fang) throw new Error(`tier ${t.id}: fang can't be under tier ${prev.id}'s (the amounts are cumulative totals)`);
    prev = t;
  }
}

/** The highest tier `total` (micro-USDC) reaches, or `null` under the first. */
export function tierFor(tiers: readonly Tier[], total: bigint): Tier | null {
  let at: Tier | null = null;
  for (const t of tiers) if (t.minUsdc <= total) at = t;
  return at;
}

/** The FANG (drops) owed in all for `total` micro-USDC of donations. */
export function owed(tiers: readonly Tier[], total: bigint): bigint {
  return tierFor(tiers, total)?.fang ?? 0n;
}

/** What to send an account now, or why nothing. */
export type Send = { send: true; tier: Tier; amount: bigint } | { send: false; why: "below_first_tier" | "nothing_owed" | "tier_already_sent"; tier: Tier | null };

/**
 * The send for an account: its donations add up to `total`, it was sent (or is being sent) `paid`
 * drops, and `sentTiers` are the tier ids it already has a send for.
 */
export function nextSend(tiers: readonly Tier[], total: bigint, paid: bigint, sentTiers: ReadonlySet<string> = new Set()): Send {
  const tier = tierFor(tiers, total);
  if (!tier) return { send: false, why: "below_first_tier", tier };
  const amount = tier.fang - paid;
  if (amount <= 0n) return { send: false, why: "nothing_owed", tier };
  if (sentTiers.has(tier.id)) return { send: false, why: "tier_already_sent", tier };
  return { send: true, tier, amount };
}
