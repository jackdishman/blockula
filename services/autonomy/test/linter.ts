// The copy linter, offline: a good and a bad post for every rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import { closerSimilarity, demoLinkExempt, findUrls, lint, sentences, urlAllowed, weightedLength, type LintInput, type LintOptions, type RuleId } from "../src/linter.js";

const TREASURY = "0xbbd310F34D3c36Ba47960f68618870FbA551B4B3";
const CLAIMS = [{ id: "validators", span: "9" }, { id: "guide", span: "docs/BECOME-A-VALIDATOR.md" }];
/** A post that passes everything: the tests below break it one rule at a time. */
const GOOD = "9 validators sign Blockula blocks right now. Count them yourself: https://demo.blockula.app/api/validators. The guide to running one is docs/BECOME-A-VALIDATOR.md at github.com/jackdishman/blockula";

const rules = (text: string, opts: LintOptions = {}, claims: LintInput["claims"] = CLAIMS): RuleId[] => [...new Set(lint({ text, claims }, opts).map((v) => v.rule))];
/** The post with its middle sentence replaced: the hook and the sourced closer stay. */
const withBody = (body: string) => `9 validators sign Blockula blocks right now. ${body} The guide to running one is docs/BECOME-A-VALIDATOR.md at github.com/jackdishman/blockula`;
const bad = (rule: RuleId, text: string, opts?: LintOptions) => assert.ok(rules(text, opts).includes(rule), `expected ${rule} for ${JSON.stringify(text)}, got ${JSON.stringify(rules(text, opts))}`);
const good = (text: string, opts?: LintOptions) => assert.deepEqual(lint({ text, claims: CLAIMS }, opts), [], JSON.stringify(text));

test("the good post passes every rule", () => {
  good(GOOD);
  good(GOOD, { closerHistory: ["Read the fee rules in docs/REFERENCE.md"], addressAllowlist: [TREASURY] });
});

test("length: 280 by X's weighted count, where a link counts 23", () => {
  assert.equal(weightedLength("hello"), 5);
  assert.equal(weightedLength("see https://github.com/jackdishman/blockula/blob/main/docs/a-very-long-path-that-goes-on-and-on.md"), 4 + 23);
  assert.equal(weightedLength("see github.com/jackdishman/blockula"), 4 + 23);
  // A short link still counts 23, and wide characters count 2.
  assert.equal(weightedLength("blockula.app"), 23);
  assert.equal(weightedLength("🦇"), 2);
  assert.equal(weightedLength("日本"), 4);
  // 257 characters and a link: exactly 280.
  const at280 = `${"a".repeat(248)} /api/fees ${"https://blockula.app/" + "x".repeat(200)}`;
  assert.equal(weightedLength(at280), 248 + 11 + 23);
  bad("length", at280);
  assert.ok(!rules(`${"a".repeat(246)} /api/fees https://blockula.app/${"x".repeat(200)}`).includes("length"));
  bad("length", withBody("Blocks. ".repeat(40)));
  bad("length", "");
});

test("dashes: no em or en dashes", () => {
  bad("dashes", withBody("Nine of them — count them."));
  bad("dashes", withBody("Blocks 1–9 are signed."));
  // A hyphen and a command's double hyphen are fine.
  good(withBody("Add the tools: claude mcp add blockula -- npx -y @blockula/mcp."));
});

test("contrast: no \"Not X. Y.\" and no \"not just\"", () => {
  bad("contrast", withBody("Not a toy. A chain."));
  bad("contrast", withBody("It's not a database. It's a chain."));
  bad("contrast", withBody("This isn't a toy. It's a chain."));
  bad("contrast", withBody("It is not just a chain, it has names."));
  bad("contrast", withBody("Validators do not only sign, they also serve the wallet."));
  // A plain negative statement with no corrective sentence after it is fine.
  good(withBody("FANG has no value, and the faucet stays on."));
  good(withBody("The node does not keep old blocks, so ask an archive node for history."));
});

test("fragment triads: no three short sentences in a row", () => {
  bad("fragment_triad", withBody("Fast blocks. Small nodes. Real names."));
  bad("fragment_triad", withBody("Run it. Break it. Fix it."));
  good(withBody("Fast blocks. Small nodes. Names that people can read end in .boo for everyone."));
});

