/**
 * Thank-you sends: FANG from the pool account, signed by a session key.
 *
 * **What is sent.** For each account with credited donations, `nextSend` (tiers.ts) of its total
 * and what it was already sent. And once per account and once per X handle, ever, a starter for
 * an account with a verified X link (`starter`).
 *
 * **Sent once.** A send is a row first (`plan`), unique for its account and tier. It is signed
 * once, and the signed transaction is stored in the row before it is broadcast. From then on the
 * row only ever rebroadcasts those bytes. It is signed again only when that transaction can
 * never run: it failed in a block, or the chain is past its `valid_until` with its nonce still
 * unused (docs/INTEGRATION.md, "Withdrawals"; examples/pay-from-a-script.mjs). When the nonce is
 * used but the node can't show the transaction, nothing is decided here: the send is marked
 * unclear, every send waits, and a person settles it (`resolve`).
 *
 * **One at a time.** Nonces are strict, so each send is settled before the next is signed.
 *
 * **Limits.** At most `dailyCap` drops are signed per UTC day; reaching it pauses sends until
 * the next day. A send that would leave the pool under `floor` pauses them until it is topped
 * up. Three sends in a row that turn out void pause them for `failurePauseMs`. The session key's
 * own limit is the chain's to enforce; a send over it is refused by the node and ends up void.
 * Crediting never pauses.
 *
 * **Memos** are fixed text and ids: `thanks:v1:<account>:<tier id>`, `thanks:v1:x-starter`,
 * `ledger:v1:<seq>:<head hash>`. Nothing a donor wrote is ever copied into one.
 */
import { formatFang } from "@blockula/sdk";
import { X_STARTER_SLOT, type Donation, type Payout, type Store } from "./db.js";
import type { Logger } from "./log.js";
import { fangText, nextSend, owed, type Tier } from "./tiers.js";

/** A signed transfer, before it is broadcast. */
export interface SignedSend {
  /** The transaction's id, known before it is sent. */
  id: string;
  /** The signed transaction as JSON: what `post` takes, now and at every rebroadcast. */
  json: string;
  nonce: number;
  validUntil: number;
}

/** What a node says of a transaction. `unknown`: it has none by that id. */
export type TxState = { status: "finalized"; height: number } | { status: "failed"; dropped: boolean; error: string } | { status: "pending" } | { status: "unknown" };

/** A node refused a transaction outright (a 4xx answer): it didn't admit it. */
export class RefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefusedError";
  }
}

/** What sending needs of the Blockula chain (chain.ts makes one from the SDK; tests stand in). */
export interface PayoutChain {
  /** The pool account: what every send is from. */
  readonly pool: string;
  /**
   * Why nothing can be signed now, or `null`: the node isn't ready (`/api/health`), or the
   * service's key isn't a session key of the pool.
   */
  notReady(): Promise<{ reason: "node" | "key"; detail: string } | null>;
  /** What paying `drops` to `to` would leave the pool able to move, before anything is signed. */
  quote(to: string, drops: bigint, memo: string): Promise<{ enough: boolean; transferableAfter: bigint; opensAccount: boolean; creationFee: bigint }>;
  /** Signs a transfer of `drops` (0 for a record) from the pool to `to`. Sends nothing. */
  sign(to: string, drops: bigint, memo: string): Promise<SignedSend>;
  /** Broadcasts signed bytes. Throws `RefusedError` when the node refused them, anything else when it's unclear. */
  post(json: string): Promise<void>;
  find(id: string): Promise<TxState>;
  /** The pool's count of transactions that ran, and the chain's height. */
  head(): Promise<{ nonce: number; height: number }>;
}

export interface PayoutOptions {
  tiers: readonly Tier[];
  /** Drops of the X starter; 0 turns it off. */
  starter: bigint;
  /** Drops signed per UTC day, at most. */
  dailyCap: bigint;
  /** Drops the pool always keeps. */
  floor: bigint;
  /** `false`: plan and settle, but sign nothing new. */
  enabled: boolean;
  /** Put the ledger's head in a memo once a day. */
  anchor: boolean;
  /** How long to wait for a send to finalize before leaving it to the next tick. */
  waitMs: number;
  failurePauseMs: number;
}

/** Why sends are paused. */
export type PauseReason = "disabled" | "daily_cap" | "floor" | "failures" | "unsettled" | "node" | "key";

export interface Pause {
  reason: PauseReason;
  since: number;
  /** When it lifts by itself, if it does. */
  until: number | null;
  detail: string;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const nextDay = (ms: number) => Date.parse(`${day(ms)}T00:00:00Z`) + 86_400_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const tierMemo = (account: string, tier: string) => `thanks:v1:${account}:${tier}`;
export const STARTER_MEMO = "thanks:v1:x-starter";
export const anchorMemo = (seq: number, hash: string) => `ledger:v1:${seq}:${hash}`;

export class Payouts {
  private failures = 0;

