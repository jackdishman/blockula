// Donations (app/donate, app/donations; docs/DONATIONS.md) in a wallet built with a donation
// service (NEXT_PUBLIC_DONATIONS_API), on the production build and its strict CSP. The service is
// mocked with routes and the Base wallet is a mocked EIP-1193 provider announced over EIP-6963:
// what's under test is what the wallet asks each to sign and what it sends the service.
// Run with `E2E_DONATIONS=only npx playwright test` (playwright.config.ts).
import { createHash } from "node:crypto";
import type { Tx } from "@blockula/sdk";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { Page, Route } from "@playwright/test";
import { CHAIN_ID, DONATIONS_API, DONATIONS_PORT, GENESIS } from "./env";
import { createWallet, cspViolations, expect, test, watchCsp } from "./helpers";

const TREASURY = "0xbbd310F34D3c36Ba47960f68618870FbA551B4B3";
const POOL = "boo1a932kj6qu4uvn5zq9l4498mprn6vqzsduaukytu66atk4vqufmus6pwfum";
/** The Base wallet the mocked provider shares, lowercase as wallets give it, and with its checksum. */
const BASE = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed";
const BASE_55 = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const SIGNATURE = `0x${"ab".repeat(65)}`;
const NONCE = "0123456789abcdef0123456789abcdef";
const HOST = `localhost:${DONATIONS_PORT}`;

interface Service {
  posts: { path: string; body: Record<string, unknown> }[];
  wallets: { base_address: string; tx: string }[];
  ledger: unknown[];
  chainId: string;
}

/** A ledger entry hashed as the service does (services/donations/src/ledger.ts). `data`'s keys are written sorted. */
function entry(seq: number, prev: string, type: string, data: Record<string, unknown>) {
  const at = 1_800_000_000_000 + seq;
  const hash = createHash("sha256").update(`${prev}\n${seq}\n${at}\n${type}\n${JSON.stringify(data)}`).digest("hex");
  return { seq, at, type, data, prev, hash };
}

/** The donation service, as routes: its answers' shapes are services/donations/src/server.ts's. */
async function mockService(page: Page, me: () => string): Promise<Service> {
  const s: Service = { posts: [], wallets: [], ledger: [], chainId: CHAIN_ID };
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET, POST, OPTIONS" };
  await page.route(`${DONATIONS_API}/**`, async (route: Route) => {
    const req = route.request();
    const reply = (status: number, json: unknown) => route.fulfill({ status, contentType: "application/json", headers: cors, body: JSON.stringify(json) });
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const url = new URL(req.url());
    if (req.method() === "GET") {
      if (url.pathname === "/status")
        return reply(200, {
          service: "blockula-donations",
          blockula: { node: "rpc.blockula.test", chain_id: s.chainId, genesis_hash: GENESIS, pool: POOL },
          base: { chain_id: 8453, treasury: TREASURY.toLowerCase(), usdc: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" },
          sends: { enabled: true, paused: null },
          rules: { min_usdc: "1", tiers: [{ id: "t1", min_usdc: "5", fang: "500" }, { id: "t2", min_usdc: "25", fang: "3000" }, { id: "t3", min_usdc: "100", fang: "15000" }], x_starter_fang: "10", max_wallets: 5 },
          totals: { donations: 3, usdc: "1250.5", usdc_waiting_for_a_link: "0", links: 2, sends: 2, fang_sent: "18000" },
          ledger: { seq: s.ledger.length, hash: "0".repeat(64) },
        });
      if (url.pathname === "/ledger.json") return reply(200, { head: { seq: s.ledger.length, hash: "0".repeat(64) }, entries: s.ledger });
      if (url.pathname === `/account/${me()}`) return reply(200, { account: me(), usdc: "0", tier: null, fang_owed: "0", wallets: s.wallets, sends: [] });
      return reply(404, { error: "not_found", message: "no such page" });
    }
    const body = JSON.parse(req.postData() ?? "{}") as Record<string, unknown>;
    s.posts.push({ path: url.pathname, body });
    if (url.pathname === "/link/nonce")
      return reply(200, {
        nonce: NONCE,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        account: body.account,
        chain_id: 8453,
        statement: `Link this Base wallet to Blockula account ${body.account} for FANG thank-you sends. FANG has no value.`,
        resources: [`urn:blockula:chain:${s.chainId}:genesis:${GENESIS}`, `urn:blockula:account:${body.account}`],
        domains: [HOST],
      });
    if (url.pathname === "/link") {
      s.wallets.push({ base_address: BASE, tx: String(body.tx) });
      return reply(200, { linked: true, base_address: BASE, account: me(), tx: body.tx });
    }
    if (url.pathname === "/unlink") {
      s.wallets = [];
      return reply(200, { linked: false, base_address: BASE, account: me() });
    }
    if (url.pathname === "/x-starter") return reply(400, { error: "no_x_link", message: "that account has no X link record" });
    return reply(404, { error: "not_found", message: "no such page" });
  });
  return s;
}

/** A Base wallet in the page: an EIP-1193 provider announced over EIP-6963. Its calls are kept in `window.__base`. */
const mockBaseWallet = (page: Page) =>
  page.addInitScript(
    ({ address, signature }) => {
      const calls: { method: string; params?: unknown[] }[] = [];
      (window as unknown as { __base: typeof calls }).__base = calls;
      const provider = {
        request: async ({ method, params }: { method: string; params?: unknown[] }) => {
          calls.push({ method, params });
          if (method === "eth_requestAccounts") return [address];
          if (method === "eth_chainId") return "0x2105";
          if (method === "personal_sign") return signature;
          throw Object.assign(new Error("unsupported"), { code: 4200 });
        },
      };
      const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info: { uuid: "0b1c2d3e-0000-4000-8000-000000000001", name: "Test Wallet", icon: "data:,", rdns: "test.wallet" }, provider } }));
      window.addEventListener("eip6963:requestProvider", announce);
      announce();
    },
    { address: BASE, signature: SIGNATURE },
  );

