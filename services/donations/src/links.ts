/**
 * Linking a Base wallet to a Blockula account. Each side signs a statement naming the other:
 *
 * 1. **The Base wallet** signs the link message (siwe.ts), which names the account, this chain
 *    and a nonce the service issued for that account.
 * 2. **The account** sends itself 0 with the memo `base-link:v1:<0x address>:<digest>`, signed by
 *    one of its owner keys, where the digest is of that very message. This is the X-link pattern
 *    (docs/X-LINKING.md): the chain's own signature binds the account to the wallet.
 *
 * `link` accepts the pair only when both hold, so nobody links a wallet they can't sign with, and
 * nobody points a wallet at an account that didn't ask for it. `base-unlink:v1:<0x address>`,
 * the same kind of record, ends a link: donations that arrive later stop counting for the
 * account. Donations already counted stay counted.
 *
 * One Base address is linked to one account at a time, and an account holds at most
 * `maxWallets` wallets. A wallet's newer link to another account replaces the older one.
 *
 * Everything in a record or a message is a stranger's text: only the exact shapes above are
 * accepted, and nothing in them is ever followed as an instruction.
 */
import { randomBytes } from "node:crypto";
import { isAddress } from "@blockula/sdk";
import type { Link, Store } from "./db.js";
import { BASE_CHAIN_ID, LinkError, linkMemo, linkResources, linkStatement, parseBaseMemo, readLinkMessage, type LinkChainId, type SignatureVerifier } from "./siwe.js";

/** A transaction as the node's `/api/tx/{id}` shows it: the parts a record is read from. */
export interface RecordTx {
  id?: unknown;
  kind?: unknown;
  status?: unknown;
  error?: unknown;
  height?: unknown;
  from?: { address?: unknown } | null;
  to?: { address?: unknown } | null;
  signer_key?: unknown;
  memo?: unknown;
}

/** What linking needs of the Blockula chain. */
export interface LinkChain {
  /** The chain the node is on, and its address prefix. */
  chain(): Promise<LinkChainId & { prefix: string }>;
  /** A transaction by id, or `null` when the node has none. */
  tx(id: string): Promise<RecordTx | null>;
  /** The ids of the account's owner keys now. */
  ownerKeys(account: string): Promise<string[]>;
}

/**
 * The memo of `account`'s own record in `t`, or `null`: a transfer that ran (finalized, no
 * error), from the account to itself, signed by one of its owner keys now. The rules are
 * `xRecordOf`'s (sdk-ts/src/xlink.ts): a payment from someone else with the memo is no record,
 * and a session key doesn't speak for the account.
 */
export function selfRecord(t: RecordTx | null, account: string, ownerKeys: Iterable<string>): { memo: string; height: number } | null {
  if (!t || t.kind !== "transfer" || t.status !== "finalized" || t.error) return null;
  if (t.from?.address !== account || t.to?.address !== account) return null;
  if (typeof t.signer_key !== "string" || !new Set(ownerKeys).has(t.signer_key)) return null;
  if (typeof t.memo !== "string" || typeof t.height !== "number") return null;
  return { memo: t.memo, height: t.height };
}

export interface LinksOptions {
  /** The SIWE domains this service signs people in for. */
  domains: readonly string[];
  maxWallets: number;
  nonceTtlMs: number;
  /** Nonces that may wait unused at once, over all accounts. */
  maxOpenNonces?: number;
}

const TX_ID = /^[0-9a-f]{64}$/;

export class Links {
  constructor(
    private readonly store: Store,
    private readonly chain: LinkChain,
    private readonly verifier: SignatureVerifier,
    private readonly opts: LinksOptions,
    private readonly now: () => number = Date.now,
  ) {}

  private async account(account: unknown, prefix: string): Promise<string> {
    if (typeof account !== "string" || !isAddress(account, prefix)) throw new LinkError(400, "bad_account", `account must be a Blockula address (${prefix}1…), never a name`);
    return account;
  }

  /**
   * A nonce for one link attempt by `account`: single use, good for `nonceTtlMs`. With it come
   * the fixed parts of the message to sign, so a wallet can build the message without guessing.
   */
  async nonce(account: unknown): Promise<{ nonce: string; expires_at: string; account: string; chain_id: number; statement: string; resources: string[]; domains: readonly string[] }> {
    const chain = await this.chain.chain();
    const to = await this.account(account, chain.prefix);
    const now = this.now();
    if (this.store.openNonces(now) >= (this.opts.maxOpenNonces ?? 10_000)) throw new LinkError(429, "busy", "too many link attempts are waiting: try again in a few minutes");
    const nonce = randomBytes(16).toString("hex");
    const expires = now + this.opts.nonceTtlMs;
    this.store.newNonce(nonce, to, expires, now);
    return { nonce, expires_at: new Date(expires).toISOString(), account: to, chain_id: BASE_CHAIN_ID, statement: linkStatement(to), resources: linkResources(chain, to), domains: this.opts.domains };
  }

