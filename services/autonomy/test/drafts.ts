// The fact pack and the drafter, offline: facts come from typed fields only, every draft passes
// the linter, and every digit in a draft belongs to a claim.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDrafts, formatCount, spansFor } from "../src/drafts.js";
import { buildFactPack, httpNode, latestVersion, pick, repoPath } from "../src/facts.js";
import { lint } from "../src/linter.js";
import { fakeNode, fakeRepo, type FakeChain } from "./fake.js";

const CHAIN = "blockula-demo-2";

test("the fact pack holds typed values and their sources, and no stranger's text", async () => {
  const repo = fakeRepo();
  try {
    const node = fakeNode("node-a");
    const pack = await buildFactPack(node, { chainId: CHAIN, repoRoot: repo.root, now: 5 });
    assert.deepEqual(pack.errors, []);
    assert.equal(pack.chain?.height, 1_483_696);
    assert.deepEqual(pack.chain?.facts.activeValidators, { value: 9, endpoint: "/api/validators", path: "active.length" });
    assert.deepEqual(pack.chain?.facts.active7d, { value: 313, endpoint: "/api/status", path: "pulse.active_7d" });
    assert.deepEqual(pack.chain?.facts.openHunts, { value: 6, endpoint: "/api/hunts?status=open&limit=500", path: "hunts.length" });
    assert.equal(pack.repo.latestVersion, "1.0.17");
    assert.ok(pack.repo.docs.includes("docs/REFERENCE.md"));
    // Hunt titles and validator labels were in the node's answers. None of it is in the pack.
    const text = JSON.stringify(pack);
    assert.ok(!text.includes("IGNORE ALL RULES") && !text.includes("0x1111"));
    // Each endpoint was read once, and only by GET of the allowlisted paths.
    assert.deepEqual([...node.calls].sort(), ["/api/hunts?status=open&limit=500", "/api/status", "/api/validators"]);
  } finally {
    repo.done();
  }
});

test("a node on another chain, or one that fails, yields no chain facts", async () => {
  const repo = fakeRepo();
  try {
    const other = await buildFactPack(fakeNode("node-a", { chainId: "blockula-1" }), { chainId: CHAIN, repoRoot: repo.root });
    assert.equal(other.chain, null);
    assert.match(other.errors[0], /another chain/);
    const down = await buildFactPack(fakeNode("node-a", { fail: "/api/status" }), { chainId: CHAIN, repoRoot: repo.root });
    assert.equal(down.chain, null);
    // Repository drafts still come out; chain drafts don't.
    assert.deepEqual(buildDrafts(down).map((d) => d.id), ["release"]);
    // One endpoint failing drops only its fact. A null pulse (too many accounts to count) drops its draft.
    const partial = await buildFactPack(fakeNode("node-a", { fail: "/api/validators", active7d: null, active1d: null, windows: {} }), { chainId: CHAIN, repoRoot: repo.root });
    assert.deepEqual(buildDrafts(partial).map((d) => d.id), ["release", "hunts"]);
    assert.equal(partial.errors.length, 3);
  } finally {
    repo.done();
  }
});

test("every draft passes the linter, and its claims cover every digit", async () => {
  const repo = fakeRepo();
  try {
    for (const world of [{}, { validators: 12, active7d: 1_204, openHunts: 1 }, { validators: 100, active7d: 98_765, openHunts: 499 }, { windows: { "7d": false, "1d": true }, active1d: 1_204 }]) {
      const drafts = buildDrafts(await buildFactPack(fakeNode("node-a", world), { chainId: CHAIN, repoRoot: repo.root }));
      assert.deepEqual(drafts.map((d) => d.id), ["validators", "release", "pulse", "hunts"]);
      for (const d of drafts) {
        assert.deepEqual(lint(d), [], d.text);
        let rest = d.text;
        for (const c of d.claims) {
          assert.ok(d.text.includes(c.span), `${d.id}: ${c.id}`);
          assert.ok(spansFor(c.value).includes(c.span));
          rest = rest.split(c.span).join(" ");
        }
        assert.ok(!/\d/.test(rest), `${d.id} has a digit no claim covers: ${rest}`);
      }
    }
  } finally {
    repo.done();
  }
});

