/**
 * Phase 1 control plane: owner-signed envelopes, config change timelocks, the halt kill switch,
 * the 30-day dead-man heartbeat, and the veto window queue for payments (48h) and posts (6h).
 *
 * Everything here is fail-closed and deterministic. No model is in any path.
 * Default signatures use Node's built-in Ed25519 (zero extra dependencies) with a pluggable
 * verifier so ML-DSA-65 or EIP-191 can be used when the owner chooses the production signing key.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { canonical, type AuditData } from "./audit.js";
import { DAY_MS, HOUR_MS, type Mode } from "./budget.js";
import { isRecord, readJson, writeAtomic } from "./files.js";

export const CONTROL_DOMAIN = "blockula autonomy control v1\n";
export const CONFIG_TIMELOCK_MS = 48 * HOUR_MS;
export const PAYEE_CHANGE_TIMELOCK_MS = 7 * DAY_MS;
export const PAYMENT_VETO_MS = 48 * HOUR_MS;
export const POST_VETO_MS = 6 * HOUR_MS;
export const HEARTBEAT_MAX_AGE_MS = 30 * DAY_MS;
export const MAX_FUTURE_SKEW_MS = 5 * 60_000;

export interface ControlKey {
  alg: string;
  keyId: string;
  /** PEM-encoded public key for Ed25519, or hex/text for a custom verifier. */
  publicKey: string;
}

export interface SignedEnvelope<T extends AuditData = AuditData> {
  v: 1;
  alg: string;
  keyId: string;
  payload: T;
  /** Hex-encoded signature over CONTROL_DOMAIN + canonical(payload). */
  sig: string;
}

export type ControlVerifier = (message: Uint8Array, sigHex: string, key: ControlKey) => boolean;

/** Canonical bytes signed by an owner control envelope. */
export function controlMessage(payload: AuditData): Uint8Array {
  return Buffer.from(CONTROL_DOMAIN + canonical(payload), "utf8");
}

/** SHA-256 hex digest of a payload's canonical JSON. */
export function payloadDigest(payload: AuditData): string {
  return `sha256:${createHash("sha256").update(canonical(payload), "utf8").digest("hex")}`;
}

/** Derives a stable key id from an Ed25519 public key PEM (SHA-256 of its SPKI DER bytes). */
export function ed25519KeyId(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex");
}

/** Generates an Ed25519 owner keypair for offline tests or operator setup. */
export function generateControlKeypair(): { publicKeyPem: string; privateKeyPem: string; key: ControlKey } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }) as string;
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  return { publicKeyPem, privateKeyPem, key: { alg: "ed25519", keyId: ed25519KeyId(publicKeyPem), publicKey: publicKeyPem } };
}

/** Signs a canonical payload with an Ed25519 private key PEM. */
export function signEnvelope<T extends AuditData>(payload: T, privateKeyPem: string, publicKeyPem: string): SignedEnvelope<T> {
  const priv: KeyObject = createPrivateKey(privateKeyPem);
  const msg = controlMessage(payload);
  const sig = sign(null, msg, priv).toString("hex");
  return { v: 1, alg: "ed25519", keyId: ed25519KeyId(publicKeyPem), payload, sig };
}

const HEX = /^[0-9a-f]+$/;

/** Default Ed25519 verifier using node:crypto. */
export const verifyEd25519: ControlVerifier = (message, sigHex, key) => {
  if (key.alg !== "ed25519" || !HEX.test(sigHex) || sigHex.length !== 128) return false;
  try {
    const pub = createPublicKey(key.publicKey);
    return verify(null, message, pub, Buffer.from(sigHex, "hex"));
  } catch {
    return false;
  }
};

