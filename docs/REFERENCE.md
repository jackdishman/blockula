# Reference

Everything beyond [making a chain](CREATE.md): making one by hand, public servers, how the HTTP API is hardened, the CLI wallet, validators, and Hunts and the contribution pool. These sections used to be the README.

## Local development

`blockula dev` starts a local single-validator chain with a faucet on port 7070.
`blockula dev --open` opens its wallet in the default browser after `/api/health`
is healthy, or the explorer if the binary has no wallet built in. Use `--port 7171`
for another HTTP port. Without `--open`, no browser is opened. On a headless
machine or if opening fails, the node keeps running and prints a link to open manually.

## Run your own chain by hand

`summon` creates a genesis plus validator keys; `run` starts a validator. Consensus is
[Commonware](https://commonware.xyz) **simplex BFT** with ML-DSA-65 votes and certificates, so the
same binary runs a 1-validator chain or a multi-validator network. Validators can be added and
removed on-chain without a new genesis; the set changes at **epoch** boundaries.

**To run a chain with friends on their own computers, follow [CREATE.md](CREATE.md):** start it with `--host <your address>` (a Tailscale address works), and they join, become validators and get approved in a few commands. A summoned chain makes a block every 5 seconds by default, which keeps an idle validator's traffic to about a fifth of 1-second blocks; `--block-time-ms 1000` makes it faster. Small WebAssembly programs on the chain are optional and off by default: `blockula summon mychain --programs` starts a chain with them ([docs/CREATE.md](CREATE.md#programs-experimental-off-by-default)).

```bash
# one validator (HTTP on 7070), for this machine only
blockula summon mychain
blockula run --home ~/.blockula/mychain

# one other machines reach: published at <your address>:30300 (p2p) and :7070 (HTTP)
blockula summon mychain --host <your address>
blockula run --home ~/.blockula/mychain --bind 0.0.0.0

# a local 4-validator testnet: ~/.blockula/mynet/v0 … v3, ports picked automatically
blockula summon mynet --validators 4
blockula run --home ~/.blockula/mynet/v0     # repeat for v1, v2, v3 (each prints its URL)

# a full node: serves the API + explorer right away, fast-syncs from the newest certified
# snapshot (add --full to replay from genesis), then follows finalized blocks. It pins the
# genesis hash `summon` printed (required for chains this binary doesn't know)
blockula join --genesis http://127.0.0.1:<v0 http port> --genesis-hash <hash> --home ~/.blockula/mynet-full --port 7171
```

`summon` is for chains you run for yourself: it gives the first validator's account (or each `--admin`) the validator-admin levers of dev and test chains (pin or remove a validator), which a chain whose genesis is built from a spec (below) doesn't have.

**On public servers**, build the genesis from a spec, with no admin keys (the validators pass proposals as the bootstrap council):
1. Each operator writes its public entry offline: `blockula genesis operator --chain-id pubnet --key validator.key --owner <owner account> --p2p-addr 203.0.113.10:30300 --http-addr https://… --out v0.toml` (the addresses peers will dial).
2. `blockula genesis build --spec spec.toml --out genesis.json` turns a reviewed spec (allocations by bucket with their vesting, the operator files, parameters, reserved names, the contribution pool) into the same `genesis.json` and hash on every machine. `deploy/launch.sh` does both for a testnet on Fly.io ([deploy/README.md](../deploy/README.md)); [`node/testdata/genesis-example/spec.toml`](../node/testdata/genesis-example/spec.toml) is a complete example.
3. Each server runs `blockula run --home <its home, holding genesis.json and its validator.key> --bind 0.0.0.0` (or `--bind ::`).
   - The node listens on the bind address and advertises its genesis addresses.
   - Public addresses use the `recommended` p2p preset; private ones use `local` (override with `--p2p-preset`).

Full nodes: `blockula join --genesis genesis.json --genesis-hash <hash> --home full --bind 0.0.0.0 --port 7171` (`blockula checkpoint --genesis genesis.json` prints the hash). On a chain older than its weak-subjectivity period (half the evidence window: ~10.5 days at the default parameters, 3.5 days on a `deploy/launch.sh` testnet), also pass a recent `--checkpoint` ([OPERATIONS.md, Weak subjectivity](OPERATIONS.md#weak-subjectivity)).

A public network's genesis can be built the same way, by independent operators in a ceremony: [docs/GENESIS_CEREMONY.md](GENESIS_CEREMONY.md).

Any node accepts txs, which are gossiped to the leader. On chains with a faucet, any node also accepts faucet requests: genesis validators pay from their own accounts, and other nodes forward the request. A forwarded request is never forwarded again.

Exposed HTTP is hardened:
- 128 KB body limit.
- Every tx is size- and format-checked: 64 KB max, lowercase hex and addresses only, capped string fields.
- Txs: 120 per minute per client.
- Faucet: 1 drip per address per hour, and 1 per client per 10 minutes. IPv6 clients are counted per /64, and quota is only consumed when a drip actually goes out. While 32 drips are already pending, the faucet answers `503 faucet busy`.
- How the client is identified: by default the socket address. Proxy headers are ignored unless you name one with `--client-ip-header` (e.g. `fly-client-ip` behind Fly). A forwarding full node's `X-Blockula-Client-IP` is honored only from `--trusted-forwarder` IPs, or with the shared `BLOCKULA_FORWARDER_SECRET`.
- Mempool: capped at 5,000 txs and 64 per sender. When full, the lowest fee-per-byte tx is evicted. Txs not included within 600 blocks expire. `/api/tx/{id}` reports `failed` with the reason for txs that failed or were dropped.

Operations:
- `/api/health` returns 503 when the head is stale or the node is syncing.
- `/metrics` serves Prometheus metrics.
- `/api/status` shows the version, git sha and genesis hash.
- The pulse, one number for whether a chain is used: `/api/status`' `pulse` and `/metrics`' `blockula_accounts_active{window="7d"}` (and `"1d"`) count the accounts whose newest finalized tx (sent, or naming them) is in the window, not counting validators, programs or system accounts. `--pulse-exclude <address|name>` (repeatable, or comma-separated) leaves out accounts you know are bots, such as a playground's house bots; a name means its owner at the time. A window is in blocks at the chain's block time, and counts only the history this node holds: a pruning validator (two days by default) reports the week as `complete: false` (`blockula_accounts_active_complete 0`), so count it on a full node or give the validator `--prune-blocks` of at least a week. Not counted on a chain of more than 20,000 accounts.
- The donation pages in the wallet a node serves (`/wallet/donate`, `/wallet/donations`; [DONATIONS.md](DONATIONS.md)): `--donations <origin|off>` (or `BLOCKULA_DONATIONS`; the flag wins) names the donation service that wallet may reach. Not set, it is `https://blockula-donations.fly.dev` on Blockula's own chain (`blockula-demo-2`, by chain id and genesis hash) and off on every other chain, so a chain of your own shows no donation pages unless you name a service of your own. The value is an https origin with no path (`http://` for localhost only); anything else stops the node at startup. The origin joins `connect-src` in the wallet pages' CSP only (never the explorer's or the API's), and `/api/status` reports it as `donations` (`null` when off), which is how the wallet learns it. Needs a node release with this setting: older nodes serve a wallet whose pages say donations aren't set up.
- Every node, full nodes included, serves `/api/sync`, so validators' HTTP needn't be public.
- `--peer-http <url>` (repeatable) replaces the genesis list of HTTP peers used for sync and forwarding.
- `join --genesis-hash <hex>` pins the chain. `summon` prints the hash.
- A validator refuses to start if its home has history but no consensus journal, or if `machine.lock` names another instance (`BLOCKULA_INSTANCE_ID`, or `FLY_MACHINE_ID` on Fly). Pass `--i-know-this-key-is-not-running-elsewhere` to override.
- `--p2p-preset public-nat` is for NATed or proxied hosts such as Fly, where every peer arrives from one private address: recommended limits, except that it accepts private inbound addresses, reconnects to a peer after 2 s instead of 60 s and accepts 16 inbound handshakes a second per address instead of one per 5 s (docs/OPERATIONS.md "Restarts").

Nodes restart where they left off. A validator that was down catches up over HTTP first, then via consensus backfill.
`scripts/local-testnet.sh` runs 4 validators, a full node, a CLI-onboarded 5th validator, the SDK e2e and the CLI wallet against them.

### CLI wallet

```bash
blockula wallet new                         # key in ~/.blockula/wallet.json (mode 600)
blockula wallet faucet --rpc https://<node>
blockula wallet send alice.boo 1.5 --rpc https://<node>
blockula wallet name vlad --rpc https://<node>
blockula wallet balance --rpc https://<node>
```

Every command that signs (`wallet send|name`, `stake`, `gov`, `multisig`, `name`, `hunt`, `contrib`, `validator`) first checks which chain the node at `--rpc` is on, as the MCP does: `--network testnet` (`blockula-testnet-2`, which has no public node since it was retired) and `--network mainnet` pin their chain id and prefix, `--chain-id` and `--genesis-hash` (or `BLOCKULA_NETWORK`, `BLOCKULA_CHAIN_ID`, `BLOCKULA_GENESIS_HASH`) pin any node, and whatever isn't pinned is pinned on first use and remembered in `~/.blockula/known-chains.json` (not for a node on this machine). A node on another chain is refused before anything is signed, and mainnet is never assumed: a node that reports `blockula-1` is refused unless you passed `--network mainnet`. Plain `http://` only works for this machine or a private network. Names you send to are resolved by the node, and the CLI prints the address it got.

## Become a validator

Validators are permissionless: anyone can register one with a self-bond, anyone can delegate to it, and at each epoch boundary the top `max_validators` by stake make the set (newcomers at most a third of it). Double-signing is slashed and banned for good; missing too many turns gets a validator jailed until it unjails. Everything is on-chain and visible in the explorer's Validators page.

On a machine at home, `blockula validator setup --node <any node> --genesis-hash <hash>` does the steps below in one go (and on an internet chain, `--host <your public host>` and a full node for your HTTP address), runs the node as a launchd or systemd user service, and prints what the chain's owner runs to let you in ([BECOME-A-VALIDATOR.md](BECOME-A-VALIDATOR.md#the-quick-way-blockula-validator-setup)). By hand:

```bash
# 1. Create a validator home: fetches genesis, generates the ML-DSA-65 key, records your public addresses
#    (--public-http-addr: the URL clients reach you through, a sentry or RPC node, or 127.0.0.1:7070
#    without one. Only p2p faces the internet: firewall the validator's HTTP port, docs/OPERATIONS.md
#    "Ports and firewall")
blockula validator init --home ~/val --genesis https://<any node> --genesis-hash <the chain's genesis hash> \
  --public-p2p-addr <your-ip>:30300 --public-http-addr https://<your sentry>
# 2. Fund the printed address with the minimum self-bond plus fees (testnets: the faucet, POST /api/faucet)
# 3. Start the node: it syncs now and votes once it's in the active set
blockula run --home ~/val --bind 0.0.0.0
# 4. Bond and register, signed by the validator's own account. The consensus key also signs a
#    proof of possession, so nobody can register a key they don't hold.
#    (Registering from another owner account? `blockula validator pop --home ~/val --owner boo1…`
#    prints the `pop` field for the SDK's `registerValidator`.)
blockula validator register --home ~/val --rpc https://<any node>
# Stake: delegate, start unbonding, withdraw what's free, see an account's stake
blockula stake delegate boo1… 1000 --key wallet.json --rpc https://<any node>
blockula stake undelegate boo1… --amount 250 --key wallet.json --rpc https://<any node>   # or --all, or --shares N
blockula stake withdraw --key wallet.json --rpc https://<any node>
blockula stake show --account <address or name> --rpc https://<any node>
# Operators: commission (moves a little per epoch), unjail after downtime
blockula validator commission 500 --key ~/val/validator.key --rpc https://<any node>
blockula validator unjail boo1… --key ~/val/validator.key --rpc https://<any node>
blockula validator list --rpc https://<any node>
```

Chains made with `blockula summon` also have validator admins, who can pin a validator ahead of stake (`blockula validator approve`) or remove one (`blockula validator remove`). `blockula-testnet-2` had none, and neither does a genesis built from a spec (above): there, stake alone decides the set.

The p2p transport authenticates peers with ML-DSA-65 and derives its ChaCha20-Poly1305 keys from a
hybrid X25519 + ML-KEM-768 exchange, so recorded traffic stays private unless both are broken
([docs/PQ-TRANSPORT.md](PQ-TRANSPORT.md)). Builds with the older X25519-only transport (the
v0.4 public testnet) can't peer with it.

## Hunts and the contribution pool

> FANG, Hunts and Soul have no monetary value.

Contributions are welcome, from boos and from agents (as Familiars): see [CONTRIBUTING.md](../CONTRIBUTING.md). Hunts and the contribution pool below are chain features: they ran on the public testnet while it lasted, and any chain can run them for its own repos.

**Hunts** are bounties on GitHub issues. They live on-chain: the FANG is escrowed in a Hunt, anyone can add to it, and only its creator awards it for the merged PR (nobody else can move the escrow; governance can only refund the funders). Browse them in the explorer's Hunts page or `GET /api/hunts`.

```ts
await wallet.linkGithub("vlad", "<gist id>");  // a public gist by @vlad containing your boo1 address verifies it
const hunt = await wallet.createHunt({ repo: "jackdishman/blockula", issue: 12, amount: "50", title: "Add snapshot sync", expiresInBlocks: 100_000 });
await other.fundHunt(huntId, "10");            // crowdfund; refunded pro-rata if cancelled
await wallet.awardHunt(huntId, "vlad.boo", 34, familiarKeyId);  // optional: credit vlad's agent Familiar
```

Awarding from the CLI checks GitHub first: the PR must be merged into the hunt's repo's default branch, and it pays the account the PR's author linked.

```bash
blockula hunt award 3 --pr 34 --rpc https://<node>                              # signs with ~/.blockula/wallet.json
blockula hunt award 3 --pr 34 --key creator.key --rpc …                         # or the creator's key file
blockula hunt list | show | create | fund | cancel
```

**Beyond Hunts, a chain's contribution pool pays FANG for any merged PR to a pool repo** (Proof of Contribution, [docs/PLAN.md](PLAN.md#-proof-of-contribution-rewarding-useful-work)):
- Claim a merged PR you authored. Validators check it on GitHub.
- A **Séance** judges it: a random jury of boos with **Soul** (reputation you can't buy) compares claims in pairs, sealing their votes before revealing them.
- Payouts rate a boo's claims in a Séance together (one win rate over all their comparisons) and count each after the first a quarter of the one before (so in expectation volume adds at most a third), and vest over ~90 days with clawback.

```bash
blockula contrib link-github vlad <gist id>       # once
blockula contrib claim jackdishman/blockula 34    # after the PR merges
blockula contrib status                           # the pool, its repos, the open Séance
blockula contrib join-jury                        # jurors need 5 Soul and bond 10 FANG
blockula contrib seance                           # your assigned pairs, with PR links and their digest
blockula contrib vote 2 --votes ab=a --spam 17 --digest <pairs digest>   # seal exactly those pairs, then later:
blockula contrib reveal 2
blockula contrib withdraw                         # vested rewards
```

