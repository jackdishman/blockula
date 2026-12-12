/**
 * The Base watcher: reads USDC transfers to the treasury with `eth_getLogs`, from a cursor kept
 * in the database, and turns them into credited donations.
 *
 * - **Two endpoints, cross-checked.** Every poll asks both. The head is the lower of their two;
 *   a window is taken only when both give the same hash for its last block and the same logs for
 *   its blocks. When they disagree nothing is recorded and the cursor stays where it is.
 * - **Confirmations.** Only blocks at least `confirmations` under the head are read.
 * - **Block-hash recheck.** A donation read from a window is `seen`. It is credited by a second
 *   look: both endpoints must still give its block the hash it was read under. If not, it is
 *   discarded and the cursor goes back to read that block again.
 * - **Reorganizations after crediting.** Credited donations are rechecked the same way on every
 *   poll until they are `reorgWatchBlocks` deep. One whose block is gone is dropped when no send
 *   depended on it, and flagged in the ledger when one did (`decide`).
 * - **The minimum.** A transfer under `minMicroUsdc` is not recorded at all.
 */
import { blockHash, blockNumber, chainId, transfers, type BaseRpc, type TransferFilter } from "./base.js";
import type { Donation, DonationLog, Store } from "./db.js";
import type { Logger } from "./log.js";

export interface WatcherOptions extends TransferFilter {
  /** The chain both endpoints must be on: 8453. */
  chainId: number;
  /** The first block to read when the database has no cursor yet. */
  startBlock: number;
  confirmations: number;
  /** The most blocks in one `eth_getLogs`. */
  window: number;
  /** How deep a credited donation is before it stops being rechecked. */
  reorgWatchBlocks: number;
  minMicroUsdc: bigint;
}

/** The two endpoints gave different answers: nothing was recorded. */
export class DisagreeError extends Error {
  constructor(what: string) {
    super(`the two Base endpoints disagree on ${what}: nothing was recorded, and the cursor stays where it is`);
    this.name = "DisagreeError";
  }
}

export interface WatcherState {
  /** The lower of the two endpoints' heads at the last poll. */
  head: number | null;
  /** The next block to read. */
  next: number | null;
  lastOkAt: number | null;
  lastError: string | null;
}

const key = (l: DonationLog) => `${l.txHash}:${l.logIndex}:${l.blockNumber}:${l.blockHash}:${l.from}:${l.microUsdc}`;

export class Watcher {
  readonly state: WatcherState = { head: null, next: null, lastOkAt: null, lastError: null };
  private checkedChain = false;

