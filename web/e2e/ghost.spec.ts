// 👻 Ghost Mode in the wallet, end to end on a real `blockula dev --ghost` chain (e2e/ghost-node.sh:
// a node built with `npm run build:wallet`). Three passkey wallets: one turns on private receiving,
// another makes FANG private, pays the first privately by .boo name after confirming its
// fingerprint, and makes some public again to a third. Every proof is made in the page's Web
// Worker, under the node's real CSP. Runs with E2E_GHOST=1.
//
// GHOST_SHOTS=<dir> also saves screenshots of the pages there.
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { addAuthenticator, cspViolations, watchCsp } from "./helpers";

test.describe.configure({ mode: "serial" });

const SHOTS = process.env.GHOST_SHOTS;
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
}

/** Script errors and wallet files the node didn't serve, from now on. (The node's own 404s are answers.) */
function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(`console: ${m.text()}`));
  page.on("response", (r) => {
    const path = new URL(r.url()).pathname;
    if (r.status() >= 400 && path.startsWith("/wallet/")) errors.push(`${r.status()} ${path}`);
  });
  return errors;
}

/** From the node's link to an open wallet with faucet FANG and a name. */
async function onboard(page: Page, name: string) {
  await page.goto("/wallet/");
  await page.getByRole("link", { name: "Make a wallet" }).first().click();
  await page.getByTestId("terms-checkbox").check();
  await page.getByRole("button", { name: "I agree" }).click();
  await page.getByRole("button", { name: "Skip intro" }).click();
  await page.getByRole("button", { name: "Create wallet with passkey" }).click();
  await expect(page.getByRole("heading", { name: /landed!$/ })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Next: your recovery kit" }).click();
  await page.getByRole("button", { name: /^Skip for now/ }).click();
  await page.getByPlaceholder("vlad").fill(name);
  await page.getByRole("button", { name: `Claim ${name}.boo` }).click();
  await expect(page.getByRole("heading", { name: /^Welcome to the night/ })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Open my wallet" }).click();
  await expect(page.getByText("The account of")).toBeVisible();
}

async function person(browser: import("@playwright/test").Browser, name: string) {
  const page = await (await browser.newContext()).newPage();
  await addAuthenticator(page);
  await watchCsp(page);
  const errors = watchErrors(page);
  await onboard(page, name);
  return { page, errors };
}

const PROOF = 240_000;

test("shield, a private send to a .boo name by its fingerprint, and unshield", async ({ browser, request }) => {
  test.setTimeout(900_000);
  const tag = Date.now().toString(36).slice(-5);
  const [aliceName, bobName, carolName] = [`alice${tag}`, `bob${tag}`, `carol${tag}`];

  const ghost = await (await request.get("/api/ghost")).json();
  expect(ghost.active).toBe(true);

  const alice = await person(browser, aliceName);
  const bob = await person(browser, bobName);
  const carol = await person(browser, carolName);

  // Alice turns on private receiving: a short confirm, then her fingerprint to read out.
  await alice.page.getByRole("link", { name: "Receive", exact: true }).first().click();
  const receive = alice.page.getByTestId("private-receive");
  // Once, on a test chain: the one-line warning.
  await expect(receive.getByTestId("ghost-warning")).toHaveText(/Ghost Mode isn't audited, so it's for test chains only\./);
  await receive.getByRole("button", { name: "Got it" }).click();
  await expect(receive.getByTestId("ghost-warning")).toHaveCount(0);
  await receive.getByTestId("publish-start").click();
  await expect(receive.getByTestId("publish-confirm")).toContainText(`${aliceName}.boo`);
  await receive.getByTestId("publish-go").click();
  await expect(receive.getByTestId("private-receiving-on")).toBeVisible({ timeout: 60_000 });
  const fingerprint = (await receive.getByTestId("ghost-fingerprint").innerText()).trim();
  expect(fingerprint).toMatch(/^[0-9a-f]{4}(-[0-9a-f]{4}){4}$/);
  await shot(alice.page, "3-receive-fingerprint");
  // The node reports the same address for her name.
  const published = await (await request.get(`/api/ghost/address/${aliceName}.boo`)).json();
  expect(published.fingerprint).toBe(fingerprint);

  // Bob: both balances on Home, nothing private yet.
  const home = bob.page.getByTestId("balances");
  await expect(home.getByTestId("balance-private")).toHaveText(/^0(\.0+)? /, { timeout: 60_000 });
  // Carol hasn't turned on private receiving: a private send to her isn't offered.
  await bob.page.getByRole("link", { name: "Send", exact: true }).first().click();
  await bob.page.getByTestId("private-toggle").click();
  await bob.page.getByRole("button", { name: "Got it" }).click();
  await bob.page.getByPlaceholder("alice.boo").fill(`${carolName}.boo`);
  await expect(bob.page.getByTestId("private-recipient")).toContainText(`${carolName}.boo can't receive privately yet`);
  await expect(bob.page.getByRole("button", { name: "Review" })).toBeDisabled();

  // Make 10 private.
  await bob.page.goto("/wallet/");
  await bob.page.getByRole("button", { name: "Unlock with passkey" }).click();
  await bob.page.getByTestId("ghost-actions").getByRole("link", { name: "Make private" }).click();
  await expect(bob.page).toHaveURL(/\/wallet\/private\/?\?do=in$/);
  await bob.page.getByTestId("shield-amount").fill("10");
  await bob.page.getByRole("button", { name: "Make private", exact: true }).last().click();
  await expect(bob.page.getByTestId("shield-review")).toContainText("Only this passkey can see and spend your private FANG");
  await bob.page.getByTestId("shield-confirm").click();
  await expect(bob.page.getByTestId("ghost-done")).toContainText("Made private", { timeout: PROOF });
  await bob.page.getByRole("link", { name: "Done" }).click();
  await expect(bob.page.getByTestId("balance-private")).toHaveText(/(^|\s)10 /, { timeout: 60_000 });
  await expect(bob.page.getByTestId("balance-public")).toHaveText(/84\.\d+ /);
  await shot(bob.page, "1-balances");

  // A private send to alice.boo: nothing goes until her fingerprint is confirmed.
  await bob.page.getByRole("link", { name: "Send", exact: true }).first().click();
  await bob.page.getByTestId("private-toggle").click();
  await bob.page.getByPlaceholder("alice.boo").fill(`${aliceName}.boo`);
  await expect(bob.page.getByTestId("private-recipient")).toHaveText(`Private send to ${aliceName}.boo · fingerprint ${fingerprint}`);
  await bob.page.getByPlaceholder("0.0").fill("3");
  await bob.page.getByPlaceholder("trick or treat").fill("for the candles");
  await bob.page.getByRole("button", { name: "Review" }).click();
  const review = bob.page.getByTestId("private-review");
  await expect(review.getByTestId("private-fingerprint")).toContainText(fingerprint);
  const confirm = review.getByTestId("private-confirm");
  await expect(confirm).toBeDisabled();
  // A fingerprint that's one character off is refused: the SDK's rule, the whole of it.
  const wrong = fingerprint.slice(0, -1) + (fingerprint.endsWith("0") ? "1" : "0");
  await review.getByTestId("fingerprint-input").fill(wrong);
  await expect(review.getByTestId("fingerprint-bad")).toBeVisible();
  await expect(confirm).toBeDisabled();
  await review.getByTestId("fingerprint-input").fill(fingerprint.slice(0, 9));
  await expect(confirm).toBeDisabled();
  const before = (await (await request.get("/api/ghost")).json()).nullifiers;
  await review.getByTestId("fingerprint-input").fill(` ${fingerprint.toUpperCase()} `);
  await expect(review.getByTestId("fingerprint-ok")).toBeVisible();
  await expect(confirm).toBeEnabled();
  await shot(bob.page, "2-private-send");
  await confirm.click();
  await expect(bob.page.getByTestId("ghost-done")).toContainText("Sent privately", { timeout: PROOF });
  expect((await (await request.get("/api/ghost")).json()).nullifiers).toBeGreaterThan(before);
  const sendTx = (await bob.page.getByRole("link", { name: "View the receipt" }).getAttribute("href"))?.match(/[0-9a-f]{64}/)?.[0];
  expect(sendTx).toBeTruthy();
  await bob.page.getByRole("link", { name: "Done" }).click();
  // 10 − 3 − the 0.004 fee.
  await expect(bob.page.getByTestId("balance-private")).toHaveText(/(^|\s)6\.996 /, { timeout: 60_000 });

  // Alice sees it arrive, with its memo, and nobody else's page says so.
  await alice.page.goto("/wallet/private/");
  await alice.page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(alice.page.getByTestId("balance-private")).toHaveText(/(^|\s)3 /, { timeout: 60_000 });
  await alice.page.getByTestId("ghost-notes").locator("summary").click();
  await expect(alice.page.getByTestId("ghost-notes")).toContainText("for the candles");

  // Bob makes 2 public, to Carol: the amount and the recipient are public again.
  await bob.page.getByTestId("ghost-actions").getByRole("link", { name: "Make public" }).click();
  await bob.page.getByTestId("unshield-to").fill(`${carolName}.boo`);
  await bob.page.getByTestId("unshield-amount").fill("2");
  await bob.page.getByRole("button", { name: "Make public", exact: true }).last().click();
  await expect(bob.page.getByTestId("unshield-public")).toBeVisible();
  await expect(bob.page.getByTestId("unshield-review")).toContainText(`${carolName}.boo`);
  const carolBefore = BigInt((await (await request.get(`/api/account/${carolName}.boo`)).json()).balance);
  await bob.page.getByTestId("unshield-confirm").click();
  await expect(bob.page.getByTestId("ghost-done")).toContainText("Made public", { timeout: PROOF });
  const carolAfter = BigInt((await (await request.get(`/api/account/${carolName}.boo`)).json()).balance);
  expect(carolAfter - carolBefore).toBe(2_000_000_000n);
  await bob.page.getByRole("link", { name: "Done" }).click();
  await expect(bob.page.getByTestId("balance-private")).toHaveText(/(^|\s)4\.992 /, { timeout: 60_000 });
  // Carol's wallet shows it as public FANG.
  await carol.page.reload();
  await carol.page.getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(carol.page.getByTestId("balance-public")).toHaveText(/96\.\d+ /, { timeout: 30_000 });

  // The explorer: the private send names no one and no amount.
  await carol.page.goto(`/wallet/tx/${sendTx}/`);
  const main = carol.page.locator("main");
  await expect(main.getByTestId("ghost-note")).toBeVisible({ timeout: 30_000 });
  await expect(main).toContainText("👻 a ghost transaction happened");
  for (const hidden of [aliceName, bobName, "for the candles"]) await expect(main).not.toContainText(hidden);
  await expect(main).not.toContainText(/\b3 (FANG|🧛)/);
  await shot(carol.page, "4-explorer-private-tx");

  // The pool page: on, with what's in it.
  await carol.page.goto("/wallet/ghost/");
  const pool = carol.page.getByTestId("ghost-pool");
  await expect(pool.getByTestId("ghost-pool-state")).toContainText(/on/i, { timeout: 30_000 });
  // 10 in, 2 out, two 0.004 fees burned from it.
  await expect(pool).toContainText("7.992");
  await expect(carol.page.getByTestId("ghost-fees")).toContainText("0.004");
  await shot(carol.page, "5-explorer-pool");

  for (const p of [alice, bob, carol]) {
    expect(await cspViolations(p.page)).toEqual([]);
    expect(p.errors).toEqual([]);
  }
});
