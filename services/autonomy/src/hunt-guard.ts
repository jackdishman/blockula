/**
 * Code-enforced caps for the bot's own Hunt account (docs/AUTONOMY.md "The bot's Hunt account",
 * services/autonomy/config/bot-account.json).
 *
 * Holds no private key and submits no transaction. Callers pass current account/PR facts and
 * this module answers whether creating or awarding a Hunt stays within every cap.
 * FANG has no value.
 */
import type { BotAccountCaps } from "./bot-account.js";

export type HuntRefusalReason =
  | "halted"
  | "invalid_amount"
  | "per_hunt_cap"
  | "open_hunts_cap"
  | "insufficient_balance"
  | "award_30d_cap"
  | "not_human_maintainer_merge";

export type HuntDecision = { allowed: true } | { allowed: false; reason: HuntRefusalReason; detail: string };

const WHOLE_FANG = /^\d{1,12}$/;

function parseWholeFang(v: bigint | string): bigint | null {
  if (typeof v === "bigint") return v;
  if (typeof v === "string" && WHOLE_FANG.test(v)) return BigInt(v);
  return null;
}

/** Returns how many whole FANG (if any) exceed the account's max balance cap. */
export function balanceExcessFang(balanceFang: bigint | string, caps: BotAccountCaps): bigint {
  const bal = parseWholeFang(balanceFang);
  if (bal === null || bal < 0n) throw new Error("balanceFang must be a non-negative whole FANG amount");
  const cap = BigInt(caps.maxBalanceFang);
  return bal > cap ? bal - cap : 0n;
}

/** Checks whether the bot account may open a new Hunt for `amountFang`. */
export function checkCreateHunt(
  input: {
    amountFang: bigint | string;
    balanceFang: bigint | string;
    openHunts: number;
    halted: boolean;
  },
  caps: BotAccountCaps,
): HuntDecision {
  if (input.halted) return { allowed: false, reason: "halted", detail: "kill switch active: Hunt creation halted" };
  const amount = parseWholeFang(input.amountFang);
  const balance = parseWholeFang(input.balanceFang);
  if (amount === null || amount <= 0n || balance === null || balance < 0n) {
    return { allowed: false, reason: "invalid_amount", detail: "Hunt amount must be positive whole FANG and balance non-negative" };
  }
  if (!Number.isInteger(input.openHunts) || input.openHunts < 0) {
    return { allowed: false, reason: "open_hunts_cap", detail: "openHunts must be a non-negative integer" };
  }
  const perHunt = BigInt(caps.maxFangPerHunt);
  if (amount > perHunt) {
    return { allowed: false, reason: "per_hunt_cap", detail: `${amount} FANG exceeds max ${perHunt} FANG per Hunt` };
  }
  if (input.openHunts + 1 > caps.maxOpenHunts) {
    return { allowed: false, reason: "open_hunts_cap", detail: `${input.openHunts} open Hunts already at cap (${caps.maxOpenHunts})` };
  }
  if (amount > balance) {
    return { allowed: false, reason: "insufficient_balance", detail: `account holds ${balance} FANG, need ${amount} FANG` };
  }
  return { allowed: true };
}

/** Checks whether the bot account may award a Hunt for a merged pull request. */
export function checkAwardHunt(
  input: {
    amountFang: bigint | string;
    awardedLast30DaysFang: bigint | string;
    /** Must be true: the PR was merged on GitHub by an allowlisted human maintainer. */
    prMergedByHumanMaintainer: boolean;
    /** GitHub login of whoever merged the PR. */
    mergerLogin: string;
    /** Known human maintainer GitHub logins allowed to authorize an award. */
    humanMaintainers: readonly string[];
    halted: boolean;
  },
  caps: BotAccountCaps,
): HuntDecision {
  if (input.halted) return { allowed: false, reason: "halted", detail: "kill switch active: Hunt awards halted" };
  const amount = parseWholeFang(input.amountFang);
  const recent = parseWholeFang(input.awardedLast30DaysFang);
  if (amount === null || amount <= 0n || recent === null || recent < 0n) {
    return { allowed: false, reason: "invalid_amount", detail: "award amount must be positive whole FANG" };
  }
  const perHunt = BigInt(caps.maxFangPerHunt);
  if (amount > perHunt) {
    return { allowed: false, reason: "per_hunt_cap", detail: `${amount} FANG exceeds max ${perHunt} FANG per Hunt` };
  }
  const cap30d = BigInt(caps.maxAwardedFangPer30Days);
  if (recent + amount > cap30d) {
    return { allowed: false, reason: "award_30d_cap", detail: `would bring 30-day awards to ${recent + amount} FANG (cap ${cap30d})` };
  }
  const login = input.mergerLogin.trim().toLowerCase();
  const allowedHumans = input.humanMaintainers.map((m) => m.trim().toLowerCase()).filter((m) => m.length > 0);
  if (!input.prMergedByHumanMaintainer || login === "" || login.endsWith("[bot]") || !allowedHumans.includes(login)) {
    return { allowed: false, reason: "not_human_maintainer_merge", detail: `merger ${JSON.stringify(input.mergerLogin)} is not an allowlisted human maintainer` };
  }
  return { allowed: true };
}
