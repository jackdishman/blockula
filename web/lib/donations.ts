/**
 * Donations (docs/DONATIONS.md): people donate USDC on Base to help pay for hosting, link a Base
 * wallet to their account, and get FANG as a thank-you. FANG has no value.
 *
 * This file is the wallet's half of what the donation service (services/donations) checks, kept
 * free of React and of the app's config so `node --test` runs it (lib/donations.test.mjs):
 *
 * - the Sign-In with Ethereum (EIP-4361) message a Base wallet signs, byte for byte as the
 *   service writes it (its `linkMessage`, services/donations/src/siwe.ts);
 * - the memos of the account's own records: `base-link:v1:<0x address>:<digest>` and
 *   `base-unlink:v1:<0x address>`;
 * - what the service answers, read as a stranger's text: every field is checked before it is
 *   shown, and nothing in it is ever followed.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { inertText, shortAddress } from "./explorer/inert.ts";

/** Base. */
export const BASE_CHAIN_ID = 8453;
/** The treasury on Base that donations go to. */
export const TREASURY = "0xbbd310F34D3c36Ba47960f68618870FbA551B4B3";
/** USDC on Base. */
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** The pool account thank-you sends come from. */
export const POOL = "boo1a932kj6qu4uvn5zq9l4498mprn6vqzsduaukytu66atk4vqufmus6pwfum";

/** The tiers as docs/DONATIONS.md gives them: USDC donated in all, FANG sent in all. Shown until the service says its own. */
export const TIERS: readonly Tier[] = [
  { id: "t1", minUsdc: "5", fang: "500" },
  { id: "t2", minUsdc: "25", fang: "3000" },
  { id: "t3", minUsdc: "100", fang: "15000" },
];
/** The one-time starter for an account with a verified X link, in FANG. */
export const X_STARTER_FANG = "10";

export interface Tier {
  id: string;
  minUsdc: string;
  fang: string;
}

const BASE_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ACCOUNT = /^[a-z]{1,10}1[02-9ac-hj-np-z]{20,90}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const AMOUNT = /^\d{1,24}(\.\d{1,9})?$/;

export const isBaseAddress = (s: unknown): s is string => typeof s === "string" && BASE_ADDRESS.test(s);
const isAccount = (s: unknown): s is string => typeof s === "string" && ACCOUNT.test(s);

/** A Base address with its EIP-55 checksum, as a link message carries it. Throws on anything else. */
export function checksumAddress(address: string): string {
  if (!isBaseAddress(address)) throw new Error("That isn't a Base address (0x and 40 hex characters).");
  const lower = address.slice(2).toLowerCase();
  const hash = bytesToHex(keccak_256(utf8ToBytes(lower)));
  return `0x${[...lower].map((c, i) => (parseInt(hash[i], 16) >= 8 ? c.toUpperCase() : c)).join("")}`;
}

/** The Blockula chain a link is for: what the node's `/api/status` reports. */
export interface LinkChain {
  chainId: string;
  genesisHash: string;
}

/** The fields of a link message. */
export interface LinkTerms {
  /** This page's host, as the Base wallet shows it: `blockula.app`. */
  domain: string;
  /** This page: an https URL on that host. */
  uri: string;
  /** The Base wallet, any case. */
  address: string;
  /** The Blockula account: an address, never a name. */
  account: string;
  chain: LinkChain;
  /** From the service's `POST /link/nonce`. */
  nonce: string;
  issuedAt: Date;
  expirationTime?: Date;
}

export const linkStatement = (account: string) => `Link this Base wallet to Blockula account ${account} for FANG thank-you sends. FANG has no value.`;

export const linkResources = (chain: LinkChain, account: string): [string, string] => [`urn:blockula:chain:${chain.chainId}:genesis:${chain.genesisHash}`, `urn:blockula:account:${account}`];

/**
 * The message a Base wallet signs to link itself to `account`: fixed text around a few fields.
 * The service rebuilds it from those fields and accepts it only when the text is the same, so
 * every field is checked here first and nothing else can ride along.
 */
