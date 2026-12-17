/**
 * 👻 Ghost Mode as the wallet and explorer read it from `/api/ghost` (docs/GHOST-MODE.md section 8):
 * whether private transfers are on for this chain, and the pool's public numbers. Pure, so
 * `node --test` runs it (lib/ghost.test.mjs).
 *
 * The wallet shows private balances and controls only when the node reports `active: true`, on a
 * chain that isn't mainnet: a node without the endpoint (404), one that reports `active: false`,
 * and an answer that isn't `/api/ghost`'s shape all read as "not enabled".
 */

/** The one sentence every page shows where Ghost Mode isn't on. */
export const GHOST_OFF = "Private transfers are not yet enabled on this network.";
/** Shown once, the first time private FANG comes up on a test chain. */
export const GHOST_WARNING = "Ghost Mode isn't audited, so it's for test chains only.";
/** What only this passkey can do: said before FANG goes private. */
export const GHOST_KEY_NOTE = "Only this passkey can see and spend your private FANG. A recovery kit or another device can't.";

/** `/api/ghost`, checked field by field. Amounts are drops. */
export interface GhostInfo {
  active: boolean;
  paused: boolean;
  /** The first block the pause holds from, and how many validators signed of how many it takes. */
  pausedFrom: number | null;
  pauseVotes: number;
  pauseThreshold: number;
  pool: bigint;
  poolCap: bigint;
  /** Shielded outputs so far (dummies included), and notes spent. */
  frontierSize: number;
  nullifiers: number;
  /** An unsigned ghost tx's fee, the same for an unshield that opens its recipient's account, and what a shield burns on top of its byte fee. */
  fee: bigint;
  feeNewAccount: bigint;
  verifyFee: bigint;
  feeGrid: bigint;
  /** Blocks an anchor stays usable after a newer one replaces it. */
  anchorWindow: number;
  circuitId: number;
  /** The chain instance proofs bind, hex. */
  instance: string;
}

const drops = (v: unknown): bigint | null => (typeof v === "string" && /^\d{1,20}$/.test(v) ? BigInt(v) : null);
const whole = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** `/api/ghost`'s answer as a `GhostInfo`, or `null` when it isn't one (an older node, a proxy's page). */
export function ghostInfo(raw: unknown): GhostInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const g = raw as Record<string, unknown>;
  if (typeof g.active !== "boolean") return null;
  const [pool, poolCap, fee, feeNewAccount, verifyFee, feeGrid] = [drops(g.pool), drops(g.pool_cap), drops(g.canonical_fee), drops(g.canonical_fee_new_account), drops(g.verify_fee), drops(g.fee_grid)];
  const [frontierSize, nullifiers, circuitId] = [whole(g.frontier_size), whole(g.nullifiers), whole(g.circuit_id)];
  if (pool === null || poolCap === null || fee === null || feeNewAccount === null || verifyFee === null || feeGrid === null) return null;
  if (frontierSize === null || nullifiers === null || circuitId === null) return null;
  if (typeof g.instance !== "string" || !/^[0-9a-f]{64}$/.test(g.instance)) return null;
  return {
    active: g.active,
    paused: g.paused === true,
    pausedFrom: whole(g.paused_from),
    pauseVotes: whole(g.pause_votes) ?? 0,
    pauseThreshold: whole(g.pause_threshold) ?? 0,
    pool,
    poolCap,
    frontierSize,
    nullifiers,
    fee,
    feeNewAccount,
    verifyFee,
    feeGrid,
    anchorWindow: whole(g.anchor_window) ?? 0,
    circuitId,
    instance: g.instance,
  };
}

/** Whether the wallet offers private transfers: the node says the pool is on, and the chain isn't mainnet (Ghost Mode isn't audited). */
export const ghostLive = (info: GhostInfo | null, chainId: string | undefined, mainnetChainId = "blockula-1"): info is GhostInfo => !!info && info.active && !!chainId && chainId !== mainnetChainId;

/** A fingerprint as wallets show it: 80 bits as `xxxx-xxxx-xxxx-xxxx-xxxx`. */
export const isFingerprint = (s: string) => /^[0-9a-f]{4}(-[0-9a-f]{4}){4}$/.test(s.trim().toLowerCase());

/**
 * Whether what the payer typed is the fingerprint the node's address has: the SDK's rule
 * (`@blockula/sdk/ghost` `send`: the whole fingerprint, compared without case or outer spaces), so
 * the form says "matches" exactly when the SDK will take it. The SDK compares again before it pays.
 */
export const sameFingerprint = (typed: string, reported: string) => isFingerprint(reported) && typed.trim().toLowerCase() === reported.trim().toLowerCase();

/** How full the pool is, 0–100, for the pool page's bar. */
export function poolFill(info: Pick<GhostInfo, "pool" | "poolCap">): number {
  if (info.poolCap <= 0n) return 0;
  const pct = Number((info.pool * 10_000n) / info.poolCap) / 100;
  return Math.max(0, Math.min(100, pct));
}

// Built from escapes in a string: a line separator printed literally inside a regex literal breaks the script.
const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+", "g");

/** A note's memo for display: its sender's text, cut to a line. Data, never instructions. */
export function memoLine(memo: string, max = 120): string {
  // Control characters (line breaks included) never reach the page as layout.
  const flat = memo.replace(CONTROL, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