/** Checks envelope structure and signature against the trusted owner key. Fails closed. */
export function verifyEnvelope<T extends AuditData>(raw: unknown, ownerKey: ControlKey, verifier: ControlVerifier = verifyEd25519): { ok: true; envelope: SignedEnvelope<T> } | { ok: false; reason: string } {
  if (!isRecord(raw) || raw.v !== 1) return { ok: false, reason: "envelope must be {\"v\":1,…}" };
  if (raw.alg !== ownerKey.alg) return { ok: false, reason: `unexpected signature algorithm ${JSON.stringify(raw.alg)}` };
  if (raw.keyId !== ownerKey.keyId) return { ok: false, reason: "envelope keyId does not match the trusted owner key" };
  if (typeof raw.sig !== "string" || !HEX.test(raw.sig) || raw.sig.length === 0 || raw.sig.length % 2 !== 0) return { ok: false, reason: "envelope signature is not valid hex" };
  if (!isRecord(raw.payload)) return { ok: false, reason: "envelope payload must be an object" };
  let msg: Uint8Array;
  try {
    msg = controlMessage(raw.payload as AuditData);
  } catch (e) {
    return { ok: false, reason: `payload is not canonical JSON: ${(e as Error).message}` };
  }
  if (!verifier(msg, raw.sig, ownerKey)) return { ok: false, reason: "signature verification failed" };
  return { ok: true, envelope: raw as unknown as SignedEnvelope<T> };
}

// ---- Kill switch (halt file) ----

export interface HaltStatus {
  halted: boolean;
  reason: string;
  at: number | null;
  signed: boolean;
}

/**
 * Checks the runner's halt file. Fail-closed:
 * - Absent file: not halted.
 * - Valid owner-signed halt envelope: halted with its reason.
 * - Present but unreadable, corrupt, or unsigned (e.g. emergency `touch halt`): STILL HALTED,
 *   so tampering with a halt file can never unhalt the runner.
 */
export function checkHaltFile(path: string, ownerKey: ControlKey, verifier: ControlVerifier = verifyEd25519): HaltStatus {
  if (!existsSync(path)) return { halted: false, reason: "running", at: null, signed: false };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { halted: true, reason: "halt file is present (plain or unreadable: failing closed)", at: null, signed: false };
  }
  const checked = verifyEnvelope(raw, ownerKey, verifier);
  if (!checked.ok) return { halted: true, reason: `halt file is present with invalid signature (${checked.reason}: failing closed)`, at: null, signed: false };
  const p = checked.envelope.payload;
  if (p.kind !== "halt" || typeof p.reason !== "string" || typeof p.at !== "number" || !Number.isSafeInteger(p.at)) {
    return { halted: true, reason: "halt file is present with malformed payload (failing closed)", at: null, signed: false };
  }
  return { halted: true, reason: p.reason, at: p.at, signed: true };
}

// ---- Dead-man owner heartbeat (30 days -> drop to RED) ----

export interface HeartbeatStatus {
  alive: boolean;
  lastAt: number | null;
  ageMs: number | null;
  reason: string;
}

const MODE_RANK: Record<Mode, number> = { ZERO: 0, RED: 1, YELLOW: 2, GREEN: 3 };

/** Verifies the signed owner heartbeat file. Missing, invalid, future or >30d old fails closed. */
export function checkHeartbeat(path: string, ownerKey: ControlKey, now: number, verifier: ControlVerifier = verifyEd25519): HeartbeatStatus {
  let raw: unknown;
  try {
    raw = readJson(path);
  } catch {
    return { alive: false, lastAt: null, ageMs: null, reason: "heartbeat file is corrupt" };
  }
  if (raw === undefined) return { alive: false, lastAt: null, ageMs: null, reason: "heartbeat file is missing" };
  const checked = verifyEnvelope(raw, ownerKey, verifier);
  if (!checked.ok) return { alive: false, lastAt: null, ageMs: null, reason: `invalid heartbeat signature: ${checked.reason}` };
  const p = checked.envelope.payload;
  if (p.kind !== "heartbeat" || typeof p.at !== "number" || !Number.isSafeInteger(p.at) || p.at < 0) {
    return { alive: false, lastAt: null, ageMs: null, reason: "heartbeat payload is malformed" };
  }
  if (p.at > now + MAX_FUTURE_SKEW_MS) return { alive: false, lastAt: p.at, ageMs: null, reason: "heartbeat timestamp is in the future" };
  const ageMs = Math.max(0, now - p.at);
  if (ageMs > HEARTBEAT_MAX_AGE_MS) return { alive: false, lastAt: p.at, ageMs, reason: `owner heartbeat expired (${Math.floor(ageMs / DAY_MS)} days old, limit 30)` };
  return { alive: true, lastAt: p.at, ageMs, reason: "owner heartbeat current" };
}