  constructor(
    private readonly rpcs: readonly [BaseRpc, BaseRpc],
    private readonly store: Store,
    private readonly opts: WatcherOptions,
    /** For a credited donation whose block is gone: did a send depend on it? */
    private readonly decide: (d: Donation) => "dropped" | "flagged",
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  /** Both endpoints' answer, which must be the same. */
  private async both<T>(what: string, ask: (rpc: BaseRpc) => Promise<T>, same: (a: T, b: T) => boolean = (a, b) => a === b): Promise<T> {
    const [a, b] = await Promise.all([ask(this.rpcs[0]), ask(this.rpcs[1])]);
    if (!same(a, b)) throw new DisagreeError(what);
    return a;
  }

  /**
   * One poll: read what is new, credit what was seen, recheck what was credited. Throws when an
   * endpoint fails or the two disagree; whatever was recorded before that stays, and the next
   * poll goes on from the cursor.
   */
  async poll(): Promise<void> {
    try {
      await this.scan();
      await this.credit();
      await this.recheck();
      this.state.lastOkAt = this.now();
      this.state.lastError = null;
    } catch (e) {
      this.state.lastError = (e as Error).message;
      throw e;
    } finally {
      this.state.next = this.store.cursor()?.next ?? this.opts.startBlock;
    }
  }

  private async scan(): Promise<void> {
    const o = this.opts;
    if (!this.checkedChain) {
      for (const rpc of this.rpcs) {
        const id = await chainId(rpc);
        if (id !== o.chainId) throw new Error(`${rpc.name} is on chain ${id}, not ${o.chainId}`);
      }
      this.checkedChain = true;
    }
    const heads = await Promise.all(this.rpcs.map(blockNumber));
    const head = Math.min(...heads);
    this.state.head = head;
    const safe = head - o.confirmations;
    let cursor = this.store.cursor() ?? { next: o.startBlock, hash: null };
    // The block before the cursor must still be the one that was read: if not, read again from further back.
    if (cursor.hash !== null && cursor.next > o.startBlock) {
      const now = await this.both(`block ${cursor.next - 1}`, (rpc) => blockHash(rpc, cursor.next - 1));
      if (now !== cursor.hash) {
        const back = Math.max(o.startBlock, cursor.next - o.reorgWatchBlocks);
        this.log.warn("base_reorg", { block: cursor.next - 1, rescan_from: back });
        this.store.rewind(back);
        cursor = { next: back, hash: null };
      }
    }
    while (cursor.next <= safe) {
      const from = cursor.next;
      const to = Math.min(safe, from + o.window - 1);
      const hash = await this.both(`block ${to}`, (rpc) => blockHash(rpc, to));
      if (hash === null) throw new Error(`neither Base endpoint has block ${to} yet`);
      const logs = await this.both(`the transfers in blocks ${from} to ${to}`, (rpc) => transfers(rpc, o, from, to), (a, b) => a.length === b.length && a.every((l, i) => key(l) === key(b[i])));
      const donations = logs.filter((l) => l.microUsdc >= o.minMicroUsdc && l.from !== o.to);
      const added = this.store.ingest(donations, to + 1, hash, this.now());
      if (added) this.log.info("donations_seen", { from, to, count: added });
      cursor = { next: to + 1, hash };
    }
  }

  /** The hash both endpoints give block `n` now, asked once per block a poll. */
  private hashes = new Map<number, Promise<string>>();
  private hashNow(n: number): Promise<string> {
    let h = this.hashes.get(n);
    if (!h) {
      h = this.both(`block ${n}`, (rpc) => blockHash(rpc, n)).then((hash) => {
        // A block this deep that neither endpoint has is an endpoint's fault, never a reorganization.
        if (hash === null) throw new Error(`neither Base endpoint has block ${n}`);
        return hash;
      });
      this.hashes.set(n, h);
    }
    return h;
  }

  private async credit(): Promise<void> {
    this.hashes = new Map();
    for (const d of this.store.donations("seen")) {
      if ((await this.hashNow(d.blockNumber)) === d.blockHash) {
        this.store.credit(d, this.now());
        this.log.info("donation_credited", { base_tx: d.txHash, log_index: d.logIndex, micro_usdc: d.microUsdc });
      } else {
        this.store.txn(() => {
          this.store.discard(d);
          this.store.rewind(d.blockNumber);
        });
        this.log.warn("donation_discarded", { base_tx: d.txHash, log_index: d.logIndex, block: d.blockNumber });
      }
    }
  }

  private async recheck(): Promise<void> {
    const head = this.state.head ?? 0;
    const final: number[] = [];
    for (const d of this.store.watched()) {
      if ((await this.hashNow(d.blockNumber)) === d.blockHash) {
        if (head - d.blockNumber >= this.opts.reorgWatchBlocks) final.push(d.id);
        continue;
      }
      const outcome = this.decide(d);
      this.store.txn(() => {
        this.store.reorged(d, outcome, this.now());
        this.store.rewind(d.blockNumber);
      });
      this.log.warn(outcome === "flagged" ? "donation_reorged_after_send" : "donation_dropped", { base_tx: d.txHash, log_index: d.logIndex, block: d.blockNumber, account: d.account });
    }
    this.store.markFinal(final);
  }
}
