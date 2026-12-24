import { formatFang } from "@blockula/sdk";
import { UNTRUSTED_NOTE, clean } from "./untrusted.js";

export type ValidatorFilter = "active" | "candidates" | "jailed" | "all";

function safeDrops(raw: unknown): string | undefined {
  if (typeof raw === "bigint" && raw >= 0n) return formatFang(raw);
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return formatFang(BigInt(raw));
  if (typeof raw === "string" && /^\d{1,20}$/.test(raw)) return formatFang(BigInt(raw));
  return undefined;
}

function safeUint(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function safeBps(raw: unknown): { bps: number; percent: string } | undefined {
  const n = safeUint(raw);
  if (n === undefined || n > 10_000) return undefined;
  const whole = Math.floor(n / 100);
  const frac = n % 100;
  const percent = frac === 0 ? `${whole}%` : `${whole}.${String(frac).padStart(2, "0").replace(/0+$/, "")}%`;
  return { bps: n, percent };
}

function labelParts(raw: unknown): { address: string; name?: string } {
  if (typeof raw === "string") return { address: clean(raw, 100) };
  if (raw && typeof raw === "object") {
    const o = raw as { address?: unknown; name?: unknown };
    const address = typeof o.address === "string" ? clean(o.address, 100) : "";
    const name = typeof o.name === "string" && o.name.trim() ? clean(o.name, 64) : undefined;
    return name ? { address, name } : { address };
  }
  return { address: "" };
}

export interface ValidatorEntry {
  address: string;
  name?: string;
  owner?: string;
  status: string;
  stake?: string;
  self_bond?: string;
  commission?: string;
  commission_bps?: number;
  eligible?: boolean;
  genesis?: boolean;
  jailed?: { at?: number; until?: number; untrusted_reason?: string };
  tombstoned_at?: number;
  liveness?: { missed: number; recorded: number; window: number; max_missed?: number; led?: number };
  explorer?: string;
}

/**
 * Sanitize one validator entry from `GET /api/validators`. Amounts and commission rates are
 * formatted here from the numeric fields rather than relaying the node's `*_display` strings.
 */
export function validatorView(raw: unknown, explorerLink?: (path: string) => string): ValidatorEntry {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const val = labelParts(o.validator);
  const own = labelParts(o.owner);
  const stake = safeDrops(o.stake ?? o.bond);
  const selfBond = safeDrops(o.self_bond);
  const comm = safeBps(o.commission_bps);
  const out: ValidatorEntry = {
    address: val.address,
    ...(val.name ? { name: val.name } : {}),
    ...(own.name || own.address ? { owner: own.name ?? own.address } : {}),
    status: typeof o.status === "string" ? clean(o.status, 40) : "unknown",
    ...(stake !== undefined ? { stake } : {}),
    ...(selfBond !== undefined ? { self_bond: selfBond } : {}),
    ...(comm !== undefined ? { commission: comm.percent, commission_bps: comm.bps } : {}),
    ...(typeof o.eligible === "boolean" ? { eligible: o.eligible } : {}),
    ...(o.genesis === true ? { genesis: true } : {}),
  };

  if (o.jailed && typeof o.jailed === "object") {
    const j = o.jailed as Record<string, unknown>;
    const at = safeUint(j.at);
    const until = safeUint(j.until);
    const reason = typeof j.reason === "string" && j.reason.trim() ? clean(j.reason, 200) : undefined;
    out.jailed = {
      ...(at !== undefined ? { at } : {}),
      ...(until !== undefined ? { until } : {}),
      ...(reason !== undefined ? { untrusted_reason: reason } : {}),
    };
  }

  const tombstoned = safeUint(o.tombstoned_at);
  if (tombstoned !== undefined) out.tombstoned_at = tombstoned;

  if (o.liveness && typeof o.liveness === "object") {
    const l = o.liveness as Record<string, unknown>;
    const missed = safeUint(l.missed);
    const recorded = safeUint(l.recorded);
    const window = safeUint(l.window);
    if (missed !== undefined && recorded !== undefined && window !== undefined) {
      const maxMissed = safeUint(l.max_missed);
      const led = safeUint(l.led);
      out.liveness = {
        missed,
        recorded,
        window,
        ...(maxMissed !== undefined ? { max_missed: maxMissed } : {}),
        ...(led !== undefined ? { led } : {}),
      };
    }
  }

  if (explorerLink && val.address) {
    out.explorer = explorerLink(`account/${encodeURIComponent(val.address)}`);
  }
  return out;
}

/**
 * Format `GET /api/validators` for the `list_validators` MCP tool.
 */
export function validatorsSummary(raw: unknown, status: ValidatorFilter = "active", explorerLink?: (path: string) => string) {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const list = (key: string): ValidatorEntry[] =>
    Array.isArray(o[key]) ? (o[key] as unknown[]).map((v) => validatorView(v, explorerLink)) : [];

  const active = list("active");
  const candidates = list("candidates");
  const jailed = list("jailed");
  const joining = list("joining");
  const leaving = list("leaving");

  const epoch = safeUint(o.epoch);
  const epochEndsAt = safeUint(o.epoch_ends_at_height);
  const blocksUntilNextEpoch = safeUint(o.blocks_until_next_epoch);
  const maxValidators = safeUint(o.max_validators);
  const unbondingBlocks = safeUint(o.unbonding_blocks);
  const minBond = safeDrops(o.min_bond);

  const counts = {
    active: active.length,
    candidates: candidates.length,
    jailed: jailed.length,
    joining: joining.length,
    leaving: leaving.length,
  };

  const base = {
    ...(epoch !== undefined ? { epoch } : {}),
    ...(epochEndsAt !== undefined ? { epoch_ends_at_height: epochEndsAt } : {}),
    ...(blocksUntilNextEpoch !== undefined ? { blocks_until_next_epoch: blocksUntilNextEpoch } : {}),
    ...(maxValidators !== undefined ? { max_validators: maxValidators } : {}),
    ...(unbondingBlocks !== undefined ? { unbonding_blocks: unbondingBlocks } : {}),
    ...(minBond !== undefined ? { min_bond: minBond } : {}),
    counts,
    note: UNTRUSTED_NOTE,
    next: "pass a validator's address to stake (on mainnet, confirm the address with the user)",
  };

  if (status === "all") {
    return { ...base, active, candidates, jailed, joining, leaving };
  }
  const validators = status === "active" ? active : status === "candidates" ? candidates : jailed;
  return { ...base, filter: status, validators };
}
