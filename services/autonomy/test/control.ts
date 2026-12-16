// Phase 1 control plane tests: signed envelopes, halt kill switch, 30-day heartbeat,
// 48h/7d config timelocks, and 48h/6h veto window queue. Offline.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DAY_MS, HOUR_MS } from "../src/budget.js";
import {
  CONFIG_TIMELOCK_MS,
  ConfigTimelock,
  HEARTBEAT_MAX_AGE_MS,
  PAYEE_CHANGE_TIMELOCK_MS,
  PAYMENT_VETO_MS,
  POST_VETO_MS,
  VetoQueue,
  capModeByHeartbeat,
  checkHaltFile,
  checkHeartbeat,
  generateControlKeypair,
  signEnvelope,
  verifyEnvelope,
} from "../src/control.js";
import { tempDir } from "./fake.js";

const T0 = Date.parse("2026-12-16T12:00:00Z");

test("signed envelopes verify with the owner key and reject tampering or wrong keys", () => {
  const owner = generateControlKeypair();
  const other = generateControlKeypair();
  const env = signEnvelope({ kind: "heartbeat", at: T0 }, owner.privateKeyPem, owner.publicKeyPem);
  assert.equal(verifyEnvelope(env, owner.key).ok, true);
  // Tampering with payload fails.
  const tampered = { ...env, payload: { kind: "heartbeat", at: T0 + 1 } };
  assert.equal(verifyEnvelope(tampered, owner.key).ok, false);
  // Verifying against a different key fails.
  assert.equal(verifyEnvelope(env, other.key).ok, false);
  // Signature from another key fails.
  const forged = signEnvelope({ kind: "heartbeat", at: T0 }, other.privateKeyPem, other.publicKeyPem);
  assert.equal(verifyEnvelope(forged, owner.key).ok, false);
});

test("halt kill switch fails closed on valid, plain, or corrupt halt files", () => {
  const tmp = tempDir("autonomy-halt-");
  const owner = generateControlKeypair();
  const haltPath = join(tmp.dir, "halt.json");
  try {
    assert.equal(checkHaltFile(haltPath, owner.key).halted, false);
    // Plain emergency file (e.g. `touch halt.json`) still halts.
    writeFileSync(haltPath, "");
    const plain = checkHaltFile(haltPath, owner.key);
    assert.equal(plain.halted, true);
    assert.equal(plain.signed, false);
    // Corrupt JSON still halts.
    writeFileSync(haltPath, "{bad");
    assert.equal(checkHaltFile(haltPath, owner.key).halted, true);
    // Signed owner halt file halts with its recorded reason.
    const env = signEnvelope({ kind: "halt", reason: "operator review", at: T0 }, owner.privateKeyPem, owner.publicKeyPem);
    writeFileSync(haltPath, JSON.stringify(env));
    const signed = checkHaltFile(haltPath, owner.key);
    assert.deepEqual(signed, { halted: true, reason: "operator review", at: T0, signed: true });
  } finally {
    tmp.done();
  }
});

test("30-day dead-man heartbeat caps GREEN and YELLOW to RED when missing, invalid, or stale", () => {
  const tmp = tempDir("autonomy-hb-");
  const owner = generateControlKeypair();
  const hbPath = join(tmp.dir, "heartbeat.json");
  try {
    const missing = checkHeartbeat(hbPath, owner.key, T0);
    assert.equal(missing.alive, false);
    assert.equal(capModeByHeartbeat("GREEN", missing), "RED");
    assert.equal(capModeByHeartbeat("YELLOW", missing), "RED");
    assert.equal(capModeByHeartbeat("RED", missing), "RED");
    assert.equal(capModeByHeartbeat("ZERO", missing), "ZERO");

    const env = signEnvelope({ kind: "heartbeat", at: T0 }, owner.privateKeyPem, owner.publicKeyPem);
    writeFileSync(hbPath, JSON.stringify(env));
    const fresh = checkHeartbeat(hbPath, owner.key, T0 + 29 * DAY_MS);
    assert.equal(fresh.alive, true);
    assert.equal(capModeByHeartbeat("GREEN", fresh), "GREEN");

    const stale = checkHeartbeat(hbPath, owner.key, T0 + HEARTBEAT_MAX_AGE_MS + 1);
    assert.equal(stale.alive, false);
    assert.equal(capModeByHeartbeat("GREEN", stale), "RED");

    // A heartbeat stamped far in the future is refused.
    const future = signEnvelope({ kind: "heartbeat", at: T0 + HOUR_MS }, owner.privateKeyPem, owner.publicKeyPem);
    writeFileSync(hbPath, JSON.stringify(future));
    assert.equal(checkHeartbeat(hbPath, owner.key, T0).alive, false);
  } finally {
    tmp.done();
  }
});

