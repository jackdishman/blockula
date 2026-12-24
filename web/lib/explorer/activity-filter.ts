/**
 * Pure filtering helpers for account activity on /account/[id]: direction/signer filter,
 * action-kind filter, and search across tx id, counterparty, memo, and summary.
 */
import { counterparty, deltaFor } from "./ledger.ts";
import type { TxDetail } from "./types";

export type AccountActivityFilter = { by: "all" } | { by: "in" } | { by: "out" } | { by: "key"; key: string };

export function txKindOf(t: TxDetail): string {
  return (t.kind ?? t.action?.type ?? "").trim().toLowerCase();
}

export function distinctKinds(txs: readonly TxDetail[]): string[] {
  const seen = new Set<string>();
  for (const t of txs) {
    const k = txKindOf(t);
    if (k) seen.add(k);
  }
  return [...seen].sort((a, b) => a.localeCompare(b));
}

export function filterAccountTxs(
  txs: readonly TxDetail[],
  side: string,
  opts: { filter: AccountActivityFilter; kind?: string; query?: string },
): TxDetail[] {
  const { filter } = opts;
  const kind = (opts.kind ?? "all").trim().toLowerCase();
  const q = (opts.query ?? "").trim().toLowerCase();

  return txs.filter((t) => {
    if (filter.by === "key") {
      if (t.signer_key !== filter.key || t.from?.address !== side) return false;
    } else if (filter.by !== "all") {
      if (deltaFor(t, side).direction !== filter.by) return false;
    }

    if (kind && kind !== "all" && txKindOf(t) !== kind) return false;

    if (q) {
      const other = counterparty(t, side);
      const otherName = other ? ("holding" in other ? other.name : other.name ?? "") : "";
      const otherAddr = other && !("holding" in other) ? other.address : "";
      const hay = [
        t.id,
        txKindOf(t),
        t.memo ?? "",
        t.summary ?? "",
        t.from?.name ?? "",
        t.from?.address ?? "",
        t.to?.name ?? "",
        t.to?.address ?? "",
        otherName,
        otherAddr,
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });
}
