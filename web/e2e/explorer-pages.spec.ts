// Every explorer page and flow, against the mock node filled with protocol v1's shapes
// (e2e/explorer-world.ts), on the production build and its strict CSP (lib/csp.ts: style-src
// 'self' 'nonce-…', so a style attribute in server-rendered HTML is a violation). Each page must
// render, raise no CSP violation and log no error, show strangers' text as text (no markup runs,
// no `javascript:` link), and read v1's rules right: dropped vs failed receipts, tips, names
// signed as names, expired and reserved names, hunts' cancel rule, staking's groups.
import { xLinkCode, type Tx } from "@blockula/sdk";
import { GUESTBOOK, GUESTBOOK_LONG, HOSTILE, HOSTILE_ABORT, HOSTILE_EVENT, HOSTILE_METHOD, LONG_KEY, LONG_POP, PHONE, PROGRAM, seedWorld, TRICKORTREAT, type World } from "./explorer-world";
import { CHAIN_ID, GENESIS, RPC } from "./env";
import { addressOf, GHOST_INACTIVE, VALIDATOR } from "./mock-node";
import { createWallet, cspViolations, expect, test, watchCsp } from "./helpers";
import type { Locator, Page } from "@playwright/test";

/** Node reads that answer 404 on purpose (not a multisig, a page about something that isn't there). */
const EXPECTED_404 = [/\/api\/multisig\//, /\/api\/tx\/0{64}$/, /\/api\/account\/nosuch\.boo$/, /\/api\/hunt\/99$/, /\/api\/program\/boo1[0-9a-z]+$/, /\/api\/programs\?/];

/** Errors the page logs, uncaught exceptions, and node reads that failed unexpectedly, from now on. */
function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("console", (m) => {
    // A failed fetch is logged as a resource error: those are checked by status below.
    if (m.type() === "error" && !/^Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("response", (r) => {
    if (r.status() >= 400 && !EXPECTED_404.some((re) => re.test(r.url()))) errors.push(`${r.status()} ${r.url()}`);
  });
  return errors;
}

/** Open `path`, wait for `ready`, then hold the page to the rules every explorer page keeps. */
async function visit(page: Page, path: string, ready: (p: Page) => Locator, errors: string[]) {
  await page.goto(path);
  await expect(ready(page), path).toBeVisible();
  // A beat for polls and effects to run (and fail, if they would).
  await page.waitForTimeout(150);
  expect(await cspViolations(page), `CSP violations on ${path}`).toEqual([]);
  expect(errors, `errors on ${path}`).toEqual([]);
  // Strangers' text renders as text: no markup ran, and no link from chain data is `javascript:`.
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned), path).toBeUndefined();
  await expect(page.locator('a[href^="javascript:" i]'), path).toHaveCount(0);
  await expect(page.locator("main img[src='x']"), path).toHaveCount(0);
}

const receipt = (p: Page) => p.locator(".receipt .headline");

test("no explorer page server-renders a style attribute (the CSP would block it)", async ({ request, node }) => {
  test.skip(!!process.env.E2E_DEV, "next dev relaxes the CSP");
  const w = seedWorld(node);
  const paths = ["/explore", `/tx/${w.ids.sent}`, `/tx/${w.ids.dropped}`, "/account/vlad.boo", "/boo/vlad", "/boo/lucy", "/block/101", "/trace/vlad.boo", "/name/castle", "/name/tomb", "/programs", "/programs/hunts", "/programs/validators", "/programs/pool", "/programs/names", "/programs/accounts", "/boos", "/guestbook", "/leaderboard", "/hunt/0", "/claim/1", "/seance/2", "/governance", `/program/${PROGRAM}`, `/program/${w.wasm_hash}`, `/tx/${w.ids.programCall}`, `/tx/${w.ids.programFailed}`, "/blackjack", "/blackjack/embed", "/blackjack/share", "/ghost", "/private"];
  for (const path of paths) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    const html = await res.text();
    expect([...html.matchAll(/<[a-z][^>]*\sstyle=/gi)].map((m) => m[0].slice(0, 80)), path).toEqual([]);
  }
});

