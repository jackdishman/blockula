import type { ClaimView, HuntView } from "./explorer/types";

export type ClaimStatusFilter = "all" | "pending" | "verified" | "in_seance" | "scored" | "rejected";
export type ClaimSort = "newest" | "oldest" | "score" | "pr";
export type HuntSort = "biggest" | "newest" | "funders";

export interface ClaimFilterOptions {
  status?: ClaimStatusFilter;
  repo?: string;
  query?: string;
  sort?: ClaimSort;
}

export interface HuntFilterOptions {
  status?: string;
  repo?: string;
  query?: string;
  sort?: HuntSort;
}

function parseScore(display: string | null | undefined): number {
  if (!display) return -Infinity;
  const cleaned = display.replace(/[^0-9.+-]/g, "");
  const n = Number.parseFloat(cleaned);
  return Number.isFinite(n) ? n : -Infinity;
}

function parseDropsSafe(raw: string | null | undefined): bigint {
  if (!raw || !/^\d+$/.test(raw)) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

export function extractRepos(items: ReadonlyArray<{ repo: string }>): string[] {
  const seen = new Set<string>();
  for (const item of items) {
    if (item.repo) seen.add(item.repo);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

export function matchesClaimStatus(status: string, filter: ClaimStatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "rejected") return status === "rejected" || status === "spam";
  return status === filter;
}

export function claimStatusCounts(claims: ReadonlyArray<ClaimView>): Record<ClaimStatusFilter, number> {
  const counts: Record<ClaimStatusFilter, number> = {
    all: claims.length,
    pending: 0,
    verified: 0,
    in_seance: 0,
    scored: 0,
    rejected: 0,
  };
  for (const cl of claims) {
    if (cl.status === "pending") counts.pending++;
    else if (cl.status === "verified") counts.verified++;
    else if (cl.status === "in_seance") counts.in_seance++;
    else if (cl.status === "scored") counts.scored++;
    else if (cl.status === "rejected" || cl.status === "spam") counts.rejected++;
  }
  return counts;
}

export function filterAndSortClaims(claims: ReadonlyArray<ClaimView>, opts: ClaimFilterOptions = {}): ClaimView[] {
  const status = opts.status ?? "all";
  const repo = (opts.repo ?? "").trim();
  const q = (opts.query ?? "").trim().toLowerCase();
  const sort = opts.sort ?? "newest";

  const filtered = claims.filter((cl) => {
    if (!matchesClaimStatus(cl.status, status)) return false;
    if (repo && cl.repo !== repo) return false;
    if (q) {
      const hay = [
        cl.repo,
        `#${cl.pr}`,
        `${cl.repo}#${cl.pr}`,
        `#${cl.id}`,
        String(cl.pr),
        cl.handle,
        cl.claimant?.name ?? "",
        cl.claimant?.address ?? "",
        cl.claimant?.short ?? "",
        cl.familiar ?? "",
        cl.status,
        cl.status.replace(/_/g, " "),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (sort === "oldest") return a.submitted_at - b.submitted_at || a.id - b.id;
    if (sort === "score") {
      const sa = parseScore(a.score_display);
      const sb = parseScore(b.score_display);
      if (sa !== sb) return sb - sa;
      return b.id - a.id;
    }
    if (sort === "pr") return b.pr - a.pr || b.id - a.id;
    return b.submitted_at - a.submitted_at || b.id - a.id;
  });
}

export function filterAndSortHunts(hunts: ReadonlyArray<HuntView>, opts: HuntFilterOptions = {}): HuntView[] {
  const status = (opts.status ?? "").trim();
  const repo = (opts.repo ?? "").trim();
  const q = (opts.query ?? "").trim().toLowerCase();
  const sort = opts.sort ?? "biggest";

  const filtered = hunts.filter((h) => {
    if (status && h.status !== status) return false;
    if (repo && h.repo !== repo) return false;
    if (q) {
      const funderText = (h.funders ?? [])
        .map((f) => `${f.account?.name ?? ""} ${f.account?.address ?? ""} ${f.account?.short ?? ""}`)
        .join(" ");
      const hay = [
        h.title,
        h.repo,
        `#${h.issue}`,
        `${h.repo}#${h.issue}`,
        `#${h.id}`,
        String(h.issue),
        h.creator?.name ?? "",
        h.creator?.address ?? "",
        h.creator?.short ?? "",
        h.awarded_to?.name ?? "",
        h.awarded_to?.address ?? "",
        h.familiar ?? "",
        funderText,
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (sort === "newest") return b.created_at - a.created_at || b.id - a.id;
    if (sort === "funders") {
      const df = (b.funders?.length ?? 0) - (a.funders?.length ?? 0);
      if (df !== 0) return df;
    }
    const aa = parseDropsSafe(a.amount);
    const ba = parseDropsSafe(b.amount);
    if (ba !== aa) return ba > aa ? 1 : -1;
    return b.id - a.id;
  });
}
