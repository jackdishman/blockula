/**
 * X control channel for @BlockulaChain (owner decision 2026-12-16):
 * - Outbound: deterministic template notices for veto windows, ZERO-mode alerts, and halts
 *   (no model, no untrusted text, <=280 weighted chars).
 * - Inbound: compact cryptographically signed owner control tokens (`bkctl1.…`) read strictly
 *   by code from the pinned owner X handle (never passed to a model) and verified against
 *   `ControlKey` via `verifyEnvelope` before applying vetoes, heartbeats, or halts.
 */
import type { AuditData, AuditLog } from "./audit.js";
import type { Mode } from "./budget.js";
import {
  signEnvelope,
  verifyEd25519,
  verifyEnvelope,
  type ControlKey,
  type ControlVerifier,
  type SignedEnvelope,
  type VetoItem,
  type VetoQueue,
} from "./control.js";
import { readJson, writeAtomic } from "./files.js";
import { weightedLength } from "./linter.js";

export const X_CONTROL_PREFIX = "bkctl1";

export type XControlPayload =
  | { kind: "heartbeat"; at: number }
  | { kind: "halt"; at: number; reason: string }
  | { kind: "veto"; itemId: string; at: number; reason: string };

export interface XPost {
  id: string;
  authorHandle: string;
  text: string;
  createdAt?: string;
}

const ITEM_ID = /^[a-zA-Z0-9._-]{1,64}$/;
const WHOLE_MS = /^\d{10,16}$/;
const SIG_HEX = /^[0-9a-f]{64,512}$/;

/**
 * Encodes and signs a compact single-line control token for the owner to post on X:
 *   bkctl1.heartbeat.<atMs>.<sigHex>
 *   bkctl1.halt.<atMs>.<sigHex>
 *   bkctl1.veto.<itemId>.<atMs>.<sigHex>
 */
export function makeXControlToken(
  input: { kind: "heartbeat"; at: number } | { kind: "halt"; at: number } | { kind: "veto"; itemId: string; at: number },
  privateKeyPem: string,
  publicKeyPem: string,
): string {
  if (!Number.isSafeInteger(input.at) || input.at <= 0) throw new Error("at must be a positive integer ms timestamp");
  let payload: XControlPayload;
  if (input.kind === "heartbeat") {
    payload = { kind: "heartbeat", at: input.at };
  } else if (input.kind === "halt") {
    payload = { kind: "halt", at: input.at, reason: "owner X halt" };
  } else {
    if (!ITEM_ID.test(input.itemId)) throw new Error("invalid veto itemId");
    payload = { kind: "veto", itemId: input.itemId, at: input.at, reason: "owner X veto" };
  }
  const env = signEnvelope(payload, privateKeyPem, publicKeyPem);
  const token =
    input.kind === "veto"
      ? `${X_CONTROL_PREFIX}.veto.${input.itemId}.${input.at}.${env.sig}`
      : `${X_CONTROL_PREFIX}.${input.kind}.${input.at}.${env.sig}`;
  if (weightedLength(token) > 280) throw new Error("X control token exceeds 280 characters");
  return token;
}

const normalizeHandle = (h: string) => h.trim().replace(/^@/, "").toLowerCase();

export type ParsedXControl =
  | { ok: true; postId: string; payload: XControlPayload; envelope: SignedEnvelope<XControlPayload> }
  | { ok: false; postId: string; reason: string };

/**
 * Parses and cryptographically verifies one X post as an owner control action.
 * Fails closed on wrong author, missing/malformed token, or invalid signature.
 */
export function parseAndVerifyXControlPost(
  post: XPost,
  opts: { ownerHandle: string; ownerKey: ControlKey; verifier?: ControlVerifier },
): ParsedXControl {
  const fail = (reason: string): ParsedXControl => ({ ok: false, postId: post.id, reason });
  if (normalizeHandle(post.authorHandle) !== normalizeHandle(opts.ownerHandle)) {
    return fail(`author @${normalizeHandle(post.authorHandle)} is not pinned owner @${normalizeHandle(opts.ownerHandle)}`);
  }
  const match = /\bbkctl1\.[a-z0-9._-]+\b/.exec(post.text);
  if (!match) return fail("no bkctl1 control token in post");
  const parts = match[0].split(".");
  let payload: XControlPayload;
  let sig: string;

  if (parts.length === 4 && (parts[1] === "heartbeat" || parts[1] === "halt")) {
    if (!WHOLE_MS.test(parts[2]) || !SIG_HEX.test(parts[3])) return fail("malformed timestamp or signature");
    const at = Number(parts[2]);
    if (!Number.isSafeInteger(at)) return fail("timestamp out of safe integer range");
    payload = parts[1] === "heartbeat" ? { kind: "heartbeat", at } : { kind: "halt", at, reason: "owner X halt" };
    sig = parts[3];
  } else if (parts.length >= 5 && parts[1] === "veto") {
    // itemId itself may contain dots, so read from the end: last is sig, second-to-last is at.
    sig = parts[parts.length - 1];
    const atStr = parts[parts.length - 2];
    const itemId = parts.slice(2, -2).join(".");
    if (!ITEM_ID.test(itemId) || !WHOLE_MS.test(atStr) || !SIG_HEX.test(sig)) return fail("malformed veto token");
    const at = Number(atStr);
    if (!Number.isSafeInteger(at)) return fail("timestamp out of safe integer range");
    payload = { kind: "veto", itemId, at, reason: "owner X veto" };
  } else {
    return fail("unknown bkctl1 token format");
  }

  const envelope: SignedEnvelope<XControlPayload> = {
    v: 1,
    alg: opts.ownerKey.alg,
    keyId: opts.ownerKey.keyId,
    payload,
    sig,
  };
  const checked = verifyEnvelope<XControlPayload>(envelope, opts.ownerKey, opts.verifier ?? verifyEd25519);
  if (!checked.ok) return fail(`signature rejected: ${checked.reason}`);
  return { ok: true, postId: post.id, payload, envelope: checked.envelope };
}

