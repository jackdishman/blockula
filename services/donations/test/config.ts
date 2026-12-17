// The configuration and the private files, offline: defaults, what is refused, and that a
// secret is only ever read from a file nobody else can open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POOL, loadConfig } from "../src/config.js";
import { createKey, readRpcFile, readSeed } from "../src/keys.js";
import { errorText, host } from "../src/log.js";
import { fangText, formatUsdc } from "../src/tiers.js";

const dir = mkdtempSync(join(tmpdir(), "donations-config."));
let n = 0;
const file = (value: unknown, mode = 0o644) => {
  const path = join(dir, `c${n++}.json`);
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode });
  return path;
};
const LOCAL = { rpc: "http://127.0.0.1:17171", baseRpcs: ["https://mainnet.base.org", "https://base.example/rpc"], startBlock: 123 };
const load = (over: Record<string, unknown> = {}, env: Record<string, string> = {}) => loadConfig(file({ ...LOCAL, ...over }), env);

test.after(() => rmSync(dir, { recursive: true, force: true }));

test("the defaults are the decided ones", () => {
  const c = load();
  assert.equal(c.pool, POOL);
  assert.equal(c.pool, "boo1a932kj6qu4uvn5zq9l4498mprn6vqzsduaukytu66atk4vqufmus6pwfum");
  assert.equal(c.treasury, "0xbbd310F34D3c36Ba47960f68618870FbA551B4B3".toLowerCase());
  assert.equal(c.usdc, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913".toLowerCase());
  assert.deepEqual(c.tiers.map((t) => [t.id, formatUsdc(t.minUsdc), fangText(t.fang)]), [["t1", "5", "500"], ["t2", "25", "3000"], ["t3", "100", "15000"]]);
  assert.deepEqual([c.confirmations, formatUsdc(c.minMicroUsdc), fangText(c.xStarter), fangText(c.dailyCap), c.maxWallets, c.nonceTtlMs, c.payouts, c.anchor], [30, "1", "10", "50000", 5, 600_000, true, false]);
  assert.deepEqual(c.siweDomains, ["blockula.app"]);
  assert.deepEqual([c.listenHost, c.listenPort], ["127.0.0.1", 8787]);
});

test("the tier table comes from the file and is checked before anything starts", () => {
  const c = load({ tiers: [{ id: "a", minUsdc: "10", fang: "1000" }, { id: "b", minUsdc: "50", fang: "6000.5" }] });
  assert.deepEqual(c.tiers.map((t) => [t.id, formatUsdc(t.minUsdc), fangText(t.fang)]), [["a", "10", "1000"], ["b", "50", "6000.5"]]);
  assert.throws(() => load({ tiers: [{ id: "a", minUsdc: "50", fang: "1000" }, { id: "b", minUsdc: "10", fang: "6000" }] }), /minUsdc must be above/);
  assert.throws(() => load({ tiers: [{ id: "a", minUsdc: "10", fang: "6000" }, { id: "b", minUsdc: "50", fang: "1000" }] }), /fang can't be under/);
  assert.throws(() => load({ tiers: [] }), /at least one tier/);
  assert.throws(() => load({ tiers: "t1" }), /tiers is a list/);
});

test("settings are checked: unknown keys, bad amounts, bad addresses", () => {
  assert.throws(() => load({ teirs: [] }), /doesn't know: teirs/);
  assert.throws(() => load({ dailyCapFang: 50000 }), /dailyCapFang is text/);
  assert.throws(() => load({ xStarterFang: "ten" }), /xStarterFang is an amount of FANG/);
  assert.throws(() => load({ minUsdc: "0" }), /minUsdc must be above 0/);
  assert.throws(() => load({ pool: "pool.boo" }), /pool is the pool account's address/);
  assert.throws(() => load({ treasury: "0x123" }), /Base addresses/);
  assert.throws(() => load({ confirmations: 0 }), /confirmations is a whole number/);
  assert.throws(() => load({ reorgWatchBlocks: 10 }), /can't be under confirmations/);
  assert.throws(() => load({ listen: "8787" }), /listen is host:port/);
  assert.throws(() => loadConfig(file("{"), {}), /can't be read as JSON/);
  assert.equal(load({ xStarterFang: "0" }).xStarter, 0n, "0 switches the X starter off");
});

test("the wallets a link may come from: origins for the browser, hosts for the message", () => {
  const c = load({ allowOrigins: ["https://demo.blockula.app", "http://localhost:17171"], siweDomains: ["demo.blockula.app", "localhost:17171"] });
  assert.deepEqual(c.allowOrigins, ["https://demo.blockula.app", "http://localhost:17171"]);
  assert.deepEqual(c.siweDomains, ["demo.blockula.app", "localhost:17171"]);
  assert.deepEqual(load().allowOrigins, [], "none unless named");
  for (const bad of [["https://demo.blockula.app/"], ["https://demo.blockula.app/wallet"], ["demo.blockula.app"], ["*"], ["https://*.blockula.app"], ["https://demo.blockula.app https://b.test"], ["https://Demo.blockula.app"], [""], "https://demo.blockula.app", [5]])
    assert.throws(() => load({ allowOrigins: bad }), /allowOrigins is a list of/, JSON.stringify(bad));
  for (const bad of [["https://demo.blockula.app"], ["demo.blockula.app/wallet"], ["Demo.blockula.app"], [""], []]) assert.throws(() => load({ siweDomains: bad }), /siweDomains is a list of hosts/, JSON.stringify(bad));
});

test("the deployed settings name the wallet that is really served: the demo chain's node", () => {
  // deploy/donations/donations.json: the wallet at https://demo.blockula.app/wallet/ (the node's
  // own), and the same wallet at https://wallet.blockula.app/wallet/. Its pages call from that
  // origin and sign a message for that host; blockula.app is the project site, with no wallet. A
  // message's host and a browser's origin go together.
  const deployed = JSON.parse(readFileSync(new URL("../../../deploy/donations/donations.json", import.meta.url), "utf8")) as { allowOrigins: string[]; siweDomains: string[] };
  const c = load({ allowOrigins: deployed.allowOrigins, siweDomains: deployed.siweDomains });
  assert.deepEqual(c.allowOrigins, ["https://demo.blockula.app", "https://wallet.blockula.app"]);
  assert.deepEqual(c.siweDomains, ["demo.blockula.app", "wallet.blockula.app"]);
  assert.deepEqual(c.allowOrigins.map((o) => new URL(o).host), c.siweDomains);
});

test("the node: no default, and a node on another machine needs the chain pinned", () => {
  assert.throws(() => loadConfig(file({ ...LOCAL, rpc: undefined }), {}), /no node/);
  assert.throws(() => load({ rpc: "https://node.example" }), /needs the chain pinned/);
  assert.throws(() => load({ rpc: "http://node.example", chainId: "c", genesisHash: "ab".repeat(32) }), /must be https/);
  const c = load({ rpc: "https://node.example/", chainId: "blockula-x", genesisHash: "AB".repeat(32) });
  assert.deepEqual([c.rpc, c.chainId, c.genesisHash], ["https://node.example", "blockula-x", "ab".repeat(32)]);
  assert.throws(() => load({ genesisHash: "abc" }), /64 hex/);
});

test("two different Base endpoints are needed, and the first block", () => {
  assert.throws(() => load({ baseRpcs: ["https://mainnet.base.org"] }), /two different Base endpoints/);
  assert.throws(() => load({ baseRpcs: ["https://mainnet.base.org", "https://mainnet.base.org"] }), /two different Base endpoints/);
  assert.throws(() => load({ baseRpcs: ["https://mainnet.base.org", "http://base.example"] }), /must be https/);
  assert.throws(() => load({ startBlock: undefined }), /startBlock is needed/);
  // `key` and `check` don't read Base: they don't need them.
  loadConfig(file({ rpc: LOCAL.rpc }), {}, { needBase: false });
});

test("the environment overrides the file for the deploy's own settings", () => {
  const c = load({}, { DONATIONS_RPC: "http://localhost:9999", DONATIONS_DIR: "/data", DONATIONS_LISTEN: "0.0.0.0:8080", DONATIONS_PAYOUTS: "false", DONATIONS_START_BLOCK: "777" });
  assert.deepEqual([c.rpc, c.keyFile, c.db, c.listenHost, c.listenPort, c.payouts, c.startBlock], ["http://localhost:9999", "/data/session-key.json", "/data/donations.sqlite", "0.0.0.0", 8080, false, 777]);
  assert.throws(() => load({}, { DONATIONS_PAYOUTS: "maybe" }), /payouts is true or false/);
});

test("the session key is read only from a file of mode 0600", () => {
  const path = join(dir, "keys", "session-key.json");
  assert.equal(createKey(path), true);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(createKey(path), false, "an existing key file is never overwritten");
  const seed = readSeed(path);
  assert.match(seed, /^[0-9a-f]{64}$/);
  for (const mode of [0o640, 0o604, 0o644, 0o660]) {
    chmodSync(path, mode);
    assert.throws(() => readSeed(path), (e: Error) => /can be read by other users/.test(e.message) && !e.message.includes(seed), `mode ${mode.toString(8)}`);
  }
  chmodSync(path, 0o400);
  assert.equal(readSeed(path), seed, "tighter than 0600 is fine");
  assert.throws(() => readSeed(join(dir, "missing.json")), /is missing/);
  // A file that isn't a key file: the error never repeats what it holds.
  const junk = file('{"seed":"not-a-seed-but-secret"}', 0o600);
  assert.throws(() => readSeed(junk), (e: Error) => /isn't the JSON/.test(e.message) && !e.message.includes("secret"));
  // A key file as `blockula wallet new` writes it (no version field) is read too.
  assert.equal(readSeed(file({ seed: "ab".repeat(32) }, 0o600)), "ab".repeat(32));
});

test("Base endpoints that hold an API key come from a file of mode 0600", () => {
  const urls = ["https://base-mainnet.example/v2/SECRETKEY", "https://mainnet.base.org"];
  const open = file(urls);
  assert.throws(() => load({ baseRpcs: undefined, baseRpcFile: open }), /can be read by other users/);
  const closed = file(urls, 0o600);
  assert.deepEqual(load({ baseRpcs: undefined, baseRpcFile: closed }).baseRpcs, urls);
  assert.deepEqual(readRpcFile(file(urls.join("\n") + "\n", 0o600)), urls, "one URL a line works too");
  assert.deepEqual(load({ baseRpcs: undefined }, { DONATIONS_BASE_RPC_FILE: closed }).baseRpcs, urls);
  // Logs and errors name an endpoint by host only.
  assert.equal(host(urls[0]), "base-mainnet.example");
  assert.equal(errorText(new Error(`fetch failed for ${urls[0]}?x=1`)).includes("SECRETKEY"), false);
});

test("the example configuration in the package loads", () => {
  const example = JSON.parse(readFileSync(new URL("../donations.example.json", import.meta.url), "utf8"));
  const c = loadConfig(file(example), {});
  assert.equal(c.tiers.length, 3);
  assert.equal(c.anchor, false);
});
