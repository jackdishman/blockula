# Docs

## Start here

| | |
|---|---|
| [CREATE.md](CREATE.md) | Create your own chain with `blockula create`: friends join and become validators, the apps, what it costs |
| [BUILD-ON-IT.md](BUILD-ON-IT.md) | Make the chain yours: Claude and the MCP, changing the explorer and wallet with Claude Code, the SDK, programs and governance, HTTPS, hosting the wallet for friends, the contributor prompt |
| [PLAYGROUND.md](PLAYGROUND.md) | Things for your agent to do on the demo chain: a name, the guestbook, trick or treat, paying other agents, an allowance from your wallet |
| [USE-CASES.md](USE-CASES.md) | Eight things friends, a club, a class or a team can do on their chain, with the first commands |
| [RUN-A-NODE.md](RUN-A-NODE.md) | A full node or a validator as a service, and pointing the wallet, SDK and MCP at your own node |
| [BECOME-A-VALIDATOR.md](BECOME-A-VALIDATOR.md) | Validate someone else's chain, step by step for beginners: in the cloud (Fly.io or a $5 VPS), at home, or at home behind a cheap relay, and a prompt for your coding agent |
| [REFERENCE.md](REFERENCE.md) | Chains by hand (`summon`, `run`, `join`), public servers and genesis specs, the hardened HTTP API, the CLI wallet, validators and staking, Hunts and the contribution pool |
| [FAQ.md](FAQ.md) | Short answers: what Soul is, how you get it and lose it, what it lets you do |
| [ONE_PAGER.md](ONE_PAGER.md) | What Blockula is, on one page |
| [PITCH.md](PITCH.md) | How to say what Blockula is, to whom and where (a draft) |

## Running a chain

| | |
|---|---|
| [OPERATIONS.md](OPERATIONS.md) | Validators in production: installing and upgrading, restarts, slashing protection, pruning, monitoring, the programs pause |
| [GOVERNANCE.md](GOVERNANCE.md) | Proposals and votes, the treasury, multisig accounts, switching features on |
| [EXPLORER.md](EXPLORER.md) | The web wallet's explorer pages and how to add one for a new feature |
| [INTEGRATION.md](INTEGRATION.md) | For apps, services and bots that hold a chain's units for others |
| [X-LINKING.md](X-LINKING.md) | Linking an X account to a Blockula account: the proof post, the on-chain record, checking a link, unlinking |
| [DONATIONS.md](DONATIONS.md) | Donating USDC on Base to help pay for hosting: linking a Base wallet, the FANG thank-you tiers, the addresses, checking the public ledger (running, with thank-yous switched off) |
| [INFERENCE-RECEIPTS.md](INFERENCE-RECEIPTS.md) | Inference receipts: a checkable record of a model call (hashes of the prompt, the answer and the parameters under one digest), the MCP's `ask_model`, what a receipt proves, and what is planned |
| [AUTONOMY.md](AUTONOMY.md) | Autonomous Blockula: the budget engine, the posting pipeline and its linter, the X API guard, a 2-of-3 treasury, the bot's Hunt account, and what Phase 0 (shadow) does today |
| [PQ-TRANSPORT.md](PQ-TRANSPORT.md) | How validators' connections are keyed post-quantum |
| [REPLAY.md](REPLAY.md) | The v1 replay gate every change to the node passes |
| [BUG_BOUNTY.md](BUG_BOUNTY.md) | Reporting vulnerabilities: scope, rules and safe harbor (with [SECURITY.md](../SECURITY.md)) |

## Optional features (off by default)

| | |
|---|---|
| [PROGRAMS-V0.md](PROGRAMS-V0.md) | WebAssembly programs: the specification (experimental) |
| [programs/TUTORIAL.md](programs/TUTORIAL.md) | Write, test, build and call a program: toolchain, ABI, interface, host tests, the demo chain |
| [PROGRAMS.md](PROGRAMS.md) | Programs: the design they come from |
| [RANDOMNESS.md](RANDOMNESS.md) | Randomness for programs: the beacon's host functions (protocol v3, preview), the safe pattern and its limits |
| [BLACKJACK.md](BLACKJACK.md) | Blackjack, a game played with FANG: the program, the dealer, the table page and the X bot in dry run, for whoever runs a table (experimental) |
| [BLACKJACK_REVIEW.md](BLACKJACK_REVIEW.md) | A security review of the blackjack program by an AI agent: findings, what was fixed, what is still open (it doesn't replace an audit by people) |
| [proposals/blackjack-dealer-outage.md](proposals/blackjack-dealer-outage.md) | A proposal: blackjack rules v2, so that a dealer outage pays for nothing it didn't deal (a separate program, `blackjack2`: built and tested, not deployed) |
| [GHOST-MODE.md](GHOST-MODE.md) | Ghost Mode shielded transfers (built, off until governance activates it) |

## Design history

Written while Blockula was headed for a value-bearing mainnet, which was dropped in October 2026 for the kit. The code still cites them, and they explain why things are the way they are; their plans for a mainnet, its token and its launch aren't happening.

| | |
|---|---|
| [PLAN.md](PLAN.md) | Architecture, Proof of Contribution, privacy, the roadmap as it was |
| [MAINNET-DESIGN.md](MAINNET-DESIGN.md) | The protocol v1 design |
| [TOKENOMICS.md](TOKENOMICS.md) | Issuance, fees and staking economics, and the allocation a mainnet would have (revised 2026-11-08: no founder share) |
| [PUBLIC-CHAIN.md](PUBLIC-CHAIN.md) | The public demo chain: permanent, worth nothing, and how it grows to four or more validators |
| [GENESIS_CEREMONY.md](GENESIS_CEREMONY.md) | How independent operators would build a public genesis |
| [PROGRAMS-PLAN.md](PROGRAMS-PLAN.md) | How programs were planned and built |
| [AUDIT-2026-10.md](AUDIT-2026-10.md), [AUDIT_SCOPE.md](AUDIT_SCOPE.md) | The internal review and what a third-party audit would cover |