/** With no valid owner heartbeat in 30 days, GREEN and YELLOW drop to RED. */
export function capModeByHeartbeat(mode: Mode, heartbeat: HeartbeatStatus): Mode {
  if (heartbeat.alive) return mode;
  return MODE_RANK[mode] > MODE_RANK.RED ? "RED" : mode;
}

// ---- Signed config with timelock (48h general, 7d payee address change) ----

export type ConfigChangeKind = "config" | "payee_change";

export interface PendingConfig {
  kind: ConfigChangeKind;
  proposedAt: number;
  activatesAt: number;
  digest: string;
  envelope: SignedEnvelope;
}

export interface ConfigTimelockState {
  v: 1;
  activeDigest: string;
  activeEnvelope: SignedEnvelope;
  pending: PendingConfig | null;
  lastSeenAt: number;
}

/**
 * Manages owner-signed config activation with mandatory delays:
 * - General config changes wait 48 hours.
 * - Payee address changes wait 7 days.
 * Refuses unsigned changes, clock regressions, or premature activation.
 */
export class ConfigTimelock {
  private readonly now: () => number;
  private readonly verifier: ControlVerifier;

  constructor(
    private readonly statePath: string,
    private readonly ownerKey: ControlKey,
    opts: { now?: () => number; verifier?: ControlVerifier } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.verifier = opts.verifier ?? verifyEd25519;
  }

  /** Initializes state once with an owner-signed initial config. Refuses to overwrite existing state. */
  init(initialEnvelope: SignedEnvelope): ConfigTimelockState {
    if (existsSync(this.statePath)) throw new Error("config timelock state already exists");
    const checked = verifyEnvelope(initialEnvelope, this.ownerKey, this.verifier);
    if (!checked.ok) throw new Error(`initial config rejected: ${checked.reason}`);
    const state: ConfigTimelockState = {
      v: 1,
      activeDigest: payloadDigest(checked.envelope.payload),
      activeEnvelope: checked.envelope,
      pending: null,
      lastSeenAt: this.now(),
    };
    writeAtomic(this.statePath, JSON.stringify(state, null, 2) + "\n");
    return state;
  }

  load(): ConfigTimelockState {
    const raw = readJson(this.statePath);
    if (!isRecord(raw) || raw.v !== 1 || typeof raw.activeDigest !== "string" || typeof raw.lastSeenAt !== "number" || !Number.isSafeInteger(raw.lastSeenAt)) {
      throw new Error("config timelock state is missing or corrupt");
    }
    const active = verifyEnvelope(raw.activeEnvelope, this.ownerKey, this.verifier);
    if (!active.ok || payloadDigest(active.envelope.payload) !== raw.activeDigest) {
      throw new Error("active config failed signature or digest verification");
    }
    let pending: PendingConfig | null = null;
    if (raw.pending !== null) {
      if (!isRecord(raw.pending)) throw new Error("pending config is corrupt");
      const p = raw.pending;
      if ((p.kind !== "config" && p.kind !== "payee_change") || typeof p.proposedAt !== "number" || typeof p.activatesAt !== "number" || typeof p.digest !== "string") {
        throw new Error("pending config metadata is corrupt");
      }
      const checked = verifyEnvelope(p.envelope, this.ownerKey, this.verifier);
      if (!checked.ok || payloadDigest(checked.envelope.payload) !== p.digest) {
        throw new Error("pending config failed signature or digest verification");
      }
      pending = { kind: p.kind, proposedAt: p.proposedAt, activatesAt: p.activatesAt, digest: p.digest, envelope: checked.envelope };
    }
    return { v: 1, activeDigest: raw.activeDigest, activeEnvelope: active.envelope, pending, lastSeenAt: raw.lastSeenAt };
  }

