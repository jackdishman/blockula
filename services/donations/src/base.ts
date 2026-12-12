/**
 * Reading Base: a JSON-RPC client small enough to read in one sitting, and the one log shape the
 * service accepts. The service only reads: it holds no Base key and sends no Base transaction.
 */
import type { DonationLog } from "./db.js";
import { host } from "./log.js";

/** `Transfer(address,address,uint256)`. */
export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** One JSON-RPC endpoint. `name` is its host: a URL can hold an API key, so it is never logged. */
export interface BaseRpc {
  readonly name: string;
  request(method: string, params: readonly unknown[]): Promise<unknown>;
}

/** An endpoint answered with an error, or with something that isn't an answer. */
export class RpcError extends Error {
  constructor(
    readonly rpc: string,
    message: string,
  ) {
    super(`${rpc}: ${message}`);
    this.name = "RpcError";
  }
}

/** A JSON-RPC endpoint over HTTP. */
export function httpRpc(url: string, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): BaseRpc {
  const name = host(url);
  let id = 0;
  return {
    name,
    async request(method, params) {
      let res: Response;
      try {
        res = await (opts.fetch ?? fetch)(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
      } catch (e) {
        throw new RpcError(name, `${method} didn't answer (${(e as Error).name})`);
      }
      if (!res.ok) throw new RpcError(name, `${method} answered ${res.status}`);
      let body: { result?: unknown; error?: { code?: unknown; message?: unknown } };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new RpcError(name, `${method} didn't answer with JSON`);
      }
      if (body === null || typeof body !== "object") throw new RpcError(name, `${method} didn't answer with JSON`);
      if (body.error) throw new RpcError(name, `${method} failed: ${String(body.error.message ?? body.error.code).slice(0, 200)}`);
      return body.result;
    },
  };
}

const HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]*)$/;

const hex = (n: number) => `0x${n.toString(16)}`;

function quantity(v: unknown, what: string, rpc: string): number {
  if (typeof v !== "string" || !QUANTITY.test(v)) throw new RpcError(rpc, `${what} isn't a number`);
  const n = Number(BigInt(v));
  if (!Number.isSafeInteger(n)) throw new RpcError(rpc, `${what} is out of range`);
  return n;
}

export async function chainId(rpc: BaseRpc): Promise<number> {
  return quantity(await rpc.request("eth_chainId", []), "the chain id", rpc.name);
}

export async function blockNumber(rpc: BaseRpc): Promise<number> {
  return quantity(await rpc.request("eth_blockNumber", []), "the block number", rpc.name);
}

/** The hash of block `n`, or `null` when the endpoint doesn't have it (yet). */
export async function blockHash(rpc: BaseRpc, n: number): Promise<string | null> {
  const b = (await rpc.request("eth_getBlockByNumber", [hex(n), false])) as { hash?: unknown; number?: unknown } | null;
  if (b === null || b === undefined) return null;
  if (typeof b !== "object" || typeof b.hash !== "string" || !HASH.test(b.hash.toLowerCase())) throw new RpcError(rpc.name, `block ${n} has no hash`);
  if (quantity(b.number, "the block's number", rpc.name) !== n) throw new RpcError(rpc.name, `asked for block ${n}, got another`);
  return b.hash.toLowerCase();
}

/** What the watcher asks for: USDC transfers to the treasury, and nothing else. */
export interface TransferFilter {
  /** The token: USDC on Base, lowercase. */
  token: string;
  /** The treasury, lowercase. */
  to: string;
}

const topicOf = (address: string) => `0x${"0".repeat(24)}${address.slice(2)}`;

/**
 * The token's transfers to the treasury in blocks `from` to `to`, checked one by one: each log
 * must be the token's own (its address, exactly), a `Transfer` with three topics, to the
 * treasury, in the range asked for, and not marked removed. An endpoint that answers with
 * anything else is refused whole: nothing of its answer is used.
 */
export async function transfers(rpc: BaseRpc, f: TransferFilter, from: number, to: number): Promise<DonationLog[]> {
  const result = await rpc.request("eth_getLogs", [{ address: f.token, topics: [TRANSFER_TOPIC, null, topicOf(f.to)], fromBlock: hex(from), toBlock: hex(to) }]);
  if (!Array.isArray(result)) throw new RpcError(rpc.name, "eth_getLogs didn't answer with a list");
  const out: DonationLog[] = [];
  for (const raw of result as Record<string, unknown>[]) {
    const bad = (why: string) => new RpcError(rpc.name, `eth_getLogs answered with a log that ${why}`);
    if (raw === null || typeof raw !== "object") throw bad("isn't a log");
    const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : "");
    const topics = Array.isArray(raw.topics) ? raw.topics.map(lower) : [];
    if (lower(raw.address) !== f.token) throw bad("isn't the token's");
    if (topics.length !== 3 || topics[0] !== TRANSFER_TOPIC) throw bad("isn't a Transfer");
    if (topics[2] !== topicOf(f.to)) throw bad("isn't to the treasury");
    if (!/^0x0{24}[0-9a-f]{40}$/.test(topics[1])) throw bad("has no sender");
    if (raw.removed === true) throw bad("was removed by a reorganization");
    const data = lower(raw.data);
    if (!/^0x[0-9a-f]{64}$/.test(data)) throw bad("has no amount");
    const txHash = lower(raw.transactionHash);
    const hash = lower(raw.blockHash);
    if (!HASH.test(txHash) || !HASH.test(hash)) throw bad("has no transaction or block hash");
    const n = quantity(raw.blockNumber, "a log's block number", rpc.name);
    if (n < from || n > to) throw bad("is outside the blocks asked for");
    const sender = `0x${topics[1].slice(26)}`;
    if (!ADDRESS.test(sender)) throw bad("has no sender");
    out.push({ txHash, logIndex: quantity(raw.logIndex, "a log's index", rpc.name), blockNumber: n, blockHash: hash, from: sender, microUsdc: BigInt(data) });
  }
  return out.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
}
