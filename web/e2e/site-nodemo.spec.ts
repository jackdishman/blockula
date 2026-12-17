// The project site built without NEXT_PUBLIC_DEMO_NODE and with no chains listed: the home page
// shows no readout, the directory shows its empty state, the site talks to no node at all, and
// everything else is there.
import { expect, test } from "@playwright/test";
import { cspViolations, watchCsp } from "./helpers";

test("with no public chain node configured, the home page reads nothing and shows no readout", async ({ page }) => {
  await watchCsp(page);
  const fetches: string[] = [];
  page.on("request", (r) => {
    if (["fetch", "xhr"].includes(r.resourceType()) && !r.url().startsWith("http://localhost")) fetches.push(r.url());
  });
  const res = await page.goto("/");
  expect(res?.headers()["content-security-policy"]).toContain("connect-src 'self';");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("A post-quantum blockchain built for agents.");
  await expect(page.getByTestId("site-readout")).toHaveCount(0);
  // The wallet link is the site's constant (web/lib/site.ts WALLET_URL), not the node's.
  await expect(page.getByTestId("site-wallet-cta")).toHaveAttribute("href", "https://wallet.blockula.app/wallet/");
  await expect(page.locator("#run .landing-cmd")).toHaveCount(2);
  await page.waitForTimeout(500);
  expect(fetches).toEqual([]);
  expect(await cspViolations(page)).toEqual([]);
});

test("with no chains listed, /chains says how to be the first", async ({ page }) => {
  await watchCsp(page);
  await page.goto("/chains");
  await expect(page.getByRole("heading", { name: "Chains you can join", level: 1 })).toBeVisible();
  const empty = page.getByTestId("chains-empty");
  await expect(empty).toContainText("No chains listed yet");
  await expect(empty).toContainText("List it on blockula.app");
  await expect(empty.locator(".landing-cmd code")).toHaveText(["curl -fsSL https://github.com/jackdishman/blockula/releases/latest/download/install.sh | sh", "blockula create"]);
  await expect(page.getByTestId("chain-list")).toHaveCount(0);
  await expect(page.getByTestId("chains-list-yours")).toBeVisible();
  await expect(page.getByTestId("contribute-prompt")).toContainText("Contribute to Blockula");
  expect(await cspViolations(page)).toEqual([]);
});

test("without a public chain node, /x still explains how to link and points at no wallet", async ({ page }) => {
  await watchCsp(page);
  const res = await page.goto("/x");
  expect(res?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Link your X account", level: 1 })).toBeVisible();
  await expect(page.getByTestId("site-x-page")).toBeVisible();
  await expect(page.getByTestId("site-x-demo-wallet")).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
});
