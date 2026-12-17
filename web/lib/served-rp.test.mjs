// The served wallet's passkey rpId: its own host, unless the host is a listed alias
// (wallet.blockula.app uses demo.blockula.app's passkeys through Related Origin Requests).
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

let loads = 0;
async function load(served, aliases, hostname) {
  if (hostname) globalThis.window = { location: { hostname, origin: "https://" + hostname } };
  const define = { "process.env.NEXT_PUBLIC_BLOCKULA_SERVED": JSON.stringify(served ? "1" : "") };
  if (aliases !== undefined) define["process.env.NEXT_PUBLIC_SERVED_RP_ALIASES"] = JSON.stringify(aliases);
  const bundled = await build({
    entryPoints: [new URL("./config.ts", import.meta.url).pathname],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    define,
  });
  return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text + "\n// load " + ++loads).toString("base64")}`);
}

test("a served wallet on wallet.blockula.app uses demo.blockula.app as its rpId", async () => {
  const c = await load(true);
  assert.equal(c.servedRpId("wallet.blockula.app"), "demo.blockula.app");
  assert.equal(c.servedRpId("WALLET.blockula.app"), "demo.blockula.app");
  assert.equal(c.servedRpAlias("wallet.blockula.app"), true);
  const on = await load(true, undefined, "wallet.blockula.app");
  try {
    assert.equal(on.RP_ID, "demo.blockula.app");
  } finally {
    delete globalThis.window;
  }
});

test("demo.blockula.app and self-hosted chains keep their own host name", async () => {
  const c = await load(true);
  for (const host of ["demo.blockula.app", "chain.example.org", "localhost", "wallet.blockula.app.example.org"]) {
    assert.equal(c.servedRpId(host), host);
    assert.equal(c.servedRpAlias(host), false);
  }
  const on = await load(true, undefined, "demo.blockula.app");
  try {
    assert.equal(on.RP_ID, "demo.blockula.app");
  } finally {
    delete globalThis.window;
  }
});

test("the alias list is configurable, and empty means no aliases", async () => {
  const c = await load(true, "wallet.example.org=chain.example.org, b.example=a.example");
  assert.equal(c.servedRpId("wallet.example.org"), "chain.example.org");
  assert.equal(c.servedRpId("b.example"), "a.example");
  assert.equal(c.servedRpId("wallet.blockula.app"), "wallet.blockula.app");
  const none = await load(true, "");
  assert.equal(none.servedRpId("wallet.blockula.app"), "wallet.blockula.app");
});
