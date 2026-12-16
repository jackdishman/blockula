/**
 * Posting pipeline coordinator (P0 -> P1 -> P2 -> P3) and X API v2 client.
 *
 * Every outbound X call passes through `XGuard.authorize(...)` first (which keeps live posting
 * shut in Phase 0 via `phase: 0` and `CODE_PHASE_CEILING = 0`).
 * Enforces:
 * - Mode caps: GREEN <= 3/day, YELLOW <= 2/day, RED <= 1/day (template only), ZERO = 0.
 * - Release-tag cooldown: no post within 30 minutes of a release tag.
 * - Deletion pause: 24-hour pause after any post deletion.
 * - Veto windows: P1 = 6h, P2 = 1h, P3 = 0h.
 * - Automatic rollback to P1 on any rule breach.
 */
import type { AuditData, AuditLog } from "./audit.js";
import { HOUR_MS, type Mode } from "./budget.js";
import { POST_VETO_MS, payloadDigest, type VetoQueue } from "./control.js";
import type { Draft } from "./drafts.js";
import type { FactChecker } from "./factcheck.js";
import { isRecord, readJson, writeAtomic } from "./files.js";
import { closerOf, lint, type LintOptions } from "./linter.js";
import { readCloserHistory, type CloserHistory } from "./shadow.js";
import { formatVetoNotice, type XPost } from "./x-control.js";
import type { XGuard } from "./xguard.js";

export const RELEASE_COOLDOWN_MS = 30 * 60_000;
export const DELETE_PAUSE_MS = 24 * HOUR_MS;
export const P2_VETO_MS = 1 * HOUR_MS;

export type PostingPhase = 0 | 1 | 2 | 3;

export interface XApiClient {
  createPost(text: string): Promise<{ id: string }>;
  deletePost(id: string): Promise<void>;
  listUserPosts(userId: string, sinceId?: string): Promise<XPost[]>;
}

/**
 * Minimal X API v2 client over fetch. Credentials are read via callback per call and never
 * included in error messages or logs.
 */
export function httpXClient(opts: {
  getBearerToken: () => string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): XApiClient {
  const base = (opts.baseUrl ?? "https://api.x.com/2").replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  async function req(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    const token = opts.getBearerToken();
    if (!token) throw new Error("X API token is empty");
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new Error(`X API ${method} ${path} failed (${(e as Error).name})`);
    }
    if (!res.ok) throw new Error(`X API ${method} ${path} answered ${res.status}`);
    if (res.status === 204) return {};
    try {
      return await res.json();
    } catch {
      throw new Error(`X API ${method} ${path} returned non-JSON`);
    }
  }

  return {
    async createPost(text) {
      const json = (await req("POST", "/tweets", { text })) as { data?: { id?: string } };
      if (!json?.data?.id) throw new Error("X API createPost returned no tweet id");
      return { id: String(json.data.id) };
    },
    async deletePost(id) {
      if (!/^\d{1,30}$/.test(id)) throw new Error("invalid X post id");
      await req("DELETE", `/tweets/${id}`);
    },
    async listUserPosts(userId, sinceId) {
      if (!/^\d{1,30}$/.test(userId)) throw new Error("invalid X user id");
      const q = new URLSearchParams({ max_results: "20", "tweet.fields": "created_at", expansions: "author_id", "user.fields": "username" });
      if (sinceId && /^\d{1,30}$/.test(sinceId)) q.set("since_id", sinceId);
      const json = (await req("GET", `/users/${userId}/tweets?${q.toString()}`)) as {
        data?: { id: string; text: string; created_at?: string; author_id?: string }[];
        includes?: { users?: { id: string; username: string }[] };
      };
      const users = new Map((json.includes?.users ?? []).map((u) => [u.id, u.username]));
      return (json.data ?? []).map((t) => ({
        id: String(t.id),
        authorHandle: users.get(t.author_id ?? "") ?? "",
        text: String(t.text),
        createdAt: t.created_at,
      }));
    },
  };
}

export interface PosterState {
  v: 1;
  effectivePhase: PostingPhase;
  pausedUntil: number | null;
  lastReleaseTagAt: number | null;
  postsTodayDay: string;
  postsToday: number;
  queuedTexts: Record<string, { text: string; closer: string }>;
}

const MODE_POST_CAP: Record<Mode, number> = { GREEN: 3, YELLOW: 2, RED: 1, ZERO: 0 };

