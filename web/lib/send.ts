/**
 * Send-form checks the wallet can make before Review: the amount as typed, what can move now,
 * the fee the transaction will take, and a first payment that opens the recipient's account.
 * Pure, so `node --test` runs it (lib/send.test.mjs). Review still builds the transaction and
 * asks the chain; this only keeps a payment the form already knows will fail from getting there.
 */
import { parseFang } from "@blockula/sdk";
import { MIN_NEW_ACCOUNT } from "./explorer/preflight.ts";
import { displayFang } from "./format.ts";

const exact = (d: bigint) => displayFang(d, { exact: true });

/** A pasted payment link, not a name or address: Send pays names and addresses, links are opened. */
export function looksLikePayLink(input: string): boolean {
  const q = input.trim();
  if (!q) return false;
  if (/^https?:\/\//i.test(q)) return true;
  return /\/send\?/i.test(q);
}

export interface SendAmountCheck {
  drops: bigint | null;
  error: string | null;
}

/**
 * Why `amount` can't be sent, or null if the form can take it to Review. `fee` is null until the
 * wallet has priced the transaction: then only the amount itself is checked, as before. Once the
 * fee (and any account-opening burn) is known, the total has to fit in what can move now.
 */
export function sendAmountProblem(i: {
  amount: string;
  available: bigint | null;
  locked: bigint;
  pending: bigint;
  /** Words that follow "is locked", from `lockWords`. */
  lockedWhy: string;
  fee: bigint | null;
  opening: bigint;
  /** The recipient has no account yet: a first payment has a minimum, and opening it is burned. */
  fresh: boolean;
}): SendAmountCheck {
  const s = i.amount.trim();
  if (!s) return { drops: null, error: null };
  let drops: bigint;
  try {
    drops = parseFang(s);
  } catch {
    return { drops: null, error: "Use a number like 1 or 0.25 (up to 9 decimals)." };
  }
  if (drops === 0n) return { drops, error: "Enter more than zero." };
  if (i.available !== null && drops > i.available) {
    if (i.locked > 0n) return { drops, error: `You can send up to ${exact(i.available)} now: ${exact(i.locked)} of your balance is locked ${i.lockedWhy}.` };
    if (i.pending > 0n) return { drops, error: `You can send up to ${exact(i.available)} now, after your pending transactions.` };
    return { drops, error: `You only have ${exact(i.available)}.` };
  }
  if (i.fresh && drops < MIN_NEW_ACCOUNT) return { drops, error: `A first payment must be at least ${exact(MIN_NEW_ACCOUNT)}.` };
  if (i.available !== null && i.fee !== null) {
    const cost = drops + i.fee + i.opening;
    if (cost > i.available) {
      const room = i.available - i.fee - i.opening;
      const extra = i.opening > 0n ? " and opening their account" : "";
      if (room <= 0n) return { drops, error: `Nothing left to send: the fee${extra} would take all ${exact(i.available)} you can send now.` };
      return { drops, error: `You can send up to ${exact(room)} now, after the fee${extra}.` };
    }
  }
  return { drops, error: null };
}

/** What leaves the account: the payment, the fee, and opening theirs when that's due. */
export function sendTotal(amount: bigint, fee: bigint, opening: bigint): bigint {
  return amount + fee + opening;
}