test("linking a Base wallet: its signature over the service's message, the account's record, then unlinking", async ({ page, node }) => {
  let me = "";
  const service = await mockService(page, () => me);
  await mockBaseWallet(page);
  await watchCsp(page);
  me = (await createWallet(page)).account;
  node.credit(me, "5");

  await page.goto("/donate");
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByRole("heading", { name: "Donate" })).toBeVisible();
  await expect(page.locator("main")).toContainText("Donate USDC on Base to help pay for hosting. Linked accounts get FANG as a thank-you, and nobody trades it.");

  // Step 1: connect. The address is shown with its checksum.
  await page.getByTestId("donate-connect").click();
  await expect(page.getByTestId("donate-address")).toHaveText(BASE_55);

  // Step 2: the Base wallet signs the message, built here from the service's nonce.
  await page.getByTestId("donate-sign").click();
  const record = page.getByTestId("donate-record");
  await expect(record).toBeVisible();
  const signed = (await page.evaluate(() => (window as unknown as { __base: { method: string; params?: unknown[] }[] }).__base)).find((c) => c.method === "personal_sign");
  expect(signed?.params?.[1]).toBe(BASE_55);
  const message = Buffer.from(String(signed?.params?.[0]).slice(2), "hex").toString("utf8");
  expect(message.split("\n").slice(0, 9)).toEqual([
    `${HOST} wants you to sign in with your Ethereum account:`,
    BASE_55,
    "",
    `Link this Base wallet to Blockula account ${me} for FANG thank-you sends. FANG has no value.`,
    "",
    `URI: http://${HOST}/donate`,
    "Version: 1",
    "Chain ID: 8453",
    `Nonce: ${NONCE}`,
  ]);
  expect(message.split("\n").slice(-3)).toEqual(["Resources:", `- urn:blockula:chain:${CHAIN_ID}:genesis:${GENESIS}`, `- urn:blockula:account:${me}`]);
  expect(message).toMatch(/\nIssued At: \d{4}-\d\d-\d\dT[\d:.]+Z\nExpiration Time: \d{4}-\d\d-\d\dT[\d:.]+Z\nResources:/);

  // Step 3: the account's record, with the memo for that wallet and that message, signed by the passkey.
  const memo = `base-link:v1:${BASE}:${bytesToHex(keccak_256(utf8ToBytes(message))).slice(0, 32)}`;
  await expect(page.getByTestId("donate-record-memo")).toHaveText(memo);
  const before = node.submitted.length;
  await page.getByTestId("donate-record-send").click();
  await expect(page.getByTestId("donate-linked")).toBeVisible();
  await expect(page.getByTestId("donate-treasury")).toHaveText(TREASURY);
  expect(node.submitted.length).toBe(before + 1);
  const tx = node.submitted.at(-1) as Tx;
  expect([tx.from, tx.action, tx.memo]).toEqual([me, { type: "transfer", to: me, amount: "0" }, memo]);

  // What the service was sent: the message, the signature and the record's id. Nothing else.
  const link = service.posts.find((p) => p.path === "/link");
  expect(Object.keys(link?.body ?? {}).sort()).toEqual(["message", "signature", "tx"]);
  expect([link?.body.message, link?.body.signature]).toEqual([message, SIGNATURE]);
  expect(String(link?.body.tx)).toMatch(/^[0-9a-f]{64}$/);

  // The linked wallet is listed, and unlinking records base-unlink and tells the service.
  const wallets = page.getByTestId("donate-wallets");
  await expect(wallets).toContainText("0x5aae…eaed");
  await wallets.getByTestId("donate-unlink").click();
  await expect(wallets.getByTestId("donate-record-memo")).toHaveText(`base-unlink:v1:${BASE}`);
  await wallets.getByTestId("donate-record-send").click();
  await expect(page.getByTestId("donate-wallets")).toHaveCount(0);
  expect((node.submitted.at(-1) as Tx).memo).toBe(`base-unlink:v1:${BASE}`);
  expect(Object.keys(service.posts.at(-1)?.body ?? {})).toEqual(["tx"]);
  expect(service.posts.at(-1)?.path).toBe("/unlink");
  expect(await cspViolations(page)).toEqual([]);
});

