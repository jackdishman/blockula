/**
 * The service's configuration: a JSON file (`--config`, or `DONATIONS_CONFIG`), a few settings
 * from the environment over it, then the defaults. The README lists every setting.
 *
 * The tier table lives in the file and is checked before anything starts (`checkTiers`): a table
 * that isn't non-decreasing in both columns stops the service. Secrets are never settings: the
 * session key and any Base endpoint URL that carries an API key are read from files of mode 0600.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isAddress, parseFang } from "@blockula/sdk";
import { getAddress, isAddress as isBaseAddress } from "viem";
import { readRpcFile } from "./keys.js";
import { BASE_CHAIN_ID } from "./siwe.js";
import { checkTiers, fangText, formatUsdc, parseUsdc, type Tier } from "./tiers.js";

/** The treasury on Base that donations go to. */
export const TREASURY = "0xbbd310F34D3c36Ba47960f68618870FbA551B4B3";
/** USDC on Base. */
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** The pool account thank-you sends come from. */
export const POOL = "boo1a932kj6qu4uvn5zq9l4498mprn6vqzsduaukytu66atk4vqufmus6pwfum";

/** The tier table when the file gives none: cumulative USDC, cumulative FANG. */
export const DEFAULT_TIERS = [
  { id: "t1", minUsdc: "5", fang: "500" },
  { id: "t2", minUsdc: "25", fang: "3000" },
  { id: "t3", minUsdc: "100", fang: "15000" },
];

export interface DonationsConfig {
  /** The Blockula node's URL. */
  rpc: string;
  /** The chain id and genesis hash the node must report, when pinned. */
  chainId?: string;
  genesisHash?: string;
  /** The pool account: every send is from it. */
  pool: string;
  keyFile: string;
  db: string;
  /** The two Base endpoints. They may hold API keys: never logged. */
  baseRpcs: [string, string];
  /** Lowercase. */
  treasury: string;
  usdc: string;
  /** The first Base block to read when the database has no cursor. */
  startBlock: number;
  confirmations: number;
  pollMs: number;
  window: number;
  reorgWatchBlocks: number;
  minMicroUsdc: bigint;
  tiers: Tier[];
  /** Drops. 0: no X starter. */
  xStarter: bigint;
  dailyCap: bigint;
  floor: bigint;
  maxWallets: number;
  siweDomains: string[];
  nonceTtlMs: number;
  listenHost: string;
  listenPort: number;
  /** Origins allowed to call the API from a browser. */
  allowOrigins: string[];
  /** The header a trusted proxy puts the client's IP in (`fly-client-ip`), for rate limits. */
  clientIpHeader?: string;
  payouts: boolean;
  anchor: boolean;
  txValidBlocks: number;
  feeHeadroom: number;
}

const FILE_KEYS = ["rpc", "chainId", "genesisHash", "pool", "dir", "keyFile", "db", "baseRpcs", "baseRpcFile", "treasury", "usdc", "startBlock", "confirmations", "pollMs", "window", "reorgWatchBlocks", "minUsdc", "tiers", "xStarterFang", "dailyCapFang", "floorFang", "maxWallets", "siweDomains", "nonceTtlMs", "listen", "allowOrigins", "clientIpHeader", "payouts", "anchor", "txValidBlocks", "feeHeadroom"] as const;
type FileKey = (typeof FILE_KEYS)[number];

/** Settings the environment may give, over the file. */
const ENV: Partial<Record<FileKey, string>> = {
  rpc: "DONATIONS_RPC",
  chainId: "DONATIONS_CHAIN_ID",
  genesisHash: "DONATIONS_GENESIS_HASH",
  pool: "DONATIONS_POOL",
  dir: "DONATIONS_DIR",
  keyFile: "DONATIONS_KEY_FILE",
  db: "DONATIONS_DB",
  baseRpcFile: "DONATIONS_BASE_RPC_FILE",
  startBlock: "DONATIONS_START_BLOCK",
  listen: "DONATIONS_LISTEN",
  payouts: "DONATIONS_PAYOUTS",
  anchor: "DONATIONS_ANCHOR",
};

export const DEFAULT_DIR = join(homedir(), ".blockula-donations");

function bool(v: unknown, what: string): boolean {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  throw new Error(`${what} is true or false`);
}

