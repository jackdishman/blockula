// Stand-ins for the two chains, in memory: `FakeBase` answers the JSON-RPC calls the watcher and
// viem make (blocks, logs, the ERC-6492 validator's eth_call), and can reorganize, lie or go
// down; `FakeChain` is the Blockula side (records, X links, the pool and its sends). Nothing in a
// test reaches a real Base endpoint, a real node or X.
import { createHash } from "node:crypto";
import { addressFromPublicKey, type XCheck, type XLink } from "@blockula/sdk";
import { decodeDeployData, erc6492SignatureValidatorAbi, erc6492SignatureValidatorByteCode, type Hex } from "viem";
import { TRANSFER_TOPIC, type BaseRpc } from "../src/base.js";
import type { XChain } from "../src/chain.js";
import { TREASURY, USDC } from "../src/config.js";
import { Store } from "../src/db.js";
import type { LinkChain, RecordTx } from "../src/links.js";
import { RefusedError, type PayoutChain, type SignedSend, type TxState } from "../src/payouts.js";
import { parseUsdc } from "../src/tiers.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const hex = (n: number) => `0x${n.toString(16)}`;
const topic = (address: string) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;

/** A Base address made from a word, for tests. */
export const baseAddress = (word: string) => `0x${sha(`address:${word}`).slice(0, 40)}`;
/** A Blockula address made from a word, for tests: well formed, with no key behind it. */
export const booAddress = (word: string) => addressFromPublicKey(Buffer.from(`account:${word}`));

export const GENESIS = "ab".repeat(32);
export const CHAIN = { chainId: "blockula-test", genesisHash: GENESIS, prefix: "boo" };

interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: number;
  transactionHash: string;
  logIndex: number;
}

export class FakeBase {
  head = 1000;
  chainId = 8453;
  logs: RawLog[] = [];
  /** How many times each block was reorganized: part of its hash. */
  private forks = new Map<number, number>();
  /** Calls made, by method. */
  calls: Record<string, number> = {};
  /** Smart wallets: address (lowercase) -> the signature its `isValidSignature` accepts. */
  wallets = new Map<string, string>();
  private txs = 0;

  hash(n: number): string {
    return `0x${sha(`block:${n}:${this.forks.get(n) ?? 0}`)}`;
  }

  mine(blocks = 1): void {
    this.head += blocks;
  }

  /** A USDC transfer to the treasury in a new block. `token` and `to` make a lookalike. */
  donate(from: string, usdc: string, opts: { token?: string; to?: string } = {}): RawLog {
    this.head++;
    const log: RawLog = { address: opts.token ?? USDC, topics: [TRANSFER_TOPIC, topic(from), topic(opts.to ?? TREASURY)], data: `0x${parseUsdc(usdc).toString(16).padStart(64, "0")}`, blockNumber: this.head, transactionHash: `0x${sha(`tx:${++this.txs}`)}`, logIndex: 3 };
    this.logs.push(log);
    return log;
  }

  /** Replaces block `n` and every block after it. Its logs go, unless `keep` (the same transactions land again). */
  reorg(n: number, opts: { keep?: boolean } = {}): void {
    for (let b = n; b <= this.head; b++) this.forks.set(b, (this.forks.get(b) ?? 0) + 1);
    if (!opts.keep) this.logs = this.logs.filter((l) => l.blockNumber < n);
  }

  /** One endpoint of this chain. `tamper` changes an answer before it is given. */
  rpc(name = "base-a", tamper?: (method: string, result: unknown, params: readonly unknown[]) => unknown): BaseRpc {
    return {
      name,
      request: async (method, params) => {
        this.calls[method] = (this.calls[method] ?? 0) + 1;
        const result = this.answer(method, params);
        return tamper ? tamper(method, result, params) : result;
      },
    };
  }

  private answer(method: string, params: readonly unknown[]): unknown {
    if (method === "eth_chainId") return hex(this.chainId);
    if (method === "eth_blockNumber") return hex(this.head);
    if (method === "eth_getBlockByNumber") {
      const n = Number(params[0]);
      return n > this.head ? null : { number: hex(n), hash: this.hash(n) };
    }
    if (method === "eth_getLogs") {
      const f = params[0] as { address: string; topics: (string | null)[]; fromBlock: string; toBlock: string };
      return this.logs
        .filter((l) => l.address.toLowerCase() === f.address.toLowerCase() && l.blockNumber >= Number(f.fromBlock) && l.blockNumber <= Number(f.toBlock) && f.topics.every((t, i) => t === null || t === l.topics[i]))
        .map((l) => ({ ...l, blockNumber: hex(l.blockNumber), logIndex: hex(l.logIndex), blockHash: this.hash(l.blockNumber), removed: false }));
    }
    if (method === "eth_call") {
      // The ERC-6492 validator, deployless (what viem sends): true when the wallet accepts the signature.
      const call = params[0] as { data: Hex };
      const { args } = decodeDeployData({ abi: erc6492SignatureValidatorAbi, bytecode: erc6492SignatureValidatorByteCode, data: call.data });
      const [wallet, , signature] = args as [string, string, string];
      return this.wallets.get(wallet.toLowerCase()) === signature ? `0x${"0".repeat(63)}1` : "0x00";
    }
    throw new Error(`the fake Base has no ${method}`);
  }
}

interface FakeTx {
  json: string;
  nonce: number;
  state: TxState;
}