test("marketing adjectives are refused", () => {
  for (const w of ["revolutionary", "seamless", "seamlessly", "powerful", "cutting-edge", "game-changing", "groundbreaking", "innovative", "robust", "blazing", "blazing-fast", "next-gen", "world-class", "state-of-the-art", "frictionless"]) bad("marketing", withBody(`It is a ${w} chain.`));
  // Part of another word isn't the word.
  good(withBody("The node keeps a robustness test in its repository."));
});

test("banned words: the production-network word, demo, example, coin value", () => {
  for (const s of ["It runs on mainnet.", "Try the demo.", "Two demos ran.", "Here is an example.", "More examples follow.", "The coin value is unknown.", "Its chain id is blockula-demo-2."]) bad("banned_word", withBody(s));
  // A link that holds a banned word fails like any other use of it.
  bad("banned_word", withBody("Open blockula.app/demo for the explorer."));
  bad("banned_word", withBody("Open https://blockula.app/docs/mainnet for more."));
  good(withBody("Open blockula.app for the docs."));
  good(withBody("The chain is public and stays up."));
});

test("a link to demo.blockula.app is allowed, and the word stays banned everywhere else", () => {
  // The host itself, with a scheme or bare, in any case, with a path, a query or a fragment.
  for (const u of ["https://demo.blockula.app", "https://demo.blockula.app/", "https://demo.blockula.app/api/validators", "https://demo.blockula.app/api/hunts?status=open", "https://demo.blockula.app/#/validators", "demo.blockula.app", "demo.blockula.app/api/status", "https://DEMO.Blockula.App/api/fees", "HTTPS://demo.blockula.app/boo/salem"]) {
    assert.ok(demoLinkExempt(u), u);
    assert.ok(urlAllowed(u), u);
    good(withBody(`Open ${u} for the explorer.`));
    good(`9 validators sign Blockula blocks right now. They are listed at ${u}`);
  }
  // A link at the end of a sentence, and one that is the post's only hook and its closer's source.
  good(withBody("The explorer is at https://demo.blockula.app."));
  good("The chain has 9 validators today. Count them: https://demo.blockula.app/api/validators");
  // http:// is spared the word rule too, and still fails the links rule like any http:// link.
  assert.ok(demoLinkExempt("http://demo.blockula.app/api/validators"));
  assert.deepEqual(rules(withBody("Open http://demo.blockula.app/api/validators today.")), ["links"]);

  // The word in prose is refused, with or without an allowed link beside it.
  bad("banned_word", withBody("Try the demo."));
  bad("banned_word", withBody("Try the demo at https://demo.blockula.app today."));
  bad("banned_word", withBody("Open https://demo.blockula.app for the demo chain."));
  bad("banned_word", withBody("The demo: demo.blockula.app/api/validators today."));
  bad("banned_word", withBody("Open https://demo.blockula.app and then the Demo page."));
  // Only the host is spared: the word in an allowed link's path, query or fragment is refused, and so is any other banned word there.
  for (const u of ["https://demo.blockula.app/demo", "https://demo.blockula.app/api/demo/x", "demo.blockula.app/?demo", "https://demo.blockula.app/#/account/demo", "https://demo.blockula.app/mainnet", "https://demo.blockula.app/example"]) bad("banned_word", withBody(`Open ${u} today.`));

  // Lookalike hosts get no exemption and are refused.
  for (const u of [
    "demo.blockula.app.evil.com", "https://demo.blockula.app.evil.com", "https://demo.blockula.app.evil.com/api/validators",
    "notdemo.blockula.app", "https://notdemo.blockula.app/api/validators",
    "demo.blockula.appx.evil.com", "https://demo.blockula.appx.evil.com/",
    "x.demo.blockula.app", "https://x.demo.blockula.app/api/validators",
    "demo-blockula.app", "https://demo.blockula.app.co", "https://demo.blockula.app-x.com/", "https://blockula.app.demo.com/",
    "https://demo.blockula.app@evil.com/", "https://user@demo.blockula.app/", "https://demo.blockula.app:8443/", "https://demo.blockula.app:443/",
    "https://demo.blockula.app\\@evil.com/", "https://evil.com/demo.blockula.app", "https://evil.com/?u=https://demo.blockula.app", "https://demo.blockula.app%2f.evil.com/",
  ]) {
    assert.ok(!demoLinkExempt(u), u);
    bad("banned_word", withBody(`Open ${u} today.`));
  }
  // An allowed link doesn't spare a lookalike beside it.
  bad("banned_word", withBody("Open https://demo.blockula.app or x.demo.blockula.app today."));
  // Not links at all: the word is prose.
  for (const s of ["Open demo.blockula for more.", "Open demo.blockula.app-now for more.", "Open demo blockula.app for more.", "Mail a@demo.blockula.app for more."]) bad("banned_word", withBody(s));
});