  /**
   * Links a Base wallet to an account, given the message the wallet signed, its signature and
   * the id of the account's record. Throws `LinkError` unless every check passes; a failed
   * attempt leaves the nonce usable until it expires.
   */
  async link(body: { message?: unknown; signature?: unknown; tx?: unknown }): Promise<Link> {
    const chain = await this.chain.chain();
    const m = readLinkMessage(body.message, { domains: this.opts.domains, chain, prefix: chain.prefix, now: this.now() });
    const message = body.message as string;
    if (typeof body.signature !== "string") throw new LinkError(400, "bad_signature", "signature must be hex");
    if (typeof body.tx !== "string" || !TX_ID.test(body.tx)) throw new LinkError(400, "bad_tx", "tx must be the id of the account's link record (64 hex characters)");
    const account = await this.account(m.account, chain.prefix);

    const nonce = this.store.nonce(m.nonce);
    if (!nonce || nonce.account !== account) throw new LinkError(400, "bad_nonce", "that nonce wasn't issued for this account: ask for a new one");
    if (nonce.used) throw new LinkError(409, "nonce_used", "that nonce was already used: ask for a new one");
    if (nonce.expiresAt <= this.now()) throw new LinkError(400, "nonce_expired", "that nonce has expired: ask for a new one");
    if (this.store.linkByTx(body.tx)) throw new LinkError(409, "tx_used", "that record already made a link");

    // The Base half: the wallet's signature over this very message.
    let kind;
    try {
      kind = await this.verifier.verify(m.address, message, body.signature);
    } catch {
      throw new LinkError(503, "base_unavailable", "Base couldn't be asked about that signature: try again");
    }
    if (!kind) throw new LinkError(400, "bad_signature", `that signature isn't ${m.address}'s over the message`);

    // The account's half: its own record, naming this wallet and this message.
    const record = selfRecord(await this.chain.tx(body.tx), account, await this.chain.ownerKeys(account));
    if (!record) throw new LinkError(400, "bad_record", "tx isn't a link record of that account: a finalized transfer of 0 from the account to itself, signed by one of its owner keys");
    if (record.memo !== linkMemo(m.address, message)) throw new LinkError(400, "bad_record", "the record's memo isn't for this wallet and this message");

    const current = this.store.activeLink(m.address);
    if (current?.account === account) throw new LinkError(409, "already_linked", "that wallet is already linked to this account");
    if (this.store.activeLinks(account).length >= this.opts.maxWallets) throw new LinkError(409, "too_many_wallets", `an account links at most ${this.opts.maxWallets} wallets: unlink one first`);
    try {
      return this.store.addLink({ baseAddress: m.address, account, tx: body.tx, txHeight: record.height, message, signature: body.signature, signatureKind: kind, nonce: m.nonce }, this.now());
    } catch (e) {
      throw new LinkError(409, "nonce_used", (e as Error).message);
    }
  }

  /**
   * Ends a link, given the id of the account's unlink record (`base-unlink:v1:<0x address>`).
   * The record is public and says everything, so anyone may hand it in. It must be newer than
   * the link it ends.
   */
  async unlink(body: { tx?: unknown }): Promise<Link> {
    if (typeof body.tx !== "string" || !TX_ID.test(body.tx)) throw new LinkError(400, "bad_tx", "tx must be the id of the account's unlink record (64 hex characters)");
    const t = await this.chain.tx(body.tx);
    const account = typeof t?.from?.address === "string" ? t.from.address : "";
    const record = account ? selfRecord(t, account, await this.chain.ownerKeys(account)) : null;
    const memo = parseBaseMemo(record?.memo);
    if (!record || memo?.type !== "unlink") throw new LinkError(400, "bad_record", "tx isn't an unlink record: a finalized transfer of 0 from the account to itself, signed by one of its owner keys, with the memo base-unlink:v1:<0x address>");
    const current = this.store.activeLink(memo.address);
    if (!current || current.account !== account) throw new LinkError(404, "not_linked", "that wallet isn't linked to that account");
    if (record.height <= current.txHeight) throw new LinkError(409, "stale_record", "that unlink record is older than the link: make a new one");
    this.store.endLink(current, "unlinked", body.tx, this.now());
    return { ...current, status: "unlinked" };
  }
}