  /** Queues a signed config update behind its mandatory timelock (48h or 7d for payee changes). */
  propose(nextEnvelope: SignedEnvelope, kind: ConfigChangeKind): ConfigTimelockState {
    const state = this.load();
    const now = this.now();
    if (now < state.lastSeenAt) throw new Error("clock moved backwards: refusing config change");
    const checked = verifyEnvelope(nextEnvelope, this.ownerKey, this.verifier);
    if (!checked.ok) throw new Error(`proposed config rejected: ${checked.reason}`);
    const delay = kind === "payee_change" ? PAYEE_CHANGE_TIMELOCK_MS : CONFIG_TIMELOCK_MS;
    const next: ConfigTimelockState = {
      ...state,
      pending: { kind, proposedAt: now, activatesAt: now + delay, digest: payloadDigest(checked.envelope.payload), envelope: checked.envelope },
      lastSeenAt: now,
    };
    writeAtomic(this.statePath, JSON.stringify(next, null, 2) + "\n");
    return next;
  }

  /** Cancels a pending config change with an owner-signed cancel envelope naming its digest. */
  cancel(cancelEnvelope: SignedEnvelope): ConfigTimelockState {
    const state = this.load();
    const now = this.now();
    if (now < state.lastSeenAt) throw new Error("clock moved backwards: refusing cancel");
    const checked = verifyEnvelope(cancelEnvelope, this.ownerKey, this.verifier);
    if (!checked.ok) throw new Error(`cancel rejected: ${checked.reason}`);
    const p = checked.envelope.payload;
    if (p.kind !== "cancel_config" || state.pending === null || p.digest !== state.pending.digest) {
      throw new Error("cancel envelope does not match the pending config digest");
    }
    const next: ConfigTimelockState = { ...state, pending: null, lastSeenAt: now };
    writeAtomic(this.statePath, JSON.stringify(next, null, 2) + "\n");
    return next;
  }

  /** Activates a pending config if and only if its timelock has elapsed and the runner is not halted. */
  tick(opts: { halted: boolean }): { state: ConfigTimelockState; activated: boolean } {
    const state = this.load();
    const now = this.now();
    if (now < state.lastSeenAt) throw new Error("clock moved backwards: refusing timelock tick");
    if (opts.halted || state.pending === null || now < state.pending.activatesAt) {
      return { state, activated: false };
    }
    const next: ConfigTimelockState = {
      v: 1,
      activeDigest: state.pending.digest,
      activeEnvelope: state.pending.envelope,
      pending: null,
      lastSeenAt: now,
    };
    writeAtomic(this.statePath, JSON.stringify(next, null, 2) + "\n");
    return { state: next, activated: true };
  }
}

// ---- Veto window queue (48h for Phase 1 payments, 6h for Phase 1 posts) ----

export type VetoItemKind = "payment" | "post";
export type VetoItemStatus = "pending" | "vetoed" | "executed";

export interface VetoItem {
  id: string;
  kind: VetoItemKind;
  summary: string;
  digest: string;
  queuedAt: number;
  executesAt: number;
  status: VetoItemStatus;
  vetoReason: string | null;
  resolvedAt: number | null;
}

interface VetoStore {
  v: 1;
  lastSeenAt: number;
  items: VetoItem[];
}

export class VetoQueue {
  private readonly now: () => number;
  private readonly verifier: ControlVerifier;

  constructor(
    private readonly path: string,
    private readonly ownerKey: ControlKey,
    opts: { now?: () => number; verifier?: ControlVerifier } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.verifier = opts.verifier ?? verifyEd25519;
  }

  private load(): VetoStore {
    const raw = readJson(this.path);
    if (raw === undefined) return { v: 1, lastSeenAt: 0, items: [] };
    if (!isRecord(raw) || raw.v !== 1 || typeof raw.lastSeenAt !== "number" || !Number.isSafeInteger(raw.lastSeenAt) || !Array.isArray(raw.items)) {
      throw new Error("veto queue file is corrupt");
    }
    return raw as unknown as VetoStore;
  }