test("future-value wording is refused", () => {
  for (const s of ["FANG will be worth more.", "We are going to the moon.", "Get in early.", "There is real upside.", "Moon.", "Do not pump it.", "More is coming soon."]) bad("future_value", withBody(s));
  good(withBody("Blocks arrive every two seconds."));
});

test("FANG wording: no buying, selling, investing, prices, returns or sales near FANG; never APR or yield", () => {
  for (const w of ["buy", "buying", "bought", "sell", "sells", "sold", "invest", "invested", "investment", "price", "prices", "priced", "return", "returns", "sale", "sales"]) bad("fang_wording", withBody(`Nobody can ${w} FANG here.`));
  bad("fang_wording", withBody("Staking has an APR."));
  bad("fang_wording", withBody("Stake for yield."));
  bad("fang_wording", withBody("Yields vary."));
  // The same words in a post that never mentions FANG are other rules' business.
  assert.ok(!rules(withBody("A name's yearly price is in /api/name.")).includes("fang_wording"));
  good(withBody("FANG has no value, and the faucet gives it to anyone who asks."));
});

test("funders are donors", () => {
  for (const w of ["investor", "investors", "Investors", "backers", "shareholders"]) bad("funders", withBody(`Thanks to our ${w} for the hosting.`));
  good(withBody("Thanks to the donors who cover the hosting."));
});

test("programs, never the other word", () => {
  for (const s of ["Deploy a contract.", "Smart contracts are live.", "Two smart-contract calls."]) bad("programs", withBody(s));
  good(withBody("Programs are WebAssembly and off unless a chain turns them on."));
});

test("a tinker hook is required: a command, an /api path, a doc path or an allowlisted link", () => {
  const closer = "Nine of them are listed under claim 9";
  bad("tinker_hook", `Validators sign blocks. ${closer}`);
  for (const hook of ["Run npx -y @blockula/mcp to try it.", "Start one with blockula dev --programs today.", "Read GET /api/fees for the base fee.", "The steps are in docs/RUN-A-NODE.md for anyone.", "See CHANGELOG.md for what merged.", "Open blockula.app for more.", "The package is at npmjs.com/package/@blockula/sdk for anyone."]) {
    assert.ok(!rules(`${hook} ${closer}`).includes("tinker_hook"), hook);
  }
  // A link that isn't allowlisted is no hook (and fails the links rule).
  assert.deepEqual(rules(`Open evil.com for more. ${closer}`).sort(), ["links", "tinker_hook"]);
});

test("the closer must be sourced: a claim's text or an allowlisted link in the final sentence", () => {
  bad("closer_sourced", "9 validators sign blocks, see /api/validators. That is how it works.");
  // The claim is in the post but not in its final sentence.
  bad("closer_sourced", "The guide is docs/BECOME-A-VALIDATOR.md for anyone. Go and run one today.");
  good("Count them at /api/validators on any node. The chain has 9 validators today.");
  good("Count them at /api/validators on any node. The source is at github.com/jackdishman/blockula");
  // A link that isn't allowlisted doesn't source a closer.
  bad("closer_sourced", "Count them at /api/validators on any node. The source is at evil.com/blockula");
});

test("the closer must differ from every earlier closer: similarity under 0.6", () => {
  const closer = "The guide to running one is docs/BECOME-A-VALIDATOR.md at github.com/jackdishman/blockula";
  assert.equal(closerSimilarity(closer, closer), 1);
  // Numbers and links are normalized away: a new count isn't a new closer.
  assert.equal(closerSimilarity("The chain has 9 validators today.", "The chain has 12 validators today"), 1);
  assert.equal(closerSimilarity("See blockula.app", "See github.com/jackdishman/blockula"), 1);
  assert.ok(closerSimilarity(closer, "Read the fee rules in docs/REFERENCE.md") < 0.6);
  bad("closer_repeat", GOOD, { closerHistory: ["Something else entirely about fees.", closer] });
  bad("closer_repeat", GOOD, { closerHistory: ["The guide to running one is docs/RUN-A-NODE.md at github.com/jackdishman/blockula"] });
  good(GOOD, { closerHistory: ["Read the fee rules in docs/REFERENCE.md", "Names are listed at /api/names for anyone to page through."] });
});