export interface AppliedXControlSummary {
  verified: number;
  ignored: number;
  vetoesApplied: string[];
  heartbeatUpdatedTo: number | null;
  halted: boolean;
}

/**
 * Applies verified owner X control posts to local state files (`halt.json`, `heartbeat.json`,
 * `VetoQueue`) and records every verified action in `auditLog`.
 */
export function applyXControlPosts(
  posts: readonly XPost[],
  opts: {
    ownerHandle: string;
    ownerKey: ControlKey;
    haltPath: string;
    heartbeatPath: string;
    vetoQueue: VetoQueue;
    auditLog: AuditLog;
    verifier?: ControlVerifier;
  },
): AppliedXControlSummary {
  let verified = 0;
  let ignored = 0;
  const vetoesApplied: string[] = [];
  let heartbeatUpdatedTo: number | null = null;
  let halted = false;

  // Read current heartbeat timestamp so an older post never overwrites a newer heartbeat.
  let currentHbAt = -1;
  try {
    const existing = readJson(opts.heartbeatPath) as { payload?: { at?: number } } | undefined;
    if (existing?.payload && typeof existing.payload.at === "number") currentHbAt = existing.payload.at;
  } catch {
    /* corrupt heartbeat will be replaced by a valid signed one */
  }

  for (const post of posts) {
    const res = parseAndVerifyXControlPost(post, { ownerHandle: opts.ownerHandle, ownerKey: opts.ownerKey, verifier: opts.verifier });
    if (!res.ok) {
      ignored++;
      continue;
    }
    verified++;
    const { payload, envelope } = res;
    if (payload.kind === "halt") {
      writeAtomic(opts.haltPath, JSON.stringify(envelope, null, 2) + "\n");
      halted = true;
      opts.auditLog.append("x_control_halt", { post_id: post.id, at: payload.at } as AuditData);
    } else if (payload.kind === "heartbeat") {
      if (payload.at > currentHbAt) {
        writeAtomic(opts.heartbeatPath, JSON.stringify(envelope, null, 2) + "\n");
        currentHbAt = payload.at;
        heartbeatUpdatedTo = payload.at;
        opts.auditLog.append("x_control_heartbeat", { post_id: post.id, at: payload.at } as AuditData);
      }
    } else if (payload.kind === "veto") {
      try {
        opts.vetoQueue.veto(envelope);
        vetoesApplied.push(payload.itemId);
        opts.auditLog.append("x_control_veto", { post_id: post.id, item_id: payload.itemId, at: payload.at } as AuditData);
      } catch {
        /* already vetoed, executed, or unknown item id */
      }
    }
  }

  return { verified, ignored, vetoesApplied, heartbeatUpdatedTo, halted };
}

// ---- Deterministic outbound notices for @BlockulaChain ----

const isoShort = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Deterministic notice announcing an item entering its veto window on X (<=280 chars). */
export function formatVetoNotice(item: Pick<VetoItem, "id" | "kind" | "summary" | "digest" | "executesAt">): string {
  const shortDigest = item.digest.replace(/^sha256:/, "").slice(0, 12);
  const cleanSummary = item.summary.replace(/[\r\n]+/g, " ").trim().slice(0, 90);
  const text = `Autonomy notice: queued ${item.kind} ${item.id} (${cleanSummary}, digest ${shortDigest}). Executes after ${isoShort(item.executesAt)} unless vetoed. Plan: docs/AUTONOMY.md`;
  if (weightedLength(text) > 280) return text.slice(0, 277) + "...";
  return text;
}

/** Deterministic watchdog status alert for ZERO mode or kill-switch halt (<=280 chars). */
export function formatWatchdogAlert(input: { mode: Mode; coverMonths: string; halted: boolean; lapses: readonly string[] }): string {
  if (input.halted) {
    return "Autonomy status: halted by kill switch. Posting, model calls, payments and PR work are paused. Details: docs/AUTONOMY.md at github.com/jackdishman/blockula";
  }
  const lapseText = input.lapses.length > 0 ? ` May lapse: ${input.lapses.slice(0, 3).join(", ")}.` : "";
  const text = `Autonomy status: mode ${input.mode} (${input.coverMonths} months cover). Non-tier-1 spend, posting and model calls paused.${lapseText} Rules: docs/AUTONOMY.md`;
  if (weightedLength(text) > 280) return text.slice(0, 277) + "...";
  return text;
}
