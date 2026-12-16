/**
 * Fixed-format donor preference memo parser and state builder (docs/AUTONOMY.md "Donor input").
 *
 * A donation is a gift: nothing is owed for it. Donors are thanked and heard through a capped
 * 5% advisory channel using fixed-format memos (`pref:v1:<candidateId>`). No free text reaches
 * a model. Standing preferences may change at most once every 7 days and lapse after 90 days.
 * FANG has no value.
 */
import { DONOR_PREFERENCE_COOLDOWN_MS, DONOR_PREFERENCE_TTL_MS, type DonorPreference } from "./governance.js";

const PREF_MEMO = /^pref:v1:([a-z0-9][a-z0-9-]{0,39})$/;

/** Parses one fixed-format preference memo, returning the candidate id or `null` if not a valid memo. */
export function parseDonorPreferenceMemo(memo: string, publishedCandidateIds: ReadonlySet<string>): string | null {
  const m = PREF_MEMO.exec(memo.trim());
  if (!m) return null;
  const candidateId = m[1];
  return publishedCandidateIds.has(candidateId) ? candidateId : null;
}

export interface RawPreferenceMemoRecord {
  account: string;
  memo: string;
  at: number;
}

export interface DonorAccountRecord {
  account: string;
  cumulativeUsdcMicro: bigint;
  soul: number;
  linked: boolean;
  flagged: boolean;
}

/**
 * Turns raw on-chain preference memos + donor ledger records into validated `DonorPreference[]`:
 * - Only memos matching `pref:v1:<candidateId>` for a published candidate are accepted.
 * - Changes within 7 days of an account's previous accepted preference are ignored (cooldown).
 * - Preferences older than 90 days at `now` are dropped (lapsed).
 */
export function collectDonorPreferences(input: {
  memos: readonly RawPreferenceMemoRecord[];
  accounts: ReadonlyMap<string, DonorAccountRecord>;
  publishedCandidateIds: ReadonlySet<string>;
  now: number;
}): DonorPreference[] {
  const sorted = [...input.memos].sort((a, b) => a.at - b.at);
  const acceptedByAccount = new Map<string, { candidateId: string; at: number }>();

  for (const m of sorted) {
    if (m.at > input.now) continue;
    const candidateId = parseDonorPreferenceMemo(m.memo, input.publishedCandidateIds);
    if (candidateId === null) continue;
    const prev = acceptedByAccount.get(m.account);
    if (prev !== undefined && m.at - prev.at < DONOR_PREFERENCE_COOLDOWN_MS) {
      // Change cooldown (7 days) not elapsed: keep previous standing preference.
      continue;
    }
    acceptedByAccount.set(m.account, { candidateId, at: m.at });
  }

  const out: DonorPreference[] = [];
  for (const [account, pref] of acceptedByAccount) {
    if (input.now - pref.at > DONOR_PREFERENCE_TTL_MS) continue;
    const acct = input.accounts.get(account);
    if (!acct) continue;
    out.push({
      account,
      candidateId: pref.candidateId,
      cumulativeUsdcMicro: acct.cumulativeUsdcMicro,
      soul: acct.soul,
      linked: acct.linked,
      flagged: acct.flagged,
      recordedAt: pref.at,
    });
  }
  return out;
}
