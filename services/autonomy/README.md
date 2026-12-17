# Autonomy, Phase 0 (shadow)

The first, read-only step of [autonomous Blockula](../../docs/AUTONOMY.md): a budget engine, a post drafter with a deterministic linter and a two-node fact check, the X API guard, and a hash-chained audit log.

**Phase 0 pays nothing, posts nothing, signs nothing and sends no transaction.** It holds no key and loads no credential. Its only network use is reads: four JSON-RPC read methods on Base, and GETs of a Blockula node's `/api`.

FANG has no value.

## Run it

From the repository's root:

```bash
npm install
npm run build -w @blockula/sdk          # once: the package imports the SDK's build
npm run shadow -w @blockula/autonomy    # one shadow run
```

It writes `autonomy-out/report.md` (for the owner) and `autonomy-out/report.json`, and keeps its state in `autonomy-out/state`. The folder is gitignored.

| Command | What it does |
|---|---|
| `npm run shadow -w @blockula/autonomy -- [--out DIR] [--state DIR] [--config FILE]` | One shadow run |
| `npm run mark-posted -w @blockula/autonomy -- <draft id>` | Records that the owner posted a passing draft by hand: its closer joins the history later drafts must differ from |
| `npm run verify-log -w @blockula/autonomy` | Checks the audit log's hash chain |
| `npm run rollout -w @blockula/autonomy` | Prints current Phase and Posting exit criteria progress |
| `npm run multisig-check -w @blockula/autonomy` | Checks Base Safe and Blockula 2-of-3 readiness |
| `npm run memory -w @blockula/autonomy -- <moon\|bat>` | Prints The Moon's or The Bat's persona, skillsets, and lessons |
| `npm run tasks -w @blockula/autonomy` | Prints the open task board and external-agent compute handoff prompt |
| `npm run x-token -w @blockula/autonomy -- <heartbeat\|halt\|veto> --key PEM --pub PUB` | Signs a compact `bkctl1` X control token offline |
| `npm run bot-account -w @blockula/autonomy` | A dry run of making the bot's Hunt account key. `-- --write` makes it |
| `npm test -w @blockula/autonomy` | Typecheck and every test. No network |

The shadow run exits non-zero only on an internal error (a broken state file, a tampered audit log). An endpoint that doesn't answer, a balance that couldn't be read or a draft that fails are results, and are in the report.

## What a run does

