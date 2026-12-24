// Send and Receive, the two actions Home puts first: the form catches a payment that can't go
// through (yourself, a bad address, a pasted link, the fee, a first payment), shows the total
// before Review, and Receive keeps a bad amount or memo out of the link it copies.
import type { Page } from "@playwright/test";
import { addressOf } from "./mock-node";
import { createWallet, cspViolations, expect, test, watchCsp } from "./helpers";

const ALICE = addressOf("a1".repeat(32));

const sendForm = (page: Page) => ({
  to: page.getByPlaceholder(/^alice\.boo or /),
  amount: page.getByPlaceholder("0.0"),
  review: page.getByRole("button", { name: "Review" }),
});

test("Send catches a self-send, a bad address, a pasted payment link, and shows the fee before Review", async ({ page, node }) => {
  await watchCsp(page);
  const { account } = await createWallet(page);
  node.names.set("alice", ALICE);
  node.credit(ALICE, "1");
  await page.getByRole("link", { name: "Send", exact: true }).first().click();
  const f = sendForm(page);

  await f.to.fill(account);
  await expect(page.getByText("That's you! Pick someone else.")).toBeVisible();
  await f.amount.fill("1");
  await expect(f.review).toBeDisabled();

  await f.to.fill("boo1notanaddress");
  await expect(page.getByText("That address doesn't look right. Check for typos.")).toBeVisible();
  await expect(f.review).toBeDisabled();

  await f.to.fill("https://wallet.example/send?to=alice.boo&amount=1");
  await expect(page.getByText("That's a payment link. Open it, or paste the name or address it pays.")).toBeVisible();
  await expect(f.review).toBeDisabled();

  await f.to.fill("alice.boo");
  await expect(page.getByText(/the chain pays its owner when this runs/)).toBeVisible();
  await f.amount.fill("1");
  await expect(page.getByTestId("send-cost")).toContainText("Fee ");
  await expect(page.getByTestId("send-cost")).toContainText("Total ");
  await expect(f.review).toBeEnabled();

  // Enter reviews, as a form should.
  await f.amount.press("Enter");
  await expect(page.getByRole("heading", { name: "Review" })).toBeVisible();
  await expect(page.getByTestId("send-review-total")).toBeVisible();
  await page.getByRole("button", { name: "← Edit" }).click();
  await expect(f.amount).toBeFocused();
  expect(await cspViolations(page)).toEqual([]);
});

test("Receive keeps a bad amount out of the copied link, and Copy says it copied", async ({ page, context }) => {
  await watchCsp(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { account } = await createWallet(page);
  await page.getByRole("link", { name: "Receive" }).first().click();
  const amount = page.getByPlaceholder("Payer chooses");
  const copy = page.getByRole("button", { name: "Copy link" });
  await expect(copy).toBeEnabled();

  await amount.fill("0");
  await expect(page.getByText("Enter more than zero, or leave it empty.")).toBeVisible();
  await expect(page.getByTestId("request-held")).toContainText("leave the amount out");
  await expect(page.getByRole("button", { name: "Copy link" })).toBeDisabled();
  await expect(page.getByTestId("paylink")).not.toContainText("amount=");

  await amount.fill("1.5");
  await expect(page.getByTestId("request-held")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copy link" })).toBeEnabled();
  await expect(page.getByRole("img", { name: new RegExp(`QR code: payment link to ${account} for 1.5 FANG`) })).toBeVisible();
  await page.getByRole("button", { name: "Copy link" }).click();
  await expect(page.getByRole("button", { name: "Copied ✓" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("amount=1.5");

  await page.getByPlaceholder("for the pumpkins").fill("x".repeat(257));
  await expect(page.getByText("Memos are limited to 256 bytes.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy link" })).toBeDisabled();
  expect(await cspViolations(page)).toEqual([]);
});