test("a service for another chain: nothing is signed", async ({ page, node }) => {
  let me = "";
  const service = await mockService(page, () => me);
  service.chainId = "blockula-other";
  await mockBaseWallet(page);
  me = (await createWallet(page)).account;
  node.credit(me, "5");
  await page.goto("/donate");
  await page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(page.getByTestId("donate-other-chain")).toBeVisible();
  await expect(page.getByTestId("donate-link")).toHaveCount(0);
  expect(service.posts).toEqual([]);
});

test("the Donations page: totals, tiers, addresses and the ledger, with a stranger's text inert", async ({ page }) => {
  const service = await mockService(page, () => "");
  await watchCsp(page);
  const e1 = entry(1, "0".repeat(64), "donation", { base_address: BASE, base_tx: `0x${"cd".repeat(32)}`, usdc: "25" });
  const e2 = entry(2, e1.hash, "payout", { account: POOL, fang: "3000", handle: null, kind: "tier", tier: "t2", tx: "ef".repeat(32) });
  const e3 = entry(3, e2.hash, "payout", { account: "<img src=x onerror=window.__pwned=1>", fang: "1e9", handle: "<script>window.__pwned=1</script>", kind: "x-starter", tier: null, tx: "javascript:window.__pwned=1" });
  const e4 = entry(4, e3.hash, "<script>window.__pwned=1</script>", { base_tx: "javascript:window.__pwned=1" });
  service.ledger = [e1, e2, e3, e4];

  await page.goto("/donations");
  await expect(page.getByRole("heading", { name: "Donations" })).toBeVisible();
  await expect(page.getByTestId("donations-totals")).toContainText("1,250.5");
  await expect(page.getByTestId("donations-totals")).toContainText("18,000");
  const tiers = page.getByTestId("donations-tiers");
  for (const row of ["5 USDC", "500", "25 USDC", "3,000", "100 USDC or more", "15,000", "ask once for 10 FANG"]) await expect(tiers).toContainText(row);
  await expect(page.getByTestId("donations-treasury")).toHaveText(TREASURY);
  await expect(page.getByTestId("donations-pool")).toHaveText(POOL);
  await expect(page.getByTestId("donations-addresses").getByRole("link", { name: "Basescan ↗" }).first()).toHaveAttribute("href", `https://basescan.org/address/${TREASURY}`);

  const rows = page.getByTestId("donations-entry");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(3)).toContainText("Donation · 25 USDC from 0x5aae…eaed");
  await expect(rows.nth(3).getByRole("link")).toHaveAttribute("href", `https://basescan.org/tx/0x${"cd".repeat(32)}`);
  await expect(rows.nth(2)).toContainText("Thank-you · 3,000 FANG sent to boo1a932kj…6pwfum (tier t2)");
  await expect(rows.nth(1)).toContainText("? FANG sent to ? (X starter)");
  await expect(rows.nth(1).getByRole("link")).toHaveCount(0);
  await expect(rows.nth(0)).toContainText("An entry this wallet doesn't know.");
  await expect(page.getByTestId("donations-ledger-ok")).toBeVisible();
  await expect(page.getByRole("link", { name: "ledger.csv ↗" })).toHaveAttribute("href", `${DONATIONS_API}/ledger.csv`);

  // No markup ran and no link from the ledger is `javascript:`.
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(page.locator('a[href^="javascript:" i]')).toHaveCount(0);
  await expect(page.locator("main img")).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);

  // A changed entry no longer chains, and the page says so.
  service.ledger = [e1, { ...e2, data: { ...e2.data, fang: "999999" } }];
  await page.reload();
  await expect(page.getByTestId("donations-ledger-broken")).toBeVisible();
});

test("the CSP lets the page reach the donation service, and nothing new besides", async ({ request }) => {
  test.skip(!!process.env.E2E_DEV, "next dev relaxes the CSP");
  const csp = (await request.get("/donations")).headers()["content-security-policy"];
  const connect = csp.split(";").map((d) => d.trim().split(/\s+/)).find((d) => d[0] === "connect-src") ?? [];
  expect(connect).toContain(DONATIONS_API);
  expect(connect.every((s) => s === "connect-src" || s === "'self'" || /^https?:\/\/[^*]+$/.test(s))).toBe(true);
});
