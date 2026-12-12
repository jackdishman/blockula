/**
 * The service's database: one SQLite file (`node:sqlite`, built into Node), holding the Base
 * cursor, every donation, every link, every thank-you send and the public ledger.
 *
 * What the database itself refuses, whatever the code above it does:
 * - a donation twice: UNIQUE (chain id, tx hash, log index);
 * - a second send for an account and a tier, or a second X starter for an account: UNIQUE
 *   (account, slot), where a slot is a tier's id or `x-starter`;
 * - a second X starter for an X handle: UNIQUE (handle, slot);
 * - a Base address linked to two accounts at once: UNIQUE (base_address) among active links;
 * - a change to a ledger entry: triggers abort every UPDATE and DELETE on `ledger`.
 *
 * Amounts are decimal text (micro-USDC, drops) and are summed as bigints here, never by SQLite.
 * Every method is synchronous, and every change that spans rows runs in one transaction, so a
 * crash leaves the state before it or after it.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { LEDGER_GENESIS, canonical, entryHash, type LedgerData, type LedgerEntry, type LedgerType } from "./ledger.js";
import { formatUsdc } from "./tiers.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS donations (
  id INTEGER PRIMARY KEY,
  chain_id INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash TEXT NOT NULL,
  base_address TEXT NOT NULL,
  micro_usdc TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('seen', 'credited', 'dropped', 'flagged')),
  final INTEGER NOT NULL DEFAULT 0,
  account TEXT,
  seen_at INTEGER NOT NULL,
  UNIQUE (chain_id, tx_hash, log_index)
) STRICT;
CREATE INDEX IF NOT EXISTS donations_by_address ON donations (base_address);
CREATE INDEX IF NOT EXISTS donations_by_account ON donations (account);
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY,
  base_address TEXT NOT NULL,
  account TEXT NOT NULL,
  tx TEXT NOT NULL UNIQUE,
  tx_height INTEGER NOT NULL,
  message TEXT NOT NULL,
  signature TEXT NOT NULL,
  signature_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'unlinked', 'replaced')),
  linked_at INTEGER NOT NULL,
  ended_at INTEGER,
  ended_tx TEXT
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS links_one_account ON links (base_address) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS links_by_account ON links (account);
CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, account TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER) STRICT;
CREATE TABLE IF NOT EXISTS payouts (
  id INTEGER PRIMARY KEY,
  account TEXT NOT NULL,
  slot TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tier', 'x-starter', 'anchor')),
  handle TEXT,
  drops TEXT NOT NULL,
  memo TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('planned', 'signed', 'paid')),
  tx TEXT,
  tx_json TEXT,
  nonce INTEGER,
  valid_until INTEGER,
  signed_day TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  unclear INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  height INTEGER,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  UNIQUE (account, slot),
  CHECK ((status = 'planned') = (tx_json IS NULL))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS payouts_one_handle ON payouts (handle, slot) WHERE handle IS NOT NULL;
CREATE TABLE IF NOT EXISTS ledger (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL) STRICT;
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'the ledger is append-only'); END;
`;

export type DonationStatus = "seen" | "credited" | "dropped" | "flagged";

/** A USDC transfer to the treasury, as the watcher read it from a Base log. */
export interface DonationLog {
  txHash: string;
  logIndex: number;
  blockNumber: number;
  blockHash: string;
  /** The token owner the transfer came from (the log's `from`), lowercase. */
  from: string;
  microUsdc: bigint;
}

export interface Donation extends DonationLog {
  id: number;
  status: DonationStatus;
  final: boolean;
  /** The Blockula account it counts for, once it has one. */
  account: string | null;
}

export interface Link {
  id: number;
  baseAddress: string;
  account: string;
  tx: string;
  txHeight: number;
  status: "active" | "unlinked" | "replaced";
  linkedAt: number;
}

export type PayoutKind = "tier" | "x-starter" | "anchor";
export type PayoutStatus = "planned" | "signed" | "paid";

