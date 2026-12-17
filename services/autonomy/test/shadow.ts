// One whole shadow run, offline: the report, the audit log, the state it keeps, and the proof
// that nothing was paid, posted or sent.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseLog, verifyLog } from "../src/audit.js";
import { loadObligations } from "../src/budget.js";
import { lint } from "../src/linter.js";
import { markPosted, parseAutonomyConfig, runShadow, statePaths, type ShadowDeps } from "../src/shadow.js";
import { fakeBase, fakeNode, fakeRepo, tempDir, type FakeBase, type FakeChain } from "./fake.js";

const PACKAGE = new URL("..", import.meta.url).pathname;
const CONFIG = parseAutonomyConfig(JSON.parse(readFileSync(join(PACKAGE, "config", "autonomy.json"), "utf8")));
const NOW = Date.parse("2026-12-13T12:00:00Z");
const HOUR = 3_600_000;

function world(opts: { base?: [FakeBase, FakeBase]; chain?: [FakeChain, FakeChain]; nodes?: number } = {}) {
  const repo = fakeRepo();
  const out = tempDir("autonomy-out-");
  const base = [fakeBase("base-a", opts.base?.[0]), fakeBase("base-b", opts.base?.[1])] as const;
  const nodes = [fakeNode("node-a", opts.chain?.[0]), fakeNode("node-b", opts.chain?.[1])].slice(0, opts.nodes ?? 2);
  const deps: ShadowDeps = { now: NOW, config: CONFIG, obligations: loadObligations(join(PACKAGE, "config", "obligations.json")), baseRpcs: [base[0], base[1]], nodes, repoRoot: repo.root, outDir: out.dir, stateDir: join(out.dir, "state"), xGuardConfigPath: join(PACKAGE, "config", "x-guard.json") };
  return { deps, base, nodes, out: out.dir, paths: statePaths(deps.stateDir), done: () => (repo.done(), out.done()) };
}

test("the checked-in config names the pinned chain, two nodes, two Base endpoints and the treasury", () => {
  assert.equal(CONFIG.chainId, "blockula-demo-2");
  assert.equal(CONFIG.nodes.length, 2);
  assert.notEqual(new URL(CONFIG.nodes[0]).host, new URL(CONFIG.nodes[1]).host);
  assert.equal(CONFIG.base.rpcs.length, 2);
  assert.deepEqual([CONFIG.base.chainId, CONFIG.base.treasury, CONFIG.base.usdc, CONFIG.base.confirmations], [8453, "0xbbd310F34D3c36Ba47960f68618870FbA551B4B3", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 30]);
  assert.throws(() => parseAutonomyConfig({ v: 1, chainId: "x" }), /needs nodes/);
});

test("a shadow run at 21 USDC: RED, tier 1 would be paid, four drafts pass, and nothing is paid or posted", async () => {
  const w = world();
  try {
    const r = await runShadow(w.deps);
    assert.deepEqual([r.phase, r.paid, r.posted, r.transactionsSent], [0, "0", 0, 0]);
    assert.equal(r.balance?.usdc, "21.00");
    assert.deepEqual([r.budget?.coverMonths, r.budget?.mode, r.budget?.openrouter.monthlyUsd, r.budget?.wouldPayUsd, r.budget?.heldUsd, r.budget?.paidUsd], ["0.53", "RED", "0.00", "19.40", "1.60", "0.00"]);
    assert.deepEqual(r.budget?.bills.filter((b) => b.action === "would_pay").map((b) => b.id), ["fly-demo", "agentgates-a"]);
    assert.deepEqual(r.drafts.map((d) => [d.id, d.passes]), [["validators", true], ["release", true], ["pulse", true], ["hunts", true]]);
    assert.deepEqual([r.draftsPassing, r.draftsFailing], [4, 0]);
    // The guard refused every draft, and no counter file was made.
    assert.ok(r.drafts.every((d) => d.xGuard.allowed === false && d.xGuard.reason === "shadow"));
    assert.ok(r.xGuard.decisions.every((d) => !d.allowed && d.reason === "shadow"));
    assert.ok(!existsSync(w.paths.xCounters));

    // Only reads went out: four JSON-RPC read methods and GETs of three endpoints.
    for (const b of w.base) assert.deepEqual([...new Set(b.calls)].sort(), ["eth_blockNumber", "eth_call", "eth_chainId", "eth_getBlockByNumber"]);
    for (const n of w.nodes) assert.deepEqual([...new Set(n.calls)].sort(), ["/api/hunts?status=open&limit=500", "/api/status", "/api/validators"]);

    // The files: both reports, the state, and an audit log whose chain holds.
    assert.deepEqual(readdirSync(w.out).sort(), ["report.json", "report.md", "state"]);
    assert.deepEqual(readdirSync(w.deps.stateDir).sort(), ["audit.jsonl", "budget-state.json"]);
    assert.deepEqual(JSON.parse(readFileSync(join(w.out, "report.json"), "utf8")), JSON.parse(JSON.stringify(r)));
    const entries = parseLog(readFileSync(w.paths.audit, "utf8"));
    assert.deepEqual(entries.map((e) => e.type), ["run_start", "balance", "budget", "fact_pack", "draft", "draft", "draft", "draft", "x_guard", "run_end"]);
    assert.deepEqual(verifyLog(w.paths.audit), { entries: 10, head: r.audit.head });
    assert.deepEqual(JSON.parse(entries.at(-1)!.data), { drafts_failing: 0, drafts_passing: 4, paid: "0", posted: 0, report_sha256: (JSON.parse(entries.at(-1)!.data) as { report_sha256: string }).report_sha256, transactions_sent: 0 });

    const md = readFileSync(join(w.out, "report.md"), "utf8");
    for (const part of ["Nothing was paid, posted, signed or sent.", "21.00", "0.53 months", "| Mode | RED |", "OpenRouter budget a month | 0.00 USD", "would pay", "unfunded", "4 drafts: 4 passing, 0 failing", "X guard: refused (shadow)", "Every call is refused", "Paid by this run | 0.00 USD"]) assert.ok(md.includes(part), part);
    // The report is prose for the owner: it follows the same wording rules as the docs.
    assert.ok(!/[–—]/.test(md));
    assert.ok(!/investor|mainnet|contract/i.test(md));
  } finally {
    w.done();
  }
});

