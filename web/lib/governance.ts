import type { ProposalSummary } from "@blockula/sdk";

export type ProposalFilter = "all" | "open" | "queued" | "passed" | "rejected";
export type ProposalSort = "newest" | "ending_soon" | "highest_turnout";

export interface ProposalQuery {
  status?: ProposalFilter;
  sort?: ProposalSort;
  query?: string;
  height?: number;
}

/** True while a proposal is still taking votes at chain height `height`. */
export function isProposalOpen(p: Pick<ProposalSummary, "status" | "voting_ends_at">, height: number): boolean {
  return p.status === "voting" && p.voting_ends_at >= height;
}

function safeBig(raw: string | bigint | undefined): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw)) return BigInt(raw);
  return 0n;
}

const PASSED_STATUSES = new Set(["executed", "passed", "queued"]);
const REJECTED_STATUSES = new Set(["rejected", "defeated", "failed", "expired", "cancelled", "canceled"]);

/**
 * Filter and sort governance proposals for `/governance`.
 */
export function filterAndSortProposals(proposals: ProposalSummary[], opts: ProposalQuery = {}): ProposalSummary[] {
  const status = opts.status ?? "all";
  const sort = opts.sort ?? "newest";
  const height = opts.height ?? 0;
  const q = (opts.query ?? "").trim().toLowerCase();
  const qNum = q.startsWith("#") ? q.slice(1) : q;

  const filtered = proposals.filter((p) => {
    if (status === "open" && !isProposalOpen(p, height)) return false;
    if (status === "queued" && p.status !== "queued") return false;
    if (status === "passed" && !PASSED_STATUSES.has(p.status)) return false;
    if (status === "rejected" && !REJECTED_STATUSES.has(p.status)) return false;

    if (q) {
      const idStr = String(p.id);
      const hay = [
        p.title ?? "",
        p.does ?? "",
        p.proposer_name ?? "",
        p.proposer ?? "",
        p.status ?? "",
      ]
        .join(" ")
        .toLowerCase();
      if (idStr !== qNum && !hay.includes(q)) return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (sort === "ending_soon") {
      if (a.voting_ends_at !== b.voting_ends_at) return a.voting_ends_at - b.voting_ends_at;
      return b.id - a.id;
    }
    if (sort === "highest_turnout") {
      const diff = safeBig(b.turnout) - safeBig(a.turnout);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      return b.id - a.id;
    }
    // Default: newest first (highest proposal id).
    return b.id - a.id;
  });
}

export interface TallyProgress {
  aye: bigint;
  nay: bigint;
  total: bigint;
  /** Percentage of aye votes (0..100, one decimal). */
  ayePct: number;
  /** Percentage of quorum reached (0..100, whole percent), or null when no quorum is reported. */
  quorumPct: number | null;
  /** Drops still needed to reach quorum (0n once reached), or null when no quorum is reported. */
  quorumRemaining: bigint | null;
}

/**
 * Exact BigInt-backed vote share and quorum progress for a governance proposal.
 */
export function tallyProgress(p: Pick<ProposalSummary, "aye" | "nay" | "turnout" | "quorum" | "quorum_reached">): TallyProgress {
  const aye = safeBig(p.aye);
  const nay = safeBig(p.nay);
  const total = aye + nay;
  const ayePct = total > 0n ? Number((aye * 1000n) / total) / 10 : 0;

  if (p.quorum === undefined) {
    return { aye, nay, total, ayePct, quorumPct: null, quorumRemaining: null };
  }
  const quorum = safeBig(p.quorum);
  const turnout = safeBig(p.turnout);
  if (quorum <= 0n) {
    return { aye, nay, total, ayePct, quorumPct: 100, quorumRemaining: 0n };
  }
  const rawPct = Number((turnout * 100n) / quorum);
  const quorumPct = p.quorum_reached || turnout >= quorum ? 100 : Math.min(99, rawPct);
  const quorumRemaining = p.quorum_reached || turnout >= quorum ? 0n : quorum - turnout;
  return { aye, nay, total, ayePct, quorumPct, quorumRemaining };
}