test("config timelock enforces 48h for config changes, 7d for payee changes, and supports owner cancel", () => {
  const tmp = tempDir("autonomy-cfg-");
  const owner = generateControlKeypair();
  let now = T0;
  const tl = new ConfigTimelock(join(tmp.dir, "config-state.json"), owner.key, { now: () => now });
  try {
    const initial = signEnvelope({ kind: "config", version: 1 }, owner.privateKeyPem, owner.publicKeyPem);
    tl.init(initial);
    assert.throws(() => tl.init(initial), /already exists/);

    const update = signEnvelope({ kind: "config", version: 2 }, owner.privateKeyPem, owner.publicKeyPem);
    const s1 = tl.propose(update, "config");
    assert.equal(s1.pending?.activatesAt, T0 + CONFIG_TIMELOCK_MS);
    // Before 48h: does not activate.
    now = T0 + CONFIG_TIMELOCK_MS - 1;
    assert.equal(tl.tick({ halted: false }).activated, false);
    // At 48h while halted: still does not activate.
    now = T0 + CONFIG_TIMELOCK_MS;
    assert.equal(tl.tick({ halted: true }).activated, false);
    // Unhalted at 48h: activates.
    const res = tl.tick({ halted: false });
    assert.equal(res.activated, true);
    assert.equal(res.state.activeEnvelope.payload.version, 2);

    // Payee address change waits 7 days and can be cancelled by owner.
    const payeeUpdate = signEnvelope({ kind: "config", version: 3, payee: "0x1111111111111111111111111111111111111111" }, owner.privateKeyPem, owner.publicKeyPem);
    const s2 = tl.propose(payeeUpdate, "payee_change");
    assert.equal(s2.pending?.activatesAt, now + PAYEE_CHANGE_TIMELOCK_MS);
    now += 6 * DAY_MS;
    assert.equal(tl.tick({ halted: false }).activated, false);
    const cancel = signEnvelope({ kind: "cancel_config", digest: s2.pending!.digest }, owner.privateKeyPem, owner.publicKeyPem);
    const s3 = tl.cancel(cancel);
    assert.equal(s3.pending, null);
    assert.equal(s3.activeEnvelope.payload.version, 2);
  } finally {
    tmp.done();
  }
});

test("veto queue enforces 48h payment window, 6h post window, signed vetoes, and halt lock", () => {
  const tmp = tempDir("autonomy-veto-");
  const owner = generateControlKeypair();
  let now = T0;
  const q = new VetoQueue(join(tmp.dir, "veto.json"), owner.key, { now: () => now });
  try {
    const pay = q.enqueue({ id: "pay-1", kind: "payment", summary: "Agentgates VM A 14.40 USDC", digest: "sha256:aaa" });
    const post = q.enqueue({ id: "post-1", kind: "post", summary: "validators post", digest: "sha256:bbb" });
    assert.equal(pay.executesAt, T0 + PAYMENT_VETO_MS);
    assert.equal(post.executesAt, T0 + POST_VETO_MS);

    // Before 6h: nothing ready.
    now = T0 + POST_VETO_MS - 1;
    assert.deepEqual(q.ready({ halted: false }), []);
    assert.throws(() => q.markExecuted("post-1", { halted: false }), /not elapsed/);

    // At 6h: post is ready unless halted.
    now = T0 + POST_VETO_MS;
    assert.deepEqual(q.ready({ halted: true }), []);
    assert.deepEqual(q.ready({ halted: false }).map((i) => i.id), ["post-1"]);
    const donePost = q.markExecuted("post-1", { halted: false });
    assert.equal(donePost.status, "executed");

    // Owner vetoes pay-1 before 48h.
    const vetoEnv = signEnvelope({ kind: "veto", itemId: "pay-1", digest: "sha256:aaa", reason: "invoice changed" }, owner.privateKeyPem, owner.publicKeyPem);
    const vetoed = q.veto(vetoEnv);
    assert.equal(vetoed.status, "vetoed");
    assert.equal(vetoed.vetoReason, "invoice changed");

    // Past 48h: vetoed payment is never ready and cannot be executed.
    now = T0 + PAYMENT_VETO_MS + HOUR_MS;
    assert.deepEqual(q.ready({ halted: false }), []);
    assert.throws(() => q.markExecuted("pay-1", { halted: false }), /vetoed/);
  } finally {
    tmp.done();
  }
});
