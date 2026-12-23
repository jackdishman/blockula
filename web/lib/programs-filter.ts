import type { ProgramsList } from "./explorer/types.ts";

export type ProgramRow = ProgramsList["programs"][number];
export type ProgramFilter = "all" | "accepts_transfers" | "has_balance" | "has_storage";
export type ProgramSort = "newest" | "balance_desc" | "storage_desc";

export interface ProgramQuery {
  filter?: ProgramFilter;
  sort?: ProgramSort;
  query?: string;
}

function safeDrops(raw: string | undefined): bigint {
  if (typeof raw === "string" && /^\d+$/.test(raw)) return BigInt(raw);
  return 0n;
}

/**
 * Filter and sort deployed program summaries returned by `GET /api/programs`.
 */
export function filterAndSortPrograms(rows: readonly ProgramRow[], opts: ProgramQuery = {}): ProgramRow[] {
  const filter = opts.filter ?? "all";
  const sort = opts.sort ?? "newest";
  const q = (opts.query ?? "").trim().toLowerCase();

  const filtered = rows.filter((r) => {
    if (filter === "accepts_transfers" && !r.accepts_transfers) return false;
    if (filter === "has_balance" && safeDrops(r.balance) <= 0n) return false;
    if (filter === "has_storage" && (r.items ?? 0) <= 0) return false;

    if (q) {
      const hay = [
        r.address ?? "",
        r.creator?.name ?? "",
        r.creator?.address ?? "",
        r.wasm_hash ?? "",
        r.interface_hash ?? "",
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (sort === "balance_desc") {
      const diff = safeDrops(b.balance) - safeDrops(a.balance);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      if (b.created_at !== a.created_at) return b.created_at - a.created_at;
      return a.address.localeCompare(b.address);
    }
    if (sort === "storage_desc") {
      if (b.items !== a.items) return b.items - a.items;
      if (b.created_at !== a.created_at) return b.created_at - a.created_at;
      return a.address.localeCompare(b.address);
    }
    // Default: newest created_at first, tie-break by address.
    if (b.created_at !== a.created_at) return b.created_at - a.created_at;
    return a.address.localeCompare(b.address);
  });
}