export interface Payout {
  id: number;
  account: string;
  /** A tier's id, `x-starter`, or `anchor:<day>`. */
  slot: string;
  kind: PayoutKind;
  handle: string | null;
  drops: bigint;
  memo: string;
  status: PayoutStatus;
  tx: string | null;
  /** The signed transaction, as JSON: what is rebroadcast. */
  txJson: string | null;
  nonce: number | null;
  validUntil: number | null;
  attempts: number;
  unclear: boolean;
  note: string | null;
  height: number | null;
}

/** The slot of the one X starter an account (and a handle) can ever get. */
export const X_STARTER_SLOT = "x-starter";

type Row = Record<string, unknown>;

const donation = (r: Row): Donation => ({
  id: r.id as number,
  txHash: r.tx_hash as string,
  logIndex: r.log_index as number,
  blockNumber: r.block_number as number,
  blockHash: r.block_hash as string,
  from: r.base_address as string,
  microUsdc: BigInt(r.micro_usdc as string),
  status: r.status as DonationStatus,
  final: r.final === 1,
  account: (r.account as string | null) ?? null,
});

const link = (r: Row): Link => ({ id: r.id as number, baseAddress: r.base_address as string, account: r.account as string, tx: r.tx as string, txHeight: r.tx_height as number, status: r.status as Link["status"], linkedAt: r.linked_at as number });

const payout = (r: Row): Payout => ({
  id: r.id as number,
  account: r.account as string,
  slot: r.slot as string,
  kind: r.kind as PayoutKind,
  handle: (r.handle as string | null) ?? null,
  drops: BigInt(r.drops as string),
  memo: r.memo as string,
  status: r.status as PayoutStatus,
  tx: (r.tx as string | null) ?? null,
  txJson: (r.tx_json as string | null) ?? null,
  nonce: (r.nonce as number | null) ?? null,
  validUntil: (r.valid_until as number | null) ?? null,
  attempts: r.attempts as number,
  unclear: r.unclear === 1,
  note: (r.note as string | null) ?? null,
  height: (r.height as number | null) ?? null,
});

const sum = (rows: Row[], column: string): bigint => rows.reduce((n, r) => n + BigInt(r[column] as string), 0n);

export class Store {
  private readonly db: DatabaseSync;
  private depth = 0;