export class FakeChain implements PayoutChain, LinkChain, XChain {
  pool = booAddress("pool");
  height = 100;
  /** Transactions of the pool that ran. */
  nonce = 0;
  balance = 1_000_000n * 10n ** 9n;
  validFor = 20;
  /** What the node does with a broadcast. */
  mode: "ok" | "lost" | "arrives_but_times_out" | "refuse" | "fails_in_block" = "ok";
  down: { reason: "node" | "key"; detail: string } | null = null;
  /** Hide transactions from `find` (a node that pruned them). */
  amnesia = false;
  signs = 0;
  /** Every broadcast, as the bytes that were sent. */
  posted: string[] = [];
  /** Transfers that ran. */
  sent: { to: string; drops: bigint; memo: string }[] = [];
  txs = new Map<string, FakeTx>();
  // Links and X.
  records = new Map<string, RecordTx>();
  owners = new Map<string, string[]>();
  xLinks = new Map<string, XLink>();
  xVerified = new Set<string>();
  xChecks = 0;

  async chain() {
    return CHAIN;
  }

  async tx(id: string) {
    return this.records.get(id) ?? null;
  }

  async ownerKeys(account: string) {
    return this.owners.get(account) ?? [];
  }

  /** The account's record: a self-transfer with `memo`, signed by `key` (its owner key unless told otherwise). */
  record(account: string, memo: string, over: Partial<RecordTx> = {}): string {
    if (!this.owners.has(account)) this.owners.set(account, [`owner-of-${account}`]);
    const id = sha(`record:${this.records.size}:${memo}`);
    this.records.set(id, { id, kind: "transfer", status: "finalized", error: null, height: ++this.height, from: { address: account }, to: { address: account }, signer_key: `owner-of-${account}`, memo, ...over });
    return id;
  }

  async xLink(account: string) {
    return this.xLinks.get(account) ?? null;
  }

  async verify(link: XLink): Promise<XCheck> {
    this.xChecks++;
    return this.xVerified.has(link.handle) ? { verified: true, reason: "posted" } : { verified: false, reason: "no post" };
  }

  /** An X link record for `account`, verified or not. */
  linkX(account: string, handle: string, verified = true): void {
    this.xLinks.set(account, { account, handle, post_id: "20", post_url: "", profile_url: "", code: "blockula-x-00", tx: sha(handle), height: 1, signer: "k" });
    if (verified) this.xVerified.add(handle);
    else this.xVerified.delete(handle);
  }

  async notReady() {
    return this.down;
  }

  async quote(_to: string, drops: bigint) {
    return { enough: this.balance >= drops, transferableAfter: this.balance - drops, opensAccount: false, creationFee: 0n };
  }

  async sign(to: string, drops: bigint, memo: string): Promise<SignedSend> {
    const json = JSON.stringify({ to, amount: drops.toString(), memo, nonce: this.nonce, valid_until: this.height + this.validFor, signature: ++this.signs });
    return { id: sha(json), json, nonce: this.nonce, validUntil: this.height + this.validFor };
  }

  private run(json: string): void {
    const id = sha(json);
    const t = JSON.parse(json) as { to: string; amount: string; memo: string; nonce: number; valid_until: number };
    if (this.txs.get(id)?.state.status === "finalized") return; // the same bytes again: the same answer
    if (t.nonce !== this.nonce) throw new RefusedError("bad nonce");
    if (this.height > t.valid_until) throw new RefusedError("expired");
    this.height++;
    this.nonce++;
    if (this.mode === "fails_in_block") return void this.txs.set(id, { json, nonce: t.nonce, state: { status: "failed", dropped: false, error: "insufficient balance" } });
    this.balance -= BigInt(t.amount);
    this.sent.push({ to: t.to, drops: BigInt(t.amount), memo: t.memo });
    this.txs.set(id, { json, nonce: t.nonce, state: { status: "finalized", height: this.height } });
  }

  async post(json: string): Promise<void> {
    this.posted.push(json);
    if (this.mode === "refuse") throw new RefusedError("session key limit reached");
    if (this.mode === "lost") throw new Error("timeout");
    this.run(json);
    if (this.mode === "arrives_but_times_out") throw new Error("timeout");
  }

  async find(id: string): Promise<TxState> {
    return this.amnesia ? { status: "unknown" } : (this.txs.get(id)?.state ?? { status: "unknown" });
  }

  async head() {
    return { nonce: this.nonce, height: this.height };
  }
}

/** A clock a test moves by hand. */
export function clock(start = Date.parse("2026-12-11T12:00:00Z")) {
  let t = start;
  const now = () => t;
  now.advance = (ms: number) => void (t += ms);
  now.set = (iso: string) => void (t = Date.parse(iso));
  return now;
}

let made = 0;
/** A credited donation from `from`, put straight into the store (for tests that aren't about the watcher). */
export function credit(store: Store, from: string, usdc: string, now: number): void {
  const n = ++made;
  store.ingest([{ txHash: `0x${sha(`donation:${n}`)}`, logIndex: 0, blockNumber: n, blockHash: `0x${sha(`block:${n}`)}`, from: from.toLowerCase(), microUsdc: parseUsdc(usdc) }], n + 1, `0x${sha(`block:${n}`)}`, now);
  for (const d of store.donations("seen")) store.credit(d, now);
}

/** An active link from `wallet` to `account`, put straight into the store. */
export function link(store: Store, wallet: string, account: string, now: number): void {
  const nonce = sha(`nonce:${++made}`).slice(0, 32);
  store.newNonce(nonce, account, now + 60_000, now);
  store.addLink({ baseAddress: wallet.toLowerCase(), account, tx: sha(`link:${made}`), txHeight: made, message: "m", signature: "0x00", signatureKind: "eoa", nonce }, now);
}

export const memoryStore = () => new Store(":memory:", 8453);
