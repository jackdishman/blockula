// The whole service over the two stand-ins (test/fake.ts): a real watcher, real links, real
// sends and the real API object, with nothing outside this process.
import { createPublicClient, custom } from "viem";
import { loadConfig, publicConfig, type DonationsConfig } from "../src/config.js";
import { Links } from "../src/links.js";
import { quietLogger } from "../src/log.js";
import { Payouts } from "../src/payouts.js";
import { Service } from "../src/service.js";
import { viemVerifier } from "../src/siwe.js";
import { Watcher } from "../src/watcher.js";
import { BaseRpc, RpcError } from "../src/base.js";
import { CHAIN, FakeBase, FakeChain, clock, memoryStore } from "./fake.js";

export function world(over: Partial<DonationsConfig> = {}) {
  const now = clock();
  const store = memoryStore();
  const base = new FakeBase();
  const chain = new FakeChain();
  const cfg: DonationsConfig = { ...loadConfig(undefined, { DONATIONS_RPC: "http://127.0.0.1:9" }, { needBase: false }), pool: chain.pool, startBlock: 1000, baseRpcs: ["https://base-a.example/key-a", "https://base-b.example/key-b"], ...over };
  let baseDown = false;
  const rpc = (name: string): BaseRpc => ({
    name,
    request: async (method, params) => {
      if (baseDown) throw new RpcError(name, `${method} didn't answer`);
      return base.rpc(name).request(method, params);
    },
  });
  const payouts = new Payouts(store, chain, { tiers: cfg.tiers, starter: cfg.xStarter, dailyCap: cfg.dailyCap, floor: cfg.floor, enabled: cfg.payouts, anchor: cfg.anchor, waitMs: 0, failurePauseMs: 3_600_000 }, quietLogger, now);
  const watcher = new Watcher([rpc("base-a"), rpc("base-b")], store, { chainId: 8453, token: cfg.usdc, to: cfg.treasury, startBlock: cfg.startBlock, confirmations: cfg.confirmations, window: cfg.window, reorgWatchBlocks: cfg.reorgWatchBlocks, minMicroUsdc: cfg.minMicroUsdc }, payouts.reorgOutcome, quietLogger, now);
  const verifier = viemVerifier(createPublicClient({ transport: custom({ request: ({ method, params }) => rpc("base-a").request(method, params ?? []) }, { retryCount: 0 }) }));
  const links = new Links(store, chain, verifier, { domains: cfg.siweDomains, maxWallets: cfg.maxWallets, nonceTtlMs: cfg.nonceTtlMs }, now);
  const service = new Service({ cfg, chain: CHAIN, store, watcher, links, payouts, x: chain, log: quietLogger });
  service.recordConfig(publicConfig(cfg, CHAIN), now());
  return { now, store, base, chain, cfg, service, links, payouts, baseDown: (down: boolean) => void (baseDown = down) };
}