1. **Balance** (`src/base.ts`). `balanceOf(treasury)` on USDC on Base, from two endpoints that must be on chain 8453 and agree on the block's hash and the balance, 30 blocks under the lower head. The HTTP client refuses every method but `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber` and `eth_call`. When they disagree or one fails, the balance goes unread and no runway is computed.
2. **Budget** (`src/budget.ts`). From `config/obligations.json`: `H`, the months of cover, the mode (GREEN, YELLOW, RED, ZERO) with its 72-hour wait before any improvement, the bill queue in tier then due-date order with what it would pay and when, and the OpenRouter budget. All in bigint millionths of a dollar. Nothing is paid.
3. **Facts and drafts** (`src/facts.ts`, `src/drafts.ts`). Counts and versions from `/api/status`, `/api/validators`, `/api/hunts` and the repository, never a stranger's text. Drafts come from fixed templates, each with its claims `{id, span, value, source}`.
4. **Linter** (`src/linter.ts`). The rules are listed in [docs/AUTONOMY.md](../../docs/AUTONOMY.md#posting-pipeline). Every violation comes back with its rule id. The word "demo" is banned in prose, and a link to `demo.blockula.app` or a path on it is allowed: the linter parses each link's host and blanks it out before the banned-word check only when it is exactly that host (`demoLinkExempt`, `maskDemoLinks`). A lookalike host (`demo.blockula.app.evil.com`, `x.demo.blockula.app`, `notdemo.blockula.app`), the word in a link's path, and the word beside an allowed link all still fail.
5. **Fact check** (`src/factcheck.ts`). Each chain claim is read again from both nodes in `config/autonomy.json`, which must be on `blockula-demo-2` with the same genesis hash and give the value the draft states. Fewer than two nodes, a failed read, a mismatch, or a digit no claim covers fails the draft.
6. **X guard** (`src/xguard.ts`). Asked once per draft. It refuses: `shadow`.
7. **Audit log** (`src/audit.ts`). Every step is appended to `state/audit.jsonl`, each entry holding the hash of the one before, in the format of `services/donations/src/ledger.ts`. A log that doesn't verify is never appended to.

## Config

| File | Holds |
|---|---|
| `config/autonomy.json` | The pinned chain id, the two nodes, the two Base endpoints, the treasury and USDC addresses, and the addresses a post may show |
| `config/obligations.json` | Each service, its tier, its monthly USD (as text) and when it is due. `dueDay` values are assumptions until an invoice says otherwise |
| `config/x-guard.json` | The X guard's phase, caps and estimated cost per call kind |
| `config/bot-account.json` | The proposed caps for the bot's Hunt account |
| `config/multisig.json` | The planned 2-of-3: threshold 2, signer 1 the owner (with the Blockula account and owner key id that identify them), signer 2 the bot (`blockula-bat`, no key yet), signer 3 to be chosen. A record only: `"created_onchain": false`, and only a test reads it. See [docs/AUTONOMY.md](../../docs/AUTONOMY.md#a-2-of-3-treasury) |

The second node is `https://4fndm23.agentgates.xyz` (`wicked.boo`, Agentgates VM A). If it doesn't answer, every draft with a chain claim fails: that is the intended result, not an error. Put another independent node in `nodes` to change it.

## Phase 0 deployment (VM B)

A systemd timer and Docker image for running Phase 0 shadow on Agentgates VM B live in [deploy/autonomy/README.md](../../deploy/autonomy/README.md).

## Phase 1 to 3 execution, control and co-governance modules (locked at phase 0)

All execution, posting, spending, Hunt, and co-governance modules are built and tested offline while live execution remains locked at phase 0 (`CODE_PHASE_CEILING = 0`, `CODE_SPEND_PHASE_CEILING = 0`, `CODE_HUNT_PHASE_CEILING = 0`):

- **Control plane and X control channel** (`src/control.ts`, `src/x-control.ts`): owner-signed envelopes (Ed25519 + pluggable verifier), fail-closed `halt` kill switch, 30-day dead-man heartbeat (caps `GREEN`/`YELLOW` to `RED`), 48h/7d config timelocks, persistent `VetoQueue`, outbound X notices (`@BlockulaChain`), and cryptographically signed inbound X control tokens (`bkctl1.…`) read strictly by code from the pinned owner X handle.
- **Posting pipeline and OpenRouter client** (`src/poster.ts`, `src/drafter.ts`, `src/openrouter.ts`, `src/receipt.ts`): P0 to P3 posting coordinator behind `XGuard` (30-minute release cooldown, 24-hour deletion pause, automatic rollback to P1 on rule breach), capped OpenRouter client gated by `A(t)`, and v1 inference receipts logged into `audit.jsonl`.
- **Direct-USDC Base spender, watchdog and rollout tracker** (`src/spender.ts`, `src/base-tx.ts`, `src/watchdog.ts`, `src/rollout.ts`): direct-USDC-only payee allowlist, per-payment / daily / monthly / hot-wallet (`1.25 * H`) caps, VM B hot-wallet isolation from cold treasury and Safe Signer 2, ERC-20 transfer encoder + 48h veto-gated executor, zero-model ZERO-mode watchdog, and P0-P3 / Phase 0-3 exit-criteria tracker.
- **Co-governance: The Moon, The Bat and people** (`src/governance.ts`, `src/memory.ts`, `src/task-board.ts`, `src/quarantine.ts`, `src/donor-prefs.ts`, `src/github.ts`, `src/weekly.ts`): persistent persona/memory/skillsets for both agents (advisory only, sanitized, logged to `audit.jsonl`), lease-based open task board + one-paste handoff prompt for external agents contributing compute, tool-less quarantined Reader for untrusted issues/Hunts/proposals, fixed-format `pref:v1:<id>` donor memo parser (7-day cooldown, 90-day expiry, 5% score cap), weighted rubric with `A1` to `A5` hard rejects and passed on-chain proposal pinning, no-self-modification charter lock, separate-provider receipted Moon alignment review, fork-only GitHub client, and weekly report generator.
- **Bot Hunt account and 2-of-3 multisig helper** (`src/hunt-guard.ts`, `src/hunts.ts`, `src/multisig-plan.ts`): Hunt cap enforcement (`config/bot-account.json`) with human-maintainer merge check, gated Hunt executor, and Base Safe + Blockula 2-of-3 readiness checker.

## The X API guard

Every X API call, in any future phase, goes through `XGuard.authorize(kind)` first. It answers yes or no and counts a yes before returning it. It never reads the key and can't send anything.

- Caps: 3 posts a day, 240 minutes between posts, 20 calls a day, 300 calls a month, 5.00 USD of estimated spend a month.
- `costPerCallUsd` holds conservative placeholders. Confirm them against X's pay-as-you-go pricing before any phase above 0.
- It fails closed on: a missing or invalid config, a missing or corrupt counter file, a clock that went backwards, a call kind with no cost, a counter file that can't be written, and any cap reached.
- Counters are one JSON file, written through a temporary file and a rename. `initCounters` makes it once, by hand, and refuses to replace it.
- Two locks keep it shut: `"phase": 0` in the config refuses every call with `shadow`, and `CODE_PHASE_CEILING = 0` in the code refuses a config that asks for more.

## The bot's Hunt account

`npm run bot-account -w @blockula/autonomy` prints what `--write` would do and makes nothing. `--write` generates an ML-DSA-65 key offline with `@blockula/sdk`, writes the seed to `~/.blockula-autonomy/bot-hunt-account.json` (mode 0600, folder 0700, never replacing a file) and prints only the `boo1…` address. It never contacts a node. The caps and the funding rules are in [docs/AUTONOMY.md](../../docs/AUTONOMY.md#the-bots-hunt-account).

## Tests

`npm test` runs offline: the network is replaced by in-memory endpoints and nodes (`test/fake.ts`), and files go to temporary folders. They cover the design's worked examples (21 and 500 USDC), every mode boundary, the 72-hour wait, a good and a bad post for every linter rule (with the allowed `demo.blockula.app` links and their lookalikes), the planned multisig's record, every fact-check failure, every cap and fail-closed path of the X guard, audit-log tampering, and a whole shadow run.
