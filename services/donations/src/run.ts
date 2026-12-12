/**
 * Puts the service together from its configuration: the pinned Blockula client, the session
 * key, the two Base endpoints, the database and the API. `cli.ts` runs what this builds; the
 * local-chain test (test/dev.ts) builds the same thing against a throwaway chain and a stand-in
 * for Base.
 */
import { Client, Wallet, formatFang, type XFetchOptions } from "@blockula/sdk";
import { createPublicClient, fallback, http } from "viem";
import { base } from "viem/chains";
import { httpRpc } from "./base.js";
import { keyRole, requireSessionKey, sdkLinkChain, sdkPayoutChain, sdkXChain } from "./chain.js";
import { publicConfig, type DonationsConfig } from "./config.js";
import { Store } from "./db.js";
import { readSeed } from "./keys.js";
import { Links } from "./links.js";
import type { Logger } from "./log.js";
import { Payouts } from "./payouts.js";
import { Service } from "./service.js";
import { BASE_CHAIN_ID, viemVerifier } from "./siwe.js";
import { Watcher } from "./watcher.js";

export interface Built {
  service: Service;
  store: Store;
  /** The service's key id and its own address (not the pool's): public. */
  keyId: string;
}

/**
 * The chain the node at `cfg.rpc` is on, and a client pinned to it. With `chainId` and
 * `genesisHash` set the node must report those. Without them (a node on this machine) the chain
 * it reports now is pinned for as long as the service runs.
 */
export async function pinned(cfg: DonationsConfig): Promise<{ client: Client; chain: { chainId: string; genesisHash: string; prefix: string } }> {
  const status = await new Client(cfg.rpc, { chainId: cfg.chainId, genesisHash: cfg.genesisHash }).status();
  const genesisHash = String(status.genesis_hash ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(genesisHash) || typeof status.chain_id !== "string") throw new Error(`${cfg.rpc} reports no chain id and genesis hash`);
  const client = new Client(cfg.rpc, { chainId: status.chain_id, genesisHash });
  return { client, chain: { chainId: status.chain_id, genesisHash, prefix: await client.addressPrefix() } };
}

/**
 * Builds the service. Before anything else the key file is read (it must be mode 0600) and the
 * key's role on the pool is read from the chain: an owner key stops the service here. A key that
 * isn't on the pool yet doesn't: donations are credited meanwhile, and sends wait for it.
 */
export async function build(cfg: DonationsConfig, log: Logger, opts: { x?: XFetchOptions; waitMs?: number } = {}): Promise<Built> {
  const seed = readSeed(cfg.keyFile);
  const { client, chain } = await pinned(cfg);
  const wallet = Wallet.fromSeed(seed, client);
  try {
    await requireSessionKey(client, wallet, cfg.pool);
  } catch (e) {
    if (!/isn't on the pool account/.test((e as Error).message)) throw e;
    log.warn("key_not_authorized", { key_id: wallet.keyId, pool: cfg.pool });
  }
  const store = new Store(cfg.db, BASE_CHAIN_ID, { exclusive: true });
  try {
    const rpcs = [httpRpc(cfg.baseRpcs[0]), httpRpc(cfg.baseRpcs[1])] as const;
    const payouts = new Payouts(store, sdkPayoutChain(client, wallet, cfg.pool, { validForBlocks: cfg.txValidBlocks, feeHeadroom: cfg.feeHeadroom }), { tiers: cfg.tiers, starter: cfg.xStarter, dailyCap: cfg.dailyCap, floor: cfg.floor, enabled: cfg.payouts, anchor: cfg.anchor, waitMs: opts.waitMs ?? 20_000, failurePauseMs: 3_600_000 }, log);
    const watcher = new Watcher(rpcs, store, { chainId: BASE_CHAIN_ID, token: cfg.usdc, to: cfg.treasury, startBlock: cfg.startBlock, confirmations: cfg.confirmations, window: cfg.window, reorgWatchBlocks: cfg.reorgWatchBlocks, minMicroUsdc: cfg.minMicroUsdc }, payouts.reorgOutcome, log);
    // Smart wallets are asked on Base itself: either endpoint will do for one read-only call.
    const baseClient = createPublicClient({ chain: base, transport: fallback([http(cfg.baseRpcs[0]), http(cfg.baseRpcs[1])]) });
    const links = new Links(store, sdkLinkChain(client), viemVerifier(baseClient), { domains: cfg.siweDomains, maxWallets: cfg.maxWallets, nonceTtlMs: cfg.nonceTtlMs });
    const key = async () => {
      const r = await keyRole(client, cfg.pool, wallet.keyId);
      return { key_id: wallet.keyId, role: r.role, ...(r.role === "session" ? { limit: formatFang(r.limit ?? "0"), period_blocks: r.periodBlocks, expires_at_block: r.expiresAt, spent_this_period: formatFang(r.spent ?? "0") } : {}) };
    };
    const service = new Service({ cfg, chain, store, watcher, links, payouts, x: sdkXChain(client, opts.x), log, key });
    service.recordConfig(publicConfig(cfg, chain), Date.now());
    return { service, store, keyId: wallet.keyId };
  } catch (e) {
    store.close();
    throw e;
  }
}
