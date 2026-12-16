// Posting coordinator tests: P0 shadow, P1 veto window, release cooldown, deletion pause, and P3->P1 rollback. Offline.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AuditLog } from "../src/audit.js";
import { HOUR_MS } from "../src/budget.js";
import { POST_VETO_MS, VetoQueue, generateControlKeypair } from "../src/control.js";
import { buildDrafts } from "../src/drafts.js";
import { FactChecker } from "../src/factcheck.js";
import { buildFactPack } from "../src/facts.js";
import { DELETE_PAUSE_MS, PostingCoordinator, RELEASE_COOLDOWN_MS, type XApiClient } from "../src/poster.js";
import { XGuard, initCounters } from "../src/xguard.js";
import { fakeNode, fakeRepo, tempDir } from "./fake.js";

const T0 = Date.parse("2026-12-16T12:00:00Z");

function fakeX(): { client: XApiClient; posted: string[]; deleted: string[] } {
  const posted: string[] = [];
  const deleted: string[] = [];
  let seq = 100;
  return {
    posted,
    deleted,
    client: {
      async createPost(text) {
        posted.push(text);
        return { id: String(++seq) };
      },
      async deletePost(id) {
        deleted.push(id);
      },
      async listUserPosts() {
        return [];
      },
    },
  };
}

test("PostingCoordinator enforces P0 shadow, P1 6h veto window, release cooldown, and 24h delete pause + rollback", async () => {
  const repo = fakeRepo();
  const tmp = tempDir("autonomy-poster-");
  const owner = generateControlKeypair();
  let now = T0;
  try {
    const nodes = [fakeNode("node-a"), fakeNode("node-b")];
    const pack = await buildFactPack(nodes[0], { chainId: "blockula-demo-2", repoRoot: repo.root, now: T0 });
    const drafts = buildDrafts(pack);
    const checker = new FactChecker({ nodes, chainId: "blockula-demo-2", repoRoot: repo.root });
    const log = new AuditLog(join(tmp.dir, "audit.jsonl"), () => now);
    const xCfg = join(tmp.dir, "x-guard.json");
    const xCounters = join(tmp.dir, "x-counters.json");
    writeFileSync(
      xCfg,
      JSON.stringify({ v: 1, phase: 3, maxPostsPerDay: 3, minMinutesBetweenPosts: 240, maxApiCallsPerDay: 20, maxApiCallsPerMonth: 300, maxEstimatedSpendUsdPerMonth: "5.00", costPerCallUsd: { post: "0.05", delete: "0.02", read: "0.01" } }),
    );
    initCounters(xCounters, T0);
    const xGuard = new XGuard({ configPath: xCfg, counterPath: xCounters, now: () => now, phaseCeiling: 3 });
    const x = fakeX();
    const q = new VetoQueue(join(tmp.dir, "veto.json"), owner.key, { now: () => now });

    // Phase 0 refuses everything.
    const p0 = new PostingCoordinator({
      statePath: join(tmp.dir, "p0.json"),
      closersPath: join(tmp.dir, "closers0.json"),
      initialPhase: 0,
      xGuard,
      xClient: x.client,
      vetoQueue: q,
      checker,
      auditLog: log,
      now: () => now,
    });
    assert.equal((await p0.submitDraft(drafts[0], { mode: "GREEN", halted: false, fromModel: false })).status, "refused");

    // P1 queues into 6-hour veto window, posts notice on X, and publishes after 6h.
    const p1 = new PostingCoordinator({
      statePath: join(tmp.dir, "p1.json"),
      closersPath: join(tmp.dir, "closers1.json"),
      initialPhase: 1,
      xGuard,
      xClient: x.client,
      vetoQueue: q,
      checker,
      auditLog: log,
      now: () => now,
    });
    // RED refuses model drafts.
    assert.equal((await p1.submitDraft(drafts[0], { mode: "RED", halted: false, fromModel: true })).status, "refused");
    // Release tag starts 30-min cooldown.
    p1.recordReleaseTag(now);
    assert.equal((await p1.submitDraft(drafts[0], { mode: "GREEN", halted: false, fromModel: false })).status, "refused");
    now += RELEASE_COOLDOWN_MS + 1;

    const queued = await p1.submitDraft(drafts[0], { mode: "GREEN", halted: false, fromModel: false });
    assert.equal(queued.status, "queued");
    assert.equal(x.posted.length, 1); // veto notice posted on X

    now += POST_VETO_MS + HOUR_MS;
    const flushed = await p1.flushReady({ mode: "GREEN", halted: false });
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].status, "posted");
    assert.equal(x.posted.length, 2);

    // P3 rule-breach deletion pauses for 24h and rolls back to P1.
    const p3 = new PostingCoordinator({
      statePath: join(tmp.dir, "p3.json"),
      closersPath: join(tmp.dir, "closers3.json"),
      initialPhase: 3,
      xGuard,
      xClient: x.client,
      vetoQueue: q,
      checker,
      auditLog: log,
      now: () => now,
    });
    const del = await p3.deletePost("102", "factual error", { ruleBreach: true });
    assert.equal(del.deleted, true);
    assert.equal((await p3.submitDraft(drafts[1], { mode: "GREEN", halted: false, fromModel: false })).status, "refused");
    now += DELETE_PAUSE_MS + 1;
    // Now rolled back to P1, so submitDraft queues instead of posting immediately.
    const afterRollback = await p3.submitDraft(drafts[1], { mode: "GREEN", halted: false, fromModel: false });
    assert.equal(afterRollback.status, "queued");
  } finally {
    repo.done();
    tmp.done();
  }
});