function loadPosterState(path: string, initialPhase: PostingPhase, now: number): PosterState {
  const raw = readJson(path);
  const day = new Date(now).toISOString().slice(0, 10);
  if (raw === undefined) {
    return { v: 1, effectivePhase: initialPhase, pausedUntil: null, lastReleaseTagAt: null, postsTodayDay: day, postsToday: 0, queuedTexts: {} };
  }
  if (!isRecord(raw) || raw.v !== 1 || typeof raw.effectivePhase !== "number" || ![0, 1, 2, 3].includes(raw.effectivePhase)) {
    throw new Error("poster state file is corrupt");
  }
  return raw as unknown as PosterState;
}

export type QueuePostOutcome =
  | { status: "posted"; postId: string; draftId: string }
  | { status: "queued"; itemId: string; executesAt: number; noticeSent: boolean }
  | { status: "refused"; reason: string };

export class PostingCoordinator {
  private readonly now: () => number;

  constructor(
    private readonly opts: {
      statePath: string;
      closersPath: string;
      initialPhase: PostingPhase;
      xGuard: XGuard;
      xClient: XApiClient;
      vetoQueue: VetoQueue;
      checker: FactChecker;
      auditLog: AuditLog;
      lintOptions?: Omit<LintOptions, "closerHistory">;
      now?: () => number;
    },
  ) {
    this.now = opts.now ?? Date.now;
  }

  private save(state: PosterState): void {
    writeAtomic(this.opts.statePath, JSON.stringify(state, null, 2) + "\n");
  }

  /** Records a release tag timestamp, activating the 30-minute posting cooldown. */
  recordReleaseTag(at: number = this.now()): void {
    const s = loadPosterState(this.opts.statePath, this.opts.initialPhase, at);
    this.save({ ...s, lastReleaseTagAt: at });
    this.opts.auditLog.append("release_tag_cooldown", { at, until: at + RELEASE_COOLDOWN_MS } as AuditData);
  }

  /**
   * Deletes an erroneous post (guarded by XGuard), activates a 24-hour posting pause,
   * and if `ruleBreach` is true drops P2/P3 back to P1.
   */
  async deletePost(postId: string, reason: string, opts: { ruleBreach: boolean }): Promise<{ deleted: boolean; detail: string }> {
    const now = this.now();
    const s = loadPosterState(this.opts.statePath, this.opts.initialPhase, now);
    const guard = this.opts.xGuard.authorize("delete");
    if (!guard.allowed) return { deleted: false, detail: `X guard refused delete (${guard.reason}): ${guard.detail}` };
    await this.opts.xClient.deletePost(postId);
    const nextPhase: PostingPhase = opts.ruleBreach && s.effectivePhase > 1 ? 1 : s.effectivePhase;
    this.save({ ...s, effectivePhase: nextPhase, pausedUntil: now + DELETE_PAUSE_MS });
    this.opts.auditLog.append("post_deleted", {
      post_id: postId,
      reason,
      rule_breach: opts.ruleBreach,
      next_phase: nextPhase,
      paused_until: now + DELETE_PAUSE_MS,
    } as AuditData);
    return { deleted: true, detail: `deleted ${postId}; paused until ${new Date(now + DELETE_PAUSE_MS).toISOString()}` };
  }