test("AI filler is refused", () => {
  for (const s of ["Run it on whatever machine you have.", "That's the whole point.", "Nine validators, two seconds, each.", "Slowly, then all at once.", "Let that sink in."]) bad("ai_filler", withBody(s));
  good(withBody("Run it on a small machine."));
});

test("addresses: only allowlisted 0x and boo1 addresses", () => {
  const boo = "boo1a932kj6qu4uvn5zq9l4498mprn6vqzsduaukytu66atk4vqufmus6pwfum";
  bad("address", withBody(`Donations go to ${TREASURY} on Base.`));
  bad("address", withBody(`The pool is ${boo} on chain.`));
  bad("address", withBody(`The transaction is 0x${"ab".repeat(32)} on Base.`));
  good(withBody(`Donations go to ${TREASURY} on Base.`), { addressAllowlist: [TREASURY] });
  good(withBody(`Donations go to ${TREASURY.toLowerCase()} on Base.`), { addressAllowlist: [TREASURY] });
  good(withBody(`The pool is ${boo} on chain.`), { addressAllowlist: [boo] });
  // Another address beside an allowlisted one still fails.
  bad("address", withBody(`From ${TREASURY} to 0x1111111111111111111111111111111111111111 today.`), { addressAllowlist: [TREASURY] });
});

test("no wallet balance figures", () => {
  for (const s of ["The treasury holds 21 USDC.", "Our wallet has $21 left.", "The balance is 1,200 FANG.", "Runway: 21.00 USD."]) bad("balance_figure", withBody(s));
  // A figure that isn't a balance, and a balance word without a figure, are fine.
  good(withBody("A Hunt needs at least 10 FANG set aside."));
  good(withBody("Read any balance from /api/account by name."));
});

test("links: allowlisted places only", () => {
  for (const u of ["blockula.app", "https://blockula.app/terms", "docs.blockula.app/x", "demo.blockula.app", "https://demo.blockula.app/api/validators", "github.com/jackdishman/blockula", "https://github.com/jackdishman/blockula/pull/256", "npmjs.com/package/@blockula/sdk", "https://www.npmjs.com/package/@blockula/mcp"]) assert.ok(urlAllowed(u), u);
  for (const u of ["evil.com", "https://blockula.app.evil.com/", "https://demo.blockula.app.evil.com/", "demo.blockula.appx.evil.com", "notblockula.app", "github.com/jackdishman/blockula-fork", "github.com/someone/blockula", "npmjs.com/package/blockula", "http://blockula.app", "https://user@blockula.app/", "https://blockula.app:8443/", "bit.ly/x"]) assert.ok(!urlAllowed(u), u);
  bad("links", withBody("More at https://example.org/blockula today."));
  bad("links", withBody("More at t.co/abc today."));
  bad("links", withBody("More at blockula.app.evil.com today."));
  good(withBody("More at https://blockula.app/terms today."));
  // Doc paths and package names aren't links.
  assert.deepEqual(findUrls("see docs/RUN-A-NODE.md, CHANGELOG.md and @blockula/mcp, then alice.boo"), []);
  assert.deepEqual(findUrls("see blockula.app. Then github.com/jackdishman/blockula, ok"), ["blockula.app", "github.com/jackdishman/blockula"]);
});

test("every violation comes back, each with its rule id", () => {
  const v = lint({ text: "Revolutionary — investors buy FANG on mainnet. Not a demo. A contract.", claims: [] });
  const ids = new Set(v.map((x) => x.rule));
  for (const rule of ["dashes", "marketing", "funders", "fang_wording", "banned_word", "contrast", "programs", "tinker_hook", "closer_sourced"] as const) assert.ok(ids.has(rule), rule);
  assert.ok(v.every((x) => typeof x.message === "string" && x.message.length > 0));
});

test("sentences split at a full stop and a space, never inside a version, a path or a link", () => {
  assert.deepEqual(sentences("Blockula v1.0.17 is out. See CHANGELOG.md. List GET /api/hunts?status=open. More at github.com/jackdishman/blockula"), ["Blockula v1.0.17 is out.", "See CHANGELOG.md.", "List GET /api/hunts?status=open.", "More at github.com/jackdishman/blockula"]);
});