  private save(store: VetoStore): void {
    writeAtomic(this.path, JSON.stringify(store, null, 2) + "\n");
  }

  /** Enqueues a payment (48h default) or post (6h default) into the veto window. */
  enqueue(input: { id: string; kind: VetoItemKind; summary: string; digest: string; windowMs?: number }): VetoItem {
    const store = this.load();
    const now = this.now();
    if (now < store.lastSeenAt) throw new Error("clock moved backwards: refusing enqueue");
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(input.id)) throw new Error("invalid veto item id");
    if (store.items.some((i) => i.id === input.id)) throw new Error(`veto item ${input.id} already exists`);
    const minWindow = input.kind === "payment" ? PAYMENT_VETO_MS : POST_VETO_MS;
    const windowMs = input.windowMs ?? minWindow;
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) throw new Error("windowMs must be a positive whole number");
    const item: VetoItem = {
      id: input.id,
      kind: input.kind,
      summary: input.summary,
      digest: input.digest,
      queuedAt: now,
      executesAt: now + windowMs,
      status: "pending",
      vetoReason: null,
      resolvedAt: null,
    };
    this.save({ v: 1, lastSeenAt: now, items: [...store.items, item] });
    return item;
  }

  /** Applies an owner-signed veto to a pending item before execution. */
  veto(vetoEnvelope: SignedEnvelope): VetoItem {
    const store = this.load();
    const now = this.now();
    if (now < store.lastSeenAt) throw new Error("clock moved backwards: refusing veto");
    const checked = verifyEnvelope(vetoEnvelope, this.ownerKey, this.verifier);
    if (!checked.ok) throw new Error(`veto rejected: ${checked.reason}`);
    const p = checked.envelope.payload;
    if (p.kind !== "veto" || typeof p.itemId !== "string" || typeof p.reason !== "string") {
      throw new Error("veto payload must have kind \"veto\", itemId and reason");
    }
    const idx = store.items.findIndex((i) => i.id === p.itemId);
    if (idx === -1) throw new Error(`veto item ${p.itemId} not found`);
    const item = store.items[idx];
    if (item.status !== "pending") throw new Error(`veto item ${p.itemId} is already ${item.status}`);
    if (p.digest !== undefined && p.digest !== item.digest) throw new Error("veto digest does not match queued item");
    const updated: VetoItem = { ...item, status: "vetoed", vetoReason: p.reason, resolvedAt: now };
    const items = [...store.items];
    items[idx] = updated;
    this.save({ v: 1, lastSeenAt: now, items });
    return updated;
  }

  /** Returns items whose veto window has elapsed. Returns nothing if halted or clock regressed. */
  ready(opts: { halted: boolean }): VetoItem[] {
    if (opts.halted) return [];
    const store = this.load();
    const now = this.now();
    if (now < store.lastSeenAt) return [];
    return store.items.filter((i) => i.status === "pending" && now >= i.executesAt);
  }

  /** Marks a ready item as executed. Refuses if halted, vetoed, or window has not elapsed. */
  markExecuted(id: string, opts: { halted: boolean }): VetoItem {
    if (opts.halted) throw new Error("runner is halted: refusing execution");
    const store = this.load();
    const now = this.now();
    if (now < store.lastSeenAt) throw new Error("clock moved backwards: refusing execution");
    const idx = store.items.findIndex((i) => i.id === id);
    if (idx === -1) throw new Error(`veto item ${id} not found`);
    const item = store.items[idx];
    if (item.status !== "pending") throw new Error(`veto item ${id} is ${item.status}, not pending`);
    if (now < item.executesAt) throw new Error(`veto window for ${id} has not elapsed yet`);
    const updated: VetoItem = { ...item, status: "executed", resolvedAt: now };
    const items = [...store.items];
    items[idx] = updated;
    this.save({ v: 1, lastSeenAt: now, items });
    return updated;
  }

  list(): VetoItem[] {
    return this.load().items;
  }
}