  /** Submits a draft into the posting pipeline (lint -> fact-check -> mode/cooldown -> veto/post). */
  async submitDraft(draft: Draft, ctx: { mode: Mode; halted: boolean; fromModel: boolean }): Promise<QueuePostOutcome> {
    const now = this.now();
    const s = loadPosterState(this.opts.statePath, this.opts.initialPhase, now);
    const day = new Date(now).toISOString().slice(0, 10);
    const postsToday = s.postsTodayDay === day ? s.postsToday : 0;

    if (ctx.halted) return { status: "refused", reason: "kill switch active" };
    if (s.effectivePhase === 0) return { status: "refused", reason: "phase 0 (shadow): posting is disabled" };
    if (s.pausedUntil !== null && now < s.pausedUntil) return { status: "refused", reason: "24-hour post-deletion pause active" };
    if (s.lastReleaseTagAt !== null && now - s.lastReleaseTagAt < RELEASE_COOLDOWN_MS) {
      return { status: "refused", reason: "within 30-minute release-tag cooldown" };
    }
    if (ctx.mode === "RED" && ctx.fromModel) return { status: "refused", reason: "mode RED allows template drafts only" };

    const phaseCap = s.effectivePhase === 1 ? 1 : 3;
    const dailyCap = Math.min(phaseCap, MODE_POST_CAP[ctx.mode]);
    if (dailyCap <= 0) return { status: "refused", reason: `mode ${ctx.mode} allows no posting` };
    if (postsToday >= dailyCap) return { status: "refused", reason: `daily post limit reached (${postsToday}/${dailyCap})` };

    const history = readCloserHistory(this.opts.closersPath);
    const violations = lint(draft, { ...this.opts.lintOptions, closerHistory: history });
    if (violations.length > 0) return { status: "refused", reason: `lint failed: ${violations.map((v) => v.rule).join(", ")}` };

    const check = await this.opts.checker.check(draft);
    if (!check.ok) return { status: "refused", reason: `fact check failed: ${check.failures.join("; ")}` };

    const closer = closerOf(draft.text);

    // P3 posts immediately (behind XGuard); P1 (6h) and P2 (1h) queue into the veto window.
    if (s.effectivePhase === 3) {
      return this.publishNow(draft.id, draft.text, closer, s, day, postsToday);
    }

    const windowMs = s.effectivePhase === 1 ? POST_VETO_MS : P2_VETO_MS;
    const itemId = `post-${draft.id}-${now}`;
    const digest = payloadDigest({ id: draft.id, text: draft.text });
    const item = this.opts.vetoQueue.enqueue({ id: itemId, kind: "post", summary: draft.text.slice(0, 80), digest, windowMs });

    const nextState: PosterState = {
      ...s,
      postsTodayDay: day,
      postsToday,
      queuedTexts: { ...s.queuedTexts, [itemId]: { text: draft.text, closer } },
    };
    this.save(nextState);

    // Announce the veto window on X through XGuard if allowed.
    let noticeSent = false;
    const noticeGuard = this.opts.xGuard.authorize("post");
    if (noticeGuard.allowed) {
      await this.opts.xClient.createPost(formatVetoNotice(item));
      noticeSent = true;
    }

    this.opts.auditLog.append("post_queued", { item_id: itemId, draft_id: draft.id, executes_at: item.executesAt, notice_sent: noticeSent } as AuditData);
    return { status: "queued", itemId, executesAt: item.executesAt, noticeSent };
  }

  /** Publishes any queued posts whose veto window has elapsed without owner veto. */
  async flushReady(ctx: { mode: Mode; halted: boolean }): Promise<QueuePostOutcome[]> {
    const now = this.now();
    const s = loadPosterState(this.opts.statePath, this.opts.initialPhase, now);
    if (ctx.halted || s.effectivePhase === 0) return [];
    if (s.pausedUntil !== null && now < s.pausedUntil) return [];
    const day = new Date(now).toISOString().slice(0, 10);
    let postsToday = s.postsTodayDay === day ? s.postsToday : 0;
    const results: QueuePostOutcome[] = [];

    for (const item of this.opts.vetoQueue.ready({ halted: ctx.halted })) {
      if (item.kind !== "post") continue;
      const saved = s.queuedTexts[item.id];
      if (!saved) continue;
      const out = await this.publishNow(item.id, saved.text, saved.closer, s, day, postsToday);
      results.push(out);
      if (out.status === "posted") {
        this.opts.vetoQueue.markExecuted(item.id, { halted: ctx.halted });
        postsToday++;
        delete s.queuedTexts[item.id];
        this.save({ ...s, postsTodayDay: day, postsToday });
      }
    }
    return results;
  }

  private async publishNow(draftId: string, text: string, closer: string, state: PosterState, day: string, postsToday: number): Promise<QueuePostOutcome> {
    const decision = this.opts.xGuard.authorize("post");
    if (!decision.allowed) return { status: "refused", reason: `X guard refused (${decision.reason}): ${decision.detail}` };
    const posted = await this.opts.xClient.createPost(text);
    const history = readCloserHistory(this.opts.closersPath);
    const nextHistory: CloserHistory = { v: 1, closers: [...history, closer] };
    writeAtomic(this.opts.closersPath, JSON.stringify(nextHistory, null, 2) + "\n");
    this.save({ ...state, postsTodayDay: day, postsToday: postsToday + 1 });
    this.opts.auditLog.append("post_published", { draft_id: draftId, post_id: posted.id, closer } as AuditData);
    return { status: "posted", postId: posted.id, draftId };
  }
}
