/**
 * The Blockula side, over the SDK: reading records for links, and signing sends from the pool
 * account with a session key. The key in hand must be a session key of the pool: an owner key is
 * refused (`keyRole`, checked at startup and before sends), so the most this service can ever
 * sign is transfers inside the limit the pool's owner set on the chain.
 */
import { ApiError, Client, Wallet, txDropped, txId, verifyXLink, type Tx, type XCheck, type XFetchOptions, type XLink } from "@blockula/sdk";
import type { LinkChain, RecordTx } from "./links.js";
import { RefusedError, type PayoutChain, type SignedSend, type TxState } from "./payouts.js";

const notFound = (e: unknown) => e instanceof ApiError && e.status === 404;

/** The owner keys' ids in an account as `/api/account` shows it. */
function ownerKeysOf(account: { keys?: unknown } | null): string[] {
  const keys = Array.isArray(account?.keys) ? (account.keys as { key_id?: unknown; role?: { type?: unknown } }[]) : [];
  return keys.filter((k) => k?.role?.type === "owner" && typeof k.key_id === "string").map((k) => k.key_id as string);
}

/** Reads link records from a node. */
export function sdkLinkChain(client: Client): LinkChain {
  return {
    async chain() {
      const status = await client.status();
      if (typeof status.chain_id !== "string" || typeof status.genesis_hash !== "string") throw new Error(`${client.rpc} reports no chain id and genesis hash`);
      return { chainId: status.chain_id, genesisHash: status.genesis_hash, prefix: await client.addressPrefix() };
    },
    async tx(id) {
      try {
        return (await client.tx(id)) as RecordTx;
      } catch (e) {
        if (notFound(e)) return null;
        throw e;
      }
    },
    async ownerKeys(account) {
      try {
        return ownerKeysOf(await client.account(account));
      } catch (e) {
        if (notFound(e)) return [];
        throw e;
      }
    },
  };
}

/** Reads and checks an account's X link (docs/X-LINKING.md). */
export interface XChain {
  /** The account's X link as its newest record states it, or `null`. */
  xLink(account: string): Promise<XLink | null>;
  /** Whether the link's post is there and holds the account's code. */
  verify(link: XLink): Promise<XCheck>;
}

export function sdkXChain(client: Client, opts: XFetchOptions = {}): XChain {
  return { xLink: (account) => client.xLink(account), verify: (link) => verifyXLink(link, opts) };
}

/** What the pool account says of a key: its role there, and a session key's terms. */
export interface KeyRole {
  role: "owner" | "session" | null;
  /** A session key's limit per period, in drops, its period and its last block. */
  limit?: string;
  periodBlocks?: number;
  expiresAt?: number;
  spent?: string;
}

/** The role of key `keyId` on `pool`, as the node reports it. */
export async function keyRole(client: Client, pool: string, keyId: string): Promise<KeyRole> {
  const account = await client.account(pool);
  const keys = Array.isArray(account?.keys) ? (account.keys as { key_id?: unknown; role?: { type?: unknown; limit?: unknown; period_blocks?: unknown; expires_at?: unknown }; spent_this_period?: unknown }[]) : [];
  const k = keys.find((k) => k?.key_id === keyId);
  if (!k) return { role: null };
  if (k.role?.type !== "session") return { role: k.role?.type === "owner" ? "owner" : null };
  return { role: "session", limit: String(k.role.limit ?? ""), periodBlocks: Number(k.role.period_blocks), expiresAt: Number(k.role.expires_at), spent: String(k.spent_this_period ?? "0") };
}

/**
 * Throws unless `wallet`'s key may sign for `pool` as this service must: a session key of the
 * pool. The pool's own first key (the wallet whose address is the pool) and any other owner key
 * are refused: this service never holds one.
 */
export async function requireSessionKey(client: Client, wallet: Wallet, pool: string): Promise<KeyRole> {
  if (wallet.address === pool) throw new Error("the key file holds the pool account's own key: this service signs only with a session key. Keep that key offline and give the service a session key");
  const role = await keyRole(client, pool, wallet.keyId);
  if (role.role === "owner") throw new Error("the key file holds an owner key of the pool account: this service signs only with a session key. Remove it from this machine and give the service a session key");
  if (role.role !== "session") throw new Error(`the service's key (${wallet.keyId}) isn't on the pool account ${pool} yet: its owner adds it as a session key with the grant code (\`blockula-donations key\` prints it)`);
  return role;
}

export interface SdkPayoutOptions {
  /** Blocks a send stays valid: short, so one that didn't go through is known dead soon. */
  validForBlocks: number;
  /** Room for the base fee to rise while a send waits. */
  feeHeadroom: number;
}

/** Signs and sends from the pool with `wallet`'s session key. */
export function sdkPayoutChain(client: Client, wallet: Wallet, pool: string, opts: SdkPayoutOptions): PayoutChain {
  wallet.account = pool;
  const txOpts = { validForBlocks: opts.validForBlocks, feeHeadroom: opts.feeHeadroom };
  return {
    pool,
    async notReady() {
      try {
        const res = await fetch(`${client.rpc}/api/health`, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return { reason: "node" as const, detail: "the Blockula node isn't ready (its /api/health says so)" };
      } catch {
        return { reason: "node" as const, detail: "the Blockula node doesn't answer" };
      }
      try {
        await requireSessionKey(client, wallet, pool);
      } catch (e) {
        if (e instanceof ApiError) throw e;
        return { reason: "key" as const, detail: (e as Error).message };
      }
      return null;
    },
    async quote(to, drops, memo) {
      const q = await wallet.quote(to, drops, { memo, ...txOpts });
      return { enough: q.enough, transferableAfter: q.transferableAfter, opensAccount: q.opensAccount, creationFee: q.creationFee };
    },
    async sign(to, drops, memo): Promise<SignedSend> {
      // The key's role is read again before every signature: a key that became an owner key signs nothing.
      await requireSessionKey(client, wallet, pool);
      const tx = await wallet.build({ type: "transfer", to, amount: drops.toString() }, memo, txOpts);
      return { id: txId(tx), json: JSON.stringify(tx), nonce: tx.nonce, validUntil: tx.valid_until };
    },
    async post(json) {
      try {
        await client.post(JSON.parse(json) as Tx);
      } catch (e) {
        // A 4xx answer means this node didn't admit it. Anything else (a timeout, a 5xx) is unclear.
        if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) throw new RefusedError(e.message);
        throw e;
      }
    },
    async find(id): Promise<TxState> {
      let t: { status?: unknown; height?: unknown; error?: unknown; dropped?: unknown };
      try {
        t = await client.tx(id);
      } catch (e) {
        if (notFound(e)) return { status: "unknown" };
        throw e;
      }
      if (t?.status === "finalized" && typeof t.height === "number" && !t.error) return { status: "finalized", height: t.height };
      if (t?.status === "failed") return { status: "failed", dropped: txDropped(t), error: String(t.error ?? "").slice(0, 200) };
      return { status: "pending" };
    },
    async head() {
      const [account, status] = await Promise.all([client.account(pool), client.status()]);
      if (!Number.isSafeInteger(account?.nonce) || !Number.isSafeInteger(status?.height)) throw new Error("the node didn't report the pool's nonce and its height");
      return { nonce: account.nonce as number, height: status.height as number };
    },
  };
}
