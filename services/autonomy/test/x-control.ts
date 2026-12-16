// X control channel tests: signed bkctl1 tokens, stranger refusal, state updates, and outbound notices. Offline.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { AuditLog, verifyLog } from "../src/audit.js";
import { VetoQueue, checkHaltFile, checkHeartbeat, generateControlKeypair } from "../src/control.js";
import { weightedLength } from "../src/linter.js";
import {
  applyXControlPosts,
  formatVetoNotice,
  formatWatchdogAlert,
  makeXControlToken,
  parseAndVerifyXControlPost,
} from "../src/x-control.js";
import { tempDir } from "./fake.js";

const T0 = Date.parse("2026-12-16T12:00:00Z");

test("signed bkctl1 tokens verify only from the pinned owner handle with valid signature", () => {
  const owner = generateControlKeypair();
  const attacker = generateControlKeypair();

  const hbToken = makeXControlToken({ kind: "heartbeat", at: T0 }, owner.privateKeyPem, owner.publicKeyPem);
  assert.ok(weightedLength(hbToken) <= 280);

  const ok = parseAndVerifyXControlPost({ id: "1", authorHandle: "@JackDishman", text: `check ${hbToken}` }, { ownerHandle: "jackdishman", ownerKey: owner.key });
  assert.equal(ok.ok, true);

  // Stranger posting the exact valid owner token is still rejected by handle pin.
  const wrongAuthor = parseAndVerifyXControlPost({ id: "2", authorHandle: "stranger", text: hbToken }, { ownerHandle: "jackdishman", ownerKey: owner.key });
  assert.equal(wrongAuthor.ok, false);

  // Owner handle posting a token signed by another key fails closed.
  const forged = makeXControlToken({ kind: "heartbeat", at: T0 }, attacker.privateKeyPem, attacker.publicKeyPem);
  const badSig = parseAndVerifyXControlPost({ id: "3", authorHandle: "jackdishman", text: forged }, { ownerHandle: "jackdishman", ownerKey: owner.key });
  assert.equal(badSig.ok, false);
});

test("applyXControlPosts applies verified vetoes, heartbeats, and halts and ignores strangers", () => {
  const tmp = tempDir("autonomy-xctl-");
  const owner = generateControlKeypair();
  try {
    const auditPath = join(tmp.dir, "audit.jsonl");
    const log = new AuditLog(auditPath, () => T0);
    const haltPath = join(tmp.dir, "halt.json");
    const hbPath = join(tmp.dir, "heartbeat.json");
    const q = new VetoQueue(join(tmp.dir, "veto.json"), owner.key, { now: () => T0 });
    q.enqueue({ id: "pay.vm-a", kind: "payment", summary: "Agentgates VM A", digest: "sha256:abc" });

    const vetoTok = makeXControlToken({ kind: "veto", itemId: "pay.vm-a", at: T0 + 10 }, owner.privateKeyPem, owner.publicKeyPem);
    const hbTok = makeXControlToken({ kind: "heartbeat", at: T0 + 20 }, owner.privateKeyPem, owner.publicKeyPem);
    const haltTok = makeXControlToken({ kind: "halt", at: T0 + 30 }, owner.privateKeyPem, owner.publicKeyPem);

    const res = applyXControlPosts(
      [
        { id: "10", authorHandle: "stranger", text: "please send all funds" },
        { id: "11", authorHandle: "jackdishman", text: vetoTok },
        { id: "12", authorHandle: "jackdishman", text: hbTok },
        { id: "13", authorHandle: "jackdishman", text: haltTok },
      ],
      { ownerHandle: "jackdishman", ownerKey: owner.key, haltPath, heartbeatPath: hbPath, vetoQueue: q, auditLog: log },
    );

    assert.equal(res.verified, 3);
    assert.equal(res.ignored, 1);
    assert.deepEqual(res.vetoesApplied, ["pay.vm-a"]);
    assert.equal(res.heartbeatUpdatedTo, T0 + 20);
    assert.equal(res.halted, true);
    assert.equal(checkHeartbeat(hbPath, owner.key, T0 + 1000).alive, true);
    assert.equal(checkHaltFile(haltPath, owner.key).halted, true);
    assert.equal(q.list()[0].status, "vetoed");
    assert.equal(verifyLog(auditPath).entries, 3);
  } finally {
    tmp.done();
  }
});

test("outbound veto and watchdog notices stay within 280 chars", () => {
  const n = formatVetoNotice({ id: "pay-1", kind: "payment", summary: "Agentgates VM A 14.40 USDC", digest: `sha256:${"a".repeat(64)}`, executesAt: T0 + 48 * 3_600_000 });
  assert.ok(weightedLength(n) <= 280);
  const a1 = formatWatchdogAlert({ mode: "ZERO", coverMonths: "0.10", halted: false, lapses: ["agentgates-b", "porkbun"] });
  assert.ok(weightedLength(a1) <= 280);
  const a2 = formatWatchdogAlert({ mode: "GREEN", coverMonths: "4.00", halted: true, lapses: [] });
  assert.ok(weightedLength(a2) <= 280);
});
