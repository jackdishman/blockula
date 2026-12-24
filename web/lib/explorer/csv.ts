/**
 * An account's activity as CSV or JSON, for spreadsheets and bookkeeping: one row per transaction,
 * signed from the account's side. `exact` says whether the row's amount is everything the
 * transaction moved for this account; when it isn't (a name's price, a bounty paid from escrow, the
 * fee for opening a recipient's account), `note` says what the transaction doesn't record. Pure, so
 * `node --test` runs it directly.
 */
import type { KeyView } from "../types";
import { contextsOf, counterparty, deltaFor, effectsOf, parseDrops, plainDrops, uncertainFor } from "./ledger.ts";
import type { TxDetail } from "./types";

export const CSV_COLUMNS = ["block", "status", "kind", "direction", "counterparty", "counterparty_address", "amount_fang", "fee_fang", "exact", "note", "signed_by", "memo", "summary", "tx_id"] as const;

export interface ActivityRow {
  block: number | null;
  status: string;
  kind: string;
  direction: "" | "in" | "out" | "self";
  counterparty: string;
  counterparty_address: string;
  amount_fang: string;
  fee_fang: string;
  exact: boolean;
  note: string;
  signed_by: string;
  memo: string;
  summary: string;
  tx_id: string;
}

/**
 * One cell. Quoted when it holds a comma, quote or line break; and text that a spreadsheet
 * would run as a formula (starting with = + - @ or a tab) gets a leading apostrophe, since memos
 * and labels are written by strangers.
 */
export function cell(v: string | number | null | undefined, text = true): string {
  let s = v == null ? "" : String(v);
  if (text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const plain = (s: string | null) => (s ?? "").replace(/^[\p{Extended_Pictographic}️‍]+\s*/u, "");

export function activityRows(txs: readonly TxDetail[], side: string, keys: readonly KeyView[] = []): ActivityRow[] {
  const ctxOf = contextsOf(txs as TxDetail[]);
  return txs.map((t) => {
    const ctx = ctxOf(t);
    const fx = effectsOf(t, ctx);
    const d = deltaFor(t, side, ctx);
    const other = counterparty(t, side);
    // What the sender paid in fees: the charge (base fee burned + tip), as its balance saw it.
    const paidFee = t.from?.address === side && t.status !== "pending" ? parseDrops(t.fee) : 0n;
    const key = t.from?.address === side && t.signer_key ? keys.find((k) => k.key_id === t.signer_key) : undefined;
    const signer = key ? `${key.label}${key.role.type === "session" ? " (agent)" : ""}` : t.from?.address === side && t.signer_key ? t.signer_key : "";
    const otherName = other ? ("holding" in other ? other.name : plain(other.name) || other.short) : "";
    const otherAddr = other && !("holding" in other) ? other.address : "";
    const exact = !uncertainFor(fx, t, side);
    return {
      block: t.height ?? null,
      status: t.status,
      kind: t.kind ?? t.action?.type ?? "",
      direction: d.direction === "none" ? "" : d.direction,
      counterparty: otherName,
      counterparty_address: otherAddr,
      amount_fang: plainDrops(d.delta),
      fee_fang: paidFee ? plainDrops(paidFee) : "",
      exact,
      note: exact ? "" : (fx.unseen ?? ""),
      signed_by: signer,
      memo: t.memo ?? "",
      summary: t.summary,
      tx_id: t.id,
    };
  });
}

export function activityCsv(txs: readonly TxDetail[], side: string, keys: readonly KeyView[] = []): string {
  const rows = activityRows(txs, side, keys).map((r) =>
    [
      cell(r.block, false),
      cell(r.status),
      cell(r.kind),
      cell(r.direction),
      cell(r.counterparty),
      cell(r.counterparty_address),
      cell(r.amount_fang, false),
      cell(r.fee_fang, false),
      cell(r.exact ? "yes" : "no"),
      cell(r.note),
      cell(r.signed_by),
      cell(r.memo),
      cell(r.summary),
      cell(r.tx_id),
    ].join(","),
  );
  return [CSV_COLUMNS.join(","), ...rows].join("\r\n") + "\r\n";
}

export function activityJson(txs: readonly TxDetail[], side: string, keys: readonly KeyView[] = []): string {
  return JSON.stringify(activityRows(txs, side, keys), null, 2) + "\n";
}
