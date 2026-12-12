/**
 * The service as one object: the watcher, the links, the sends and what the HTTP API reads.
 * `tick` is one round of the loop. Crediting comes first and never waits for sends; sends run
 * only in a round where Base was read and rechecked, so nothing is signed on a donation that
 * wasn't looked at again.
 */
import { isAddress } from "@blockula/sdk";
import type { XChain } from "./chain.js";
import type { DonationsConfig } from "./config.js";
import type { Store } from "./db.js";
import { ledgerCsv, type LedgerEntry } from "./ledger.js";
import type { Links } from "./links.js";
import { errorText, host, type Logger } from "./log.js";
import type { Payouts } from "./payouts.js";
import { LinkError } from "./siwe.js";
import { fangText, formatUsdc, owed, tierFor } from "./tiers.js";
import type { Watcher } from "./watcher.js";

export interface ServiceParts {
  cfg: DonationsConfig;
  chain: { chainId: string; genesisHash: string; prefix: string };
  store: Store;
  watcher: Watcher;
  links: Links;
  payouts: Payouts;
  x: XChain;
  log: Logger;
  /** What the pool says of the service's key, for `/status` (read at startup and each round). */
  key?: () => Promise<Record<string, unknown>>;
}

export class Service {
  private keyState: Record<string, unknown> = {};

  constructor(readonly parts: ServiceParts) {}

  /** Writes a `config` entry to the ledger when the public rules differ from the last one written. */
  recordConfig(rules: Record<string, unknown>, now: number): void {
    const { store } = this.parts;
    const text = JSON.stringify(rules);
    if (store.get("config") === text) return;
    store.txn(() => {
      store.append("config", rules as never, now);
      store.set("config", text);
    });
  }

  /** One round: read Base and credit, then settle and send. Neither part's failure stops the other. */
  async tick(): Promise<void> {
    const { watcher, payouts, log } = this.parts;
    let read = false;
    try {
      await watcher.poll();
      read = true;
    } catch (e) {
      log.warn("base_poll_failed", { error: errorText(e) });
    }
    try {
      if (this.parts.key) this.keyState = await this.parts.key();
      await payouts.tick(read);
    } catch (e) {
      log.warn("sends_failed", { error: errorText(e) });
    }
  }

  /**
   * The X starter for `account`: its newest X record is read from the chain and its post is
   * checked (the SDK's `verifyXLink`). A verified link reserves the starter; the send follows in
   * the loop. It is for linking: nothing about the post but its proof code matters.
   */
  async xStarter(account: unknown): Promise<{ status: "planned" | "account_has_one"; handle?: string }> {
    const { payouts, x, chain, store } = this.parts;
    if (typeof account !== "string" || !isAddress(account, chain.prefix)) throw new LinkError(400, "bad_account", `account must be a Blockula address (${chain.prefix}1…), never a name`);
    if (store.starterTaken(account, "") === "account") return { status: "account_has_one" };
    let link;
    try {
      link = await x.xLink(account);
    } catch {
      throw new LinkError(503, "node_unavailable", "the account's X record couldn't be read: try again");
    }
    if (!link) throw new LinkError(400, "no_x_link", "that account has no X link record (docs/X-LINKING.md)");
    if (store.starterTaken(account, link.handle.toLowerCase()) === "handle") throw new LinkError(409, "handle_has_one", "that X account already had its starter");
    const check = await x.verify(link);
    if (!check.verified) throw new LinkError(400, "x_not_verified", "that account's X link doesn't verify: its post is gone, private, or doesn't hold the account's code");
    const out = payouts.starter(account, link.handle);
    if (out === "off") throw new LinkError(404, "starter_off", "the X starter is switched off");
    if (out === "handle_has_one") throw new LinkError(409, "handle_has_one", "that X account already had its starter");
    return { status: out, handle: link.handle };
  }