test.describe("every explorer page", () => {
  let w: World;
  let errors: string[];
  test.beforeEach(async ({ page, node }) => {
    w = seedWorld(node);
    errors = watchErrors(page);
    await watchCsp(page);
  });

  test("the private pool: on with its totals, paused, and not yet enabled", async ({ page, node }) => {
    // Off (the mock's default, what a node answers before governance activates Ghost Mode).
    await visit(page, "/ghost", (p) => p.getByTestId("ghost-pool-off"), errors);
    await expect(page.getByTestId("ghost-off")).toHaveText("Private transfers are not yet enabled on this network.");
    // On: the pool's numbers, from /api/ghost and nothing else.
    node.ghost = { ...GHOST_INACTIVE, active: true, pool: "7992000000", pool_cap: "1000000000000000", frontier_size: 6, nullifiers: 4 };
    await visit(page, "/ghost", (p) => p.getByTestId("ghost-pool"), errors);
    const pool = page.getByTestId("ghost-pool");
    await expect(pool.getByTestId("ghost-pool-state")).toContainText(/on/i);
    await expect(pool).toContainText("7.992");
    await expect(pool).toContainText("1,000,000");
    await expect(page.getByTestId("ghost-fees")).toContainText("0.004");
    await expect(page.getByTestId("ghost-fees")).toContainText("0.104");
    // Paused by the validators: said, with how many signed.
    node.ghost = { ...node.ghost, paused: true, paused_from: 90, pause_votes: 2, pause_threshold: 2 };
    await visit(page, "/ghost", (p) => p.getByTestId("ghost-pool"), errors);
    await expect(page.getByTestId("ghost-pool-state")).toContainText(/paused/i);
  });

  test("the pulse, blocks, accounts and the money trail", async ({ page, node }) => {
    await visit(page, "/explore", (p) => p.getByRole("heading", { name: "blockula-testnet, live" }), errors);
    await expect(page.getByText("The network is healthy")).toBeVisible();
    await expect(page.getByText("Waiting for a block")).toBeVisible();
    await expect(page.locator(".ledger-memo", { hasText: "on its way" })).toBeVisible();
    await expect(page.locator(".ledger-summary").first()).toBeVisible();

    const sealed = node.height;
    await visit(page, `/block/${sealed - 2}`, (p) => p.getByRole("heading", { name: `#${(sealed - 2).toLocaleString("en-US")}` }), errors);
    await visit(page, "/block/1", (p) => p.getByRole("heading", { name: "#1" }), errors);

    await visit(page, "/account/vlad.boo", (p) => p.getByRole("heading", { name: "vlad.boo" }), errors);
    await expect(page.locator(".key-label", { hasText: "Vlad's phone" })).toBeVisible();
    await expect(page.locator(".key-label", { hasText: `claude ${HOSTILE}` })).toBeVisible();
    await expect(page.locator(".chip", { hasText: `github · @vlad${HOSTILE}` })).toBeVisible();
    await visit(page, "/account/lucy.boo", (p) => p.getByTestId("locks"), errors);
    await expect(page.getByTestId("locks")).toContainText("vote on proposal #0");
    await expect(page.getByTestId("locks")).toContainText("vesting until block");
    await visit(page, "/account/coven.boo", (p) => p.getByRole("heading", { name: "coven.boo" }), errors);
    await visit(page, `/account/${w.stranger}`, (p) => p.getByRole("heading", { name: "Unnamed account" }), errors);
    await visit(page, "/account/nosuch.boo", (p) => p.getByRole("heading", { name: "nosuch.boo isn't anyone's" }), errors);

    await visit(page, "/trace/vlad.boo", (p) => p.getByRole("heading", { name: "Around vlad.boo" }), errors);

    // A boo's profile: the name, its handles, what it won. The ledger stays on the account's page.
    await visit(page, "/boo/lucy", (p) => p.getByRole("heading", { name: "lucy.boo" }), errors);
    await expect(page.getByTestId("profile-hunts")).toContainText("jackdishman/blockula#12 for PR #7");
    await expect(page.getByTestId("profile-account")).toHaveAttribute("href", /\/account\/lucy\.boo$/);
    await visit(page, "/boo/Vlad.boo", (p) => p.getByRole("heading", { name: "vlad.boo" }), errors);
    await expect(page.getByTestId("profile-ids").getByTestId("github")).toBeVisible();
    await visit(page, "/boo/nosuch", (p) => p.getByRole("heading", { name: "nosuch.boo isn't anyone's" }), errors);
    await visit(page, "/boo/no", (p) => p.getByRole("heading", { name: "That isn't a .boo name" }), errors);
  });

  test("a linked X handle shows on the account and its names, beside its proof post (docs/X-LINKING.md)", async ({ page, node }) => {
    const owner = node.keysOf(w.mina).keys().next().value as string;
    const record = (memo: string, o: { from?: string; signer?: string } = {}) =>
      node.add({ kind: "transfer", from: o.from ?? w.mina, to: w.mina, amount: 0n, fee: 64_920n, memo, summary: "mina.boo sent 0 FANG to mina.boo", action: { type: "transfer", to: w.mina, amount: "0" }, signer: o.signer ?? owner });
    const chip = page.getByTestId("x-link");

    // No record yet; a payment from someone else with the memo, and an agent key's record, aren't one.
    record("x-link:v1:impostor:66", { from: w.stranger });
    record("x-link:v1:agent_handle:67", { signer: "a9".repeat(32) });
    await visit(page, "/account/mina.boo", (p) => p.getByRole("heading", { name: "mina.boo" }), errors);
    await expect(chip).toHaveCount(0);

    // The account's own record, signed by its owner key.
    record("x-link:v1:BlockulaChain:20");
    await visit(page, "/account/mina.boo", (p) => p.getByTestId("x-link"), errors);
    await expect(chip.getByRole("link", { name: "x · @BlockulaChain" })).toHaveAttribute("href", "https://x.com/BlockulaChain");
    await expect(chip.getByRole("link", { name: "claimed · proof post" })).toHaveAttribute("href", "https://x.com/BlockulaChain/status/20");
    // What the post must hold: the code for this chain, this account and that handle.
    await expect(page.getByTestId("x-proof")).toHaveAttribute("title", new RegExp(xLinkCode({ chainId: CHAIN_ID, genesisHash: GENESIS }, w.mina, "BlockulaChain")));

    // Its name's page shows its owner's link.
    await visit(page, "/name/mina", (p) => p.getByTestId("name-x").getByTestId("x-link"), errors);
    await expect(page.getByTestId("name-x")).toContainText("x · @BlockulaChain");

    // Unlinked: the newest record ends it.
    record("x-unlink:v1");
    await visit(page, "/account/mina.boo", (p) => p.getByRole("heading", { name: "mina.boo" }), errors);
    await expect(chip).toHaveCount(0);
  });

  // A receipt for every kind, a quarter of them per test: each page load is a server render, so
  // all of them in one test wouldn't fit its timeout on a busy machine.
  const PARTS = 4;
  for (let part = 0; part < PARTS; part++) {
    test(`receipts for every kind of transaction, as v1 reports them (${part + 1} of ${PARTS})`, async ({ page }) => {
      const eyebrow = (p: Page) => p.locator(".receipt .eyebrow");
      for (const [name, id] of Object.entries(w.ids).filter((_, i) => i % PARTS === part)) {
        await visit(page, `/tx/${id}`, receipt, errors);
        if (["failed", "ranUnseen", "programFailed"].includes(name)) await expect(eyebrow(page), name).toHaveText("Included, but failed");
        else if (name === "dropped") {
          // Not a failure that ran: not final, nothing charged, no red pill (review-r4-wallet-2).
          await expect(eyebrow(page), name).toHaveText("Dropped, not final");
          await expect(page.locator(".receipt .pill"), name).toHaveText(["dropped"]);
        }
        else if (["waiting", "programWaiting"].includes(name)) await expect(eyebrow(page), name).toHaveText("On its way");
        else await expect(eyebrow(page), name).toHaveText("Receipt");
        // What was signed is rendered here from the action, never taken from the node's summary.
        if (!["dropped", "ranUnseen"].includes(name)) await expect(page.getByTestId("receipt-signs"), name).toBeVisible();
      }
    });
  }

  test("receipts read v1's dropped, failed, tipped, by-name and locking transactions right", async ({ page }) => {
    const { ids } = w;
    // Dropped unrun: in no block, nothing charged, and it may still be included elsewhere.
    await visit(page, `/tx/${ids.dropped}`, receipt, errors);
    await expect(page.locator(".crumbs")).not.toContainText("Block #");
    await expect(page.locator("ol.trace")).toContainText("nothing was charged, but another node may still include it until its valid_until");
    await expect(page.locator("ol.trace")).toContainText("not in any block this node holds");
    await expect(page.locator(".receipt .pill.failed")).toHaveCount(0);
    await expect(page.locator("ol.trace")).not.toContainText("quorum certificate");
    await expect(page.getByText("Balance changes")).toHaveCount(0);
    // Ran in a block this node no longer holds: it was charged.
    await visit(page, `/tx/${ids.ranUnseen}`, receipt, errors);
    await expect(page.locator("ol.trace")).toContainText("where it failed and its fee was charged");
    // Failed in a block: only the fee.
    await visit(page, `/tx/${ids.failed}`, receipt, errors);
    await expect(page.locator(".changes")).toContainText("fee (the action failed)");

    // A tip: the proposer gets it, the rest burns.
    await visit(page, `/tx/${ids.tipped}`, receipt, errors);
    await expect(page.locator(".changes")).toContainText("the base fee (the tip went to the proposer)");
    await expect(page.locator(".changes")).toContainText("+0.0001");
    await expect(page.getByText("the node doesn't say how much")).toHaveCount(0);

    // Signed to a name: paid to whoever owned it then.
    await visit(page, `/tx/${ids.byName}`, receipt, errors);
    await expect(page.getByText("signed to lucy.boo: the account that owned it when this ran")).toBeVisible();

    // A vote locks, a claim comes in, a kind newer than this explorer: never an outflow by default.
    await visit(page, `/tx/${ids.voted}`, receipt, errors);
    await expect(page.getByTestId("amount-hero")).toContainText("locked by the vote, not spent");
    await expect(page.getByTestId("amount-hero")).not.toContainText("−");
    await visit(page, `/tx/${ids.newer}`, receipt, errors);
    await expect(page.getByTestId("amount-hero")).not.toContainText("−");
    await expect(page.locator(".card-note", { hasText: "doesn't know this kind" })).toBeVisible();

    // A memo from a stranger is text.
    await visit(page, `/tx/${ids.received}`, receipt, errors);
    await expect(page.locator(".ledger-memo").first()).toHaveText(`“${HOSTILE}”`);

    // Not there at all.
    await visit(page, `/tx/${"0".repeat(64)}`, (p) => p.getByRole("heading", { name: "No such transaction" }), errors);
  });

  test("printing a receipt prints the receipt", async ({ page }) => {
    await visit(page, `/tx/${w.ids.sent}`, receipt, errors);
    await page.emulateMedia({ media: "print" });
    await expect(receipt(page)).toBeVisible();
    await expect(page.locator(".receipt .print-only")).toBeVisible();
    await expect(page.locator("header.top")).toBeHidden();
  });

  test("names: active, offered, expired, reserved and free", async ({ page }) => {
    await visit(page, "/name/vlad", (p) => p.getByTestId("name-status"), errors);
    await expect(page.getByTestId("name-status")).toContainText("Points to vlad.boo");
    await visit(page, "/name/castle", (p) => p.getByTestId("name-offer"), errors);
    await expect(page.getByTestId("name-offer")).toContainText("Offered to mina.boo: it stays vlad.boo's until they accept it");
    await visit(page, "/name/tomb", (p) => p.getByTestId("name-status"), errors);
    await expect(page.getByTestId("name-status")).toContainText("it points to nobody now, so payments to it fail");
    await expect(page.getByRole("link", { name: "Open its owner's account" })).toBeVisible();
    await expect(page.getByRole("link", { name: /^Send to/ })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open tomb.boo" })).toHaveCount(0);
    await visit(page, "/name/crypt", (p) => p.getByTestId("name-status"), errors);
    await expect(page.getByTestId("name-status")).toHaveText("Reserved at genesis: nobody can register it.");
    await visit(page, "/name/ghoul", (p) => p.getByRole("heading", { name: "Yours for 5 FANG a year" }), errors);
  });

  test("programs, hunts, claims and Séances", async ({ page }) => {
    await visit(page, "/programs", (p) => p.getByRole("heading", { name: "What the chain can do" }), errors);
    // Programs, never contracts (docs/PROGRAMS.md section 1), checked once every figure has loaded.
    await expect(page.getByRole("heading", { name: "Your program here" })).toBeVisible();
    await expect(page.locator(".program-card .figure").filter({ hasText: /…|—/ })).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText(/contract/i);
    await visit(page, "/programs/accounts", (p) => p.getByRole("heading", { name: "Accounts & keys", level: 1 }), errors);
    await expect(page.getByText("the shape deployed programs will use")).toBeVisible();
    await visit(page, "/programs/names", (p) => p.getByRole("heading", { name: "Names", exact: true, level: 1 }), errors);
    const lookup = page.locator("section", { has: page.getByRole("heading", { name: "Look up a name" }) }).getByPlaceholder("ghoul");
    for (const [q, says] of [["tomb", "expired at block"], ["crypt", "reserved at genesis"], ["castle", "offered to"]]) {
      await lookup.fill(q);
      await expect(page.locator(".name-status")).toContainText(says);
    }
    await visit(page, "/programs/hunts", (p) => p.getByRole("heading", { name: "Hunts", exact: true, level: 1 }), errors);
    await expect(page.locator(".bars").first()).toContainText(HOSTILE);
    await visit(page, "/programs/pool", (p) => p.getByText("Séance #2 · sealing votes until block"), errors);
    await visit(page, "/programs/validators", (p) => p.getByRole("heading", { name: "Validators", exact: true, level: 1 }), errors);
    for (const group of ["Active this epoch (2)", "Joining at the next epoch (1)", "Leaving at the next epoch (1)", "Candidates, by stake (2)", "Jailed (1)", "Tombstoned (1)"]) await expect(page.getByRole("heading", { name: group })).toBeVisible();
    await expect(page.getByRole("heading", { name: /Waiting for approval/ })).toHaveCount(0);
    await expect(page.getByTestId("admission")).toContainText("it joins only once 1 of them admit it this epoch");
    // v1's staking actions, and no Unbond (v1 refuses it).
    for (const title of ["Stake with a validator", "Unstake", "Withdraw unbonded stake", "Unjail a validator", "Set commission"]) await expect(page.locator("summary .title", { hasText: title })).toBeVisible();
    await expect(page.locator("summary .sig", { hasText: /^unbond$/ })).toHaveCount(0);
    await visit(page, "/programs/nope", (p) => p.getByRole("heading", { name: "No such program" }), errors);
    // A link that fills an action says it can't tell which network it was made for.
    await visit(page, "/programs/hunts?do=fund_hunt&hunt_id=0&amount=2", (p) => p.locator(".banner", { hasText: "A link filled in this action" }), errors);

    await visit(page, "/hunt/0", receipt, errors);
    await expect(receipt(page)).toHaveText(`“${HOSTILE}”`);
    await expect(page.getByText("Expiring refunds nothing by itself")).toBeVisible();
    await visit(page, "/hunt/1", receipt, errors);
    await expect(page.getByText(/its escrow still held until the creator awards or cancels it/)).toBeVisible();
    await visit(page, "/hunt/2", (p) => p.locator(".headline.won"), errors);
    // Links come from the repo and number, never from the node's *_url fields.
    await expect(page.locator('.headline.won a[target="_blank"]')).toHaveAttribute("href", "https://github.com/jackdishman/blockula/pull/7");
    await visit(page, "/hunt/3", receipt, errors);
    await expect(page.getByText("Cancelled at block #128")).toBeVisible();
    await expect(page.locator('a[href*="evil"]')).toHaveCount(0);
    await visit(page, "/hunt/99", (p) => p.getByRole("heading", { name: "No such hunt" }), errors);

    for (const id of [0, 1, 2, 3, 4, 5]) await visit(page, `/claim/${id}`, (p) => p.getByText(`Claim #${id}`, { exact: true }).first(), errors);
    await expect(page.getByText(HOSTILE)).toBeVisible();
    await visit(page, "/seance/1", (p) => p.getByText("Closed at block #210"), errors);
    await expect(page.getByText("1 accepted · 0 below the threshold · 1 spam")).toBeVisible();
    await visit(page, "/seance/2", (p) => p.getByText(/^Sealing votes until block/), errors);
  });

  test("on a node without /api/programs, the Programs page lists recent creates and says so", async ({ page, node }) => {
    node.listsPrograms = false;
    await visit(page, "/programs", (p) => p.getByTestId("deployed-card").first(), errors);
    await expect(page.locator('section[aria-labelledby="deployed-heading"] .sub')).toContainText("programs created in a window of recent blocks");
  });

  test("a deployed program, its receipts, and the text its deployer chose", async ({ page, node }) => {
    // The program's page: what the chain holds (facts) apart from the names its deployer chose (claims, as text).
    await visit(page, `/program/${PROGRAM}`, (p) => p.getByTestId("program-record"), errors);
    await expect(page.getByTestId("version-digest")).toContainText(/[0-9a-f]{64}/);
    await expect(page.getByTestId("upgradability")).toContainText("Immutable: no account can ever change this program's code.");
    await expect(page.getByRole("heading", { name: "Methods" })).toBeVisible();
    await expect(page.getByText("named by the deployer").first()).toBeVisible();
    // A method named `<script>…` is text in a box of its own: no element came of it.
    await expect(page.getByTestId("methods").locator("code.named", { hasText: HOSTILE_METHOD })).toBeVisible();
    await expect(page.getByTestId("methods").locator("code.named", { hasText: HOSTILE_EVENT })).toBeVisible();
    await expect(page.locator("main script, main img")).toHaveCount(0);
    await expect(page.getByTestId("methods")).toContainText("view: a read, nothing signed");
    await expect(page.getByTestId("methods")).toContainText("payable");
    // Its transactions are the calls that named it. Its record names a method no program can have (and a selector
    // that isn't its name's), so the SDK refuses the record and the page offers no form to run or sign anything.
    await expect(page.locator(".ledger-summary", { hasText: "called program" }).first()).toBeVisible();
    await expect(page.getByTestId("program-calls-refused")).toContainText("doesn't check out, so this page offers no forms for it");
    await expect(page.getByRole("button", { name: /^(Sign|Send|Run|Review)/ })).toHaveCount(0);
    // The code it's made of.
    await visit(page, `/program/${w.wasm_hash}`, (p) => p.getByTestId("code-record"), errors);
    await expect(page.getByTestId("exports").locator("code.named", { hasText: HOSTILE_METHOD })).toBeVisible();
    // Not an address, a hash or a name that's there.
    await visit(page, "/program/castle.boo", (p) => p.getByRole("heading", { name: "No such program" }), errors);
    await visit(page, `/program/${addressOf("ee".repeat(32))}`, (p) => p.getByRole("heading", { name: "No such program" }), errors);

    // The receipts: facts the chain applied, then (apart) what the programs said.
    await visit(page, `/tx/${w.ids.programUpload}`, receipt, errors);
    await expect(page.getByTestId("program-facts")).toContainText("It applied.");
    await expect(page.getByTestId("program-outside-vm")).toContainText("59100000 upload deposit");
    await expect(page.getByTestId("program-claims")).toHaveCount(0);
    // The raw action, with its code in hex, is cut: hundreds of kilobytes aren't dumped on the page.
    await page.getByText("What was signed, exactly").click();
    await expect(page.locator("details.raw pre")).toContainText(/\(\d[\d,]* characters\)/);

    // A v1 action is shown exactly as before, whole: an added key's public key and its proof aren't cut (only a program's blobs are).
    await visit(page, `/tx/${w.ids.keyAdded}`, receipt, errors);
    await page.getByText("What was signed, exactly").click();
    const rawAction = await page.locator("details.raw pre").innerText();
    expect(rawAction).toBe(JSON.stringify(node.txs.get(w.ids.keyAdded)?.action, null, 2));
    expect(rawAction).toContain(LONG_KEY);
    expect(rawAction).toContain(LONG_POP);
    expect(rawAction).not.toMatch(/\(\d[\d,]* characters\)/);

    await visit(page, `/tx/${w.ids.programCreate}`, receipt, errors);
    await expect(page.getByTestId("program-created")).toContainText(PROGRAM);
    await expect(page.getByTestId("program-outside-vm")).toContainText("25600000 record deposit + 100000000 account creation fee (burned)");
    await expect(page.locator(".changes")).toContainText("Program record deposit, bonded");
    await expect(page.locator(".changes")).toContainText("fee, record deposit and account-creation fee");
    await page.getByTestId("program-created").getByRole("link").click();
    await expect(page.getByTestId("program-record")).toBeVisible();

    await visit(page, `/tx/${w.ids.programCall}`, receipt, errors);
    await expect(page.getByTestId("program-balance-changes")).toContainText("−0.0128");
    // A node's junk where an address goes is text, never a link.
    await expect(page.getByTestId("program-balance-changes").getByRole("link")).toHaveCount(1);
    await expect(page.getByTestId("program-balance-changes").locator("code.named", { hasText: "javascript:" })).toBeVisible();
    await expect(page.getByTestId("program-claims-note")).toContainText("checks none of this");
    const claims = page.getByTestId("program-claims");
    await expect(claims.locator("code.named", { hasText: HOSTILE_METHOD })).toBeVisible();
    await expect(claims.locator("code.named", { hasText: HOSTILE_EVENT })).toBeVisible();
    await expect(claims).toContainText("0x0100000000000000");
    await expect(claims).toContainText("(200 bytes)");
    await expect(page.locator("main script, main img")).toHaveCount(0);
    // What was signed is described from the action's structure, never its method name.
    await expect(page.getByTestId("receipt-signs")).toContainText("Call program");
    await expect(page.getByTestId("receipt-signs")).not.toContainText("script");

    // A payout that opened an account: what its program's own send burned is a fact of the receipt, and the ledger counts it.
    const payout = w.addPayout();
    await visit(page, `/tx/${payout}`, receipt, errors);
    await expect(page.getByTestId("program-burned")).toContainText(/0\.1\s*FANG/);
    await expect(page.getByTestId("program-burned")).toContainText("not the signer's");
    await expect(page.getByTestId("program-facts")).toContainText("Burned by its programs");
    await expect(page.locator(".changes")).not.toContainText("don't balance");
    await visit(page, `/tx/${w.ids.programCall}`, receipt, errors);
    await expect(page.getByTestId("program-burned")).toHaveCount(0);

    await visit(page, `/tx/${w.ids.programFailed}`, receipt, errors);
    await expect(page.getByTestId("program-outcome")).toContainText("aborted with code 7");
    await expect(page.getByTestId("program-outcome")).toContainText("Its fee was charged and nothing else happened.");
    await expect(page.getByTestId("program-outcome")).not.toContainText("oops");
    await expect(page.getByTestId("program-claims").locator("code.named", { hasText: HOSTILE_ABORT })).toBeVisible();
    await expect(page.locator(".changes")).toContainText("fee (the action failed)");

    await visit(page, `/tx/${w.ids.programWaiting}`, receipt, errors);
    await expect(page.getByTestId("program-facts")).toContainText("It hasn't run yet");

    // The programs page lists it beside the built-in ones; its account page says it's a program.
    await visit(page, "/programs", (p) => p.getByRole("heading", { name: "Programs anyone deployed" }), errors);
    // The page says what it lists: every program, from the node's list.
    await expect(page.locator('section[aria-labelledby="deployed-heading"] .sub')).toContainText("Every program on this chain, newest first");
    const card = page.getByTestId("deployed-card").first();
    await expect(card).toBeVisible();
    await expect(card.locator("code.named", { hasText: HOSTILE_METHOD })).toBeVisible();
    await expect(page.locator("main script, main img")).toHaveCount(0);
    await card.click();
    await expect(page.getByTestId("program-record")).toBeVisible();
    await visit(page, `/account/${PROGRAM}`, (p) => p.getByTestId("is-a-program"), errors);
    await page.getByTestId("is-a-program").click();
    await expect(page.getByTestId("program-record")).toBeVisible();
    // Typing an address opens it.
    await visit(page, "/programs", (p) => p.getByRole("search", { name: "Open a program or code" }), errors);
    await page.getByLabel("Open a program by its address, or a code by its hash").fill(PROGRAM);
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.getByTestId("program-record")).toBeVisible();
  });

  test("the command palette finds names, accounts and transactions", async ({ page }) => {
    await visit(page, "/explore", (p) => p.getByRole("heading", { name: "blockula-testnet, live" }), errors);
    await page.keyboard.press("Control+k");
    const search = page.getByRole("dialog", { name: "Search and commands" });
    await expect(search).toBeVisible();
    await search.getByRole("textbox", { name: "Search" }).fill("castle");
    await expect(search.getByText("castle.boo").first()).toBeVisible();
    await search.getByRole("textbox", { name: "Search" }).fill(w.ids.sent);
    await expect(search.getByText(/Transaction|transaction/).first()).toBeVisible();
    // A program by its address.
    await search.getByRole("textbox", { name: "Search" }).fill(PROGRAM);
    await expect(search.getByText(/^Program boo1/).first()).toBeVisible();
    expect(await cspViolations(page)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("people: accounts by name, richest, newest active and alphabetical, with the newest names", async ({ page }) => {
    // The Pulse's accounts figure opens the directory.
    await visit(page, "/explore", (p) => p.getByRole("heading", { name: "blockula-testnet, live" }), errors);
    // The pulse: people active this week, not validators or the house bots.
    await expect(page.getByTestId("pulse-active")).toHaveText("5 boos active this week");
    await page.getByTestId("pulse-people").click();
    await expect(page).toHaveURL(/\/boos\/?$/);
    await visit(page, "/boos", (p) => p.getByRole("heading", { name: "Boos", exact: true }), errors);
    const list = page.getByTestId("people-list");
    await expect(list.locator(".person-name", { hasText: "vlad.boo" })).toBeVisible();
    await expect(page.getByTestId("recent-names").getByRole("link", { name: "castle.boo" })).toBeVisible();
    // Richest first: balances never rise down the list.
    const balances = await list.locator(".person-balance span").evaluateAll((els) => els.map((e) => Number((e.getAttribute("title") ?? "0").split(" ")[0].replace(/,/g, ""))));
    expect(balances.length).toBeGreaterThan(2);
    expect(balances).toEqual([...balances].sort((a, b) => b - a));
    // A named account's row says its name, never its address, as the link.
    const vladRow = list.getByTestId("person").filter({ has: page.locator(".person-name", { hasText: "vlad.boo" }) });
    await expect(vladRow.locator(".person-name")).toHaveAttribute("href", /\/boo\/vlad\/?$/);
    await expect(vladRow.getByTestId("person-send")).toHaveAttribute("href", /\/send\/?\?to=vlad\.boo$/);

    await page.getByTestId("sort-names").click();
    await expect(page.getByTestId("sort-names")).toHaveAttribute("aria-pressed", "true");
    // Only named accounts, alphabetically (once the node's answer for this sort is in).
    await expect
      .poll(async () => {
        const names = await list.locator(".person-name").allTextContents();
        return names.length > 1 && names.every((n) => n.endsWith(".boo")) && names.join() === [...names].sort((a, b) => a.localeCompare(b)).join();
      })
      .toBe(true);
    await page.getByTestId("sort-recent").click();
    await expect(list.getByTestId("person").first()).toBeVisible();

    await page.getByTestId("sort-balance").click();
    await page.getByTestId("people-search").fill("mina");
    await expect(list.locator(".person-name")).toHaveText(["mina.boo"]);
    await page.getByTestId("people-search").fill("nobodyhere");
    await expect(page.getByRole("link", { name: "Look up nobodyhere.boo" })).toHaveAttribute("href", /\/account\/nobodyhere\.boo\/?$/);
    expect(await cspViolations(page)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

test.describe("the explorer from an account holder's side", () => {
  let w: World;
  let errors: string[];
  let me: string;
  test.beforeEach(async ({ page, node }) => {
    errors = watchErrors(page);
    await watchCsp(page);
    me = (await createWallet(page)).account;
    w = seedWorld(node, me);
  });

  test("the guestbook: unclaimed, then empty, then signed, with every memo shown as text", async ({ page, node }) => {
    const heading = (p: Page) => p.getByRole("heading", { name: "The guestbook" });
    // The Boos page links to it.
    await visit(page, "/boos", (p) => p.getByRole("heading", { name: "Boos", exact: true }), errors);
    await page.getByTestId("boos-guestbook").click();
    await expect(page).toHaveURL(/\/guestbook\/?$/);

    // Nobody has the name: the chain's owner is told how to claim it.
    await visit(page, "/guestbook", heading, errors);
    await expect(page.getByTestId("guestbook-empty")).toContainText("Nobody has claimed guestbook.boo on this chain yet");
    await expect(page.getByTestId("guestbook-empty").getByRole("link", { name: "register guestbook.boo" })).toHaveAttribute("href", /\/name\/guestbook\/?$/);
    // Both ways to sign: the wallet's Send, filled in, and an agent, in words.
    await expect(page.getByTestId("guestbook-send")).toHaveAttribute("href", /\/send\/?\?to=guestbook\.boo&amount=0\.1$/);
    await expect(page.getByTestId("guestbook-sign")).toContainText("Ask your agent");

    // Claimed, and nobody has signed.
    node.names.set("guestbook", GUESTBOOK);
    await visit(page, "/guestbook", (p) => p.getByTestId("guestbook-empty"), errors);
    await expect(page.getByTestId("guestbook-empty")).toHaveText("No signatures yet. Be the first.");

    // Signed: payments that ran and paid it, newest first; not what it sent, what failed or what's still waiting.
    const { signed } = w.addGuestbook();
    await visit(page, "/guestbook", (p) => p.getByTestId("guestbook-list"), errors);
    await expect(page.getByTestId("guestbook-untrusted")).toContainText("written by whoever sent it");
    await expect(page.getByTestId("guestbook-count")).toHaveText("5 signatures");
    const rows = page.getByTestId("signature");
    await expect(rows.getByTestId("signature-from")).toHaveText(["renfield.boo", "lucy.boo", "mina.boo", `${w.stranger.slice(0, 10)}…${w.stranger.slice(-6)}`, "vlad.boo"]);
    await expect(page.getByTestId("guestbook-list")).not.toContainText("not a signature");
    // A name links by name, an unnamed sender by address; each row has its receipt.
    await expect(rows.nth(4).getByTestId("signature-from")).toHaveAttribute("href", /\/boo\/vlad\/?$/);
    await expect(rows.nth(3).getByTestId("signature-from")).toHaveAttribute("href", new RegExp(`/account/${w.stranger}/?$`));
    await expect(rows.nth(4).getByTestId("signature-tx")).toHaveAttribute("href", new RegExp(`/tx/${signed.vlad}/?$`));
    // Strangers' memos: markup as text, hiding characters gone, long ones cut short, none without a note.
    await expect(rows.nth(3).getByTestId("signature-memo")).toHaveText(`“${HOSTILE}”`);
    await expect(rows.nth(0).getByTestId("signature-memo")).toHaveText("“hello dlrow there”");
    const long = (await rows.nth(1).getByTestId("signature-memo").textContent()) ?? "";
    expect(long.endsWith("…”")).toBe(true);
    expect([...long].length).toBeLessThan(GUESTBOOK_LONG.length);
    await expect(rows.nth(2)).toContainText("signed without a word");
    await expect(page.getByTestId("guestbook-list").locator("a[href^='http']")).toHaveCount(0);
  });

  test("the leaderboard: unclaimed names, then empty boards, then ranked, with names shown as text", async ({ page, node }) => {
    const heading = (p: Page) => p.getByRole("heading", { name: "The leaderboard" });
    // The guestbook links to it.
    await visit(page, "/guestbook", (p) => p.getByRole("heading", { name: "The guestbook" }), errors);
    await page.getByTestId("guestbook-leaderboard").click();
    await expect(page).toHaveURL(/\/leaderboard\/?$/);

    // Neither name is claimed here; the Soul board comes from the node's own list.
    await visit(page, "/leaderboard", (p) => p.getByTestId("souls-list"), errors);
    await expect(heading(page)).toBeVisible();
    await expect(page.getByTestId("signers-empty")).toHaveText("Nobody has claimed guestbook.boo on this chain yet.");
    await expect(page.getByTestId("players-empty")).toHaveText("Nobody has claimed trickortreat.boo on this chain yet.");
    await expect(page.getByTestId("souls-list").getByTestId("board-who")).toHaveText(["mina.boo", "lucy.boo", "renfield.boo"]);
    await expect(page.getByTestId("souls-points")).toHaveText(["12", "9", "6"]);

    // Claimed, nothing yet.
    node.names.set("guestbook", GUESTBOOK);
    node.names.set("trickortreat", TRICKORTREAT);
    await visit(page, "/leaderboard", (p) => p.getByTestId("signers-empty"), errors);
    await expect(page.getByTestId("signers-empty")).toHaveText("No signatures yet.");
    await expect(page.getByTestId("players-empty")).toHaveText("Nobody has played yet.");

    // Ranked.
    w.addGuestbook();
    w.addLeaderboard();
    await visit(page, "/leaderboard", (p) => p.getByTestId("signers-list"), errors);
    await expect(page.getByTestId("players-list")).toBeVisible();
    await expect(page.getByTestId("signers-scope")).toContainText("From the latest 6 signatures (5 signers)");
    const stranger = `${w.stranger.slice(0, 10)}…${w.stranger.slice(-6)}`;
    await expect(page.getByTestId("signers-list").getByTestId("board-who")).toHaveText(["vlad.boo", "renfield.boo", "lucy.boo", "mina.boo", stranger]);
    await expect(page.getByTestId("signers-count")).toHaveText(["2 signatures", "1 signature", "1 signature", "1 signature", "1 signature"]);
    // Trick or treat: by net; lucy's dust, failure and waiting play and the bot's own transfer don't count.
    await expect(page.getByTestId("players-list").getByTestId("board-who")).toHaveText(["mina.boo", "renfield.boo", stranger, "vlad.boo"]);
    await expect(page.getByTestId("players-net")).toHaveText(["+2", "+1", "-1", "-2"]);
    await expect(page.getByTestId("players-detail")).toHaveText(["1 play, won 3", "0 plays, won 1", "1 play, won 1", "2 plays, won 0"]);
    // Names link by name, unnamed accounts by address; memos are never shown.
    await expect(page.getByTestId("signers-list").getByTestId("board-who").first()).toHaveAttribute("href", /\/boo\/vlad\/?$/);
    await expect(page.getByTestId("signers-list").getByTestId("board-who").nth(4)).toHaveAttribute("href", new RegExp(`/account/${w.stranger}/?$`));
    await expect(page.locator("main")).not.toContainText("onerror");
    await expect(page.locator("main")).not.toContainText("treat!");
    await expect(page.locator("main").locator("a[href^='http']")).toHaveCount(0);
  });

  test("their own receipts, account and names", async ({ page }) => {
    // Their own names stay names in summaries (audit main13-render-6): on the wallet's activity,
    // and on the receipt it links to.
    const offered = page.locator(".ledger-summary", { hasText: "You offered castle.boo to mina.boo" });
    await expect(offered).toBeVisible({ timeout: 9000 });
    await offered.click();
    await expect(receipt(page)).toHaveText("You offered castle.boo to mina.boo");
    expect(await cspViolations(page)).toEqual([]);
    await visit(page, `/account/${me}`, (p) => p.getByText("Your account, as the chain sees it"), errors);
    await expect(page.getByRole("button", { name: "Export CSV" })).toBeVisible();
    await visit(page, "/name/castle", (p) => p.getByRole("heading", { name: "You own this name" }), errors);
    await expect(page.locator("summary .title", { hasText: "Withdraw the offer" })).toBeVisible();
    await visit(page, "/name/tomb", (p) => p.getByRole("heading", { name: "You own this name" }), errors);
    await expect(page.locator("details[open] summary .title", { hasText: "Renew tomb.boo before it's lost" })).toBeVisible();
    // Request: a link to a prefilled Send to their name on this wallet's origin, a QR code of it, never a payment.
    await visit(page, `/account/${me}`, (p) => p.getByText("Your account, as the chain sees it"), errors);
    await expect(page.getByRole("main").getByRole("link", { name: "Receive", exact: true })).toHaveAttribute("href", /\/receive\/?$/);
    await page.getByTestId("request").click();
    await page.getByTestId("request-amount").fill("2.5");
    await page.getByTestId("request-memo").fill("for the pumpkins");
    const link = new URL((await page.getByTestId("request-link").textContent()) ?? "");
    // On the wallet's own origin (walletUrl: here the build's passkey domain; on a node, its /wallet).
    expect(link.pathname).toBe("/send");
    expect(Object.fromEntries(link.searchParams)).toMatchObject({ to: "vlad.boo", amount: "2.5", memo: "for the pumpkins" });
    await expect(page.getByRole("img", { name: /^QR code: payment request to/ })).toBeVisible();
    // (What Send does with such a link, fill the form and say so, is e2e/paylink.spec.ts.)
    // Their own row in Boos offers Receive, not Send.
    await visit(page, "/boos", (p) => p.getByRole("heading", { name: "Boos", exact: true }), errors);
    const mine = page.getByTestId("person").filter({ has: page.locator(".you") });
    await expect(mine.getByRole("link", { name: "Receive" })).toBeVisible();
    await expect(mine.getByTestId("person-send")).toHaveCount(0);
    await visit(page, "/hunt/0", (p) => p.getByRole("heading", { name: "You put this up" }), errors);
    await expect(page.getByText(/You can cancel it and refund its funders once it expires/)).toBeVisible();
    await expect(page.locator("summary .title", { hasText: "Cancel and refund" })).toHaveCount(0);
    await visit(page, "/hunt/1", (p) => p.getByRole("heading", { name: "You put this up" }), errors);
    await expect(page.locator("summary .title", { hasText: "Cancel and refund" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Add to the bounty" })).toHaveCount(0);
  });

  test("on a phone, a receipt's buttons fit the screen", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await visit(page, `/tx/${w.ids.opened}`, receipt, errors);
    const again = page.getByRole("link", { name: /^Send .* 1 FANG again$/ });
    await expect(again).toBeVisible();
    await expect(again).toHaveText(`Send ${w.stranger.slice(0, 10)}…${w.stranger.slice(-6)} 1 FANG again`);
    const width = () => page.evaluate(() => document.documentElement.scrollWidth);
    expect(await width()).toBeLessThanOrEqual(390);
    // Nor does anything else long a stranger can write (labels, handles, addresses in what was signed).
    for (const path of [`/tx/${w.ids.sent}`, `/tx/${w.ids.agent}`, `/account/${me}`, "/explore", "/boos", "/hunt/0", "/programs/validators"]) {
      await visit(page, path, (p) => p.locator("main h1, main .headline").first(), errors);
      expect(await width(), path).toBeLessThanOrEqual(390);
    }
  });

  test("offering to one's own signed name previews acceptance, not an offer (audit polish P2)", async ({ page, node }) => {
    node.names.set("castle", w.lucy);
    node.nameInfo.set("castle", { offered_to: me });
    await page.goto("/programs/names?do=transfer_name&name=castle&to=vlad.boo");
    const f = page.locator("details.action", { has: page.locator("summary .title", { hasText: "Offer a name" }) });
    const unlock = f.getByRole("button", { name: "Unlock to sign" });
    await expect(unlock.or(f.getByRole("button", { name: "Preview" }))).toBeVisible();
    if (await unlock.isVisible()) await unlock.click();
    await f.getByRole("button", { name: "Preview" }).click();
    await expect(f.getByTestId("action-preview").locator(".headline")).toHaveText("Accept castle.boo: it becomes this account's name");
    await expect(f.getByTestId("preflight")).not.toContainText("isn't this account's to offer");
    // The resolution informs only the forecast: without witnesses the signed recipient stays a name.
    await expect(f.getByTestId("signs")).toContainText("vlad.boo");
    expect(node.submitted).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("previews of every program action render, with v1's refusals", async ({ page, node }) => {
    await visit(page, "/programs/accounts", (p) => p.getByRole("heading", { name: "Accounts & keys", level: 1 }), errors);
    const form = (title: string) => page.locator("details.action", { has: page.locator("summary .title", { hasText: title }) });
    const preview = async (title: string, fill: Record<string, string>) => {
      const f = form(title);
      if ((await f.getAttribute("open")) == null) await f.locator("summary").click();
      // The first form on a page unlocks the wallet for all of them.
      const unlock = f.getByRole("button", { name: "Unlock to sign" });
      await expect(unlock.or(f.getByRole("button", { name: "Preview" }))).toBeVisible();
      if (await unlock.isVisible()) await unlock.click();
      for (const [label, value] of Object.entries(fill)) await f.getByLabel(label, { exact: true }).fill(value);
      await f.getByRole("button", { name: "Preview" }).click();
      await expect(f.getByTestId("action-preview")).toBeVisible();
      await expect(f.getByTestId("preflight")).toBeVisible();
      return f;
    };
    // A payment that opens an account: the creation fee is counted and said.
    const pay = await preview("Send FANG", { To: w.fresh, Amount: "1" });
    await expect(pay.getByTestId("preflight")).toContainText("Opening its account burns 0.1 FANG");
    await expect(pay.getByTestId("signs")).toContainText("Send 1 FANG");
    await preview("Register a Familiar", { "Agent key id": PHONE });

    await page.goto("/programs/names");
    await preview("Register a name", { Name: "ghoul" });
    await preview("Renew a name", { Name: "vlad" });
    await preview("Offer a name", { Name: "castle", To: "lucy.boo" });
    // review-main13-2: castle.boo is this account's (offered to mina.boo), so sending it to oneself
    // withdraws the offer: the headline says what the chain will do, and the "accept" form refuses.
    const accept = await preview("Accept a name", { Name: "castle" });
    await expect(accept.getByTestId("action-preview").locator(".headline")).toHaveText("Withdraw your offer of castle.boo");
    await expect(accept.getByTestId("preflight")).toContainText("owns castle.boo, so this would withdraw its offer, not accept one");
    const withdraw = await preview("Withdraw an offer", { Name: "castle" });
    await expect(withdraw.getByTestId("action-preview").locator(".headline")).toHaveText("Withdraw your offer of castle.boo");
    await preview("Release a name", { Name: "castle" });

    await page.goto("/programs/hunts");
    await preview("Put up a hunt", { Repository: "jackdishman/blockula", "Issue number": "20", Title: "A title", Bounty: "10" });
    await preview("Add to a bounty", { Hunt: "0", Amount: "1" });
    const cancel = await preview("Cancel a hunt", { Hunt: "0" });
    await expect(cancel.getByTestId("preflight")).toContainText("can be cancelled by its creator after block");
    await expect(cancel.getByRole("button", { name: "Sign & send anyway" })).toBeVisible();
    await preview("Award a hunt", { Hunt: "0", Winner: "lucy.boo", "Pull request number": "4" });

    await page.goto("/programs/pool");
    await preview("Fund the pool", { Amount: "1" });
    await preview("Vouch for a newcomer", { Newcomer: "renfield.boo" });
    await preview("Withdraw vested rewards", {});

    await page.goto("/programs/validators");
    await preview("Stake with a validator", { Validator: VALIDATOR, Amount: "1" });
    await preview("Unstake", { Validator: VALIDATOR, Amount: "1" });
    await preview("Withdraw unbonded stake", {});
    await preview("Set commission", { "Commission (basis points)": "500" });
    expect(await cspViolations(page)).toEqual([]);
    expect(errors).toEqual([]);
    expect(node.submitted.length).toBe(0);
  });

  test("a payment and an award to a name sign the name, so a lying node can't redirect them (audit main13-signing-1)", async ({ page, node }) => {
    const alice = addressOf("a1".repeat(32));
    const bob = addressOf("b0".repeat(32));
    const mallory = addressOf("66".repeat(32));
    node.names.set("alice", alice);
    node.names.set("bob", bob);
    node.nameLies.set("alice", mallory);
    node.nameLies.set("bob", mallory);
    node.credit(me, "100");

    await visit(page, "/programs/accounts?do=transfer&to=alice.boo&amount=1", (p) => p.locator(".banner"), errors);
    await page.getByRole("button", { name: "Unlock to sign" }).first().click();
    await page.getByRole("button", { name: "Preview" }).click();
    await expect(page.getByTestId("signed-name")).toHaveText("alice.boo");
    await expect(page.getByTestId("by-chain")).toContainText("Signed as the name: the chain acts on whoever owns alice.boo when this transaction runs");
    await expect(page.getByTestId("by-chain")).toContainText(mallory);
    await page.getByRole("button", { name: "Sign & send" }).click();
    await expect(receipt(page)).toBeVisible();
    expect((node.submitted.at(-1) as Tx).action).toEqual({ type: "transfer", to: "alice.boo", amount: "1000000000" });
    expect(node.accounts.get(alice)?.balance).toBe(1_000_000_000n);
    expect(node.accounts.get(mallory)?.balance ?? 0n).toBe(0n);
    await expect(page.getByText("signed to alice.boo: the account that owned it when this ran")).toBeVisible();

    await visit(page, "/hunt/0", (p) => p.getByRole("heading", { name: "You put this up" }), errors);
    await page.getByRole("button", { name: "Unlock to sign" }).first().click();
    await page.locator("summary", { hasText: "Award it" }).click();
    const award = page.locator("details.action[open]");
    await award.getByLabel("Winner", { exact: true }).fill("bob.boo");
    await award.getByLabel("Pull request number", { exact: true }).fill("9");
    await award.getByRole("button", { name: "Preview" }).click();
    await expect(award.getByTestId("signed-name")).toHaveText("bob.boo");
    await award.getByRole("button", { name: "Sign & send" }).click();
    // The hunt's own page has a receipt-style plate too, so wait for the tx itself (it's signed after the passkey check).
    await expect.poll(() => node.submitted.at(-1)?.action).toMatchObject({ type: "award_hunt", hunt_id: 0, to: "bob.boo", pr: 9 });
    await expect(receipt(page)).toBeVisible();
    expect(node.accounts.get(bob)?.balance).toBe(25_000_000_000n);
    expect(node.accounts.get(mallory)?.balance ?? 0n).toBe(0n);
  });

  test("a validator field signs an address, and says when only this node vouched for it", async ({ page, node }) => {
    node.names.set("fangs", VALIDATOR);
    node.credit(me, "100");
    await visit(page, "/programs/validators?do=delegate&validator=fangs.boo&amount=2", (p) => p.locator(".banner"), errors);
    await page.getByRole("button", { name: "Unlock to sign" }).first().click();
    await page.getByRole("button", { name: "Preview" }).click();
    await expect(page.getByTestId("signed-name")).toHaveText(VALIDATOR);
    await expect(page.getByText("Looked up on your node only, not proven. Check this address before you sign.")).toBeVisible();
    await page.getByRole("button", { name: "Sign & send" }).click();
    await expect(receipt(page)).toBeVisible();
    expect((node.submitted.at(-1) as Tx).action).toEqual({ type: "delegate", validator: VALIDATOR, amount: "2000000000" });
  });

  test("a hunt's expiry is days of the chain's blocks from the height it's signed against (audit main13-signing-4)", async ({ page, node }) => {
    // A node that says blocks come ten times faster than they do can't stretch the escrow tenfold.
    node.statusExtra = { block_time_ms: 100 };
    node.credit(me, "100");
    await visit(page, "/programs/hunts?do=create_hunt&repo=jackdishman/blockula&issue=21&title=Ghosts&amount=10&days=30", (p) => p.locator(".banner"), errors);
    await page.getByRole("button", { name: "Unlock to sign" }).first().click();
    await page.getByRole("button", { name: "Preview" }).click();
    await expect(page.getByTestId("expires")).toContainText("30 days of blocks after #");
    await page.getByRole("button", { name: "Sign & send" }).click();
    await expect(receipt(page)).toBeVisible();
    const tx = node.submitted.at(-1) as Tx;
    expect(tx.action.type).toBe("create_hunt");
    // valid_until is counted from the same height, 600 blocks on.
    expect((tx.action as { expires_at: number }).expires_at - (tx.valid_until - 600)).toBe(30 * 86_400);
  });

  test("notices: a payment arrives; an agent's spend is caught even when dust pushes it out of view (audit main13-signing-6)", async ({ page, node }) => {
    await visit(page, "/explore", (p) => p.getByRole("heading", { name: "blockula-testnet, live" }), errors);
    await page.waitForTimeout(4500); // the first look is the baseline
    node.add({ kind: "transfer", from: w.mina, to: me, amount: 3_000_000_000n, fee: 64_920n, memo: "", summary: "mina.boo sent 3 FANG to vlad.boo", action: { type: "transfer", to: me, amount: "3000000000" } });
    await expect(page.locator(".notice", { hasText: "You received" })).toBeVisible({ timeout: 9000 });

    // An agent spends, then a stranger's 26 dust payments push it out of the node's 25-entry list.
    node.add({ kind: "transfer", from: me, to: w.renfield, amount: 4_000_000_000n, fee: 64_920n, memo: "", summary: "vlad.boo sent 4 FANG to renfield.boo", signer: "a9".repeat(32), action: { type: "transfer", to: w.renfield, amount: "4000000000" } });
    node.acct(me).nonce += 1;
    node.spent.set("a9".repeat(32), (node.spent.get("a9".repeat(32)) ?? 0n) + 4_000_064_920n);
    for (let i = 0; i < 26; i++) node.add({ kind: "transfer", from: w.lucy, to: me, amount: 1n, fee: 64_920n, memo: "", summary: "lucy.boo sent 0.000000001 FANG to vlad.boo", action: { type: "transfer", to: me, amount: "1" } });
    await expect(page.locator(".notice.agent", { hasText: "Your agent “claude" })).toBeVisible({ timeout: 9000 });
    expect(await cspViolations(page)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a payment to a watched account that seals between the two reads is no missed spend (audit review-main13-4)", async ({ page, node }) => {
    await page.addInitScript(([key, address]) => localStorage.setItem(key, JSON.stringify([{ address, label: "mina.boo", at: 1 }])), [`blockula.watch:${RPC}`, w.mina]);
    // No WatchingList on this page: only Alerts can consume the watched-account hook (polish P4).
    await visit(page, "/programs", (p) => p.getByRole("heading", { name: "What the chain can do" }), errors);
    await page.waitForTimeout(4500); // the first look is the baseline
    // A round reads this account, then the watched one; a payment from this account to the watched
    // one seals in between (just before the watched account's read, which only these notices
    // make): that read announces it first, and this account's next read sees its nonce moved.
    node.beforeAccountRead = (id) => {
      if (id !== w.mina) return;
      node.beforeAccountRead = null;
      node.add({ kind: "transfer", from: me, to: w.mina, amount: 2_000_000_000n, fee: 64_920n, memo: "", summary: "vlad.boo sent 2 FANG to mina.boo", action: { type: "transfer", to: w.mina, amount: "2000000000" } });
      node.acct(me).nonce += 1;
    };
    await expect(page.locator(".notice", { hasText: "Watching mina.boo" })).toBeVisible({ timeout: 9000 });
    // Through this account's next read: no notice says a spend was pushed out of view. (Sampled,
    // not retried until it passes: a notice that showed and was dismissed still counts.)
    const shown = new Set<string>();
    for (let i = 0; i < 24; i++) {
      for (const text of await page.locator(".notice").allInnerTexts()) shown.add(text);
      await page.waitForTimeout(250);
    }
    expect([...shown].filter((text) => text.includes("pushed out of view"))).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("linking an X account: the code, the record signed by this device, the chip, and unlinking", async ({ page, node }) => {
    node.credit(me, "5");
    const code = xLinkCode({ chainId: CHAIN_ID, genesisHash: GENESIS }, me, "BlockulaChain");
    await page.goto("/x");
    await page.getByRole("button", { name: "Unlock with passkey" }).click();
    await expect(page.getByRole("heading", { name: "Link your X account" })).toBeVisible();
    await expect(page.getByTestId("x-linked")).toHaveCount(0);

    // Step 1: the post, with the code for this account and that handle.
    await page.getByLabel("Your X handle").fill("not a handle");
    await expect(page.getByTestId("x-step-code")).toContainText("An X handle is 1 to 15 letters, digits or underscores.");
    await page.getByLabel("Your X handle").fill("@BlockulaChain");
    await expect(page.getByTestId("x-post-text")).toHaveText(`Verifying my Blockula account on blockula.app.\n\n${code}`);
    await expect(page.getByRole("link", { name: "Post it on X ↗" })).toHaveAttribute("href", `https://x.com/intent/post?text=${encodeURIComponent(`Verifying my Blockula account on blockula.app.\n\n${code}`)}`);

    // Step 2: a post under another handle is refused before anything is signed; the right one is recorded.
    const step = page.getByTestId("x-step-record");
    await step.getByLabel("Link to your post").fill("https://x.com/impostor/status/21");
    await step.getByRole("button", { name: "Preview" }).click();
    await expect(step).toContainText("under @impostor, not @BlockulaChain");
    await step.getByLabel("Link to your post").fill("https://x.com/BlockulaChain/status/20?s=20");
    await step.getByRole("button", { name: "Preview" }).click();
    await expect(step.getByTestId("action-preview").locator(".headline")).toHaveText("Record @BlockulaChain as this account's X account");
    await expect(step.getByTestId("memo")).toContainText("x-link:v1:BlockulaChain:20");
    const before = node.submitted.length;
    await step.getByRole("button", { name: "Sign & send" }).click();
    await expect(receipt(page)).toBeVisible();
    expect(node.submitted.length).toBe(before + 1);
    const tx = node.submitted.at(-1) as Tx;
    expect([tx.from, tx.action, tx.memo]).toEqual([me, { type: "transfer", to: me, amount: "0" }, "x-link:v1:BlockulaChain:20"]);
    expect(await cspViolations(page)).toEqual([]);

    // The account's page shows it, and its holder can change it.
    await visit(page, `/account/${me}`, (p) => p.getByTestId("x-link"), errors);
    await expect(page.getByTestId("x-link")).toContainText("x · @BlockulaChain");
    await expect(page.getByTestId("x-manage")).toHaveText("Change X link");

    // Unlink.
    await page.goto("/x");
    await page.getByRole("button", { name: "Unlock with passkey" }).click();
    const linked = page.getByTestId("x-linked");
    await expect(linked).toContainText("x · @BlockulaChain");
    await linked.locator("summary").click();
    await linked.getByRole("button", { name: "Preview" }).click();
    await expect(linked.getByTestId("memo")).toContainText("x-unlink:v1");
    await linked.getByRole("button", { name: "Sign & send" }).click();
    await expect(receipt(page)).toBeVisible();
    expect((node.submitted.at(-1) as Tx).memo).toBe("x-unlink:v1");
    await visit(page, `/account/${me}`, (p) => p.getByTestId("x-manage"), errors);
    await expect(page.getByTestId("x-link")).toHaveCount(0);
    await expect(page.getByTestId("x-manage")).toHaveText("Link X");
  });

  test("notices stop when the node turns out to be on another chain (audit main13-signing-5)", async ({ page, node }) => {
    await visit(page, "/explore", (p) => p.getByRole("heading", { name: "blockula-testnet, live" }), errors);
    await page.waitForTimeout(4500);
    node.chainId = "blockula-evil";
    await expect(page.getByTestId("wrong-chain")).toBeVisible({ timeout: 9000 });
    node.add({ kind: "transfer", from: w.mina, to: me, amount: 1000_000_000_000n, fee: 64_920n, memo: "", summary: "mina.boo sent 1,000 FANG to vlad.boo", action: { type: "transfer", to: me, amount: "1000000000000" } });
    await page.waitForTimeout(9000);
    await expect(page.locator(".notice")).toHaveCount(0);
  });
});