export function linkMessage(t: LinkTerms): string {
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(t.domain)) throw new Error("This page's host can't be named in a link message.");
  let uri: URL;
  try {
    uri = new URL(t.uri);
  } catch {
    throw new Error("A link message needs this page's address.");
  }
  if (uri.host !== t.domain || /[\s]/.test(t.uri)) throw new Error("A link message's page must be on its own host.");
  if (!isAccount(t.account)) throw new Error("A link names a Blockula account by its address, never a name.");
  if (!/^[A-Za-z0-9]{8,64}$/.test(t.nonce)) throw new Error("The service's nonce isn't one.");
  if (!/^[A-Za-z0-9-]{1,64}$/.test(t.chain.chainId) || !HEX64.test(t.chain.genesisHash)) throw new Error("A link message needs this chain's id and genesis hash.");
  const lines = [
    `${t.domain} wants you to sign in with your Ethereum account:`,
    checksumAddress(t.address),
    "",
    linkStatement(t.account),
    "",
    `URI: ${t.uri}`,
    "Version: 1",
    `Chain ID: ${BASE_CHAIN_ID}`,
    `Nonce: ${t.nonce}`,
    `Issued At: ${t.issuedAt.toISOString()}`,
    ...(t.expirationTime ? [`Expiration Time: ${t.expirationTime.toISOString()}`] : []),
    "Resources:",
    ...linkResources(t.chain, t.account).map((r) => `- ${r}`),
  ];
  return lines.join("\n");
}

/** What a message's record carries of it: the first 16 bytes of its Keccak-256, as hex. */
export const messageDigest = (message: string): string => bytesToHex(keccak_256(utf8ToBytes(message))).slice(0, 32);

/** The memo of the account's record for a link: `base-link:v1:<0x address, lowercase>:<digest>`. */
export const linkMemo = (address: string, message: string): string => `base-link:v1:${checksumAddress(address).toLowerCase()}:${messageDigest(message)}`;

/** The memo of the account's record that ends a link: `base-unlink:v1:<0x address, lowercase>`. */
export const unlinkMemo = (address: string): string => `base-unlink:v1:${checksumAddress(address).toLowerCase()}`;

/** A message as `personal_sign` takes it: its UTF-8 bytes, as 0x hex. */
export const messageHex = (message: string): string => `0x${bytesToHex(utf8ToBytes(message))}`;

/** A Base wallet's signature as the service takes it: 0x hex, at most 8 KiB (a smart wallet's is long). */
export const isSignature = (s: unknown): s is string => typeof s === "string" && /^0x([0-9a-fA-F]{2}){1,8192}$/.test(s);

/**
 * The service's answer to `POST /link/nonce`, checked against what this wallet would sign: the
 * account, Base, this chain and this page's host. The statement and resources the service sends
 * are only compared, never signed: the message is built here (`linkMessage`). Throws with words
 * for the person when the service is for another chain or doesn't take links from this page.
 */
export function readNonce(answer: unknown, want: { account: string; chain: LinkChain; domain: string }, now: number): { nonce: string; expiresAt: Date } {
  const a = (answer !== null && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
  const off = new Error("The donation service's answer wasn't a nonce. Try again.");
  if (typeof a.nonce !== "string" || !/^[A-Za-z0-9]{8,64}$/.test(a.nonce) || typeof a.expires_at !== "string") throw off;
  const expiresAt = new Date(a.expires_at);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now) throw off;
  if (a.account !== want.account || a.chain_id !== BASE_CHAIN_ID) throw off;
  const resources = linkResources(want.chain, want.account);
  if (!Array.isArray(a.resources) || a.resources[0] !== resources[0]) throw new Error("The donation service is for another chain than this wallet's. Nothing was signed.");
  if (a.resources.length !== 2 || a.resources[1] !== resources[1] || a.statement !== linkStatement(want.account)) throw off;
  if (!Array.isArray(a.domains) || !a.domains.includes(want.domain)) throw new Error(`The donation service doesn't take links from this page (${want.domain}). Nothing was signed.`);
  return { nonce: a.nonce, expiresAt };
}