  /** `GET /status`. */
  status(): Record<string, unknown> {
    const { cfg, chain, store, watcher, payouts } = this.parts;
    const c = store.counts();
    return {
      service: "blockula-donations",
      blockula: { node: host(cfg.rpc), chain_id: chain.chainId, genesis_hash: chain.genesisHash, pool: cfg.pool },
      base: {
        chain_id: store.baseChainId,
        treasury: cfg.treasury,
        usdc: cfg.usdc,
        endpoints: cfg.baseRpcs.map(host),
        confirmations: cfg.confirmations,
        next_block: watcher.state.next ?? store.cursor()?.next ?? cfg.startBlock,
        head: watcher.state.head,
        last_ok_at: watcher.state.lastOkAt === null ? null : new Date(watcher.state.lastOkAt).toISOString(),
        error: watcher.state.lastError,
      },
      sends: {
        enabled: cfg.payouts,
        paused: payouts.pause(),
        daily_cap_fang: fangText(cfg.dailyCap),
        sent_today_fang: fangText(payouts.sentToday()),
        floor_fang: fangText(cfg.floor),
        planned: c.planned,
        signed: c.signed,
        unclear: c.unclear,
        key: this.keyState,
      },
      rules: {
        min_usdc: formatUsdc(cfg.minMicroUsdc),
        tiers: cfg.tiers.map((t) => ({ id: t.id, min_usdc: formatUsdc(t.minUsdc), fang: fangText(t.fang) })),
        x_starter_fang: fangText(cfg.xStarter),
        max_wallets: cfg.maxWallets,
      },
      totals: { donations: c.donations, usdc: formatUsdc(c.microUsdc), usdc_waiting_for_a_link: formatUsdc(c.pendingMicroUsdc), links: c.links, sends: c.payouts, fang_sent: fangText(c.drops) },
      ledger: store.ledgerHead(),
    };
  }

  /** `GET /account/{address}`: what an account gave, was sent and is owed. */
  account(account: string): Record<string, unknown> {
    const { cfg, chain, store } = this.parts;
    if (!isAddress(account, chain.prefix)) throw new LinkError(400, "bad_account", `account must be a Blockula address (${chain.prefix}1…), never a name`);
    const total = store.total(account);
    const tier = tierFor(cfg.tiers, total);
    return {
      account,
      usdc: formatUsdc(total),
      tier: tier?.id ?? null,
      fang_owed: fangText(owed(cfg.tiers, total)),
      wallets: store.activeLinks(account).map((l) => ({ base_address: l.baseAddress, tx: l.tx, linked_at: new Date(l.linkedAt).toISOString() })),
      sends: store.payoutsOf(account).map((p) => ({ kind: p.kind, tier: p.kind === "tier" ? p.slot : null, fang: fangText(p.drops), status: p.status === "paid" ? "sent" : "pending", tx: p.status === "paid" ? p.tx : null, height: p.height })),
    };
  }

  /** `GET /wallet/{0x address}`: which account a Base wallet is linked to, and what it gave that waits for a link. */
  wallet(address: string): Record<string, unknown> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new LinkError(400, "bad_address", "that isn't a Base address (0x…)");
    const lower = address.toLowerCase();
    return { base_address: lower, account: this.parts.store.activeLink(lower)?.account ?? null, usdc_waiting_for_a_link: formatUsdc(this.parts.store.pending(lower)) };
  }

  /** `GET /ledger.json`: entries after `after`, with `data` as an object. */
  ledgerJson(after = 0): { head: { seq: number; hash: string }; entries: (Omit<LedgerEntry, "data"> & { data: unknown })[] } {
    const { store } = this.parts;
    return store.txn(() => ({ head: store.ledgerHead(), entries: store.ledger(after).map((e) => ({ ...e, data: JSON.parse(e.data) as unknown })) }));
  }

  /** `GET /ledger.csv`. */
  ledgerCsv(): string {
    return ledgerCsv(this.parts.store.ledger());
  }
}