  constructor(
    private readonly store: Store,
    private readonly chain: PayoutChain,
    private readonly opts: PayoutOptions,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  /** The pause in force, if any. */
  pause(): Pause | null {
    const raw = this.store.get("pause");
    return raw ? (JSON.parse(raw) as Pause) : null;
  }

  private setPause(reason: PauseReason, detail: string, until: number | null = null): void {
    const was = this.pause();
    if (was?.reason === reason && was.until === until) return;
    this.store.set("pause", JSON.stringify({ reason, since: this.now(), until, detail } satisfies Pause));
    this.log.warn("sends_paused", { reason, detail, until: until === null ? null : new Date(until).toISOString() });
  }

  private clearPause(): void {
    if (!this.pause()) return;
    this.store.set("pause", null);
    this.log.info("sends_resumed", {});
  }

  /** Drops signed today (UTC). */
  sentToday(): bigint {
    return this.store.sentOn(day(this.now()));
  }

  /** For the watcher: did a send depend on this credited donation, whose block is gone? */
  reorgOutcome = (d: Donation): "dropped" | "flagged" => {
    if (d.account === null) return "dropped";
    const without = this.store.total(d.account) - d.microUsdc;
    return this.store.tierDrops(d.account, { signedOnly: true }) > owed(this.opts.tiers, without) ? "flagged" : "dropped";
  };

  /**
   * Asks for the X starter for `account`, whose X link was just verified for `handle`. One per
   * account and one per handle, ever; the database refuses a second of either.
   */
  starter(account: string, handle: string): "planned" | "account_has_one" | "handle_has_one" | "off" {
    if (this.opts.starter <= 0n) return "off";
    const lower = handle.toLowerCase();
    return this.store.txn(() => {
      const taken = this.store.starterTaken(account, lower);
      if (taken) return taken === "account" ? "account_has_one" : "handle_has_one";
      this.store.plan({ account, slot: X_STARTER_SLOT, kind: "x-starter", handle: lower, drops: this.opts.starter, memo: STARTER_MEMO }, this.now());
      return "planned";
    });
  }

  /** Gives waiting donations their accounts and reserves every tier send now owed. */
  plan(): void {
    const now = this.now();
    this.store.txn(() => {
      this.store.attribute(now);
      // A send that was reserved but never signed, for a donation a reorganization took since: forgotten.
      for (const p of this.store.payouts("planned")) {
        if (this.stillOwed(p)) continue;
        this.store.unplan(p.id);
        this.log.warn("send_unplanned", { account: p.account, slot: p.slot });
      }
      for (const account of this.store.donorAccounts()) {
        const s = nextSend(this.opts.tiers, this.store.total(account), this.store.tierDrops(account), this.store.tierSlots(account));
        if (s.send && this.store.plan({ account, slot: s.tier.id, kind: "tier", drops: s.amount, memo: tierMemo(account, s.tier.id) }, now)) this.log.info("send_planned", { account, tier: s.tier.id, fang: formatFang(s.amount) });
      }
      if (this.opts.anchor) {
        const head = this.store.ledgerHead();
        const slot = `anchor:${day(now)}`;
        if (head.seq > 0 && this.store.get("anchored_seq") !== String(head.seq)) {
          if (this.store.plan({ account: this.chain.pool, slot, kind: "anchor", drops: 0n, memo: anchorMemo(head.seq, head.hash) }, now)) this.store.set("anchored_seq", String(head.seq));
        }
      }
    });
  }

  /** Whether a planned tier send is still owed (a reorganization may have taken its donation). */
  private stillOwed(p: Payout): boolean {
    if (p.kind !== "tier") return true;
    return this.store.tierDrops(p.account) <= owed(this.opts.tiers, this.store.total(p.account));
  }

  /**
   * One round: settle what was signed, then plan and sign what is owed, one send at a time.
   * `mayPay` is false when Base couldn't be read this round: signed sends are still settled, but
   * nothing new is signed on donations that weren't rechecked.
   */
  async tick(mayPay = true): Promise<void> {
    for (const p of this.store.payouts("signed")) {
      if (!(await this.settle(p))) return void this.setPause("unsettled", `send ${p.id} (tx ${p.tx}) isn't settled yet`);
    }
    if (this.pause()?.reason === "unsettled") this.clearPause();
    if (!mayPay) return;
    this.plan();
    if (!this.opts.enabled) return void this.setPause("disabled", "sends are switched off in the configuration");
    const pause = this.pause();
    if (pause?.until && pause.until > this.now()) return;
    const notReady = await this.chain.notReady();
    if (notReady) return void this.setPause(notReady.reason, notReady.detail);

    for (const p of this.store.payouts("planned")) {
      if (p.kind !== "anchor") {
        const cap = this.opts.dailyCap;
        const sent = this.sentToday();
        if (sent + p.drops > cap) return void this.setPause("daily_cap", `${formatFang(sent)} of ${formatFang(cap)} sent today; the next send is ${formatFang(p.drops)}`, nextDay(this.now()));
        const q = await this.chain.quote(p.account, p.drops, p.memo);
        if (!q.enough || q.transferableAfter < this.opts.floor) return void this.setPause("floor", `sending ${formatFang(p.drops)} would leave the pool under its floor of ${formatFang(this.opts.floor)}`);
        if (q.opensAccount) this.log.info("send_opens_account", { account: p.account, creation_fee: formatFang(q.creationFee) });
      }
      // Sign once, and store the signed bytes before they leave this machine.
      const signed = await this.chain.sign(p.account, p.drops, p.memo);
      this.store.signed(p.id, { tx: signed.id, txJson: signed.json, nonce: signed.nonce, validUntil: signed.validUntil, day: day(this.now()) });
      this.log.info("send_signed", { account: p.account, slot: p.slot, fang: formatFang(p.drops), tx: signed.id });
      if (!(await this.settle(this.store.payout(p.id)!))) return void this.setPause("unsettled", `send ${p.id} (tx ${signed.id}) isn't settled yet`);
      if (this.failures >= 3) {
        this.failures = 0;
        return void this.setPause("failures", "three sends in a row could never run: see the log for why", this.now() + this.opts.failurePauseMs);
      }
    }
    this.clearPause();
  }

  /**
   * Gets one signed send to a known end with its stored bytes: paid, or void (back to planned).
   * Returns false when neither is known yet; the bytes stay stored and the next round tries again.
   */
  async settle(p: Payout): Promise<boolean> {
    if (p.status !== "signed" || !p.txJson || !p.tx || p.nonce === null || p.validUntil === null) return true;
    const end = (s: TxState): boolean | null => {
      if (s.status === "finalized") {
        this.store.paid(p, s.height, this.now(), fangText(p.drops));
        this.failures = 0;
        this.log.info("send_paid", { account: p.account, slot: p.slot, fang: formatFang(p.drops), tx: p.tx, height: s.height });
        return true;
      }
      if (s.status === "failed" && !s.dropped) return this.void(p, `failed in a block: ${s.error}`);
      return null;
    };
    const known = end(await this.chain.find(p.tx));
    if (known !== null) return known;
    if (p.unclear) return false; // only a person settles it (`resolve`)

    let why = "not final yet";
    try {
      await this.chain.post(p.txJson); // the same bytes: a node answers with the same id, and they run at most once
    } catch (e) {
      why = e instanceof RefusedError ? `refused: ${e.message}` : `unclear: ${(e as Error).message}`;
    }
    for (const deadline = Date.now() + this.opts.waitMs; ; ) {
      const after = end(await this.chain.find(p.tx));
      if (after !== null) return after;
      if (Date.now() >= deadline) break;
      await sleep(Math.min(500, this.opts.waitMs));
    }
    // Not known to the node as final: only the pool's nonce can say whether it can still run.
    const { nonce, height } = await this.chain.head();
    if (nonce > p.nonce) {
      const again = end(await this.chain.find(p.tx));
      if (again !== null) return again;
      this.store.note(p.id, `nonce ${p.nonce} is used but the node can't show tx ${p.tx} (${why}): it may have paid. Look it up on a node that keeps every block, then run resolve`, true);
      this.log.error("send_unclear", { id: p.id, account: p.account, tx: p.tx, nonce: p.nonce });
      return false;
    }
    if (height > p.validUntil) return this.void(p, `never ran: nonce ${p.nonce} unused past block ${p.validUntil} (${why})`);
    this.store.note(p.id, why);
    return false;
  }

  /** The stored transaction can never run: the send goes back to planned. */
  private void(p: Payout, note: string): boolean {
    this.store.voided(p.id, note);
    this.failures++;
    this.log.warn("send_void", { id: p.id, account: p.account, slot: p.slot, tx: p.tx, note });
    return true;
  }

  /**
   * A person's answer for an unclear send, after looking its transaction up on a node that keeps
   * every block: `paid` (it ran, at `height`) or `void` (another transaction took its nonce).
   */
  resolve(id: number, as: "paid" | "void", height?: number): void {
    const p = this.store.payout(id);
    if (!p || p.status !== "signed" || !p.unclear) throw new Error(`send ${id} isn't waiting for an answer`);
    if (as === "paid") {
      if (!Number.isSafeInteger(height) || (height as number) < 1) throw new Error("paid needs the block the transaction ran in");
      this.store.paid(p, height as number, this.now(), fangText(p.drops));
    } else this.store.voided(p.id, "void by the operator: another transaction took its nonce");
    this.log.warn("send_resolved", { id, as, height: height ?? null });
  }
}
