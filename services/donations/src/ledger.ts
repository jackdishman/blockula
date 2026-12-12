/**
 * The public ledger: an append-only list of entries, each holding the hash of the one before, so
 * a published copy can't be rewritten without every later hash changing.
 *
 *   hash = SHA-256( prev ‖ "\n" ‖ seq ‖ "\n" ‖ at ‖ "\n" ‖ type ‖ "\n" ‖ data )
 *
 * `prev` is the previous entry's hash (64 zeros for the first), `seq` counts from 1, `at` is
 * milliseconds since 1970, and `data` is the entry's JSON with keys sorted and no spaces
 * (`canonical`), exactly as `/ledger.json` and `/ledger.csv` carry it. Every value in `data` is
 * text, a whole number, `null`, or a list or object of those: amounts are decimal strings.
 */
import { createHash } from "node:crypto";

export const LEDGER_GENESIS = "0".repeat(64);

/** The entry types. `data` of each is described in docs/DONATIONS.md. */
export type LedgerType = "config" | "donation" | "donation_dropped" | "donation_flagged" | "link" | "unlink" | "credit" | "payout" | "anchor";

export interface LedgerEntry {
  seq: number;
  at: number;
  type: LedgerType;
  /** Canonical JSON. */
  data: string;
  prev: string;
  hash: string;
}

export type LedgerData = { readonly [key: string]: LedgerValue };
export type LedgerValue = string | number | null | readonly LedgerValue[] | LedgerData;

/** JSON with every object's keys sorted and no spaces: one text per value. */
export function canonical(v: LedgerValue): string {
  if (v === null || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error("a ledger number is a whole number: write amounts as text");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object") {
    const o = v as LedgerData;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  throw new Error("a ledger value is text, a whole number, null, a list or an object");
}

/** The hash of an entry with these fields. */
export function entryHash(prev: string, seq: number, at: number, type: string, data: string): string {
  return createHash("sha256").update(`${prev}\n${seq}\n${at}\n${type}\n${data}`).digest("hex");
}

/**
 * Checks a whole ledger (or the part after an entry whose hash you trust: pass it as `from`):
 * sequence numbers without gaps, each `prev` the hash before it, each hash recomputed. Returns
 * the head hash, or throws at the first entry that doesn't fit.
 */
export function verifyLedger(entries: readonly LedgerEntry[], from: { seq: number; hash: string } = { seq: 0, hash: LEDGER_GENESIS }): string {
  let { seq, hash } = from;
  for (const e of entries) {
    if (e.seq !== seq + 1) throw new Error(`entry ${e.seq} follows entry ${seq}: the ledger has a gap`);
    if (e.prev !== hash) throw new Error(`entry ${e.seq} doesn't hold the hash of entry ${seq}`);
    if (entryHash(e.prev, e.seq, e.at, e.type, e.data) !== e.hash) throw new Error(`entry ${e.seq}'s hash doesn't match its contents`);
    ({ seq, hash } = e);
  }
  return hash;
}

const CSV_COLUMNS = ["seq", "at", "time", "type", "account", "base_address", "usdc", "fang", "tx", "data", "prev", "hash"] as const;

/** One CSV field (RFC 4180): always quoted, quotes doubled. */
const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

/**
 * The ledger as CSV. The first columns are for reading (`account`, `base_address`, `usdc`,
 * `fang` and `tx` are copied out of `data` where an entry has them); `seq`, `at`, `type`, `data`
 * and `prev` are what `hash` covers, so the chain can be checked from the CSV alone.
 */
export function ledgerCsv(entries: readonly LedgerEntry[]): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const e of entries) {
    const d = JSON.parse(e.data) as Record<string, unknown>;
    const text = (k: string) => (typeof d[k] === "string" || typeof d[k] === "number" ? d[k] : "");
    lines.push([e.seq, e.at, new Date(e.at).toISOString(), e.type, text("account"), text("base_address"), text("usdc"), text("fang"), text("tx") || text("base_tx"), e.data, e.prev, e.hash].map(cell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

/** Reads `ledgerCsv`'s text back into entries (for checking a downloaded file). */
export function parseLedgerCsv(csv: string): LedgerEntry[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (quoted) {
      if (c === '"' && csv[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\n") row.push(field), rows.push(row), (row = []), (field = "");
    else if (c !== "\r") field += c;
  }
  if (field !== "" || row.length) row.push(field), rows.push(row);
  const [head, ...body] = rows;
  if (!head || head.join(",") !== CSV_COLUMNS.join(",")) throw new Error("that isn't the ledger's CSV: its first line names other columns");
  const col = (name: (typeof CSV_COLUMNS)[number]) => CSV_COLUMNS.indexOf(name);
  return body.map((r) => ({ seq: Number(r[col("seq")]), at: Number(r[col("at")]), type: r[col("type")] as LedgerType, data: r[col("data")], prev: r[col("prev")], hash: r[col("hash")] }));
}