function whole(v: unknown, what: string, min: number, max: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${what} is a whole number from ${min} to ${max}`);
  return n;
}

function fang(v: unknown, what: string): bigint {
  if (typeof v !== "string" || !/^\d+(\.\d{1,9})?$/.test(v)) throw new Error(`${what} is an amount of FANG as text, like "10" or "2.5"`);
  return parseFang(v);
}

const isLocal = (url: URL) => ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);

function endpoint(text: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${what} is an http:// or https:// URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url))) throw new Error(`${what} must be https (plain http only for this machine)`);
  return url;
}

/** A tier table from the file's `tiers`: `[{ "id": "t1", "minUsdc": "5", "fang": "500" }, …]`. */
export function parseTiers(raw: unknown): Tier[] {
  if (!Array.isArray(raw)) throw new Error("tiers is a list of { id, minUsdc, fang }");
  const tiers = raw.map((t, i) => {
    if (t === null || typeof t !== "object") throw new Error(`tier ${i + 1} is { id, minUsdc, fang }`);
    const { id, minUsdc, fang: amount, ...rest } = t as Record<string, unknown>;
    if (Object.keys(rest).length) throw new Error(`tier ${i + 1} has a setting this service doesn't know: ${Object.keys(rest)[0]}`);
    if (typeof minUsdc !== "string") throw new Error(`tier ${i + 1}: minUsdc is an amount of USDC as text, like "5"`);
    return { id: id as string, minUsdc: parseUsdc(minUsdc), fang: fang(amount, `tier ${i + 1}: fang`) };
  });
  checkTiers(tiers);
  return tiers;
}

/**
 * The configuration from the file at `configFile` (if any) and `env`. `needBase: false` skips
 * what only `run` needs (the Base endpoints and the first block).
 */