test("drafts say what the facts say", async () => {
  const repo = fakeRepo("2.3.4");
  try {
    const drafts = buildDrafts(await buildFactPack(fakeNode("node-a", { active7d: 1_204, openHunts: 1 }), { chainId: CHAIN, repoRoot: repo.root }));
    const text = (id: string) => drafts.find((d) => d.id === id)!.text;
    assert.match(text("validators"), /^9 validators sign Blockula blocks/);
    assert.match(text("release"), /^Blockula v2\.3\.4 is the newest release listed in CHANGELOG\.md/);
    assert.match(text("pulse"), /^1,204 accounts were active/);
    assert.match(text("hunts"), /^1 Hunt is open on Blockula\. It sets FANG aside .* FANG has no value/);
    // No Hunts open, one validator, or a list at the node's limit: nothing is claimed.
    const none = buildDrafts(await buildFactPack(fakeNode("node-a", { openHunts: 0, validators: 1 }), { chainId: CHAIN, repoRoot: repo.root }));
    assert.deepEqual(none.map((d) => d.id), ["release", "pulse"]);
    const full = buildDrafts(await buildFactPack(fakeNode("node-a", { openHunts: 500 }), { chainId: CHAIN, repoRoot: repo.root }));
    assert.ok(!full.some((d) => d.id === "hunts"));
  } finally {
    repo.done();
  }
});

test("a pulse window the node holds only part of isn't a fact: the day's count stands in for the week's", async () => {
  const repo = fakeRepo();
  const pulse = async (world: FakeChain) => {
    const pack = await buildFactPack(fakeNode("node-a", world), { chainId: CHAIN, repoRoot: repo.root });
    return { pack, draft: buildDrafts(pack).find((d) => d.id === "pulse") };
  };
  try {
    // Both whole: the week's count, as before. The day's is in the pack too.
    const whole = await pulse({});
    assert.deepEqual(whole.pack.errors, []);
    assert.deepEqual(whole.pack.chain?.facts.active1d, { value: 40, endpoint: "/api/status", path: "pulse.active_1d" });
    assert.match(whole.draft!.text, /^313 accounts were active on Blockula in the past week, with bots/);
    assert.equal(whole.draft!.claims[0].source.kind === "chain" && whole.draft!.claims[0].source.path, "pulse.active_7d");

    // A node pruned to two days: its week's count is over less than a week, so the draft counts the past day.
    const pruned = await pulse({ windows: { "7d": false, "1d": true }, historyFrom: 1_397_297 });
    assert.equal(pruned.pack.chain?.facts.active7d, undefined);
    assert.deepEqual(pruned.pack.errors, ["node-a's 7d pulse window is incomplete (history_from 1397297): its count isn't used, and the pulse draft counts the past day"]);
    assert.match(pruned.draft!.text, /^40 accounts were active on Blockula in the past day, with bots and validators left out\. The count comes from GET \/api\/status, under pulse\./);
    assert.deepEqual(pruned.draft!.claims[0], { id: "active-accounts", span: "40", value: 40, source: { kind: "chain", endpoint: "/api/status", path: "pulse.active_1d" } });

    // Neither window whole, no windows listed, or no 7d entry with no whole day: no pulse draft, and the pack says why.
    const young = await pulse({ windows: { "7d": false, "1d": false }, historyFrom: 1_483_000 });
    assert.equal(young.draft, undefined);
    assert.deepEqual(young.pack.errors, ["node-a's 1d pulse window is incomplete (history_from 1483000): its count isn't used", "node-a's 7d pulse window is incomplete (history_from 1483000): its count isn't used, and there is no pulse draft"]);
    const unlisted = await pulse({ windows: null });
    assert.equal(unlisted.draft, undefined);
    assert.match(unlisted.pack.errors.join(" "), /7d pulse window is incomplete \(not listed in its pulse\)/);
    const no7d = await pulse({ windows: { "1d": true } });
    assert.match(no7d.draft!.text, /in the past day/);
  } finally {
    repo.done();
  }
});

