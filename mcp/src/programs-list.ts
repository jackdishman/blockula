import { formatFang } from "@blockula/sdk";
import { PROGRAM_NOTE, clean } from "./untrusted.js";

function safeDrops(raw: unknown): string | undefined {
  if (typeof raw === "bigint" && raw >= 0n) return formatFang(raw);
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return formatFang(BigInt(raw));
  if (typeof raw === "string" && /^\d{1,20}$/.test(raw)) return formatFang(BigInt(raw));
  return undefined;
}

function safeUint(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function safeHash(raw: unknown): string | undefined {
  return typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw) ? raw : undefined;
}

function labelText(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) return clean(raw, 100);
  if (raw && typeof raw === "object") {
    const o = raw as { address?: unknown; name?: unknown };
    if (typeof o.name === "string" && o.name.trim()) return clean(o.name, 64);
    if (typeof o.address === "string" && o.address.trim()) return clean(o.address, 100);
  }
  return undefined;
}

export interface ProgramListEntry {
  address: string;
  creator?: string;
  created_at?: number;
  wasm_hash?: string;
  interface_hash?: string;
  version?: number;
  accepts_transfers?: boolean;
  balance?: string;
  storage_items?: number;
  explorer?: string;
}

/**
 * Sanitize one row from `GET /api/programs`. Balances are formatted from numeric drops rather
 * than relaying the node's `balance_display` string.
 */
export function programSummaryEntry(raw: unknown, explorerLink?: (path: string) => string): ProgramListEntry {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const address = typeof o.address === "string" ? clean(o.address, 100) : "";
  const creator = labelText(o.creator);
  const createdAt = safeUint(o.created_at);
  const wasmHash = safeHash(o.wasm_hash);
  const interfaceHash = safeHash(o.interface_hash);
  const version = safeUint(o.version);
  const balance = safeDrops(o.balance);
  const items = safeUint(o.items);
  return {
    address,
    ...(creator !== undefined ? { creator } : {}),
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    ...(wasmHash !== undefined ? { wasm_hash: wasmHash } : {}),
    ...(interfaceHash !== undefined ? { interface_hash: interfaceHash } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(typeof o.accepts_transfers === "boolean" ? { accepts_transfers: o.accepts_transfers } : {}),
    ...(balance !== undefined ? { balance } : {}),
    ...(items !== undefined ? { storage_items: items } : {}),
    ...(explorerLink && address ? { explorer: explorerLink(`program/${encodeURIComponent(address)}`) } : {}),
  };
}

/**
 * Format `GET /api/programs` for the `list_programs` MCP tool.
 */
export function programsListSummary(raw: unknown, explorerLink?: (path: string) => string) {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const programs = Array.isArray(o.programs)
    ? (o.programs as unknown[]).map((p) => programSummaryEntry(p, explorerLink))
    : [];
  const total = safeUint(o.total);
  const height = safeUint(o.height);
  const next = typeof o.next === "string" && o.next.trim() ? clean(o.next, 100) : null;
  return {
    programs,
    ...(total !== undefined ? { total } : {}),
    ...(height !== undefined ? { height } : {}),
    next,
    note: PROGRAM_NOTE,
    next_step: "call program_show with a program's address to inspect its methods and version_digest",
  };
}