export function loadConfig(configFile: string | undefined, env: Readonly<Record<string, string | undefined>>, opts: { needBase?: boolean } = {}): DonationsConfig {
  let file: Record<string, unknown> = {};
  const path = configFile ?? env.DONATIONS_CONFIG;
  if (path) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      throw new Error(`the config file ${path} can't be read as JSON (${(e as Error).message})`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`the config file ${path} must hold one JSON object`);
    file = parsed as Record<string, unknown>;
    const known = new Set<string>(FILE_KEYS);
    for (const k of Object.keys(file)) if (!known.has(k)) throw new Error(`the config file ${path} has a setting this service doesn't know: ${k}`);
  }
  const raw = (key: FileKey): unknown => {
    const name = ENV[key];
    const fromEnv = name ? (env[name] ?? (key === "rpc" ? env.BLOCKULA_RPC : undefined)) : undefined;
    return fromEnv !== undefined && fromEnv !== "" ? fromEnv : file[key];
  };
  const str = (key: FileKey): string | undefined => {
    const v = raw(key);
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new Error(`${key} is text`);
    return v.trim();
  };
  const num = (key: FileKey, fallback: number, min: number, max: number) => (raw(key) === undefined ? fallback : whole(raw(key), key, min, max));
  const flag = (key: FileKey, fallback: boolean) => (raw(key) === undefined ? fallback : bool(raw(key), key));
  const list = (key: FileKey): string[] => {
    const v = raw(key);
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error(`${key} is a list of text`);
    return v as string[];
  };

  const rpc = (str("rpc") ?? "").replace(/\/+$/, "");
  if (rpc === "") throw new Error("no node: set rpc (or DONATIONS_RPC) to the URL of the Blockula node. There is no default");
  const chainId = str("chainId") || undefined;
  const genesisHash = str("genesisHash")?.toLowerCase() || undefined;
  if (genesisHash !== undefined && !/^[0-9a-f]{64}$/.test(genesisHash)) throw new Error("genesisHash is 64 hex characters");
  if (!isLocal(endpoint(rpc, "rpc")) && (!chainId || !genesisHash)) throw new Error("a node on another machine needs the chain pinned: set chainId and genesisHash too");

  const pool = str("pool") ?? POOL;
  if (!isAddress(pool)) throw new Error("pool is the pool account's address (boo1…), never a name");

  const treasury = str("treasury") ?? TREASURY;
  const usdc = str("usdc") ?? USDC;
  if (!isBaseAddress(treasury) || !isBaseAddress(usdc)) throw new Error("treasury and usdc are Base addresses (0x…)");

  const urls = [...list("baseRpcs"), ...(str("baseRpcFile") ? readRpcFile(resolve(str("baseRpcFile")!)) : [])];
  const needBase = opts.needBase !== false;
  if (needBase || urls.length) {
    const hosts = urls.map((u, i) => endpoint(u, `Base endpoint ${i + 1}`).href);
    if (hosts.length < 2 || hosts[0] === hosts[1]) throw new Error("two different Base endpoints are needed (baseRpcs, or baseRpcFile for URLs that hold an API key): each one's answers are checked against the other's");
  }
  if (needBase && raw("startBlock") === undefined) throw new Error("startBlock is needed: the first Base block to read (a block before the first donation to count)");

  const dir = resolve(str("dir") || DEFAULT_DIR);
  const [listenHost, listenPort] = (() => {
    const listen = str("listen") ?? "127.0.0.1:8787";
    const at = listen.lastIndexOf(":");
    if (at < 1) throw new Error("listen is host:port, like 127.0.0.1:8787");
    return [listen.slice(0, at), whole(listen.slice(at + 1), "listen's port", 0, 65535)] as const;
  })();
  const amount = (key: FileKey, fallback: string) => fang(str(key) ?? fallback, key);
  const feeHeadroom = raw("feeHeadroom") === undefined ? 2 : Number(raw("feeHeadroom"));
  if (!Number.isFinite(feeHeadroom) || feeHeadroom < 1 || feeHeadroom > 100) throw new Error("feeHeadroom is a number from 1 to 100");
  const siweDomains = raw("siweDomains") === undefined ? ["blockula.app"] : list("siweDomains");
  if (!siweDomains.length || !siweDomains.every((d) => /^[a-z0-9.-]+(:\d{1,5})?$/.test(d))) throw new Error("siweDomains is a list of hosts, like demo.blockula.app (no scheme, no path)");

  // An Origin header is scheme://host[:port] and nothing else: an entry with a path or a slash
  // at its end would never match one, and the wallet there would be refused without a word.
  const allowOrigins = list("allowOrigins");
  if (!allowOrigins.every((o) => /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(o))) throw new Error("allowOrigins is a list of origins, like https://demo.blockula.app (no path, no slash at the end)");

  const cfg: DonationsConfig = {
    rpc,
    chainId,
    genesisHash,
    pool,
    keyFile: resolve(str("keyFile") || join(dir, "session-key.json")),
    db: resolve(str("db") || join(dir, "donations.sqlite")),
    baseRpcs: [urls[0] ?? "", urls[1] ?? ""],
    treasury: getAddress(treasury).toLowerCase(),
    usdc: getAddress(usdc).toLowerCase(),
    startBlock: num("startBlock", 0, 0, Number.MAX_SAFE_INTEGER),
    confirmations: num("confirmations", 30, 1, 100_000),
    pollMs: num("pollMs", 30_000, 100, 3_600_000),
    window: num("window", 2_000, 1, 10_000),
    reorgWatchBlocks: num("reorgWatchBlocks", 1_800, 1, 1_000_000),
    minMicroUsdc: parseUsdc(str("minUsdc") ?? "1"),
    tiers: parseTiers(raw("tiers") ?? DEFAULT_TIERS),
    xStarter: amount("xStarterFang", "10"),
    dailyCap: amount("dailyCapFang", "50000"),
    floor: amount("floorFang", "100"),
    maxWallets: num("maxWallets", 5, 1, 100),
    siweDomains,
    nonceTtlMs: num("nonceTtlMs", 600_000, 10_000, 3_600_000),
    listenHost,
    listenPort,
    allowOrigins,
    clientIpHeader: str("clientIpHeader")?.toLowerCase() || undefined,
    payouts: flag("payouts", true),
    anchor: flag("anchor", false),
    txValidBlocks: num("txValidBlocks", 120, 10, 3_600),
    feeHeadroom,
  };
  if (cfg.minMicroUsdc <= 0n) throw new Error("minUsdc must be above 0");
  if (cfg.reorgWatchBlocks < cfg.confirmations) throw new Error("reorgWatchBlocks can't be under confirmations");
  return cfg;
}

/**
 * The rules a donor or an auditor needs, as the ledger records them (a `config` entry whenever
 * they change). No endpoint, file path or other operational setting is in it.
 */
export function publicConfig(cfg: DonationsConfig, chain: { chainId: string; genesisHash: string }) {
  return {
    blockula_chain_id: chain.chainId,
    blockula_genesis_hash: chain.genesisHash,
    pool: cfg.pool,
    base_chain_id: BASE_CHAIN_ID,
    treasury: cfg.treasury,
    usdc: cfg.usdc,
    confirmations: cfg.confirmations,
    min_usdc: formatUsdc(cfg.minMicroUsdc),
    tiers: cfg.tiers.map((t) => ({ id: t.id, min_usdc: formatUsdc(t.minUsdc), fang: fangText(t.fang) })),
    x_starter_fang: fangText(cfg.xStarter),
    daily_cap_fang: fangText(cfg.dailyCap),
    max_wallets: cfg.maxWallets,
  };
}