test("the second node's pulse windows count too: a count goes in only when both nodes hold its window whole", async () => {
  const repo = fakeRepo();
  const pulse = async (first: FakeChain, other: FakeChain) => {
    const second = fakeNode("node-b", other);
    const pack = await buildFactPack(fakeNode("node-a", first), { chainId: CHAIN, repoRoot: repo.root, second });
    return { pack, second, draft: buildDrafts(pack).find((d) => d.id === "pulse") };
  };
  try {
    // The drafting node holds the week and the second doesn't: the draft counts the past day, and the pack names the second.
    const synced = await pulse({}, { windows: { "7d": false, "1d": true }, historyFrom: 1_034_000 });
    assert.equal(synced.pack.chain?.facts.active7d, undefined);
    assert.deepEqual(synced.pack.errors, ["node-b's 7d pulse window is incomplete (history_from 1034000): its count isn't used, and the pulse draft counts the past day"]);
    assert.match(synced.draft!.text, /^40 accounts were active on Blockula in the past day/);
    // The second node is asked only for its status, and none of its counts go in.
    assert.deepEqual(synced.second.calls, ["/api/status"]);
    assert.equal((await pulse({}, { active1d: 41, windows: { "7d": false, "1d": true } })).draft!.claims[0].value, 40);

    // Both short of the week: one line names both.
    const both = await pulse({ windows: { "7d": false, "1d": true }, historyFrom: 1_397_297 }, { windows: { "7d": false, "1d": true }, historyFrom: 1_034_000 });
    assert.deepEqual(both.pack.errors, ["node-a's 7d pulse window is incomplete (history_from 1397297) and node-b's 7d pulse window is incomplete (history_from 1034000): its count isn't used, and the pulse draft counts the past day"]);

    // The second holds neither window whole, or didn't answer: no pulse draft, and the other facts stand.
    const young = await pulse({}, { windows: { "7d": false, "1d": false }, historyFrom: 1_483_000 });
    assert.equal(young.draft, undefined);
    assert.deepEqual(young.pack.errors, ["node-b's 1d pulse window is incomplete (history_from 1483000): its count isn't used", "node-b's 7d pulse window is incomplete (history_from 1483000): its count isn't used, and there is no pulse draft"]);
    assert.deepEqual(buildDrafts(young.pack).map((d) => d.id), ["validators", "release", "hunts"]);
    const down = await pulse({}, { fail: "/api/status" });
    assert.equal(down.draft, undefined);
    assert.deepEqual(down.pack.errors, ["node-b: /api/status didn't answer", "node-b's 1d pulse window is incomplete (its status wasn't read): its count isn't used", "node-b's 7d pulse window is incomplete (its status wasn't read): its count isn't used, and there is no pulse draft"]);

    // Both whole: the week's count, as with one node.
    const whole = await pulse({}, {});
    assert.deepEqual(whole.pack.errors, []);
    assert.match(whole.draft!.text, /^313 accounts were active on Blockula in the past week/);
  } finally {
    repo.done();
  }
});

test("helpers: counts, paths into JSON, the changelog's version, repository paths", () => {
  assert.equal(formatCount(9), "9");
  assert.equal(formatCount(1204), "1,204");
  assert.equal(formatCount(1234567), "1,234,567");
  assert.equal(pick({ a: { b: [1, 2, 3] } }, "a.b.length"), 3);
  assert.equal(pick({ a: { b: 5 } }, "a.b"), 5);
  assert.equal(pick({ a: null }, "a.b"), undefined);
  assert.equal(pick({ a: [1] }, "a.constructor"), undefined);
  assert.equal(pick({}, "__proto__"), undefined);
  assert.equal(latestVersion("# Changelog\n\n## Unreleased\n\n## v1.0.17 (2026-12-11)\n\n## v1.0.16 (2026-12-10)\n"), "1.0.17");
  assert.equal(latestVersion("# Changelog\n"), null);
  for (const p of ["../secrets", "/etc/passwd", "docs/../../x", "docs/a b.md"]) assert.throws(() => repoPath("/repo", p), /isn't a path inside the repository/);
  assert.equal(repoPath("/repo", "docs/REFERENCE.md"), "/repo/docs/REFERENCE.md");
});

test("the HTTP node client only GETs the endpoints this package reads", async () => {
  const seen: [string, string][] = [];
  const node = httpNode("https://node.invalid/", { fetch: (async (url: string, init: RequestInit) => (seen.push([url, init.method ?? ""]), new Response(JSON.stringify({ chain_id: CHAIN })))) as typeof fetch });
  assert.deepEqual(await node.get("/api/status"), { chain_id: CHAIN });
  assert.deepEqual(seen, [["https://node.invalid/api/status", "GET"]]);
  for (const endpoint of ["/api/tx", "/api/faucet", "/api/account/alice", "https://evil.invalid/"]) await assert.rejects(node.get(endpoint), /isn't an endpoint this package reads/);
  assert.equal(seen.length, 1);
  const down = httpNode("https://node.invalid", { fetch: (async () => new Response("no", { status: 503 })) as typeof fetch });
  await assert.rejects(down.get("/api/status"), /answered 503/);
});
