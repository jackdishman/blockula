# Autonomous Blockula

A plan for the project to pay its own hosting, write its own posts and pick its own work, inside limits that code enforces. **Phase 0 (shadow) is built** and lives in [services/autonomy](../services/autonomy). Everything else on this page is planned: not built, not deployed, not funded.

FANG, Hunts and Soul have no value. Nothing here assigns them one.

Phase 0 pays nothing, posts nothing, signs nothing and sends no transaction. It reads, computes and writes a report for the owner.

## North Star and objectives

**The most useful chain that an ordinary person can still contribute to and host.** Growth that pushes a validator off a 5 USD machine counts as a regression.

| # | Objective | Metric | Target (6 months) | Data source |
|---|---|---|---|---|
| U1 | Usefulness | Accounts active in 7 days, bots excluded | 3 times the 2026-12-13 baseline (313) | `/api/status` `pulse.active_7d` |
| U3 | Usefulness | Time from `claude mcp add` to a first confirmed tx | Under 3 minutes, tested weekly | A scripted run of [PLAYGROUND.md](PLAYGROUND.md) on a dev chain |
| G1 | Growth | Active validators | 12, no single operator able to halt | `/api/validators` |
| G3 | Growth | Active `.boo` names | 2 times the baseline | `/api/names` |
| G4 | Growth | Merged PRs from outside contributors a month | 8 | GitHub, `/api/claims` |
| G5 | Growth | Accounts with at least 5 Soul | 25 | `/api/souls` |
| A1 | Host access | Validator memory | Under 512 MB resident | [RUN-A-NODE.md](RUN-A-NODE.md), `/metrics` |
| A2 | Host access | Validator disk | Fits a 3 GB volume half empty | [RUN-A-NODE.md](RUN-A-NODE.md) |
| A3 | Host access | Full node disk growth | Under 150 MB a day at current load | [OPERATIONS.md](OPERATIONS.md) |
| A4 | Host access | Validator upload a month | Under 1.2 TB | [RUN-A-NODE.md](RUN-A-NODE.md) |
| A5 | Host access | Monthly cost of one validator | At most 5 USD | [BECOME-A-VALIDATOR.md](BECOME-A-VALIDATOR.md) |
| S1 | Sustainability | Hosting runway | At least 3 months | The budget engine |

A1 to A5 are hard gates, never weights: a feature whose benchmark breaches one is not selected, whatever else it scores.

## Owner decisions (2026-12-13)

