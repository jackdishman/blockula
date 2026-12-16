// Model drafting hook tests: fact-pack-only prompts, v1 inference receipts logged into the
// hash-chained audit log, discard-never-repair on lint or fact-check failures. Offline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AuditLog, parseLog, verifyLog } from "../src/audit.js";
import { buildDraftPrompt, draftWithReceipt } from "../src/drafter.js";
import { FactChecker } from "../src/factcheck.js";
import { buildFactPack } from "../src/facts.js";
import { verifyReceipt } from "../src/receipt.js";
import { fakeNode, fakeRepo, tempDir } from "./fake.js";

const T0 = Date.parse("2026-12-16T12:00:00Z");

test("model draft logs a verifiable v1 inference receipt into the audit log and passes lint + two-node fact check", async () => {
  const repo = fakeRepo();
  const tmp = tempDir("autonomy-drafter-");
  try {
    const nodes = [fakeNode("node-a"), fakeNode("node-b")];
    const pack = await buildFactPack(nodes[0], { chainId: "blockula-demo-2", repoRoot: repo.root, now: T0 });
    const checker = new FactChecker({ nodes, chainId: "blockula-demo-2", repoRoot: repo.root });
    const auditPath = join(tmp.dir, "audit.jsonl");
    const log = new AuditLog(auditPath, () => T0);

    const output = JSON.stringify({
      id: "validators-model",
      text: "9 validators sign Blockula blocks right now. Check them at https://demo.blockula.app/api/validators. Setup steps live in docs/BECOME-A-VALIDATOR.md",
      claims: [
        { id: "validators", span: "9", value: 9, source: { kind: "chain", endpoint: "/api/validators", path: "active.length" } },
        { id: "guide", span: "docs/BECOME-A-VALIDATOR.md", value: "docs/BECOME-A-VALIDATOR.md", source: { kind: "repo", file: "docs/BECOME-A-VALIDATOR.md", what: "path_exists" } },
      ],
    });
    const params = { max_tokens: 256, temperature: "0.2" };

    const res = await draftWithReceipt({
      pack,
      topic: "validators",
      callModel: async () => ({ model: "test/model-1", provider: "mock", output, params, requestId: "req-42" }),
      auditLog: log,
      checker,
      now: () => T0,
    });

    assert.equal(res.accepted, true);
    assert.equal(res.parseError, null);
    assert.deepEqual(res.lint, []);
    assert.equal(res.factCheck?.ok, true);

    // Receipt verifies against the exact prompt, output, params, and recorded digest.
    const prompt = buildDraftPrompt(pack, "validators");
    const check = verifyReceipt(res.receipt, { prompt, output, params, digest: res.receiptDigest });
    assert.equal(check.ok, true);

    // Audit log holds the receipt entry and its hash chain verifies cleanly.
    const entries = parseLog(readFileSync(auditPath, "utf8"));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].type, "inference_receipt");
    const logged = JSON.parse(entries[0].data) as { digest: string; topic: string };
    assert.equal(logged.digest, res.receiptDigest);
    assert.equal(logged.topic, "validators");
    assert.equal(verifyLog(auditPath).entries, 1);
  } finally {
    repo.done();
    tmp.done();
  }
});

test("model drafts that break lint rules, hallucinate numbers, or return bad JSON are discarded and still receipted", async () => {
  const repo = fakeRepo();
  const tmp = tempDir("autonomy-drafter-fail-");
  try {
    const nodes = [fakeNode("node-a"), fakeNode("node-b")];
    const pack = await buildFactPack(nodes[0], { chainId: "blockula-demo-2", repoRoot: repo.root, now: T0 });
    const checker = new FactChecker({ nodes, chainId: "blockula-demo-2", repoRoot: repo.root });
    const auditPath = join(tmp.dir, "audit.jsonl");
    const log = new AuditLog(auditPath, () => T0);

    // 1. Hallucinated validator count fails two-node fact check.
    const hallucinated = JSON.stringify({
      id: "bad-count",
      text: "99 validators sign Blockula blocks right now. Check them at https://demo.blockula.app/api/validators. Setup steps live in docs/BECOME-A-VALIDATOR.md",
      claims: [
        { id: "validators", span: "99", value: 99, source: { kind: "chain", endpoint: "/api/validators", path: "active.length" } },
        { id: "guide", span: "docs/BECOME-A-VALIDATOR.md", value: "docs/BECOME-A-VALIDATOR.md", source: { kind: "repo", file: "docs/BECOME-A-VALIDATOR.md", what: "path_exists" } },
      ],
    });
    const r1 = await draftWithReceipt({
      pack,
      topic: "validators",
      callModel: async () => ({ model: "test/model-1", provider: "mock", output: hallucinated, params: { max_tokens: 256 }, requestId: "req-1" }),
      auditLog: log,
      checker,
      now: () => T0,
    });
    assert.equal(r1.accepted, false);
    assert.equal(r1.factCheck?.ok, false);

    // 2. Marketing adjective fails linter.
    const hyped = JSON.stringify({
      id: "hyped",
      text: "9 revolutionary validators sign Blockula blocks right now. Check them at https://demo.blockula.app/api/validators. Setup steps live in docs/BECOME-A-VALIDATOR.md",
      claims: [
        { id: "validators", span: "9", value: 9, source: { kind: "chain", endpoint: "/api/validators", path: "active.length" } },
        { id: "guide", span: "docs/BECOME-A-VALIDATOR.md", value: "docs/BECOME-A-VALIDATOR.md", source: { kind: "repo", file: "docs/BECOME-A-VALIDATOR.md", what: "path_exists" } },
      ],
    });
    const r2 = await draftWithReceipt({
      pack,
      topic: "validators",
      callModel: async () => ({ model: "test/model-1", provider: "mock", output: hyped, params: { max_tokens: 256 }, requestId: "req-2" }),
      auditLog: log,
      checker,
      now: () => T0 + 1,
    });
    assert.equal(r2.accepted, false);
    assert.ok(r2.lint.some((v) => v.rule === "marketing"));

    // 3. Invalid JSON is rejected safely and still logged.
    const r3 = await draftWithReceipt({
      pack,
      topic: "validators",
      callModel: async () => ({ model: "test/model-1", provider: "mock", output: "not json", params: { max_tokens: 256 }, requestId: null }),
      auditLog: log,
      checker,
      now: () => T0 + 2,
    });
    assert.equal(r3.accepted, false);
    assert.match(r3.parseError ?? "", /valid JSON/);
    assert.equal(verifyLog(auditPath).entries, 3);
  } finally {
    repo.done();
    tmp.done();
  }
});
