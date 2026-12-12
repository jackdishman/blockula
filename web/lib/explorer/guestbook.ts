/**
 * The guestbook (app/guestbook). Where a chain has the guestbook program (node/vm/guests/guestbook),
 * the book is that program's state: anyone signs it by calling `sign` with at least 0.1 FANG and a
 * memo, the entry is stored for good, and the value is forwarded to `guestbook.boo`. Elsewhere, and
 * for payments sent the old way, a signature is a plain payment that ran and credited the account
 * the name points to, with its memo: those last only as long as a node keeps history. Either way
 * the memo is whatever the signer wrote. Pure (only type imports, inert.ts and address.ts), so
 * `node --test` runs it directly.
 */
import { addressOf } from "../address.ts";
import { inertText, shortAddress } from "./inert.ts";
import type { Label, TxDetail } from "./types";

/** The name the guestbook page reads, without `.boo`. */
export const GUESTBOOK_NAME = "guestbook";

/** What the page suggests a signature costs. Any amount signs it. */
export const GUESTBOOK_AMOUNT = "0.1";

/** The most characters of a memo the wall shows (the chain allows 256 bytes). */
export const MEMO_MAX = 200;

export interface Signature {
  id: string;
  height: number;
  from: Label;
  /** The memo, made fit to show (inertText): empty when the payer wrote none. */
  memo: string;
  amount: string | null;
  amount_display: string | null;
}

/**
 * The signatures among an account's transactions (`/api/account/{id}/txs`, newest first): finalized
 * transfers that paid `owner` (the tx's `to`, the account the chain credited when it ran, never
 * the name it was signed to) from someone else. Failed, pending and outgoing ones aren't
 * signatures. Order is kept, and a tx that appears twice (two pages overlapping) is shown once.
 * `skip` leaves out what the program's book already holds: anything sent `from` the program (its
 * forward of a `sign`'s value; a program call isn't a transfer, so it's out already) and the
 * transactions with these `ids` (the ones imported entries came from).
 */
export function signaturesOf(txs: TxDetail[], owner: string, skip: { from?: string; ids?: Iterable<string> } = {}): Signature[] {
  const seen = new Set<string>(skip.ids ?? []);
  const out: Signature[] = [];
  for (const t of txs) {
    if ((t.kind ?? t.action?.type) !== "transfer" || t.status !== "finalized" || t.error) continue;
    if (!t.to || t.to.address !== owner || !t.from || t.from.address === owner || t.from.address === skip.from || t.height == null) continue;
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    out.push({ id: t.id, height: t.height, from: t.from, memo: inertText(t.memo ?? "", MEMO_MAX), amount: t.amount ?? null, amount_display: t.amount_display ?? null });
  }
  return out;
}

/**
 * Whether the node that answered has dropped part of the book. A pruning node (every validator
 * keeps about two days by default) holds an account's history only from `history_from` on, so
 * signatures older than that aren't on it, however many there were. True when the page reached
 * the end of what the node holds (`next` is null) and the name was registered before that
 * height, i.e. payments could have come in below it. A node whose history starts at block 1 holds
 * everything, whatever it says (or doesn't) about the name.
 */
export function bookIsPruned(historyFrom: number | undefined, registeredAt: number | undefined, reachedEnd: boolean): boolean {
  return reachedEnd && historyFrom != null && historyFrom > Math.max(1, registeredAt ?? 0);
}

/** A deployed guestbook program, pinned to the chain it's on. */
export interface GuestbookProgram {
  chainId: string;
  /** 64 lowercase hex (`/api/status`'s `genesis_hash`). */
  genesisHash: string;
  /** Its address (`boo1…`). */
  address: string;
  /** The version digest a `sign` binds. The program is immutable, so this never changes. */
  versionDigest: string;
}

/** The demo chain's guestbook program: immutable, its six imported signatures sealed, paying guestbook.boo. */
export const GUESTBOOK_PROGRAM: GuestbookProgram = {
  chainId: "blockula-demo-2",
  genesisHash: "e712d9376917f0c9d10c164fa7c1a53fef7c8dc1c24100e7924037d0250f705e",
  address: "boo13dqvak4ad2j878d2x8d6kq7pf6j0d2r05e0duzs2y27x33ep954qn5hkvq",
  versionDigest: "20dd4c65b1b2370f1a8d19d2c1bd10849b50e311b47d880d8eeca9667eff3989",
};

/** The guestbook program of the chain a node reports, or null: both the chain id and the full genesis hash have to match. */
export function guestbookProgram(chainId: string | undefined, genesisHash: string | undefined, known: readonly GuestbookProgram[] = [GUESTBOOK_PROGRAM]): GuestbookProgram | null {
  if (!chainId || !genesisHash) return null;
  const genesis = genesisHash.trim().toLowerCase();
  return known.find((p) => p.chainId === chainId && p.genesisHash === genesis) ?? null;
}

/** The method that signs the book, and the most a `sign` may bond for its entry (192 to 384 bytes: 0.0192 to 0.0384 FANG). */
export const SIGN_METHOD = "sign";
export const SIGN_STORAGE_LIMIT = "0.04";