/** An amount as the service writes it ("15000", "2.5"), grouped for reading ("15,000"); `?` for anything else. Never a float. */
export function amountText(v: unknown): string {
  if (typeof v !== "string" || !AMOUNT.test(v)) return "?";
  const [whole, frac] = v.split(".");
  const trimmed = whole.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+$)/g, ",");
  const rest = frac?.replace(/0+$/, "");
  return rest ? `${trimmed}.${rest}` : trimmed;
}

/** A Basescan page for an address or a transaction, only for what is one. */
export const basescanAddress = (address: unknown): string | null => (isBaseAddress(address) ? `https://basescan.org/address/${address}` : null);
export const basescanTx = (hash: unknown): string | null => (typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash) ? `https://basescan.org/tx/${hash}` : null);

const shortBase = (a: unknown) => (isBaseAddress(a) ? `${a.slice(0, 6)}…${a.slice(-4)}` : "?");
const shortAccount = (a: unknown) => (isAccount(a) ? shortAddress(a) : "?");

/** What the service's `/status` says that the pages show. Every field was checked; amounts are text. */
export interface DonationStatus {
  chainId: string | null;
  genesisHash: string | null;
  pool: string | null;
  treasury: string | null;
  usdc: string | null;
  tiers: Tier[];
  xStarterFang: string | null;
  maxWallets: number | null;
  minUsdc: string | null;
  totals: { donations: number | null; usdc: string; waiting: string; links: number | null; sends: number | null; fang: string };
  /** Why sends are paused, in the service's code word (`daily_cap`, `floor`, …), or null. */
  paused: string | null;
  ledgerSeq: number;
}

const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const amount = (v: unknown): string | null => (typeof v === "string" && AMOUNT.test(v) ? v : null);

/** Reads `/status`. Whatever isn't the shape expected comes back as `null`, `?` or the built-in tiers. */
export function readStatus(raw: unknown): DonationStatus {
  const s = obj(raw);
  const chain = obj(s.blockula);
  const base = obj(s.base);
  const rules = obj(s.rules);
  const totals = obj(s.totals);
  const sends = obj(s.sends);
  const tiers = Array.isArray(rules.tiers)
    ? rules.tiers.flatMap((t): Tier[] => {
        const r = obj(t);
        const minUsdc = amount(r.min_usdc);
        const fang = amount(r.fang);
        return typeof r.id === "string" && /^[a-z0-9][a-z0-9-]{0,15}$/.test(r.id) && minUsdc && fang ? [{ id: r.id, minUsdc, fang }] : [];
      })
    : [];
  const pause = obj(sends.paused);
  return {
    chainId: typeof chain.chain_id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(chain.chain_id) ? chain.chain_id : null,
    genesisHash: typeof chain.genesis_hash === "string" && HEX64.test(chain.genesis_hash) ? chain.genesis_hash : null,
    pool: isAccount(chain.pool) ? chain.pool : null,
    treasury: isBaseAddress(base.treasury) ? base.treasury : null,
    usdc: isBaseAddress(base.usdc) ? base.usdc : null,
    tiers: tiers.length && tiers.length <= 12 ? tiers : [...TIERS],
    xStarterFang: amount(rules.x_starter_fang),
    maxWallets: count(rules.max_wallets),
    minUsdc: amount(rules.min_usdc),
    totals: { donations: count(totals.donations), usdc: amountText(totals.usdc), waiting: amountText(totals.usdc_waiting_for_a_link), links: count(totals.links), sends: count(totals.sends), fang: amountText(totals.fang_sent) },
    paused: sends.enabled === false ? "disabled" : typeof pause.reason === "string" && /^[a-z_]{1,24}$/.test(pause.reason) ? pause.reason : null,
    ledgerSeq: count(obj(s.ledger).seq) ?? 0,
  };
}

