import type { StakeUnbonding } from "@blockula/sdk";
import type { ValidatorsView, ValidatorView } from "./types.ts";

export type ValidatorFilter = "eligible" | "active" | "candidates" | "jailed" | "all";
export type ValidatorSort = "stake_desc" | "commission_asc" | "name_asc";

export interface ValidatorQuery {
  filter?: ValidatorFilter;
  sort?: ValidatorSort;
  query?: string;
}

/**
 * Combine active, candidate, and jailed validator lists from `/api/validators`, deduplicating by
 * validator address while keeping the first occurrence (active before candidates before jailed).
 */
export function dedupeValidators(vals: Pick<ValidatorsView, "active" | "candidates"> & { jailed?: ValidatorView[] }): ValidatorView[] {
  const seen = new Set<string>();
  const out: ValidatorView[] = [];
  for (const list of [vals.active ?? [], vals.candidates ?? [], vals.jailed ?? []]) {
    for (const v of list) {
      const addr = v.validator?.address;
      if (!addr || seen.has(addr)) continue;
      seen.add(addr);
      out.push(v);
    }
  }
  return out;
}

function stakeDrops(v: ValidatorView): bigint {
  try {
    return BigInt(v.stake || "0");
  } catch {
    return 0n;
  }
}

function sortKeyName(v: ValidatorView): string {
  return (v.validator.name ?? v.validator.address).toLowerCase();
}

/**
 * Filter and sort validators for the `/stake` delegate picker.
 */
export function filterAndSortValidators(validators: ValidatorView[], opts: ValidatorQuery = {}): ValidatorView[] {
  const filter = opts.filter ?? "eligible";
  const sort = opts.sort ?? "stake_desc";
  const q = (opts.query ?? "").trim().toLowerCase();

  const filtered = validators.filter((v) => {
    if (filter === "eligible" && !v.eligible) return false;
    if (filter === "active" && (!v.eligible || v.status !== "active")) return false;
    if (filter === "candidates" && (!v.eligible || v.status === "active")) return false;
    if (filter === "jailed" && !v.jailed) return false;
    if (q) {
      const name = (v.validator.name ?? "").toLowerCase();
      const addr = v.validator.address.toLowerCase();
      if (!name.includes(q) && !addr.includes(q)) return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (sort === "commission_asc") {
      if (a.commission_bps !== b.commission_bps) return a.commission_bps - b.commission_bps;
      const diff = stakeDrops(b) - stakeDrops(a);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      return sortKeyName(a).localeCompare(sortKeyName(b));
    }
    if (sort === "name_asc") {
      const cmp = sortKeyName(a).localeCompare(sortKeyName(b));
      if (cmp !== 0) return cmp;
      return a.validator.address.localeCompare(b.validator.address);
    }
    // Default: stake_desc, tie-break by lower commission then name.
    const diff = stakeDrops(b) - stakeDrops(a);
    if (diff !== 0n) return diff > 0n ? 1 : -1;
    if (a.commission_bps !== b.commission_bps) return a.commission_bps - b.commission_bps;
    return sortKeyName(a).localeCompare(sortKeyName(b));
  });
}

export interface UnbondingSummary {
  /** Ready entries first, then pending entries ordered soonest-completing first. */
  ordered: (StakeUnbonding & { isReady: boolean })[];
  readyCount: number;
  pendingCount: number;
  readyTotal: bigint;
  pendingTotal: bigint;
  /** Completion height of the next pending entry, or null when none are pending. */
  nextReadyAt: number | null;
  /** Blocks remaining until `nextReadyAt` at `height`, or null when none are pending. */
  nextBlocksLeft: number | null;
}

/**
 * Summarize and order an account's unbonding entries at chain height `height`.
 * Matches the chain's `release_at` readiness rule: ready when `entry.ready` is true or
 * `completes_at <= height + 1`.
 */
export function summarizeUnbonding(entries: StakeUnbonding[], height: number | null): UnbondingSummary {
  const readyEntries: (StakeUnbonding & { isReady: boolean })[] = [];
  const pendingEntries: (StakeUnbonding & { isReady: boolean })[] = [];
  let readyTotal = 0n;
  let pendingTotal = 0n;

  for (const u of entries) {
    const isReady = Boolean(u.ready) || (height !== null && u.completes_at <= height + 1);
    const amount = BigInt(u.amount || "0");
    if (isReady) {
      readyEntries.push({ ...u, isReady: true });
      readyTotal += amount;
    } else {
      pendingEntries.push({ ...u, isReady: false });
      pendingTotal += amount;
    }
  }

  readyEntries.sort((a, b) => a.completes_at - b.completes_at);
  pendingEntries.sort((a, b) => a.completes_at - b.completes_at);

  const nextReadyAt = pendingEntries.length ? pendingEntries[0].completes_at : null;
  const nextBlocksLeft = nextReadyAt !== null && height !== null ? Math.max(0, nextReadyAt - height) : null;

  return {
    ordered: [...readyEntries, ...pendingEntries],
    readyCount: readyEntries.length,
    pendingCount: pendingEntries.length,
    readyTotal,
    pendingTotal,
    nextReadyAt,
    nextBlocksLeft,
  };
}
