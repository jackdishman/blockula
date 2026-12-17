// The project site (NEXT_PUBLIC_SITE=project, components/site/): blockula.app's home page, with
// the public chain (NEXT_PUBLIC_DEMO_NODE, mocked here) whose readout it reads from the browser,
// the chain directory at /chains, /x, and none of the wallet's routes or chrome.
import { expect, test, type Page, type Route } from "@playwright/test";
import { DEMO_NODE } from "./env";
import { cspViolations, watchCsp } from "./helpers";

const GENESIS = "d3".repeat(32);
const cors = { "access-control-allow-origin": "*" };
/** The wallet every "make a wallet" link opens (web/lib/site.ts WALLET_URL). */
const WALLET_URL = "https://wallet.blockula.app/wallet/";
const REPO = "https://github.com/jackdishman/blockula";
/** What the site never says (the redesign's copy rules), in what a visitor can read. */
const BANNED = /\b(mainnet|demo|example|playground|value|price|buy|sell|invest\w*|returns|play money|worth nothing|contracts?)\b|[—–]/i;

// The build lists the fixture chains (e2e/fixtures/chains): their nodes are site-chains.spec.ts's
// business, so here they never answer (and nothing leaves the machine).
test.beforeEach(({ page }) => page.route(/^https:\/\/[^/]*(chains-fixture\.com|tail1234\.ts\.net)\/api\//, (r) => r.abort()));

/** The public chain's node behind routes. */
async function publicChain(page: Page) {
  const reads = { status: 0 };
  await page.route(`${DEMO_NODE}/api/status`, (r) => {
    reads.status += 1;
    return r.fulfill({
      headers: cors,
      json: { chain_id: "blockula-demo", name: "Blockula", token: "FANG", height: 4210, block_time_ms: 2000, active_validators: 9, version: "1.0.17", faucet: true, genesis_hash: GENESIS, wallet: "/wallet/" },
    });
  });
  return reads;
}

test("the home page: the hero with the public chain's readout, why, who, and running your own", async ({ page }) => {
  await watchCsp(page);
  const reads = await publicChain(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("A post-quantum blockchain built for agents.");
  const home = page.getByTestId("site-home");
  await expect(home).toContainText("ML-DSA-65 (NIST FIPS 204)");
  await expect(home).toContainText("X25519 + ML-KEM-768");
  await expect(home).toContainText("Blocks on Blockula's public chain are final in about 2 seconds.");
  // One primary action, to the wallet; the secondary one to running your own.
  const cta = page.getByTestId("site-wallet-cta");
  await expect(cta).toContainText("Make a passkey wallet and send a post-quantum transaction");
  await expect(cta).toHaveAttribute("href", WALLET_URL);
  await expect(home.getByRole("link", { name: "Run your own chain" })).toHaveAttribute("href", "#run");
  await expect(home).toContainText("Passkey wallet. No seed phrase, no install.");
  // The readout is the node's: validators, finality from its block time, its release.
  await expect(page.getByTestId("readout-validators")).toHaveText("9");
  await expect(page.getByTestId("readout-finality")).toHaveText("~2 s");
  await expect(page.getByTestId("readout-release")).toHaveText("v1.0.17");
  expect(reads.status).toBeGreaterThan(0);
  await expect(page.getByRole("img", { name: "Count Blockula, a black voxel bat with red wings" })).toHaveAttribute("src", "/brand/count-blockula-front.png");

  // Why it matters: three points, each with its source.
  await expect(page.locator("#why h3")).toHaveText(["Harvest now, decrypt later.", "Final in about 2 seconds.", "Agents are first-class users."]);
  await expect(page.locator("#why .src").first()).toHaveAttribute("href", `${REPO}/blob/main/docs/PQ-TRANSPORT.md`);
  await expect(page.locator("#why").getByRole("link", { name: /COMPARISON\.md/ })).toHaveAttribute("href", `${REPO}/blob/main/docs/COMPARISON.md`);
  await expect(page.locator("#who h3")).toHaveText(["AI agent builders", "Node operators", "Post-quantum researchers", "Developers building for a group"]);
  // Running your own, and autonomy marked as planned.
  await expect(page.locator("#run .landing-cmd code")).toHaveText([`curl -fsSL ${REPO}/releases/latest/download/install.sh | sh`, "blockula create"]);
  const autonomy = page.locator("#autonomy");
  await expect(autonomy.locator(".tag")).toHaveText("Planned");
  await expect(autonomy.getByRole("link", { name: /Read the plan/ })).toHaveAttribute("href", `${REPO}/blob/main/docs/AUTONOMY.md`);

  // The header: the wordmark to the top, the sections, the chain directory.
  const nav = page.getByRole("navigation", { name: "Sections" });
  await expect(page.getByRole("link", { name: "Blockula, top of the page" })).toHaveAttribute("href", "#top");
  await expect(nav.getByRole("link", { name: "Who it's for" })).toHaveAttribute("href", "#who");
  await expect(nav.getByRole("link", { name: "Explore chains" })).toHaveAttribute("href", "/chains");
  await expect(nav.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", REPO);
  // The footer: what it is, and its links.
  await expect(page.getByTestId("imprint-note")).toHaveText("Experimental software. No third-party security audit.");
  const links = page.getByTestId("imprint-terms");
  await expect(links.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "/terms");
  await expect(links.getByRole("link", { name: "Privacy" })).toHaveAttribute("href", "/privacy");
  await expect(links.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", REPO);
  await expect(links.getByRole("link", { name: "Docs" })).toHaveAttribute("href", `${REPO}/tree/main/docs`);
  await expect(page.getByTestId("x-account")).toHaveAttribute("href", "https://x.com/BlockulaChain");
  await expect(page.getByTestId("site-x-link")).toHaveAttribute("href", "/x");

  // Gone from the home page: the old sections, the bar above the header, any wallet chrome.
  for (const id of ["agents", "demo", "kit", "chains", "compare", "join-in"]) await expect(page.locator(`#${id}`), id).toHaveCount(0);
  await expect(page.getByTestId("places")).toHaveCount(0);
  await expect(page.getByTestId("network-badge")).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Network" })).toHaveCount(0);
  // Nothing the project never says.
  expect(await page.locator("body").innerText()).not.toMatch(BANNED);
  expect(await cspViolations(page)).toEqual([]);
});

test("an unreachable node: the readout says so, and the page still works", async ({ page }) => {
  await watchCsp(page);
  await page.route(`${DEMO_NODE}/api/**`, (r) => r.abort());
  await page.goto("/");
  await expect(page.getByTestId("site-readout")).toHaveAttribute("data-state", "down");
  await expect(page.getByTestId("readout-validators")).toHaveText("Not answering");
  await expect(page.getByTestId("site-wallet-cta")).toHaveAttribute("href", WALLET_URL);
  await expect(page.locator("#run .landing-cmd")).toHaveCount(2);
  expect(await cspViolations(page)).toEqual([]);
});

test("a node that answers garbage reads as not answering", async ({ page }) => {
  await page.route(`${DEMO_NODE}/api/**`, (r: Route) => r.fulfill({ headers: cors, body: "<html>not a node</html>", contentType: "text/html" }));
  await page.goto("/");
  await expect(page.getByTestId("site-readout")).toHaveAttribute("data-state", "down");
});

test("the page may talk to the public chain's node and the listed chains' nodes only (CSP connect-src)", async ({ page }) => {
  const res = await page.goto("/");
  const csp = res?.headers()["content-security-policy"] ?? "";
  // The listed nodes follow (e2e/site-chains.spec.ts checks the whole list).
  expect(csp).toContain(`connect-src 'self' ${DEMO_NODE} https://`);
  expect(csp).not.toContain("localhost:7070");
});

test("the wallet's routes go to the home page; the site's own pages stay", async ({ page }) => {
  await page.route(`${DEMO_NODE}/api/**`, (r) => r.abort());
  for (const path of ["/welcome", "/send?to=alice.boo&amount=1", "/explore", "/tx/abc", "/nope"]) {
    const res = await page.request.get(path, { maxRedirects: 0 });
    expect(res.status(), path).toBe(307);
    expect(new URL(res.headers().location, "http://x").pathname, path).toBe("/");
  }
  for (const path of ["/chains", "/x", "/terms", "/privacy", "/brand/bat-mark.svg"]) expect((await page.request.get(path, { maxRedirects: 0 })).status(), path).toBe(200);
  await page.goto("/send");
  await expect(page).toHaveURL(/localhost:\d+\/$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

test("fits a 390 px phone, dark on every system setting", async ({ page }) => {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 390, height: 844 });
    await publicChain(page);
    await page.goto("/");
    await expect(page.getByTestId("readout-validators")).toHaveText("9");
    const by = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(by, scheme).toBeLessThanOrEqual(1);
    // The page is painted on the html element, in the design's background.
    const bg = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    expect(bg, scheme).toBe("rgb(12, 10, 9)");
  }
});

test("the site serves its Terms of Use and Privacy Policy with the same header and footer", async ({ page }) => {
  await watchCsp(page);
  await page.goto("/terms");
  await expect(page.getByRole("heading", { name: "Terms of Use", level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Who it's for" })).toHaveAttribute("href", "/#who");
  await expect(page.getByTestId("imprint-note")).toHaveText("Experimental software. No third-party security audit.");
  await page.goto("/privacy");
  await expect(page.getByRole("heading", { name: "Privacy Policy", level: 1 })).toBeVisible();
  await page.goto("/send");
  await expect(page).toHaveURL(/\/$/);
  expect(await cspViolations(page)).toEqual([]);
});

test("the site serves /x, how to link an X account", async ({ page }) => {
  await watchCsp(page);
  const res = await page.request.get("/x", { maxRedirects: 0 });
  expect(res.status()).toBe(200);
  await page.goto("/x");
  await expect(page.getByRole("heading", { name: "Link your X account", level: 1 })).toBeVisible();
  await expect(page.getByTestId("site-x-page")).toBeVisible();
  await expect(page.getByTestId("site-x-demo-wallet")).toHaveAttribute("href", `${DEMO_NODE}/wallet/x/`);
  await expect(page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Explore chains" })).toHaveAttribute("href", "/chains");
  await expect(page.getByTestId("site-x-link")).toHaveAttribute("href", "/x");
  expect(await page.locator("main").innerText()).not.toMatch(BANNED);
  expect(await cspViolations(page)).toEqual([]);
});

test("every page of the site carries the share card, and its image is served", async ({ request }) => {
  const IMAGE = "https://blockula.app/share/blockula.png";
  const cases = [
    ["/", "Blockula: a post-quantum blockchain built for agents", "Blockula is a post-quantum blockchain built for agents. Make a passkey wallet and send a transaction, or run a chain of your own. It is free and open source."],
    ["/chains", "Explore chains · Blockula", "Chains people run with Blockula and open to everyone. Use one from its wallet, or help run it as a validator."],
    ["/terms", "Terms of Use · Blockula", "The terms for using Blockula's site, wallet and nodes. For education and research only."],
    ["/privacy", "Privacy Policy · Blockula", "What the Blockula project's site, explorer and wallet keep and send."],
    ["/x", "Link your X account · Blockula", "Show your X handle on a Blockula account with one public post. The project's only X account is @BlockulaChain."],
  ] as const;
  for (const [path, title, description] of cases) {
    const html = await (await request.get(path)).text();
    const tag = (attr: "name" | "property", key: string) => {
      const all = [...html.matchAll(new RegExp(`<meta ${attr}="${key}" content="([^"]*)"`, "g"))];
      expect(all.length, `${path} ${key} appears once`).toBe(1);
      return all[0][1].replace(/&amp;/g, "&").replace(/&#x27;/g, "'");
    };
    expect(tag("property", "og:title"), path).toBe(title);
    expect(tag("property", "og:description"), path).toBe(description);
    expect(tag("property", "og:type"), path).toBe("website");
    expect(tag("property", "og:site_name"), path).toBe("Blockula");
    expect(tag("property", "og:url"), path).toBe(path === "/" ? "https://blockula.app" : `https://blockula.app${path}`);
    expect(tag("property", "og:image"), path).toBe(IMAGE);
    expect(tag("property", "og:image:width"), path).toBe("1200");
    expect(tag("property", "og:image:height"), path).toBe("630");
    expect(tag("property", "og:image:alt"), path).toContain("Blockula bat");
    expect(tag("name", "twitter:card"), path).toBe("summary_large_image");
    expect(tag("name", "twitter:site"), path).toBe("@BlockulaChain");
    expect(tag("name", "twitter:title"), path).toBe(title);
    expect(tag("name", "twitter:description"), path).toBe(description);
    expect(tag("name", "twitter:image"), path).toBe(IMAGE);
  }
  // The image is a file of this site, outside the wallet-route redirect (proxy.ts): a 1200x630 PNG.
  const res = await request.get("/share/blockula.png", { maxRedirects: 0 });
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toBe("image/png");
  const png = await res.body();
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
});