/** Why sends wait, for a person. The service's own `detail` is never shown. */
export function pauseText(reason: string | null): string | null {
  if (!reason) return null;
  const words: Record<string, string> = {
    disabled: "Sends are switched off for now. Donations are still counted.",
    daily_cap: "Today's sends reached the daily cap. They go on tomorrow (UTC).",
    floor: "The pool is low. Sends go on once it is topped up.",
    unsettled: "A send is still settling. The next ones follow it.",
  };
  return words[reason] ?? "Sends are waiting. Donations are still counted.";
}

/** An account's page at the service (`/account/{address}`). */
export interface DonorAccount {
  usdc: string;
  tier: string | null;
  fangOwed: string;
  wallets: { baseAddress: string; tx: string | null }[];
  sends: { kind: string; tier: string | null; fang: string; sent: boolean; tx: string | null }[];
}

export function readAccount(raw: unknown, account: string): DonorAccount | null {
  const a = obj(raw);
  if (a.account !== account) return null;
  const list = (v: unknown) => (Array.isArray(v) ? v.slice(0, 100).map(obj) : []);
  const tx = (v: unknown) => (typeof v === "string" && HEX64.test(v) ? v : null);
  const tier = (v: unknown) => (typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,15}$/.test(v) ? v : null);
  return {
    usdc: amountText(a.usdc),
    tier: tier(a.tier),
    fangOwed: amountText(a.fang_owed),
    wallets: list(a.wallets).flatMap((w) => (isBaseAddress(w.base_address) ? [{ baseAddress: w.base_address.toLowerCase(), tx: tx(w.tx) }] : [])),
    sends: list(a.sends).map((p) => ({ kind: p.kind === "x-starter" ? "x-starter" : "tier", tier: tier(p.tier), fang: amountText(p.fang), sent: p.status === "sent", tx: tx(p.tx) })),
  };
}

/** One ledger entry as `/ledger.json` carries it. */
export interface LedgerEntry {
  seq: number;
  at: number;
  type: string;
  data: unknown;
  prev: string;
  hash: string;
}

/** `/ledger.json`'s entries, or `null` when the answer isn't a ledger. At most `max` are kept, the newest. */
export function readLedger(raw: unknown, max = 50): LedgerEntry[] | null {
  const entries = obj(raw).entries;
  if (!Array.isArray(entries)) return null;
  const out: LedgerEntry[] = [];
  for (const e of entries.slice(-max).map(obj)) {
    if (count(e.seq) === null || count(e.at) === null || typeof e.type !== "string" || typeof e.prev !== "string" || typeof e.hash !== "string" || !HEX64.test(e.prev) || !HEX64.test(e.hash)) return null;
    out.push({ seq: e.seq as number, at: e.at as number, type: e.type, data: e.data, prev: e.prev, hash: e.hash });
  }
  return out;
}

