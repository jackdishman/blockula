// The project site's rules (lib/site.ts): which node addresses a visitor may open, how a pasted
// link becomes the node it points into, the demo node's build-time check, and the contributor
// prompt staying word for word what CONTRIBUTING.md says. Run with `npm test -w @blockula/web`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CONTRIBUTE_PROMPT, VALIDATOR_PROMPT, X_ACCOUNT, X_URL, demoNode, isPrivateHost, nodeAddress, validatorPrompt, walletOf, xWalletOf, WALLET_URL, siteWalletOf, siteXWalletOf } from "./site.ts";

test("https anywhere, plain http only on this machine or a private network (mcp/src/network.ts's rule)", () => {
  for (const [input, url] of [
    ["https://chain.example", "https://chain.example"],
    ["https://Chain.Example:443/", "https://chain.example"],
    ["chain.example", "https://chain.example"],
    ["  https://jack.tail1234.ts.net/wallet/  ", "https://jack.tail1234.ts.net"],
    ["https://chain.example/#/start/invite", "https://chain.example"],
    ["https://chain.example/api/status?x=1", "https://chain.example"],
    ["https://chain.example/blockula/wallet/send?to=sam.boo", "https://chain.example/blockula"],
    ["http://localhost:7070", "http://localhost:7070"],
    ["localhost:7070", "http://localhost:7070"],
    ["http://127.0.0.1:7070/wallet", "http://127.0.0.1:7070"],
    ["http://192.168.1.20:7070", "http://192.168.1.20:7070"],
    ["10.0.0.5:7070", "http://10.0.0.5:7070"],
    ["100.101.2.3:7070", "http://100.101.2.3:7070"],
    ["http://jack.tail1234.ts.net:7070", "http://jack.tail1234.ts.net:7070"],
    ["http://box.local:7070", "http://box.local:7070"],
  ]) assert.deepEqual(nodeAddress(input), { url }, input);

  for (const [input, says] of [
    ["", /Paste/],
    ["hello world", /spaces/],
    ["http://chain.example", /plain http/],
    ["8.8.8.8:7070", /plain http/],
    ["http://100.128.0.1:7070", /plain http/],
    ["http://172.32.0.1", /plain http/],
    ["ftp://chain.example", /https/],
    ["javascript:alert(1)", /web address|https/],
    ["https://user:pw@chain.example", /password/],
    ["https://", /web address/],
  ]) assert.match(nodeAddress(input).error ?? "", says, input);
});

test("private hosts", () => {
  for (const h of ["localhost", "127.0.0.1", "[::1]", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.0.1", "100.64.0.1", "100.127.1.1", "x.ts.net", "nas.lan", "box.internal"]) assert.ok(isPrivateHost(h), h);
  for (const h of ["chain.example", "8.8.8.8", "172.15.0.1", "100.63.0.1", "100.128.0.1", "ts.net.example.com", "localhost.example"]) assert.ok(!isPrivateHost(h), h);
});

test("the wallet a node serves, and the demo node's check", () => {
  assert.equal(walletOf("https://chain.example"), "https://chain.example/wallet/");
  assert.equal(walletOf("https://chain.example/"), "https://chain.example/wallet/");
  assert.equal(xWalletOf("https://chain.example"), "https://chain.example/wallet/x/");
  assert.equal(xWalletOf("https://chain.example/"), "https://chain.example/wallet/x/");
  // The project site sends the public chain's wallet links to wallet.blockula.app/wallet/.
  assert.equal(WALLET_URL, "https://wallet.blockula.app/wallet/");
  assert.equal(siteWalletOf("https://demo.blockula.app"), WALLET_URL);
  assert.equal(siteWalletOf("https://demo.blockula.app/"), WALLET_URL);
  assert.equal(siteXWalletOf("https://demo.blockula.app"), "https://wallet.blockula.app/wallet/x/");
  assert.equal(siteWalletOf("https://chain.example"), "https://chain.example/wallet/");
  assert.equal(siteXWalletOf("https://chain.example/"), "https://chain.example/wallet/x/");
  assert.equal(demoNode(undefined), undefined);
  assert.equal(demoNode("  "), undefined);
  assert.equal(demoNode("https://demo.blockula.app/"), "https://demo.blockula.app");
  assert.throws(() => demoNode("http://demo.blockula.app"), /NEXT_PUBLIC_DEMO_NODE/);
  assert.throws(() => demoNode("not a url"), /NEXT_PUBLIC_DEMO_NODE/);
});

test("the contributor prompt is CONTRIBUTING.md's", () => {
  const md = readFileSync(new URL("../../CONTRIBUTING.md", import.meta.url), "utf8");
  const quoted = /## Start in two minutes[\s\S]*?\n> (.+)\n/.exec(md)?.[1];
  assert.equal(CONTRIBUTE_PROMPT, quoted);
});

test("the validator setup prompt is BECOME-A-VALIDATOR.md's, with a chain's node and hash filled in", () => {
  const md = readFileSync(new URL("../../docs/BECOME-A-VALIDATOR.md", import.meta.url), "utf8");
  const quoted = /## Let your coding agent do it[\s\S]*?```text\n([\s\S]*?)\n```/.exec(md)?.[1];
  assert.equal(VALIDATOR_PROMPT, quoted);
  const filled = validatorPrompt("https://demo.blockula.app", "ab".repeat(32));
  assert.match(filled, /Node: {10}https:\/\/demo\.blockula\.app\n/);
  assert.match(filled, new RegExp(`Genesis hash:  ${"ab".repeat(32)}\\n`));
  assert.match(filled, /Path: {10}<A /);
});

test("the official X account is @BlockulaChain, and the docs that name it link the same profile", () => {
  assert.equal(X_ACCOUNT, "BlockulaChain");
  assert.equal(X_URL, "https://x.com/BlockulaChain");
  for (const file of ["README.md", "SUPPORT.md", "llms.txt"]) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    assert.ok(text.includes(`[@${X_ACCOUNT}`) && text.includes(`(${X_URL})`), `${file} links @${X_ACCOUNT}`);
    // No other x.com or twitter.com profile is passed off as the project's.
    for (const m of text.matchAll(/https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]+)/g)) assert.equal(m[1], X_ACCOUNT, `${file}: ${m[0]}`);
  }
});