/** The longest memo the program takes, in UTF-8 bytes. */
export const MEMO_BYTES_MAX = 200;

/** One entry of the program's book, as stored. */
export interface BookEntry {
  index: number;
  /** The signer's address. For an imported entry it's the importer's word, like its height, amount, memo and `origin_tx`. */
  signer: string;
  height: number;
  /** Drops. */
  amount: string;
  /** Copied in from the plain payments that signed the book before the program. */
  imported: boolean;
  /** The transaction an imported entry came from (64 hex), else null. */
  origin_tx: string | null;
  /** The memo, made fit to show (inertText): empty when the signer wrote none. */
  memo: string;
}

/** One record of `GET /api/program/{address}/storage`: key and value in hex. */
export interface StorageEntry {
  key: string;
  value: string;
}

/** `GET /api/program/{address}/storage?after=&limit=`: records in key order, `next` the cursor for `after`. */
export interface StoragePage {
  entries: StorageEntry[];
  next: string | null;
}

const HEX = /^([0-9a-f]{2})*$/;
const bytesOf = (hex: unknown): Uint8Array | null => {
  if (typeof hex !== "string" || !HEX.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
};
const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const u64le = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset + at, 8).getBigUint64(0, true);
const prefixOf = (address: string) => address.slice(0, address.lastIndexOf("1"));

/** An entry's storage key: `s` then its index, u64 big-endian, so key order is book order. */
export const entryKey = (index: number) => `73${BigInt(index).toString(16).padStart(16, "0")}`;

/**
 * A stored entry, decoded, or null when the record isn't one (another key, or a value that isn't
 * exactly the layout): `signer 32 ‖ height u64 LE ‖ amount u64 LE ‖ flags 1 (bit 0: imported)
 * ‖ origin_tx 32 if imported ‖ memo_len 1 ‖ memo`. `prefix` is the chain's address prefix.
 */
export function decodeEntry(e: StorageEntry, prefix: string): BookEntry | null {
  if (!e || typeof e.key !== "string" || !/^73[0-9a-f]{16}$/.test(e.key)) return null;
  const v = bytesOf(e.value);
  if (!v || v.length < 50) return null;
  const index = BigInt(`0x${e.key.slice(2)}`);
  const height = u64le(v, 32);
  const flags = v[48];
  if (flags > 1 || index > BigInt(Number.MAX_SAFE_INTEGER) || height > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const imported = flags === 1;
  const at = imported ? 81 : 49;
  if (v.length < at + 1 || v[at] > MEMO_BYTES_MAX || v.length !== at + 1 + v[at]) return null;
  const signer = addressOf(v.subarray(0, 32), prefix);
  if (!signer) return null;
  return {
    index: Number(index),
    signer,
    height: Number(height),
    amount: u64le(v, 40).toString(),
    imported,
    origin_tx: imported ? hexOf(v.subarray(49, 81)) : null,
    memo: inertText(new TextDecoder().decode(v.subarray(at + 1)), MEMO_MAX),
  };
}

/** The entries among a page of a program's storage, in the order given. Anything that isn't an entry is left out. */
export function bookEntries(page: readonly StorageEntry[] | null | undefined, program: string): BookEntry[] {
  const prefix = prefixOf(program);
  const out: BookEntry[] = [];
  for (const e of Array.isArray(page) ? page : []) {
    const entry = decodeEntry(e, prefix);
    if (entry) out.push(entry);
  }
  return out;
}

/** How many entries the book holds (key `c`, a u64 LE), or null when the page doesn't say. */
export function bookCount(page: readonly StorageEntry[] | null | undefined): number | null {
  const v = bytesOf((Array.isArray(page) ? page : []).find((e) => e?.key === "63")?.value);
  if (!v || v.length !== 8) return null;
  const n = u64le(v, 0);
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(n);
}

/** The read that carries the count: the one record after key `b`. */
export const bookCountPath = (program: string) => `/program/${program}/storage?after=62&limit=1`;

/** The read for entries `from` up to (not including) `to`: the storage records after the key before `from`. */
export function bookRangePath(program: string, from: number, to: number): string {
  return `/program/${program}/storage?after=${from > 0 ? entryKey(from - 1) : "73"}&limit=${Math.max(0, to - from)}`;
}

/** What `sign` reads: the memo as a Borsh `text`, a u32 LE byte count then the UTF-8 bytes, in hex. Throws past 200 bytes. */
export function signInput(memo: string): string {
  const bytes = new TextEncoder().encode(memo);
  if (bytes.length > MEMO_BYTES_MAX) throw new Error(`A memo is at most ${MEMO_BYTES_MAX} bytes; this one is ${bytes.length}.`);
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, bytes.length, true);
  return hexOf(len) + hexOf(bytes);
}

/** A book entry as the signature the boards count: who signed, and where its receipt is (an imported entry's original transaction). */
export function entrySignature(e: BookEntry, who: Label | undefined): Signature {
  return { id: e.origin_tx ?? `entry-${e.index}`, height: e.height, from: who ?? { address: e.signer, name: null, short: shortAddress(e.signer) }, memo: e.memo, amount: e.amount, amount_display: null };
}