/** JSON with every object's keys sorted and no spaces: the text an entry's hash covers (the service's `canonical`). */
export function canonical(v: unknown): string {
  if (v === null || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error("a ledger number is a whole number");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  throw new Error("a ledger value is text, a whole number, null, a list or an object");
}

/**
 * Whether these entries are a chain: sequence numbers without gaps, each `prev` the hash before
 * it, each hash recomputed from the entry (SHA-256 of `prev`, `seq`, `at`, `type` and the
 * canonical `data`, a line each). The first entry's `prev` is taken as given, so this checks the
 * stretch shown, not the whole ledger: docs/DONATIONS.md has the full check.
 */
export function ledgerHolds(entries: readonly LedgerEntry[]): boolean {
  try {
    return entries.every((e, i) => {
      if (i > 0 && (e.seq !== entries[i - 1].seq + 1 || e.prev !== entries[i - 1].hash)) return false;
      return bytesToHex(sha256(utf8ToBytes(`${e.prev}\n${e.seq}\n${e.at}\n${e.type}\n${canonical(e.data)}`))) === e.hash;
    });
  } catch {
    return false;
  }
}

/** A ledger entry as a row: fixed words around checked fields. Links are built here, never taken from the entry. */
export interface LedgerRow {
  seq: number;
  /** ISO 8601, to the second. */
  time: string;
  what: string;
  text: string;
  /** A Base transaction's page on Basescan. */
  baseTx: string | null;
  /** A Blockula transaction's id, for the explorer. */
  tx: string | null;
}

const LEDGER_WORDS: Record<string, string> = {
  config: "Rules",
  donation: "Donation",
  credit: "Counted",
  link: "Link",
  unlink: "Unlink",
  payout: "Thank-you",
  donation_dropped: "Donation dropped",
  donation_flagged: "Donation flagged",
  anchor: "Ledger recorded",
};

/**
 * What an entry says, for the Donations page. Everything in `data` is a stranger's text as far
 * as this page knows: addresses, amounts and ids are shown only when they have the right shape
 * (`?` otherwise), an unknown type goes through `inertText`, and the signed message a
 * `link` entry carries is never shown here.
 */
export function ledgerRow(e: LedgerEntry, unit = "FANG"): LedgerRow {
  const d = obj(e.data);
  const usdc = `${amountText(d.usdc)} USDC`;
  const tx = typeof d.tx === "string" && HEX64.test(d.tx) ? d.tx : null;
  const row = (text: string, links: { baseTx?: string | null; tx?: string | null } = {}): LedgerRow => ({
    seq: e.seq,
    time: Number.isSafeInteger(e.at) && Math.abs(e.at) < 8.64e15 ? `${new Date(e.at).toISOString().slice(0, 19)}Z` : "?",
    what: LEDGER_WORDS[e.type] ?? inertText(e.type, 24),
    text,
    baseTx: links.baseTx ?? null,
    tx: links.tx ?? null,
  });
  switch (e.type) {
    case "config":
      return row("The rules in force were recorded.");
    case "donation":
      return row(`${usdc} from ${shortBase(d.base_address)}`, { baseTx: basescanTx(d.base_tx) });
    case "credit":
      return row(`${usdc} from ${shortBase(d.base_address)} counted for ${shortAccount(d.account)}`, { baseTx: basescanTx(d.base_tx) });
    case "link":
      return row(`${shortBase(d.base_address)} linked to ${shortAccount(d.account)}`, { tx });
    case "unlink":
      return row(`${shortBase(d.base_address)} unlinked from ${shortAccount(d.account)}${d.reason === "replaced" ? " (linked elsewhere)" : ""}`, { tx });
    case "payout": {
      const why = d.kind === "x-starter" ? `X starter${typeof d.handle === "string" && /^[A-Za-z0-9_]{1,15}$/.test(d.handle) ? ` for @${d.handle}` : ""}` : `tier ${typeof d.tier === "string" && /^[a-z0-9][a-z0-9-]{0,15}$/.test(d.tier) ? d.tier : "?"}`;
      return row(`${amountText(d.fang)} ${unit} sent to ${shortAccount(d.account)} (${why})`, { tx });
    }
    case "donation_dropped":
      return row(`${usdc} from ${shortBase(d.base_address)} left Base's history and no longer counts.`, { baseTx: basescanTx(d.base_tx) });
    case "donation_flagged":
      return row(`${usdc} from ${shortBase(d.base_address)} left Base's history after a send. Nothing is taken back.`, { baseTx: basescanTx(d.base_tx) });
    case "anchor":
      return row("The ledger's head hash was recorded on chain.", { tx });
    default:
      return row("An entry this wallet doesn't know.");
  }
}

/** The service's words for a refused request (`{ error, message }`), as plain text for the person. */
export function refusalText(body: unknown, status: number): string {
  const b = obj(body);
  const message = inertText(b.message, 240);
  if (typeof b.error === "string" && message) return `The donation service said no: ${message}.`.replace(/\.\.$/, ".");
  return status === 429 ? "Too many requests. Try again in a minute." : `The donation service couldn't answer (${status}). Try again.`;
}