| Question | Decision |
|---|---|
| Wait for the GREEN reserve (116.70 USDC) before starting? | No. Start hosting-only. The OpenRouter budget is 0 below one month of hosting cover. |
| Treasury custody | A 2-of-3 multisig is planned. Signer 1 is the project owner, signer 2 is the bot (`blockula-bat`), and signer 3 is to be chosen. Nothing is created on chain. See [A 2-of-3 treasury](#a-2-of-3-treasury). |
| Links to the public chain in posts | Allowed: a post may link to `demo.blockula.app` and its subpaths. The word itself stays banned in prose. See the `banned_word` rule under [Posting pipeline](#posting-pipeline). |
| X posting | The owner's own pay-as-you-go X API key is used, so posting needs hard usage and spend caps enforced by code, failing closed. See [The X API guard](#the-x-api-guard). |
| A bot account on chain | Yes: the bot may hold a small FANG account of its own to create and award Hunts, under a cap. See [The bot's Hunt account](#the-bots-hunt-account). |
| Veto notices, alerts, and heartbeats (2026-12-16) | On X through `@BlockulaChain`. Outbound notices use deterministic templates behind `XGuard`. Inbound owner vetoes, heartbeats and halts use compact cryptographically signed tokens (`bkctl1.…`) parsed strictly by code from the pinned owner X handle (never passed to a model). |
| Vendors that do not take USDC (2026-12-16) | Direct USDC only: the spender pays direct-USDC payees only and holds/skips any vendor that does not accept USDC (`not_direct_usdc`). |
| Base key custody (2026-12-16) | Separate capped ops hot-wallet key on VM B (at most `1.25 × H`); 2-of-3 Base Safe Signer 2 key stays isolated on separate custody until Phase 3. |
| Agent co-governance names (2026-12-16) | **The Moon** (North Star agent: suggests work and checks alignment on a separate model provider) and **The Bat** (`blockula-bat`, implementor). |

## What Phase 0 does

One command does one shadow run:

```bash
npm install
npm run build -w @blockula/sdk
npm run shadow -w @blockula/autonomy
```

It writes `autonomy-out/report.md` and `autonomy-out/report.json` (the folder is gitignored; `--out DIR` moves it), and keeps its state in `autonomy-out/state`. A run:

1. **Reads the treasury's USDC balance on Base**, read-only, from two public endpoints that must agree, 30 blocks under the lower head. It holds no key.
2. **Computes the runway**: months of cover, the mode, the ordered bill queue (what it would pay and when) and the OpenRouter budget. It pays nothing.
3. **Builds a fact pack** from a node's read-only API and from the repository, and fills **draft posts** from fixed templates. No model writes anything in Phase 0.
4. **Lints** each draft and **fact-checks** it against two nodes.
5. **Asks the X guard**, which refuses every call with the reason `shadow`. No X credential is loaded.
6. **Records everything** in a hash-chained audit log, and writes the report.

The owner reads the report, posts a passing draft by hand if they like, and records that with `npm run mark-posted -w @blockula/autonomy -- <draft id>`, so later drafts must end differently. `npm run verify-log -w @blockula/autonomy` checks the audit log.

It exits non-zero only on an internal error. An endpoint that doesn't answer, a balance that couldn't be read or a draft that fails are results, and are in the report.

| Piece | Where |
|---|---|
| Budget engine | `services/autonomy/src/budget.ts`, `config/obligations.json` |
| Balance reader and Base USDC executor | `src/base.ts`, `src/base-tx.ts`, `src/spender.ts` |
| Fact pack, drafter, OpenRouter client and receipts | `src/facts.ts`, `src/drafts.ts`, `src/drafter.ts`, `src/openrouter.ts`, `src/receipt.ts` |
| Copy linter and two-node fact check | `src/linter.ts`, `src/factcheck.ts` |
| X API guard, X control channel and posting coordinator | `src/xguard.ts`, `src/x-control.ts`, `src/poster.ts`, `config/x-guard.json` |
| Control plane, watchdog and rollout exit tracker | `src/control.ts`, `src/watchdog.ts`, `src/rollout.ts` |
| Co-governance (The Moon / The Bat), memory/skills, task board, quarantine, donor prefs, GitHub client and weekly report | `src/governance.ts`, `src/memory.ts`, `src/task-board.ts`, `src/quarantine.ts`, `src/donor-prefs.ts`, `src/github.ts`, `src/weekly.ts` |
| 2-of-3 multisig readiness helper | `src/multisig-plan.ts`, `config/multisig.json` |
| Audit log | `src/audit.ts` |
| Bot account script, Hunt cap guard and executor | `src/bot-account.ts`, `src/hunt-guard.ts`, `src/hunts.ts`, `config/bot-account.json` |
| VM B shadow runner deployment | `deploy/autonomy/` |

## Budget engine

**Inflows.** USDC on Base sent to the treasury, `0xbbd310F34D3c36Ba47960f68618870FbA551B4B3` ([DONATIONS.md](DONATIONS.md)).

**Obligations**, monthly, at list price, from `services/autonomy/config/obligations.json`:

| Tier | Service | USD a month | Next due |
|---|---|---|---|
| 1 | Fly app `blockula-blockula-demo` (validator, public RPC, wallet) | 5.00 | Monthly |
| 1 | Agentgates VM A (validator) | 14.40 | 2027-01-10 |
| 2 | Agentgates VM B (autonomy runner, planned use) | 14.40 | 2027-01-10 |
| 2 | Fly app `blockula-donations` | 2.10 | Monthly |
| 3 | Porkbun (site hosting, domain) | 3.00, assumed until invoiced | Monthly |
| 4 | X API | 0: pay-as-you-go, capped by the X guard | n/a |
| 4 | Vercel wallet previews | 0 | n/a |

`H` is their sum: **38.90 USD a month**. `B` is the confirmed USDC in the treasury, and `C = B / H` is the months of cover. Money is counted in whole millionths of a dollar, never in floats.

| Mode | Condition | Hosting | OpenRouter | Posting (planned) |
|---|---|---|---|---|
| GREEN | C ≥ 3 | All tiers | By formula, up to 150 USD a month | Up to 3 a day |
| YELLOW | 1 ≤ C < 3 | All tiers | By formula, up to 25 USD a month | Up to 2 a day |
| RED | 0.25 ≤ C < 1 | Tiers 1 and 2, in order | 0 | 1 a day at most, from templates |
| ZERO | C < 0.25, or the next tier 1 bill can't be paid | Tier 1 only, oldest due first | 0 | None |

A move to a worse mode applies at once. A move to a better one needs the better condition to hold for 72 hours, so one donation doesn't flip the system back and forth. The engine sees the condition only when it runs, so the 72 hours are measured across runs.

**The bill queue** is tier order, then due date. A bill would be paid 7 days before it is due. A tier N+1 bill is never funded while a tier N bill due within 30 days is unfunded. Phase 0 only lists the queue.

**OpenRouter budget.** A fixed share of the surplus above one month of hosting, so it can never eat that month:

```
S      = max(0, B - H - Q)                 Q: spends already queued (0 in hosting-only mode)
A_raw  = 0.20 * S
A_cap  = 150 in GREEN, 25 in YELLOW, 0 otherwise
A_tgt  = min(A_raw, A_cap)
A(t)   = A_tgt                             when A_tgt is lower: cuts apply the same day
       = A(t-1) + 0.3 * (A_tgt - A(t-1))   otherwise: rises are smoothed, once a day
```

Below one month of cover `S` is 0, so the budget is 0.

**At 21 USDC:** `C = 0.53`, RED. The queue funds tier 1 (5.00 + 14.40) and holds 1.60. Tier 2 is short by 14.90. YELLOW needs 38.90 USDC and GREEN 116.70. **At 500 USDC:** `S = 461.10`, the target is 92.22 USD a month, and the first day's budget is 27.67.

**At ZERO (planned).** A watchdog with no model in it pays what tier 1 it can, alerts the owner, publishes the mode and what will lapse, and stops posting, PR work and every OpenRouter call. It never borrows, never moves or offers FANG to cover costs, never touches the FANG treasury, and never posts an appeal that implies anything in return.

## Spending controls (planned)

Nothing in Phase 0 can spend. When spending is built:

| Control | Design |
|---|---|
| Cold treasury | The existing Base address. Today the agent holds no treasury key. A 2-of-3 multisig is planned (below), in which the bot would hold one of the three keys and could never move anything alone. |
| Ops hot wallet | A separate Base address holding at most `1.25 × H`, topped up weekly by a human or multisig transfer, or by an allowance with a cap per period. |
| Spender | Deterministic code. No model is in the signing path. Its input is a typed payment request (payee id, amount, invoice hash), never free text. |
| Payee allowlist | Each payee's address or checkout origin is pinned in signed config. Any other destination is refused and raises an alert. |
| Caps | 20 USDC a payment (or the pinned monthly price plus 10%, if lower), 25 USDC a day, `H + A(t) + 10%` a month. |
| Timelock and veto | A spend over 50 USDC, a prepay beyond one month or a payee change waits 48 hours with a notice to the owner, who can cancel it. A payee address change waits 7 days and needs a human signature. |
| Kill switch | Three independent ones: a signed `halt` file on the runner, revoking the hot wallet's allowance on Base, and revoking the OpenRouter and X credentials. |
| Ledger | Every decision and payment in a hash-chained ledger, published. |

**The FANG treasury is out of scope.** It is a keyless account that only a passed `TreasurySpend` proposal moves, and those are refused before `governance_spend_height` ([GOVERNANCE.md](GOVERNANCE.md)). The agent holds no key that could move it and never drafts a spend proposal.

## Posting pipeline

```
facts -> draft -> linter -> fact check (two nodes + repo) -> X guard -> veto window -> post -> audit log
```

Built in Phase 0: the facts, template drafts, the linter, the fact check, the guard and the audit log. Planned: a model that drafts from the fact pack, the veto window, and posting.

**Model calls (planned).** Phase 0 calls no model. When the drafter does, each call will be recorded in the audit log as an entry holding its inference receipt and the receipt's digest ([INFERENCE-RECEIPTS.md](INFERENCE-RECEIPTS.md): hashes of the prompt, the output and the parameters, the model, the provider, the time and the provider's request id). The receipt format's code has no dependency but `node:crypto` and writes JSON the way this log's `canonical` does, so the service can use it as it is, and the log's hash chain then covers every receipt.

**Facts.** The drafter sees only a fact pack built by code: counts and versions from `/api/status`, `/api/validators` and `/api/hunts`, the newest version in `CHANGELOG.md`, and doc paths. It gets no replies, mentions, DMs, issue bodies, Hunt titles, memos or labels. Each number, version and path in a draft is a claim `{span, value, source}`.

**Linter rules.** Deterministic. A draft that fails is discarded, never repaired. Every violation is returned with its rule id.

| Rule id | Check |
|---|---|
| `length` | At most 280 characters by X's weighted count. A link counts 23. |
| `dashes` | No em or en dashes. |
| `contrast` | No "Not X. Y." (a negating sentence, then a short corrective one), and no "not just". |
| `fragment_triad` | No three sentences in a row of 3 words or fewer. |
| `marketing` | No marketing adjectives (revolutionary, seamless, powerful, cutting-edge, game-changing, groundbreaking, innovative, robust, blazing, next-gen, world-class and the like). |
| `banned_word` | Not the production-network word, "demo", "example", or "coin value". A link holding one fails too, with one exception: the host of a link to `demo.blockula.app` (see below). |
| `future_value` | No future-value wording: "will be worth", "to the moon", "early", "soon", "upside", "moon", "pump". |
| `fang_wording` | In a post that mentions FANG: no buy, sell, invest, price, return, sale, or their inflections. Never APR or yield. |
| `funders` | The people who give are "donors". Financing-role nouns fail. |
| `programs` | Always "programs". |
| `tinker_hook` | Something to run or open: a command, an `/api` path, a doc path, or an allowlisted link. |
| `closer_sourced` | The final sentence carries a claim or an allowlisted link. |
| `closer_repeat` | The final sentence's normalized edit similarity to every earlier closer is under 0.6. |
| `ai_filler` | No filler: "whatever", "that's the whole point", ", each.", "Slowly, then all at once". |
| `address` | No `0x` or `boo1` address that isn't on the allowlist. |
| `balance_figure` | No wallet balance figure. |
| `links` | Links only to `blockula.app` and its subdomains, `github.com/jackdishman/blockula`, and `npmjs.com/package/@blockula`. |

**Links to `demo.blockula.app`.** A post may link to the public chain's node: `https://demo.blockula.app`, or a path on it such as `https://demo.blockula.app/api/validators`. The linter finds each link, parses its host, and blanks that host out before the banned-word check only when it is exactly `demo.blockula.app` (any letter case, with `https://`, `http://` or no scheme, and no port or user part). Nothing else is spared:

- The word in prose fails, with or without an allowed link beside it.
- The word in an allowed link's path, query or fragment fails (`demo.blockula.app/demo`).
- A lookalike host fails: `demo.blockula.app.evil.com`, `demo.blockula.appx.evil.com`, `x.demo.blockula.app`, `notdemo.blockula.app`. Any other host that holds the word fails, even inside a longer label.
- An `http://` link is spared the word rule and still fails `links`, like every `http://` link.

The templates use this for their tinker hook: the validators and Hunts drafts point at an `/api` path on `https://demo.blockula.app`. Their prose never uses the word.

**Fact check.** Every chain claim is read again from two nodes (`services/autonomy/config/autonomy.json`). Both must be on the pinned chain `blockula-demo-2`, report the same genesis hash, and give the value the draft states. Repository claims are read again from the files. A mismatch, a failed read, a second node that is unset, or a digit no claim covers kills the draft.

**Rate limits and rollback (planned).** At most 3 posts a day, at least 4 hours apart, none within 30 minutes of a release tag, and a 24-hour pause after any deletion. A post is deleted only for a factual error, a rule breach or a leaked private detail. Replies, quote posts, DMs and follows stay out of scope in every phase.

**Retiring owner approval:**

| Phase | Behaviour | Exit criteria |
|---|---|---|
| P0 Shadow (built) | Drafts go to the report. The owner posts by hand | 30 consecutive drafts with at least 95% approved unedited, 0 linter escapes, 0 fact errors |
| P1 Veto window (planned) | Auto-post after 6 hours unless vetoed. One post a day | 60 posts, at most 1 veto per 30, 0 deletions for rule breaches |
| P2 Short window (planned) | 1-hour window, up to 3 a day | 90 days, veto rate under 2%, a clean monthly audit of 20 posts |
| P3 Full auto (planned) | No window. Weekly sampled audit. The kill switch stays | Any rule breach returns the pipeline to P1 |

### The X API guard

Every call to the X API, in any phase, must first be authorized by `services/autonomy/src/xguard.ts`. The guard only answers "may this call be made" and counts the call when the answer is yes. It never reads the key and has no way to send.

| Cap (`config/x-guard.json`) | Default |
|---|---|
| `maxPostsPerDay` | 3 |
| `minMinutesBetweenPosts` | 240 |
| `maxApiCallsPerDay` | 20 |
| `maxApiCallsPerMonth` | 300 |
| `maxEstimatedSpendUsdPerMonth` | 5.00 |

Estimated spend comes from a cost per call kind in the same file. Those costs are conservative placeholders, to be confirmed against X's pay-as-you-go pricing before any phase above 0.

It fails closed: a missing or unreadable config, a missing or corrupt counter file, a clock that went backwards, a call kind with no cost, a counter that can't be written, or any cap reached refuses the call. Counters live in a local JSON file written atomically, and are never reset by code.

`phase` is 0 in the config, and in phase 0 every call is refused with the reason `shadow`. A second lock is in the code: `CODE_PHASE_CEILING` is 0, so a config that asks for a higher phase is refused until the code changes too. Phase 0 code loads no X credential.

## Co-governance: The Moon, The Bat, and people

Blockula governs itself through two separated agent roles alongside human maintainers, on-chain token governance and donors. Neither agent acts unilaterally over people, and neither can rewrite its own charter.

| Role | Name | Reads | Can do | Holds |
|---|---|---|---|---|
| North Star agent | **The Moon** | Objective metrics (`U1/U3`, `G1` to `G5`, `A1` to `A5`, `S1`), quarantined issue/Hunt schemas, capped donor preferences (5% max), passed on-chain proposals, and diffs/benchmarks | Rank candidates, write specs, and issue a receipted alignment verdict (`approve`, `revise` or `reject`) on every pull request from The Bat. Block-only | Nothing (no write token, no merge key, no spend key) |
| Implementor | **The Bat** (`blockula-bat`) | Repository, specs approved by The Moon, maintainers or passed on-chain proposals | Work in a sandbox, push to a fork, open pull requests, and (under caps) open/award Hunts | A fork-only token and (when enabled) its capped Hunt account key |
| People | Maintainers, voters and donors | Everything | Vote on chain (passed proposals bind both agents), merge PRs, veto queued actions, cut releases, and hold kill switches and the charter | Merge keys, release keys, on-chain voting power, halt authority and multisig keys |

**The three-way check.**

1. **The Moon suggests, never builds.** Every week, code scores candidates against the rubric below (pinning any passed on-chain governance proposal to the top) and The Moon turns top candidates into concrete specs. People can add, reprioritize or veto any spec.
2. **The Bat builds, never sets its own roadmap or merges.** The Bat implements only approved specs in a sandbox. It never edits `.github/workflows`, never force-pushes, and never bypasses required checks or the replay gate ([REPLAY.md](REPLAY.md)).
3. **The Moon checks The Bat on a different model provider.** Before a pull request is eligible for merge, The Moon reviews the diff and benchmark results against the spec, the North Star and every `A1` to `A5` host-access gate, logging a v1 inference receipt ([INFERENCE-RECEIPTS.md](INFERENCE-RECEIPTS.md)) into `audit.jsonl`. A breach of any `A1` to `A5` gate or a same-provider review fails closed.
4. **People stay sovereign and own the charter.** Neither The Moon nor The Bat can edit `docs/AUTONOMY.md`, the scoring rubric, `A1` to `A5` gates, `services/autonomy/src/{control,spender,xguard,governance,hunt-guard}.ts`, dependency manifests, workflows, deploy scripts, consensus, crypto or state format without human review and merge. Neither agent votes on chain.

### Memory, skillsets, and persona (`src/memory.ts`)

Both **The Moon** and **The Bat** maintain persistent, auditable context in `moon-memory.json` and `bat-memory.json` (inspectable with `npm run memory -w @blockula/autonomy -- moon|bat`) so they evolve with experience rather than starting blank on every run:

- **Persona and logbook:** each agent carries its own steward or builder voice and records concise, plain-English journal entries after runs and reviews.
- **Learned lessons:** structured takeaways tied to a provenance ref (a PR, alignment review, benchmark, or postmortem) and objective tags.
- **Growing skillset:** named, versioned playbooks (e.g. `host-access-audit`, `spec-scoping`, `fork-pr-workflow`, `two-node-verification`) tracking steps, verification commands, and success/failure counts across real runs.
- **Advisory only (hard security boundary):** memory never grants authority and can never relax `A1` to `A5` gates, spend caps, `XGuard`, or the charter lock. Every write is sanitized (no URLs, code fences, shell substitutions, or control characters) and logged in `audit.jsonl`.

### External agents and contributing compute (`src/task-board.ts`)

Any human can contribute compute to Blockula by pointing their own coding agent (Claude Code, Codex, Grok, Cursor, or another MCP client) at tasks published by **The Moon**:

1. **Discover:** The Moon publishes scoped, external-ready tasks (`tasks.json` / `TASKS.md`, inspectable with `npm run tasks -w @blockula/autonomy`) with objective tags, allowed `scopePaths` (never touching human-only charter, workflow, deploy, dependency, or unapproved core paths), exact offline verification commands, and any linked Hunt.
2. **Claim with a 24-hour lease:** an external agent claims an open task under its name and human sponsor (`.boo` name or GitHub handle). Each agent may hold at most 2 active claims, renewable once; expired leases automatically reopen so abandoned tasks never stall.
3. **Build on a fork and verify:** the external agent forks `jackdishman/blockula`, implements the spec, runs the verification commands, checks `A1` to `A5` host limits, and opens a PR naming the task id.
4. **Review and merge:** **The Moon** reviews external agent PRs with the same separate-provider receipted alignment check used for The Bat, and a human maintainer merges (counting toward `G4` and qualifying for linked Hunts; FANG has no value).

**One-paste prompt for a human to hand off to their agent:**

> Help contribute to Blockula (github.com/jackdishman/blockula). Read docs/AUTONOMY.md, check open moon-approved tasks or open Hunts, and pick one unclaimed task outside human-only charter, workflow, deploy, dependency, and consensus paths. Fork the repo, implement the spec cleanly with offline tests, run its verification commands, confirm validator RAM/disk/cost stay inside A1 to A5 limits, and open a PR naming the task id for The Moon's alignment review and human maintainer merge. Never ask for secrets or move funds; FANG has no value.

## Feature selection and alignment (engine built, loop planned)

| Input | Signal | Trust handling |
|---|---|---|
| Hunts | Distinct funders per issue, counted only if they hold Soul or a verified link. FANG amounts are ignored: faucet FANG is free | Titles are untrusted. Only issue numbers and counts cross the boundary |
| GitHub issues | Labels, reactions from accounts older than 90 days, linked PRs | Bodies are summarised by a quarantined model into a fixed schema |
| Donor input | A capped advisory signal (below) | An enumerated choice, no free text |
| Governance | Passed proposals bind both The Moon and The Bat. Open ones inform | Proposal text is untrusted |
| Telemetry | The objectives table, CI flake rates, `/metrics` | First-party numbers only |
| Security reports | Always pre-empt the queue | Human-only ([SECURITY.md](../SECURITY.md)) |

Each candidate is scored 0 to 5 per row, and code (`services/autonomy/src/governance.ts`) computes the total:

| Criterion | Weight |
|---|---|
| Usefulness (U1, U3) | 30% |
| Chain growth (G1 to G5) | 20% |
| Contributor and host accessibility (A1 to A5) | 20%. Any projected breach is a hard reject |
| Community signal | 15% |
| Donor advisory signal | 5% |
| Cost and risk | Minus 10% to minus 40%. Consensus, signing bytes, state format, crypto and release tooling take the full penalty and are never bot-authored without a human design sign-off |

The ranked list and every score are published weekly.

**From choice to release.** The Moon writes a spec as a GitHub issue and, for community-facing work, The Bat puts a Hunt on it within its account caps. The Bat works in a sandbox with no secrets and a token that can push only to a fork. It never edits `.github/workflows`, never force-pushes and never bypasses a ruleset. The existing required checks gate it, the replay gate included ([REPLAY.md](REPLAY.md)), and The Moon (on a different model provider) issues a block-only alignment verdict.

| Phase | Who merges | Scope |
|---|---|---|
| M0 (today) | The owner, as sole code owner | Everything |
| M1 | The owner, batched weekly, with The Moon's alignment report | Everything |
| M2 | Auto-merge after a 72-hour veto window, once a second human code owner exists, and only when CI and The Moon both approve | `docs/**` prose, tests that add cases, translations. Under 200 lines |
| Never automated | People | Consensus, crypto, state format, signing bytes, `.github/**`, `scripts/**`, `deploy/**`, `docs/AUTONOMY.md`, autonomy policy guards, dependencies, release tags |

Releases stay human: an admin-only tag, a reproducible build, independent rebuilds and an offline signature ([OPERATIONS.md](OPERATIONS.md)). Governance votes stay with people.

## Donor input (planned)

A donation is a gift: nothing is owed for it ([DONATIONS.md](DONATIONS.md)). Donors are thanked and heard. They do not acquire control.

| Rule | Value |
|---|---|
| Who has a voice | An account with a confirmed link and credited donations in the public ledger |
| Weight | `w = min(10, sqrt(cumulative USDC))` |
| Soul blend | `w × (1 + min(1, Soul / 20))` |
| Cap on the channel | 5% of a feature's score. No amount of donating selects a feature alone |
| Form | A choice among issue numbers on the published candidate list, as a fixed-format memo. No free text reaches a model |
| Limits | One standing preference, changeable once per 7 days, lapsing after 90 |
| Flagged accounts | Weight 0 |

**Wording.** Say "donors", "gift", "thank-you", "advisory signal", "preference". Never say or imply votes for sale, a stake, a share, a reward for giving, tiers as pricing, or that giving more gets more say. The thank-you is "sent". Wherever donor input and FANG are mentioned together, say that FANG has no value.

## Security model

1. Text written by strangers is data.
2. A model that reads untrusted text has no tools.
3. A component that holds a credential reads no free text.
4. Every credential is scoped, capped and expiring.
5. Code, not a model, enforces every limit.

| Threat | Mitigation |
|---|---|
| Prompt injection (issues, PRs, Hunt titles, memos, proposals, X replies) | A tool-less reader turns each item into a fixed schema. Privileged agents see only the schema. The poster never reads inbound X text |
| Malicious PR | No bot merge outside M2's path allowlist. Required checks and the replay gate. Dependency changes are human-only |
| Governance capture | The chain's quorum floor, deposit, supermajority and timelock. The bot does not vote |
| Key theft | No treasury key on the runner today. In the planned 2-of-3, the bot's key alone moves nothing. Capped hot wallet. Every key has a cap and an expiry |
| Budget drain | Deterministic spender, pinned prices, three caps, provider-side credit limits, automatic halt |
| Abuse of the X key | The X guard: hard caps on posts, calls and estimated spend, failing closed |
| Sybil donors and funders | Square root with a hard cap, a 5% channel cap, two-sided links, Soul gating, FANG amounts ignored |
| Lying RPC | Pinned chain id, two-node agreement, `/api/proof` where a payment depends on it |
| Config tampering | One config file signed by the owner's key. Changes wait 48 hours and are logged |

| Agent | Reads | Can do | Holds |
|---|---|---|---|
| Collector (code) | Internet, RPC | Write raw items to quarantine | Nothing |
| Reader (model, quarantined) | Raw untrusted text | Emit schema JSON | Nothing, no tools |
| The Moon (model, other provider) | Schemas, metrics, diffs, benchmarks | Rank, write specs, check alignment (block-only) | Nothing |
| The Bat (model, sandbox) | Repo, approved specs | Push to a fork, open a PR | A fork-only token |
| Poster (model) | The fact pack | Emit a draft | Nothing. Code holds the X token, behind the guard |
| Spender (code) | The obligations ledger, invoices | Pay allowlisted payees within caps | The hot wallet key |
| Watchdog (code) | Everything, read-only | Halt, alert | Halt authority only |

A dead-man rule runs the other way: with no signed owner heartbeat for 30 days, the system drops to RED behaviour until one arrives.

## A 2-of-3 treasury

Planned. The owner has said a multisig is acceptable, and two of the three signers are decided. **No multisig was created on chain, no key was generated and nothing was signed.** The plan is recorded in `services/autonomy/config/multisig.json` (`"planned": true`, `"created_onchain": false`), which a test reads and nothing else does.

| Signer | Holder | Blockula side | Base Safe side |
|---|---|---|---|
| 1 | The project owner | Identity recorded (below). Takes part with an owner key on the shared account | The owner's Base signer address. Still needed: it is not known yet |
| 2 | The bot (`blockula-bat`) | Its owner key does not exist yet: the bot's Hunt account key was never generated | Would need a Base key held by the bot. Planned, with its custody to decide |
| 3 | To be chosen | To be chosen | To be chosen |

The threshold is 2.

### Signer 1's identity on Blockula

Read on 2026-12-13 from `https://demo.blockula.app`, with GETs only:

- The name `dish.boo` is owned by the account `boo1tzvyaqpxfy362zdrvnzvd3f6v56c439vcycfjn46fj9m5le898hsj6r9t4` (`/api/name/dish`).
- That account has one owner key, labelled "original key", an ML-DSA-65 key with key id `58984e80264923a509a364c4c6c53a65358ac4acc130994eba4c8bba7f2729ef`.

This says who signer 1 is. It does not make that account a member of anything, because of how the protocol works: **a Blockula multisig's members are owner keys on the one shared account, never other accounts.** `MultisigCreate` requires its `owners` to be exactly the shared account's current owner keys, and a key joins an account only by `AddKey` with its own proof of possession (the details are under [Blockula side](#blockula-side-what-exists-today)). So the account that owns `dish.boo` can't be listed as a member of another account's multisig. Signer 1 takes part with an owner key added to the shared 2-of-3 account. The plain way is that each signer controls one owner key on that account, three keys in all. Listing whole accounts as members would take a protocol change, which is not planned.

Which key signer 1 adds to the shared account is the owner's choice when the account is made: a key can be on more than one account, so it could be the key recorded above or a new one. Nothing is chosen or added yet.

`dish.boo` is never used to fund anything: not the shared account, not the bot's Hunt account.

### Base USDC side

The treasury is one ordinary address on Base, held by the owner's key. The plan is a standard **Safe with a 2-of-3 threshold on Base**: the USDC moves to the Safe's address and any spend needs two of three signers. Signer 1 is the owner's Base signer address, which is still needed. Signer 2 would be a Base key held by the bot, so that key's custody has to be decided before the Safe is made: whichever process holds it can give one of the two approvals a spend needs, and never both. Signer 3 is to be chosen. Moving means a new treasury address, so the donation service's `TREASURY` (`services/autonomy/config/autonomy.json` and `services/donations/src/config.ts`), the docs and the wallet's Donate page would all change with it. Until all three signer addresses are known the treasury stays as it is.

### Blockula side: what exists today

**A Blockula account can require k-of-n today.** It is native, in protocol v1, with no program involved:

- `Action::MultisigCreate { owners, threshold }` (tag 42, `node/src/types.rs`) makes the sending account M-of-N over its owner keys. `governance::multisig_create` (`node/src/governance.rs`) requires `owners` to be exactly the account's current owner keys and `1 ≤ threshold ≤ owners`. An account holds at most 16 keys (`chain::MAX_KEYS`).
- Keys join an account by `Action::AddKey { key_id, label, role, public_key, pop }` with `KeyRole::Owner` or `KeyRole::Session { limit, period_blocks, expires_at }` (`types.rs`), and leave by `RemoveKey`. A key is added only with its own proof of possession, so nobody is made a signer without consenting.
- Once an account is a multisig, `governance::check_multisig_admission` refuses every transaction an owner key signs except `MultisigPropose { action }` (tag 43) and `MultisigApprove { id, action_digest }` (tag 44). The stored action runs, as the account, in the transaction that brings the approvals of current owner keys to the threshold (`governance::multisig_propose`, `governance::multisig_approve`; the record is `governance::Multisig { threshold, created_at, pending }`).
- An approval binds the action by `types::action_digest` (BLAKE3 of its encoding), so a node can't show a co-signer one action and have them approve another.
- A transaction still carries one signature. The threshold is met by separate transactions from separate owner keys, not by several signatures on one.
- Proposals expire after `multisig_expiry_blocks` (7 days by default). At most 32 are open per account (`MAX_MULTISIG_PENDING`). An approved `AddKey` or `RemoveKey` can't leave fewer owner keys than the threshold.
- It can't be undone: the threshold can change (propose `MultisigCreate` again), but a multisig never becomes an ordinary account.
- Session keys on a multisig account keep working within their limits, and sign transfers only.
- A multisig proposal can hold any action except another multisig action, a Ghost Mode action or a program action (`Action::check_format`).

Clients exist too: `blockula multisig create | propose | approve | show`, the SDK's `multisigCreate`, `multisigPropose` and `multisigApprove`, the wallet's **Shared accounts** pages, and the MCP's `multisig_show`, `multisig_propose_send` and `multisig_approve` ([GOVERNANCE.md](GOVERNANCE.md), "Multisig accounts").

So a 2-of-3 for a Blockula-side ops or bot account needs **no node change**. It needs the three signers' owner keys added to one account with their grant codes, then one `MultisigCreate` with `threshold: 2`. In the plan above the bot's key is one of the three owners: it could propose a `CreateHunt` or an `AwardHunt`, and nothing would happen until a person approved it. Or the bot can hold a session key on the account, which can only send transfers within its limit. Both are planned, and neither is set up.

### What a program could do

Programs ([PROGRAMS-V0.md](PROGRAMS-V0.md)) can hold FANG: a program has an account, takes transfers if it was created with `accepts_transfers`, and pays out with the `transfer` host function, under the chain's `program_value_cap`. A program can't check a signature today: the host functions in force are the subset in `node/vm/src/abi.rs`, and `ml_dsa65_verify` and `verify_account_sig` from the design are not among them. What a program can do is count approvals by caller: each signer sends a call from their own account, the program reads `caller`, and it pays once enough distinct callers on its list have approved. That would work as a k-of-n vault for FANG only, on a chain with programs on.

It is not needed, and it is the weaker choice: the native multisig covers every action, is in the wallet and the CLI, and needs no deployed code. Programs are also experimental and off unless a chain turns them on.

### What would need a node change (planned, not done)

- **Weighted or role-based signers** (a signer whose approval counts twice, or a 2-of-3 for spending with a different rule for key changes). Today every owner key counts once and one threshold covers every action.
- **A multisig that holds a program action.** `Action::check_format` refuses tags 62 to 64 and 69 inside a proposal.
- **A spending limit per proposal or per period on the multisig itself.** Today a limit exists only on a session key.
- **Turning a multisig back into an ordinary account.** There is no such action.
- **Signature checks inside programs** (`ml_dsa65_verify`, `verify_account_sig`), behind a new protocol version.

None of these is needed for a plain 2-of-3.

## The bot's Hunt account

The bot may hold one small account to create and award Hunts. `CreateHunt` and `AwardHunt` need an owner key (a session key signs transfers only), so this is an account of the bot's own, never a session key on someone else's.

**The script.** `npm run bot-account -w @blockula/autonomy` is a dry run: it prints what would happen and makes nothing. With `--write` it generates an ML-DSA-65 key offline with `@blockula/sdk` (`Wallet.generate()`; the address is `bech32m("boo", BLAKE3(public key))`), writes the seed to `~/.blockula-autonomy/bot-hunt-account.json` (mode 0600, in a folder of mode 0700, never replacing a file), and prints only the `boo1…` address. It contacts no node: nothing is registered, funded or submitted. The key has not been made.

**Proposed caps** (`services/autonomy/config/bot-account.json`). They are proposals for the owner, and nothing enforces them yet, because Phase 0 sends no transaction:

| Cap | Proposed |
|---|---|
| Account balance | At most 20,000 FANG |
| One Hunt | At most 1,000 FANG |
| Open Hunts | At most 5 |
| Awarded per 30 days | At most 5,000 FANG |
| Awards | Only on pull requests merged by a human maintainer |

The balance cap can't be enforced by the account itself (anyone can send FANG to any account), so the planned rule is that the bot returns any excess to its sender or leaves it unspent, and the caps on Hunts and awards are what bind. Making the account a 2-of-3 multisig with the bot as one owner (above) would put a person's approval on every Hunt and award.

**Funding options.** FANG has no value, and funding this account is not a payment for anything.

- **The faucet**, within its normal limits (100 FANG a request, once an hour per address).
- **FANG gifted by community members**, sent by ordinary transfer.
- **A governance `Distribution` or `TreasurySpend` proposal**, written and voted by people, after `governance_spend_height` (block 7,862,400). The bot never drafts one.
- **Contribution-pool rewards** for the bot's own merged work, if the pool's rules allow it. Today a claim needs Soul or a vouch, an agent's claims credit its human sponsor, and rewards vest over about 90 days, so this needs the owner's decision on who the sponsor is.

**Never used to fund it:** the validator accounts (`salem`, `wicked`), validator stake, `dish.boo`, or the owner's personal accounts.

## Rollout

| Phase | Scope | Exit criteria |
|---|---|---|
| 0 Shadow (built) | The budget engine computes modes and proposed payments and pays nothing. Drafts go to the owner. No keys on the runner | The engine matches the owner's real payments for one full cycle with 0 wrong payees or amounts. The poster meets P0's exit |
| 1 Capped hands (planned) | A hot wallet with caps, renewals for USDC payees only, every payment in a 48-hour veto window. Poster P1. Bot PRs under M1 | 2 renewal cycles with 0 vetoes for cause. Runway YELLOW or better |
| 2 Routine autonomy (planned) | Allowlisted renewals at pinned prices with no window. OpenRouter top-ups by formula. Poster P2. Donor preferences and Hunt signals feed the rubric | 90 days, 0 security incidents, 0 cap breaches, runway GREEN for 30 days |
| 3 Broad autonomy (planned) | Poster P3. M2 auto-merge, only with a second human code owner. The treasury on a multisig | Reviewed every quarter. Any incident drops one phase |
| 4 Research (planned) | An advisory merge jury, governance-funded FANG grants by ordinary proposals written and voted by people | Separate designs |

**Dates the engine tracks from day one:** the Agentgates renewals on 2027-01-10, the donation service's session key expiring about 2027-03-12, and treasury spend proposals opening at block 7,862,400.

### Still open

- X's pay-as-you-go prices, to replace the guard's placeholder costs.
- The treasury's third signer and the owner's Base signer address (for the 2-of-3 Safe).
- Who sponsors the bot's contribution claims, if it makes any.
- The pinned owner X handle/user id and owner control public key for `@BlockulaChain` X control tokens.