  /**
   * Opens (or makes) the database at `path` (`:memory:` for tests). `exclusive` holds the file
   * for this process alone until `close`: a second service on the same file can't read or write
   * it, which is the point (two would each send).
   */
  constructor(
    path: string,
    readonly baseChainId: number,
    opts: { exclusive?: boolean } = {},
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    try {
      if (opts.exclusive) this.db.exec("PRAGMA locking_mode = EXCLUSIVE");
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      this.db.exec(SCHEMA);
    } catch (e) {
      this.db.close();
      if (/locked|busy/i.test((e as Error).message)) throw new Error(`${path} is in use by another donation service: run one, never two`);
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  private one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }

  /** Runs `f` in one transaction: all of its changes, or none. */
  txn<T>(f: () => T): T {
    if (this.depth++ === 0) this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = f();
      if (--this.depth === 0) this.db.exec("COMMIT");
      return out;
    } catch (e) {
      if (--this.depth === 0) this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // ---- meta

  get(key: string): string | undefined {
    return this.one("SELECT value FROM meta WHERE key = ?", key)?.value as string | undefined;
  }

  set(key: string, value: string | null): void {
    if (value === null) this.run("DELETE FROM meta WHERE key = ?", key);
    else this.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  // ---- the ledger

  /** Appends an entry and returns it. */
  append(type: LedgerType, data: LedgerData, at: number): LedgerEntry {
    return this.txn(() => {
      const head = this.ledgerHead();
      const text = canonical(data);
      const seq = head.seq + 1;
      const entry: LedgerEntry = { seq, at, type, data: text, prev: head.hash, hash: entryHash(head.hash, seq, at, type, text) };
      this.run("INSERT INTO ledger (seq, at, type, data, prev, hash) VALUES (?, ?, ?, ?, ?, ?)", seq, at, type, text, entry.prev, entry.hash);
      return entry;
    });
  }

  /** The newest entry's number and hash (0 and 64 zeros for an empty ledger). */
  ledgerHead(): { seq: number; hash: string } {
    const r = this.one("SELECT seq, hash FROM ledger ORDER BY seq DESC LIMIT 1");
    return r ? { seq: r.seq as number, hash: r.hash as string } : { seq: 0, hash: LEDGER_GENESIS };
  }

  /** Entries after `after`, oldest first, at most `limit`. */
  ledger(after = 0, limit = 1_000_000): LedgerEntry[] {
    return this.all("SELECT seq, at, type, data, prev, hash FROM ledger WHERE seq > ? ORDER BY seq LIMIT ?", after, limit) as unknown as LedgerEntry[];
  }

  // ---- the Base cursor and donations

  /** The next Base block to scan, and the hash of the block before it when it was scanned. */
  cursor(): { next: number; hash: string | null } | null {
    const next = this.get("base_next");
    return next === undefined ? null : { next: Number(next), hash: this.get("base_prev_hash") ?? null };
  }

  setCursor(next: number, prevHash: string | null): void {
    this.txn(() => {
      this.set("base_next", String(next));
      this.set("base_prev_hash", prevHash);
    });
  }

  /** Moves the cursor back to `block` if it is past it: those blocks are read again. */
  rewind(block: number): void {
    const c = this.cursor();
    if (c && c.next > block) this.setCursor(block, null);
  }

  /**
   * Records a scanned window: its donations (each once) and the cursor after it, together. A
   * donation already recorded that was dropped, or that now sits under another block hash (a
   * reorganization moved it), is seen again from the block it is in now (a credited one keeps its
   * credit).
   */
  ingest(logs: readonly DonationLog[], next: number, prevHash: string, now: number): number {
    return this.txn(() => {
      let added = 0;
      for (const l of logs) {
        const had = this.one("SELECT id, block_hash, status FROM donations WHERE chain_id = ? AND tx_hash = ? AND log_index = ?", this.baseChainId, l.txHash, l.logIndex);
        if (!had) {
          this.run("INSERT INTO donations (chain_id, tx_hash, log_index, block_number, block_hash, base_address, micro_usdc, status, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'seen', ?)", this.baseChainId, l.txHash, l.logIndex, l.blockNumber, l.blockHash, l.from, l.microUsdc.toString(), now);
          added++;
        } else if (had.status === "dropped" || had.status === "flagged" || had.block_hash !== l.blockHash) {
          this.run("UPDATE donations SET block_number = ?, block_hash = ?, final = 0, status = CASE status WHEN 'credited' THEN 'credited' ELSE 'seen' END WHERE id = ?", l.blockNumber, l.blockHash, had.id as number);
        }
      }
      this.setCursor(next, prevHash);
      return added;
    });
  }

  donations(status: DonationStatus): Donation[] {
    return this.all("SELECT * FROM donations WHERE status = ? ORDER BY id", status).map(donation);
  }

  /** Credited donations still inside the reorganization watch. */
  watched(): Donation[] {
    return this.all("SELECT * FROM donations WHERE status = 'credited' AND final = 0 ORDER BY id").map(donation);
  }

  private donationData(d: Donation): Record<string, string | number | null> {
    return { base_tx: d.txHash, log_index: d.logIndex, base_address: d.from, usdc: formatUsdc(d.microUsdc), micro_usdc: d.microUsdc.toString(), block: d.blockNumber, block_hash: d.blockHash };
  }

  /** A seen donation is confirmed: it counts from now on, and the ledger says so. */
  credit(d: Donation, now: number): void {
    this.txn(() => {
      if (this.run("UPDATE donations SET status = 'credited' WHERE id = ? AND status = 'seen'", d.id) === 1) this.append("donation", this.donationData(d), now);
    });
  }

  /** A seen donation's block is gone before it was credited: it never counted. */
  discard(d: Donation): void {
    this.run("UPDATE donations SET status = 'dropped' WHERE id = ? AND status = 'seen'", d.id);
  }

  /**
   * A credited donation's block is gone. `dropped`: nothing sent depended on it. `flagged`: a
   * send did; nothing is taken back, and the ledger keeps the flag.
   */
  reorged(d: Donation, outcome: "dropped" | "flagged", now: number): void {
    this.txn(() => {
      if (this.run("UPDATE donations SET status = ? WHERE id = ? AND status = 'credited'", outcome, d.id) === 1) this.append(outcome === "dropped" ? "donation_dropped" : "donation_flagged", { ...this.donationData(d), account: d.account }, now);
    });
  }

  markFinal(ids: readonly number[]): void {
    this.txn(() => {
      for (const id of ids) this.run("UPDATE donations SET final = 1 WHERE id = ?", id);
    });
  }

  /**
   * Gives every credited donation that has no account yet the account its Base address is linked
   * to now. Once given, a donation stays with that account for good: unlinking or linking the
   * address elsewhere moves only donations that come later, so no donation counts twice.
   */
  attribute(now: number): number {
    return this.txn(() => {
      const rows = this.all("SELECT d.*, l.account AS to_account FROM donations d JOIN links l ON l.base_address = d.base_address AND l.status = 'active' WHERE d.status = 'credited' AND d.account IS NULL ORDER BY d.id");
      for (const r of rows) {
        const d = donation(r);
        this.run("UPDATE donations SET account = ? WHERE id = ?", r.to_account as string, d.id);
        this.append("credit", { base_tx: d.txHash, log_index: d.logIndex, base_address: d.from, account: r.to_account as string, usdc: formatUsdc(d.microUsdc) }, now);
      }
      return rows.length;
    });
  }

  /** Micro-USDC of credited donations counted for `account`. */
  total(account: string): bigint {
    return sum(this.all("SELECT micro_usdc FROM donations WHERE account = ? AND status = 'credited'", account), "micro_usdc");
  }

  /** Micro-USDC of credited donations from `baseAddress` that no account has yet. */
  pending(baseAddress: string): bigint {
    return sum(this.all("SELECT micro_usdc FROM donations WHERE base_address = ? AND status = 'credited' AND account IS NULL", baseAddress), "micro_usdc");
  }

  /** Accounts that have credited donations, in the order of their first one. */
  donorAccounts(): string[] {
    return this.all("SELECT account FROM donations WHERE status = 'credited' AND account IS NOT NULL GROUP BY account ORDER BY MIN(id)").map((r) => r.account as string);
  }

  // ---- links

  newNonce(nonce: string, account: string, expiresAt: number, now: number): void {
    this.txn(() => {
      this.run("DELETE FROM nonces WHERE expires_at < ?", now - 86_400_000);
      this.run("INSERT INTO nonces (nonce, account, expires_at) VALUES (?, ?, ?)", nonce, account, expiresAt);
    });
  }

  nonce(nonce: string): { account: string; expiresAt: number; used: boolean } | null {
    const r = this.one("SELECT account, expires_at, used_at FROM nonces WHERE nonce = ?", nonce);
    return r ? { account: r.account as string, expiresAt: r.expires_at as number, used: r.used_at !== null } : null;
  }

  /** Nonces issued and still usable (for a cap on how many wait at once). */
  openNonces(now: number): number {
    return this.one("SELECT COUNT(*) AS n FROM nonces WHERE used_at IS NULL AND expires_at > ?", now)?.n as number;
  }

  activeLink(baseAddress: string): Link | null {
    const r = this.one("SELECT * FROM links WHERE base_address = ? AND status = 'active'", baseAddress);
    return r ? link(r) : null;
  }

  activeLinks(account: string): Link[] {
    return this.all("SELECT * FROM links WHERE account = ? AND status = 'active' ORDER BY id", account).map(link);
  }

  linkByTx(tx: string): Link | null {
    const r = this.one("SELECT * FROM links WHERE tx = ?", tx);
    return r ? link(r) : null;
  }

  /**
   * Records a verified link, in one step: its nonce is used up (throws if it already was), an
   * older link of the same Base address ends, and the address's waiting donations go to the
   * account.
   */
  addLink(l: { baseAddress: string; account: string; tx: string; txHeight: number; message: string; signature: string; signatureKind: string; nonce: string }, now: number): Link {
    return this.txn(() => {
      if (this.run("UPDATE nonces SET used_at = ? WHERE nonce = ? AND used_at IS NULL AND expires_at > ?", now, l.nonce, now) !== 1) throw new Error("that nonce was already used or has expired");
      const old = this.activeLink(l.baseAddress);
      if (old) this.endLink(old, "replaced", null, now);
      this.run("INSERT INTO links (base_address, account, tx, tx_height, message, signature, signature_kind, status, linked_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)", l.baseAddress, l.account, l.tx, l.txHeight, l.message, l.signature, l.signatureKind, now);
      this.append("link", { base_address: l.baseAddress, account: l.account, tx: l.tx, message: l.message, signature: l.signature, signature_kind: l.signatureKind }, now);
      this.attribute(now);
      return this.activeLink(l.baseAddress)!;
    });
  }

  /** Ends an active link: by the account's unlink record (`tx`), or because the address linked elsewhere. */
  endLink(l: Link, status: "unlinked" | "replaced", tx: string | null, now: number): void {
    this.txn(() => {
      if (this.run("UPDATE links SET status = ?, ended_at = ?, ended_tx = ? WHERE id = ? AND status = 'active'", status, now, tx, l.id) === 1) this.append("unlink", { base_address: l.baseAddress, account: l.account, tx, reason: status === "unlinked" ? "record" : "replaced" }, now);
    });
  }

  // ---- thank-you sends

  payouts(status: PayoutStatus): Payout[] {
    return this.all("SELECT * FROM payouts WHERE status = ? ORDER BY id", status).map(payout);
  }

  payout(id: number): Payout | null {
    const r = this.one("SELECT * FROM payouts WHERE id = ?", id);
    return r ? payout(r) : null;
  }

  payoutsOf(account: string): Payout[] {
    return this.all("SELECT * FROM payouts WHERE account = ? AND kind != 'anchor' ORDER BY id", account).map(payout);
  }

  /**
   * Reserves a send: the row that makes it the only one for its account and slot (and, for an X
   * starter, its handle). Returns whether this call made it; `false` means one was already there.
   */
  plan(p: { account: string; slot: string; kind: PayoutKind; handle?: string; drops: bigint; memo: string }, now: number): boolean {
    return this.run("INSERT OR IGNORE INTO payouts (account, slot, kind, handle, drops, memo, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'planned', ?)", p.account, p.slot, p.kind, p.handle ?? null, p.drops.toString(), p.memo, now) === 1;
  }

  /** Whether an X starter exists for this account, or for this handle. */
  starterTaken(account: string, handle: string): "account" | "handle" | null {
    if (this.one("SELECT 1 FROM payouts WHERE account = ? AND slot = ?", account, X_STARTER_SLOT)) return "account";
    if (this.one("SELECT 1 FROM payouts WHERE handle = ? AND slot = ?", handle, X_STARTER_SLOT)) return "handle";
    return null;
  }

  /** Forgets a send that was never signed (the donation it was for is gone). */
  unplan(id: number): void {
    this.run("DELETE FROM payouts WHERE id = ? AND status = 'planned'", id);
  }

  /**
   * Stores a send's signed transaction before it is broadcast. Only a planned row takes one:
   * a row that already holds a signed transaction throws, so nothing is ever signed over it.
   */
  signed(id: number, s: { tx: string; txJson: string; nonce: number; validUntil: number; day: string }): void {
    if (this.run("UPDATE payouts SET status = 'signed', tx = ?, tx_json = ?, nonce = ?, valid_until = ?, signed_day = ?, unclear = 0 WHERE id = ? AND status = 'planned'", s.tx, s.txJson, s.nonce, s.validUntil, s.day, id) !== 1) throw new Error(`send ${id} already holds a signed transaction: it is rebroadcast, never signed again`);
  }

  /** A signed send is final on the chain: recorded, and written to the ledger. */
  paid(p: Payout, height: number, now: number, fang: string): void {
    this.txn(() => {
      if (this.run("UPDATE payouts SET status = 'paid', height = ?, settled_at = ?, unclear = 0, note = NULL WHERE id = ? AND status = 'signed'", height, now, p.id) !== 1) return;
      if (p.kind === "anchor") this.append("anchor", { tx: p.tx, height, memo: p.memo }, now);
      else this.append("payout", { account: p.account, kind: p.kind, tier: p.kind === "tier" ? p.slot : null, handle: p.handle, fang, drops: p.drops.toString(), tx: p.tx, height, memo: p.memo }, now);
    });
  }

  /**
   * A signed transaction can never run (it failed in a block, or expired with its nonce unused):
   * the send goes back to planned, to be signed again.
   */
  voided(id: number, note: string): void {
    this.run("UPDATE payouts SET status = 'planned', tx = NULL, tx_json = NULL, nonce = NULL, valid_until = NULL, signed_day = NULL, unclear = 0, attempts = attempts + 1, note = ? WHERE id = ? AND status = 'signed'", note, id);
  }

  /** Notes why a signed send isn't settled yet; `unclear` marks one only a person can settle. */
  note(id: number, note: string, unclear = false): void {
    this.run("UPDATE payouts SET note = ?, unclear = ? WHERE id = ?", note, unclear ? 1 : 0, id);
  }

  /** Drops in tier sends for `account`: all of them, or only those signed or paid. */
  tierDrops(account: string, opts: { signedOnly?: boolean } = {}): bigint {
    return sum(this.all(`SELECT drops FROM payouts WHERE account = ? AND kind = 'tier'${opts.signedOnly ? " AND status != 'planned'" : ""}`, account), "drops");
  }

  /** The tier ids `account` has a send for. */
  tierSlots(account: string): Set<string> {
    return new Set(this.all("SELECT slot FROM payouts WHERE account = ? AND kind = 'tier'", account).map((r) => r.slot as string));
  }

  /** Drops signed on a UTC day (`YYYY-MM-DD`) and still signed or paid. */
  sentOn(day: string): bigint {
    return sum(this.all("SELECT drops FROM payouts WHERE signed_day = ? AND status != 'planned'", day), "drops");
  }

  // ---- for /status

  counts(): { donations: number; microUsdc: bigint; pendingMicroUsdc: bigint; links: number; payouts: number; drops: bigint; planned: number; signed: number; unclear: number } {
    const credited = this.all("SELECT micro_usdc, account FROM donations WHERE status = 'credited'");
    const paid = this.all("SELECT drops FROM payouts WHERE status = 'paid' AND kind != 'anchor'");
    const n = (sql: string) => this.one(sql)?.n as number;
    return {
      donations: credited.length,
      microUsdc: sum(credited, "micro_usdc"),
      pendingMicroUsdc: sum(credited.filter((r) => r.account === null), "micro_usdc"),
      links: n("SELECT COUNT(*) AS n FROM links WHERE status = 'active'"),
      payouts: paid.length,
      drops: sum(paid, "drops"),
      planned: n("SELECT COUNT(*) AS n FROM payouts WHERE status = 'planned'"),
      signed: n("SELECT COUNT(*) AS n FROM payouts WHERE status = 'signed'"),
      unclear: n("SELECT COUNT(*) AS n FROM payouts WHERE status = 'signed' AND unclear = 1"),
    };
  }
}