test("Base endpoints that disagree: the balance goes unread, no runway is computed, and the run still reports", async () => {
  const w = world({ base: [{}, { microUsdc: 900_000_000n }] });
  try {
    const r = await runShadow(w.deps);
    assert.equal(r.balance, null);
    assert.equal(r.budget, null);
    assert.match(r.balanceError ?? "", /disagree on the balance/);
    assert.ok(!existsSync(w.paths.budget));
    assert.equal(r.draftsPassing, 4);
    assert.match(readFileSync(join(w.out, "report.md"), "utf8"), /The balance was not read, so no runway was computed/);
    assert.ok(parseLog(readFileSync(w.paths.audit, "utf8")).some((e) => e.type === "balance_unread"));
    // The same when two endpoints aren't configured at all.
    const none = await runShadow({ ...w.deps, baseRpcs: null });
    assert.match(none.balanceError ?? "", /aren't configured/);
  } finally {
    w.done();
  }
});

test("nodes that disagree, or a second node that is unset, fail the chain drafts and pass none of them", async () => {
  const split = world({ chain: [{}, { validators: 8, active7d: 300 }] });
  try {
    const r = await runShadow(split.deps);
    assert.deepEqual(r.drafts.map((d) => [d.id, d.passes]), [["validators", false], ["release", true], ["pulse", false], ["hunts", true]]);
    assert.match(readFileSync(join(split.out, "report.md"), "utf8"), /the two nodes disagree on validators \(9 and 8\)/);
  } finally {
    split.done();
  }
  const single = world({ nodes: 1 });
  try {
    const r = await runShadow(single.deps);
    assert.deepEqual(r.drafts.filter((d) => d.passes).map((d) => d.id), ["release"]);
    assert.ok(r.drafts.filter((d) => !d.passes).every((d) => /needs two nodes/.test(d.factCheck.failures[0])));
  } finally {
    single.done();
  }
});

test("a node that holds only part of the pulse week: the report says which node, and why", async () => {
  // The drafting node holds two days: the pulse draft counts the past day, and the report says why.
  const pruned = world({ chain: [{ windows: { "7d": false, "1d": true }, historyFrom: 1_397_297 }, {}] });
  try {
    const r = await runShadow(pruned.deps);
    const pulse = r.drafts.find((d) => d.id === "pulse")!;
    assert.ok(pulse.passes && /in the past day/.test(pulse.text));
    assert.match(readFileSync(join(pruned.out, "report.md"), "utf8"), /Facts that couldn't be read:\n\n- node-a's 7d pulse window is incomplete \(history_from 1397297\): its count isn't used, and the pulse draft counts the past day/);
  } finally {
    pruned.done();
  }
  // The drafting node holds the week and the other doesn't: the draft counts the past day too, and passes, and the report names the other.
  const synced = world({ chain: [{}, { windows: { "7d": false, "1d": true }, historyFrom: 1_034_000 }] });
  try {
    const r = await runShadow(synced.deps);
    assert.deepEqual(r.drafts.map((d) => [d.id, d.passes]), [["validators", true], ["release", true], ["pulse", true], ["hunts", true]]);
    assert.match(r.drafts.find((d) => d.id === "pulse")!.text, /^40 accounts were active on Blockula in the past day/);
    assert.match(readFileSync(join(synced.out, "report.md"), "utf8"), /- node-b's 7d pulse window is incomplete \(history_from 1034000\): its count isn't used, and the pulse draft counts the past day/);
  } finally {
    synced.done();
  }
  // The other holds neither window whole: no pulse draft, and the rest pass.
  const young = world({ chain: [{}, { windows: { "7d": false, "1d": false }, historyFrom: 1_483_000 }] });
  try {
    const r = await runShadow(young.deps);
    assert.deepEqual(r.drafts.map((d) => [d.id, d.passes]), [["validators", true], ["release", true], ["hunts", true]]);
    assert.match(readFileSync(join(young.out, "report.md"), "utf8"), /- node-b's 7d pulse window is incomplete \(history_from 1483000\): its count isn't used, and there is no pulse draft/);
  } finally {
    young.done();
  }
});

test("state carries over: a donation doesn't lift the mode for 72 hours, and the log goes on from its head", async () => {
  const w = world();
  try {
    const first = await runShadow(w.deps);
    assert.equal(first.budget?.mode, "RED");
    for (const b of w.base) b.world.microUsdc = 500_000_000n;
    const second = await runShadow({ ...w.deps, now: NOW + HOUR });
    assert.deepEqual([second.budget?.rawMode, second.budget?.mode, second.budget?.pending?.mode, second.budget?.openrouter.monthlyUsd], ["GREEN", "RED", "GREEN", "0.00"]);
    const third = await runShadow({ ...w.deps, now: NOW + 74 * HOUR });
    assert.deepEqual([third.budget?.mode, third.budget?.openrouter.monthlyUsd], ["GREEN", "27.666"]);
    assert.equal(verifyLog(w.paths.audit).entries, 30);
    // A state file someone edited into nonsense is an internal error, not a guess.
    const { writeFileSync } = await import("node:fs");
    writeFileSync(w.paths.budget, "{}");
    await assert.rejects(runShadow({ ...w.deps, now: NOW + 75 * HOUR }), /isn't one this engine wrote/);
  } finally {
    w.done();
  }
});

test("a tampered audit log stops the next run before it writes anything", async () => {
  const w = world();
  try {
    await runShadow(w.deps);
    const { writeFileSync } = await import("node:fs");
    const text = readFileSync(w.paths.audit, "utf8");
    writeFileSync(w.paths.audit, text.replace('\\"micro_usdc\\":\\"21000000\\"', '\\"micro_usdc\\":\\"99000000\\"'));
    assert.notEqual(readFileSync(w.paths.audit, "utf8"), text);
    await assert.rejects(runShadow({ ...w.deps, now: NOW + HOUR }), /hash doesn't match its contents/);
  } finally {
    w.done();
  }
});

test("mark-posted records a passing draft's closer, and the next run's same closer then fails", async () => {
  const w = world();
  try {
    await assert.throws(() => markPosted(w.out, w.deps.stateDir, "validators"), /run the shadow first/);
    const first = await runShadow(w.deps);
    assert.throws(() => markPosted(w.out, w.deps.stateDir, "nope"), /no draft "nope"/);
    const closer = markPosted(w.out, w.deps.stateDir, "validators", NOW + 1);
    assert.equal(closer, first.drafts[0].closer);
    assert.deepEqual(JSON.parse(readFileSync(w.paths.closers, "utf8")), { v: 1, closers: [closer] });
    assert.equal(parseLog(readFileSync(w.paths.audit, "utf8")).at(-1)!.type, "closer_recorded");

    const second = await runShadow({ ...w.deps, now: NOW + HOUR });
    const again = second.drafts.find((d) => d.id === "validators")!;
    assert.equal(again.passes, false);
    assert.deepEqual(again.lint.map((v) => v.rule), ["closer_repeat"]);
    assert.throws(() => markPosted(w.out, w.deps.stateDir, "validators"), /didn't pass/);
    // The other drafts end differently and still pass.
    assert.deepEqual(second.drafts.filter((d) => d.passes).map((d) => d.id), ["release", "pulse", "hunts"]);
    assert.ok(second.drafts.every((d) => lint(d).length === 0));
  } finally {
    w.done();
  }
});
