# Hosting Blockula chains (Fly.io)

## One hosted chain: `deploy/host-chain.sh`

`deploy/host-chain.sh` hosts one chain on Fly.io: a single validator that serves the chain's explorer and passkey wallet over HTTPS at a domain of your own, and takes outside validators on its p2p port. Its HTTPS offers the hybrid post-quantum key exchange `X25519MLKEM768` first ([docs/PQ-TRANSPORT.md](../docs/PQ-TRANSPORT.md#hosted-chains-caddy-in-the-machine)). It's how the project runs its demo chain, **Blockula** at [demo.blockula.app](https://demo.blockula.app), and the way to host a chain for another project.

```bash
NAME=Blockula TOKEN=FANG CHAIN_ID=blockula-demo DOMAIN=demo.blockula.app \
  DESCRIPTION="Blockula's demo chain: make a wallet with Face ID, take coins from the faucet, send some to a friend." \
  TLS_ACME_EMAIL=you@example.org \
  deploy/host-chain.sh
```

`TLS_ACME_EMAIL` is required: the contact address of the Let's Encrypt account that issues the domain's certificate (expiry and policy notices go there). The script refuses before it fetches or changes anything without it.

What it sets up, each step skipped once done (re-run it to upgrade to a newer release):

1. **The release, verified.** It checks the release archive's build provenance (`gh attestation verify`) and its line in `checksums.txt`, and the image build (`deploy/hosted/Dockerfile`) refuses any other bytes. The image runs the published binary, wallet included; the build context is three files (the Dockerfile, `deploy/entrypoint.sh` and `deploy/hosted/Caddyfile`), never the working tree. The image also carries Caddy 2.11.9, fetched as its official release archive and refused unless it has the pinned SHA-256, and the build has that Caddy read `deploy/hosted/Caddyfile` (`caddy adapt`), so a configuration it doesn't accept fails the build, before anything is deployed.
2. **The chain, made once.** `blockula create --reach internet --host DOMAIN --no-start` writes `genesis.json` and `validator.key` to `~/.config/blockula/hosted/<chain id>` (mode 700). It never makes a second genesis or key for a chain id.
3. **One app on Fly:** one `shared-cpu-1x` machine (512 MB plus 512 MB swap), a 3 GB volume, a dedicated IPv4 (p2p is raw TCP, which Fly's shared IPv4 doesn't carry) and an IPv6. HTTPS on 443, plain HTTP on 7070 (the address the genesis publishes for nodes that sync from it), p2p on 30300. Rate limits read `Fly-Client-IP`.
   - **443** passes through Fly as raw TCP (with a PROXY v2 header carrying the client's address) to **Caddy in the machine** on 8443, which terminates TLS (`X25519MLKEM768` first, then X25519 and the other classical groups), gets and renews the certificate itself (Let's Encrypt, TLS-ALPN-01, kept on the volume in `/data/caddy`), sets `Fly-Client-IP` from the PROXY header and hands requests to the node on `127.0.0.1:7070`. Caddy's certificate is for the domain alone: `https://<app>.fly.dev` no longer answers (`http://<app>.fly.dev:7070` does).
   - **80** (redirected to HTTPS) and **7070** still go through Fly's HTTP handler straight to the node.
   - The machine's only health check is the node's `/api/status` on 7070. Caddy runs beside the node (`deploy/entrypoint.sh`, as the same unprivileged user), is restarted if it exits, and can't restart or stop the validator: if HTTPS fails, the chain and port 7070 keep going. A stop tells both at once and waits for both.
   - Rate limits trust the Fly organization: a machine on its private network can reach the node on 7070 (and Caddy on 8443) directly and name any client address. That was so before Caddy and still is; keep the chain's app in an organization whose other apps you'd trust with that.
4. **The key leaves Fly's secrets.** It's staged as `VALIDATOR_KEY_B64` for the first boot, written onto the volume by `deploy/entrypoint.sh`, and the secret is deleted once the node answers for the genesis. A cloned or replacement machine with an empty volume refuses to start instead of double-signing; the local copy is your backup.
5. **The domain.** It prints the `A` and `AAAA` records to add, and the chain's listing for blockula.app (`chains/<chain id>.json`). Once DNS points at the app, Caddy gets its certificate (usually within a minute; until then HTTPS fails and 7070 answers). **On a chain's first deploy the records don't exist yet when Caddy starts**, so its first tries fail and it waits longer before each next one (a minute at first, hours after many failures). It gets there on its own once DNS answers; to have it at once, restart the machine (`fly machine restart <machine id> -a <app>`: the validator restarts with it, and Caddy starts over with no wait). For a domain you can point ahead of time (the app's addresses are in `fly ips list -a <app>` from the first run on), add the records before a re-run and there's nothing to wait for. It also asks Fly for a certificate for the domain, which Fly validates over port 80 and which serves nothing unless you go back to Fly's TLS (below).

**Check HTTPS after a deploy** (needs OpenSSL 3.5 or newer; it only reads):

```bash
deploy/verify-pq-tls.sh demo.blockula.app
```

**Going back to Fly's TLS.** If HTTPS fails after a deploy while `http://<domain>:7070/api/status` answers, look at `fly logs -a <app>` for Caddy's lines first (most often a certificate that can't be issued yet: DNS, above). To put Fly's edge back in front of 443, re-run with the same settings and `TLS_PROXY=fly`:

```bash
TLS_PROXY=fly NAME=… TOKEN=… CHAIN_ID=… DOMAIN=… PEER_HTTP=… deploy/host-chain.sh
```

That deploys the configuration from before Caddy, byte for byte (`handlers = ["tls", "http"]` on 443, to the node), needs no `TLS_ACME_EMAIL`, and doesn't start Caddy (the image's entrypoint takes `TLS_PROXY=fly` set on the machine by hand the same way: the node alone, but the machine's services must change too, which only the re-run does). Fly serves the certificate it already holds for the domain, so don't remove it (`fly certs remove`), and leave `/data/caddy` alone: the next deploy without `TLS_PROXY=fly` picks its certificates up again. Fly's edge negotiates classical X25519 only. Either direction restarts the machine, as any deploy does: with other validators on the chain, keep `PEER_HTTP` set.

**Cost:** about $5 a month (the machine, the volume and the $2 IPv4). **Settings:** the script's header lists them (`TLS_ACME_EMAIL`, `TLS_PROXY`, `VERSION`, `APP`, `REGION`, `BLOCK_TIME_MS`, `NO_FAUCET`, `PROGRAMS`, `PEER_HTTP`, `VM_MEMORY`, `VOLUME_GB`). **Logs:** `fly logs -a <app>`. A chain at a subdomain of blockula.app is marked **Run by the Blockula project** in the chain directory: only the project can serve those names.

A single validator means the chain stops if its machine does, and the first outside validators join only once you admit them (`blockula validator admit`, from the key in `~/.config/blockula/hosted/<chain id>/home`): with 2 or 3 validators every one must be online, so admit people you expect to stay up.

**Once a second validator has joined, re-run with `PEER_HTTP` set** to the other validators' HTTP APIs (for the demo chain, `PEER_HTTP="http://blockula-demo-v2.fly.dev:7070"`), and keep it on every re-run. After a restart the node asks them where the network stands before it signs again (slashing protection). With no one to ask it waits, and with two validators the chain waits with it: the demo chain's v1.0.3 upgrade stopped for about 7 minutes that way.

**Once a second validator has joined, re-run with `PEER_HTTP` set** to the other validators' HTTP APIs (for the demo chain, `PEER_HTTP="http://blockula-demo-v2.fly.dev:7070"`), and keep it on every re-run. After a restart the node asks them where the network stands before it signs again (slashing protection); without anyone to ask, it waits, and with two validators the chain waits with it. The demo chain's v1.0.3 upgrade stopped for about 7 minutes that way.

## One more validator for a chain: `deploy/host-validator.sh`

`deploy/host-validator.sh` runs a validator for an existing chain (yours or someone else's) on Fly.io. It's how the demo chain got its second validator, `blockula-demo-v2`, and Path A of [docs/BECOME-A-VALIDATOR.md](../docs/BECOME-A-VALIDATOR.md).

```bash
GENESIS=https://demo.blockula.app GENESIS_HASH=<64 hex> APP=my-validator REGION=ord \
  deploy/host-validator.sh
```

It checks the node reports that genesis hash, verifies the release as `host-chain.sh` does, and runs `blockula validator init` into `~/.config/blockula/hosted/<chain id>-<app>` (advertising `<app>.fly.dev:30300` for p2p and `<app>.fly.dev:7070` for HTTP). It takes the bond from the faucet if the chain has one, and creates the app, its volume and a dedicated IPv4. The key goes up once as the `VALIDATOR_KEY_B64` secret, deleted once the node answers. `genesis.json` and `node.json` ship as machine files. Then it signs `blockula validator register` and prints the command the chain's operator runs to let it in. Re-run it to upgrade; it never makes a second key for an app.

## A multi-validator testnet: `deploy/launch.sh`

`deploy/launch.sh` launches a protocol v1 testnet on Fly.io. It launched `blockula-testnet-2`, the public testnet from October 2026 until it was retired in November 2026 (its history is archived: [REPLAY.md](../docs/REPLAY.md)). This page is the reference for launching a chain of your own the same way; for a chain on your own machines, see [LAUNCH.md](../docs/LAUNCH.md). Where it names `blockula-testnet-2`, its apps or its URL, read your own `CHAIN_ID`, `PREFIX` and `RPC_APP`.

It creates:

| App | What | Public address |
|---|---|---|
| `blockula-v0` … `blockula-v3` | One validator each, in iad / sjc / fra / ams | Its own dedicated IPv4, **p2p `:30300` only**. HTTP stays private |
| `blockula-testnet` | Public full node: API, explorer, sync source for joiners | `https://blockula-testnet.fly.dev` (Fly handles HTTPS) |

The public node forwards txs and faucet requests to validators over Fly's private, WireGuard-encrypted network (`http://blockula-vN.internal:7070`), authenticated with a shared forwarder secret. Each validator's HTTP peers (`PEER_HTTP`) are the other three validators and the public node over the same network, so syncing, epoch exchange and slashing protection's peer checks never rest on one node. In genesis, each validator publishes the public node as its HTTP endpoint: its sentry, as [OPERATIONS.md](../docs/OPERATIONS.md#sentries) has operators publish theirs.

The chain follows the protocol's full design ([MAINNET-DESIGN.md](../docs/MAINNET-DESIGN.md)) at testnet scale. `blockula-testnet-2` was launched to rehearse a mainnet that has since been dropped, and ran the same operations (upgrades, joins, governance, the contribution pool):

- **Genesis:** addresses use the `tboo` prefix (DEC-7), the genesis comes from the genesis builder (`blockula genesis operator` per validator, then `blockula genesis build --spec`, docs/GENESIS_CEREMONY.md) with the DEC-5 allocation, every validator has its own **owner account** (it holds the self-bond, earns the commission and pays the validator's system fees, SF-13), and there are **no admin keys**: the validators pass proposals as the bootstrap council (GOVERNANCE.md).
- **Seats:** the four seats stand in for independent genesis operators, so none is flagged as the founder's or the foundation's. The founder's stand-in account is excluded from the bootstrap delegation (DEC-5), which backs all four seats (25M FANG each), follows a seat out of the set and back in, and returns to the treasury over years 2–4. (Flagging the seats would leave the delegation nobody to back, and DEC-3's cap on such seats, fewer than f, which is none in a set of 4, would keep a seat that left the set out for good. The staking test `testnet_seats_leave_rejoin_and_get_the_bootstrap_delegation` covers both.)
- **Proof of Contribution from genesis:** the contribution pool opens with `jackdishman/blockula` (weight 10) and 100,000 FANG out of the endowment bucket (an advance on the endowment's release, which DEC-5 starts from zero: the genesis builder warns about it), and founding jurors start with 25 Soul each in the genesis Soul ledger (enough to sit on a jury and to vouch). By default these are three stand-in accounts made on the launcher's laptop; `JURORS_FILE` names real ones.
- **What differs from the design's defaults:** a faucet (100 FANG drips, paid from a float on each validator's consensus-key account, the `faucet` allocation), and shorter durations: a **week of unbonding and of evidence** (so the weak-subjectivity period is 3.5 days: [Sync trust](#sync-trust)), day-long votes, an hour's timelock, spends open from genesis, and Séances every 3 days with a 3-day revert window and 30-day vesting (`spec.toml`'s `[params]` and `[contribution]`). The evidence window starts below governance's 14-day floor: a vote can raise it, not lower it. The **downtime window** is sized for four validators: jailed past 600 of a validator's last 1,200 leader slots, about 30 minutes away, where the chain's default 50 of 100 would jail after about 3 minutes ([OPERATIONS.md, Jailed or tombstoned](../docs/OPERATIONS.md#jailed-or-tombstoned)). `blockula-testnet-2` predates that and runs 50 of 100: keep its restarts on the [participation gate](#restarting-validators), and every validator's time away under about two minutes. Changing it there takes a token vote (the parameters are the token holders' alone), and until the operator and grant allocations' six-month cliff (block 15,778,800, about April 2027) its vested FANG adds up to about half the 20M FANG quorum.

**Rough cost:** ~$45/month plus traffic. Each validator is one `shared-cpu-1x` 1 GB machine + a $2/mo dedicated IPv4 + a 10 GB volume, plus the public node (`shared-cpu-1x` 1 GB, 10 GB). `blockula-testnet-2`'s validators peaked at about 360 MB resident and 2% of a core at 1 s blocks in a set of five, so that's room enough. Check [fly.io/pricing](https://fly.io/pricing) for current rates. Validators need a dedicated IPv4 because Fly's free shared IPv4 only carries HTTP, and p2p is raw TCP.

**Disk:** validators keep the node's default window of blocks (about two days); the public node keeps 14 days. An idle 4-validator chain writes about 82 MB a day and a transfer about 17 KB more ([OPERATIONS.md, Disk sizing](../docs/OPERATIONS.md#disk-sizing)), so 14 days is ~1.2 GB idle and fills 10 GB at a sustained ~0.4 tx/s. Raise `RPC_VOLUME_GB` (and `fly volumes extend`) or shorten `RPC_PRUNE_BLOCKS` if traffic grows; `RPC_ARCHIVE=1` keeps everything.

## Launch

```bash
brew install flyctl jq
fly auth login
GENESIS_ONLY=1 deploy/launch.sh   # rehearsal: keys, operator files, spec and genesis, no Fly calls
scripts/rehearse-testnet.sh       # rehearsal: that genesis's shape on 4 local validators + public nodes
deploy/launch.sh                  # idempotent: re-run to upgrade the node everywhere
```

Options (env vars):

| Variable | Default |
|---|---|
| `CHAIN_ID` | `blockula-testnet-2`. Never reuse a chain id: a relaunch takes a new one |
| `ADDRESS_PREFIX` | `tboo` |
| `ORG` | `personal` |
| `PREFIX` | `blockula` (app names) |
| `REGIONS` | `"iad sjc fra ams"` (one validator per region) |
| `RPC_REGION` | `iad` |
| `EPOCH_BLOCKS` | `3600` (1-hour epochs) |
| `UNBONDING_BLOCKS` | `604800` (a week). The evidence window is the same length, `UNBONDING_BLOCKS / EPOCH_BLOCKS` epochs |
| `FAUCET_FANG` | `2500000` per validator's consensus-key account |
| `SELF_BOND` | `10000` FANG per owner (the default `min_self_bond`) |
| `POOL_FANG` | `100000`: the contribution pool's opening balance, out of the endowment |
| `POOL_REPOS` | `"jackdishman/blockula:10"`: the pool's repos at genesis, `owner/name:weight` |
| `JURORS_FILE` | unset: the founding jurors, one per line, `tboo1… <soul> <reason>` (`#` comments). Never the founder (docs/TOKENOMICS.md, section 7) |
| `JURORS`, `JUROR_SOUL` | `3`, `25`: without `JURORS_FILE`, stand-in jurors made on this laptop (`juror-N.json`) with this much Soul |
| `DOWNTIME_MAX_MISSED`, `DOWNTIME_WINDOW` | half an epoch's blocks over one fewer than the validators (`600` for four), and twice that (`1200`): about half an epoch away jails a validator ([OPERATIONS.md, Jailed or tombstoned](../docs/OPERATIONS.md#jailed-or-tombstoned)) |
| `EXTRA_PARAMS` | unset: more `[params]` lines for the spec (`'jail_blocks = 20\n…'`); not the downtime ones, which have their own variables |
| `VALIDATOR_VM`, `VALIDATOR_MEMORY`, `RPC_VM`, `RPC_MEMORY`, `VOLUME_GB` | `shared-cpu-1x`, `1024mb`, `shared-cpu-1x`, `1024mb`, `10` |
| `RPC_VOLUME_GB` | `VOLUME_GB` (applies when the volume is created) |
| `VALIDATOR_PRUNE_BLOCKS` | unset: the node's default (~2 days) |
| `RPC_PRUNE_BLOCKS`, `RPC_ARCHIVE` | `1209600` (14 days), unset. `RPC_ARCHIVE=1` keeps every block |
| `HALT_HEIGHT` | unset. Set for a coordinated stop: validators run `--halt-height` (OPERATIONS.md "Incidents") |
| `NETWORK_HALTED_AT` | unset. Set when the whole network is halted at a height and you've checked: validators run `--network-halted-at` so slashing protection may sign again without a peer confirming it (OPERATIONS.md "How slashing protection works"). Remove it once the chain runs |
| `IPS`, `P2P_ADDRS`, `RPC_URL`, `REHEARSAL_DIR`, `SKIP_BUILD` | Rehearsals (`GENESIS_ONLY=1`): placeholder IPs, explicit `host:port`s, the published HTTP endpoint, the output directory, and skipping `cargo build` |
| `GENESIS_MAX_AGE_HOURS` | `24`: a genesis an earlier, failed attempt built longer ago than this isn't launched (its clock would start that far behind); delete `genesis.json` and `spec.toml` to rebuild it, keys kept |
| `GATE_SECS`, `PROGRESS_SECS` | `600`, `5`: how long the [participation gate](#restarting-validators) waits for the validators before and after each restart, and the seconds between its checks (also for `set-github-token.sh`) |

The node's own settings come through `deploy/entrypoint.sh`'s environment: `ROLE`, `P2P_PRESET`, `CLIENT_IP_HEADER`, `PEER_HTTP`, `BIND`, `HTTP_PORT`, `GENESIS_HASH`, `CHECKPOINT`, `HALT_HEIGHT`, `NETWORK_HALTED_AT`, `PRUNE_BLOCKS`, `ARCHIVE` (its header says what each does). `deploy/fly-config.sh` writes the machine configurations from launch.sh's settings; `bash deploy/test-deploy.sh` tests both offline.

## Keys and secrets

Everything is generated once in `~/.config/blockula/$CHAIN_ID` (mode 700):

- **Consensus keys** (`v*/validator.key`, `v*/consensus.json`): each one is uploaded only to its own app, as the Fly secret `VALIDATOR_KEY_B64` (through stdin, never argv), which the machine gets as an environment variable. On first boot the entrypoint writes it onto that app's volume (mode 600) and drops the variable before the node starts; then **launch.sh deletes the secret from Fly**, restarting the validators without it all together, once: on a chain nobody uses yet, one pause and about one missed slot each, instead of a gated restart per validator. (One at a time, behind a gate that didn't wait for p2p links, is what twice took two of four validators out at once at the `blockula-testnet-2` launch.) It restarts nothing unless the public node and each of those validators answer for the genesis, so the keys stay for a rerun; afterwards it waits at the [participation gate](#restarting-validators) until every validator is back, and fails naming the one that isn't. Nothing in the machines' configuration refers to the secret, so restarts after that (`set-github-token.sh`, `fly machine restart`, a later `launch.sh`) start from the volume alone. A cloned, scaled or replacement machine with an empty volume refuses to start instead of double-signing. The local copies are your backup.
- **Owner accounts** (`owner-*.json`), and the founder, grants and juror stand-ins (`founder.json`, `grants.json`, `juror-*.json`; `blockula-testnet-2` also has `foundation.json`): never leave this laptop. An owner's allocation vests (the operators bucket's 6-month cliff), so it can bond and pay fees but not transfer yet. Back them up.
- **Genesis inputs** (public): `operators/v*.toml` (each validator's entry with its proof of possession), `spec.toml`, `genesis.json`. `blockula genesis build --spec spec.toml` rebuilds `genesis.json` byte for byte. (`blockula-testnet-2`'s spec gives the `foundation` bucket 5%, which DEC-5 has moved to the treasury since: it still rebuilds byte for byte, with a warning about both buckets' shares.) They're committed in the release after the launch (`scripts/pin-network.sh --genesis`), and the keys next to them never are.
- **Containers** run as an unprivileged `blockula` user.

## Restarting validators

A restarted validator is back when it signs, is linked to the others and proposes again, not when its node serves new blocks: it fetches those over HTTP before consensus starts, on its own. Simplex sends proposals and votes over direct p2p links only, so with four validators a second one restarted before the first has relinked leaves no quorum. `launch.sh` (after the key removal) and `set-github-token.sh` (before anything restarts, then after each app) therefore wait at the participation gate, `deploy/restart-gate.sh`, until one round of reads shows:

- the public node answering for the genesis, its newest block at most 10 s old, and its last 20 blocks within 25 s: full pace (19 s at 1 s blocks, so one view timing out still passes; a leader whose proposals can't reach a quorum times out every lap of four views, ~40 s);
- every validator, asked on its own machine (`fly ssh console -a blockula-v0 -C "blockula status --rpc http://127.0.0.1:7070"`: the image has no curl), answering for the genesis, in the active set, signing (slashing protection no longer watching after its start), not catching up, and linked to every other active validator (`p2p_active_peers` at least active − 1: `p2p_peers` also counts the last epoch's set, candidates and bootstrappers);
- the active set being exactly the validators the script runs (one it doesn't run would go unread, and the next restart could leave the rest short of a quorum), except validators other operators run that `OUTSIDE_VALIDATORS` names: each of those must have proposed one of the last 20 blocks, since the gate can't read their machines;
- each validator just restarted running a new process (its `started_at` moved) that has proposed a block since it started.

Anything that doesn't answer counts as not back. The gate waits up to `GATE_SECS` (600) per restart, checking every `PROGRESS_SECS` (5), or stops at once for what waiting can't fix (a jailed validator, another genesis, a deployed `blockula` without `status`, an active set with validators it doesn't run: restart the validators together then); then the script stops, and `set-github-token.sh` leaves the apps it hasn't restarted untouched. With the `public-nat` preset a restart passes in 15–35 s in the local rehearsal; with Commonware's `recommended` reconnection limits (`public-nat`'s until they were shortened) it can take minutes. `blockula status` is also how to look by hand: it prints the node's own state as one line of JSON.

## Sync trust

A node with an empty home refuses to sync from a root older than the weak-subjectivity period: half the evidence window, **3.5 days** here, against ~10.5 at the default parameters ([OPERATIONS.md, Weak subjectivity](../docs/OPERATIONS.md#weak-subjectivity)). Past it, keys of validators that have since unbonded could sign a made-up history, and a node that trusts only the genesis can't tell.

- **The public node** is rebuildable at any time: with an empty home, the entrypoint asks `blockula checkpoint --peer <each validator> --genesis-hash <the genesis>` for the checkpoint every validator agrees on, over Fly's private network, and joins with it (`CHECKPOINT` overrides it). That's the operator trusting its own validators for a node it runs itself, which is what "a checkpoint from sources you trust" means for it; it isn't evidence for anyone else. If no validator answers, it joins from the genesis alone, which works only while the chain is younger than the period (otherwise `join` refuses and the machine retries under its restart policy).
- **Everyone else** joins with a recent checkpoint: `blockula checkpoint --peer https://<rpc app>.fly.dev --genesis-hash <hash>`, or one compiled into a release. A testnet launched this way has one operator, so any checkpoint is that operator's word: ask several of its nodes if you like, but the agreement OPERATIONS.md asks for (independent operators) needs nodes the project doesn't run. A release's compiled-in checkpoint stays fresh for 3.5 days after it was taken.

## Relaunch (replacing `blockula-testnet` with `blockula-testnet-2`)

How `blockula-testnet-2` was launched in October 2026, kept as the worked example of a relaunch. The v0.4 testnet (`blockula-testnet`, `boo` addresses) can't run protocol v1, and its chain id is never reused. Order matters: clients pin the chain, so they're released after the new chain exists.

1. **Rehearse locally:** `GENESIS_ONLY=1 deploy/launch.sh` (writes `~/.config/blockula/blockula-testnet-2-rehearsal`, placeholder IPs), then `scripts/rehearse-testnet.sh` (the same spec's shape on this machine, with short windows: blocks finalize, the faucet, the pool, a jailed validator rejoining, then under Fly's p2p preset every validator restarting at once and then one at a time through the [participation gate](#restarting-validators) without a stall or a jailing, a join after the weak-subjectivity period, the SDK e2e). The genesis builder's warnings should be exactly these (a testnet breaks the genesis independence policy, DEC-3 and DEC-14, and opens the pool early):
   - `the contribution pool opens with 100000 FANG out of the endowment, which DEC-5 releases linearly from zero`
   - `4 operators; a mainnet genesis needs at least 22 (DEC-3)`
   - `hosting provider fly.io has 4 of the 4 operators; at most 1 may`, and the same for `ASN 40509`
   - `data-center country us has 2 of the 4 operators; at most 1 may` (iad, sjc)
   - `facility fly-<region> has 1 of the 4 operators; at most 0 may`, once per region (15% of 4 rounds down to 0)
   - `legal entity blockula (testnet) has 4 of the 4 operators; at most 1 may`
2. **Launch:** `RESET=1 deploy/launch.sh`. `RESET=1` destroys the apps' old machines, volumes and secrets (the v0.4 chain's data); it's refused once `blockula-testnet-2` has launched, which it has from the moment its validators are deployed. The script allocates IPs, builds the genesis with the real IPs, stages each consensus key, builds the image, deploys, removes the keys from Fly (one restart of the validators together, then the [participation gate](#restarting-validators)), and prints the **genesis hash**. If it fails before the validators are deployed (the image build), fix the cause and run the same command again: `RESET=1` stages the keys again. If it fails after, run `deploy/launch.sh` without `RESET`: it finishes this launch (a stop before the key removal's restart leaves the keys in Fly until then). Later upgrades: `deploy/launch.sh` without `RESET`.
3. **Check:** `curl https://blockula-testnet.fly.dev/api/status` shows `chain_id: blockula-testnet-2`, `address_prefix: tboo`, the genesis hash, `version: 0.5.0`, a rising height and 4 active validators; `/api/validators` lists each with its owner (and, after the first hour's boundary, 25M FANG of bootstrap stake each); `/api/contributions` shows the repo and the pool's balance; `/api/fees`, `/api/proposals` and `POST /api/faucet` work.
4. **Wallet (Vercel env), right away:** `NEXT_PUBLIC_TESTNET_GENESIS_HASH=<hash from step 2>`, then redeploy. (The chain id `blockula-testnet-2` and prefix `tboo` are the code's defaults; leave `NEXT_PUBLIC_TESTNET_WITNESSES` unset: there's one public node.)
   Until the release pins the genesis clock in step 5, the wallet learns it from the node on first use. Step 5 pins both the hash and clock in the wallet and MCP; no extra Vercel clock variable is needed.
5. **Release v0.5.0** (the first release with the protocol v1 testnet; versions are 0.5.0 everywhere `release.yml` and `npm-publish.yml` check):
   1. Once the chain has passed its first epoch boundary (an hour after the launch), build `node/target/release/blockula` from this reviewed protocol-v1 branch (`cargo build --release --locked --manifest-path node/Cargo.toml`), not an older installed release. Then `scripts/pin-network.sh blockula-testnet-2 <hash> --genesis ~/.config/blockula/blockula-testnet-2/genesis.json --checkpoint "$(node/target/release/blockula checkpoint --peer https://blockula-testnet.fly.dev --genesis-hash <hash>)"` writes `node/checkpoints/blockula-testnet-2.json` and its `EMBEDDED` line (`node/src/checkpoints.rs`), the MCP's `KNOWN_GENESIS` and `KNOWN_CLOCKS` (`mcp/src/network.ts`), the wallet's `TESTNET_GENESIS_HASH` and `TESTNET_GENESIS_CLOCK` (`web/lib/config.ts`), and `genesis/blockula-testnet-2/` (`genesis.json`, `spec.toml`, `operators/`: what `release.yml` ships as `genesis-blockula-testnet-2.json`, and what anyone rebuilds it from). Checkpoints have four fields: `HEIGHT:HASH:SET_HASH:TIMESTAMP_MS`. The tests read those tables, so nothing else changes (`checkpoints::tests::shipped_genesis_files_are_the_pinned_ones` checks the committed genesis is the pinned one, validates its embedded trust table and rebuilds from its spec). Run `cargo test --locked --manifest-path node/Cargo.toml`, `npm run build -w @blockula/sdk && npm test -w @blockula/mcp` and `npm test -w web`, and open the release PR. (Rehearsed on a `GENESIS_ONLY` genesis: `GENESIS=<rehearsal>/genesis.json bash scripts/test-pin-network.sh`.)
   2. Tag `v0.5.0` on the merge commit, then follow OPERATIONS.md "Releases" (draft, reproduce, check, publish; before the key ceremony the release is unsigned, OPERATIONS.md "A first install"), which publishes the npm packages (`npm-publish.yml`).
   3. Take the checkpoint within a day of the tag: the release's checkpoint is fresh for 3.5 days.
6. **Redeploy from the release commit:** `deploy/launch.sh` (no `RESET`), so the nodes run the tagged code (`/api/status` `git_sha`).
7. **Optional:** give validators a GitHub token for contribution claims (`pbpaste | deploy/set-github-token.sh`), and publish the genesis hash where users look (README, the explorer's status).
8. **Monitoring:** Fly scrapes every app's `/metrics` (the `[metrics]` section; Fly's managed Grafana). For the reference stack with its alerts (`deploy/monitoring`), run it on a machine in the org's private network (`fly wireguard create`) with the targets launch.sh wrote to `~/.config/blockula/blockula-testnet-2/prometheus-targets.yml`.

**Release notes for the relaunch:**

- **MCP (`@blockula/mcp` 0.5.0):** the `testnet` network pins `blockula-testnet-2`, the `tboo` prefix and its genesis hash (`KNOWN_GENESIS`). An entry remembered for the old `blockula-testnet` isn't held against the new chain. Users who pinned the old chain by hand (`BLOCKULA_CHAIN_ID=blockula-testnet` or `BLOCKULA_GENESIS_HASH`) must drop or update those variables. Old testnet wallets and balances don't carry over: agents run `create_wallet` and `faucet` again (addresses now start with `tboo1`).
- **Web wallet:** testnet defaults `blockula-testnet-2` / `tboo`, and the genesis hash from Vercel's env until the release builds it in. Passkeys keep working (the key doesn't depend on the chain), but accounts start empty and display `tboo1…` addresses.
- **SDK (`@blockula/sdk` 0.5.0):** no change needed: `Client` reads the prefix from `/api/status`; apps that pin should pass `{ chainId: "blockula-testnet-2", genesisHash, prefix: "tboo" }`.
- **CLI and docs:** `blockula join --genesis https://blockula-testnet.fly.dev --checkpoint <recent>` (v0.5.0 knows the chain's genesis; earlier binaries also need `--genesis-hash <hash>`). Faucet, Hunts and Soul from the old testnet are gone.

## Day 2

| Task | Command |
|---|---|
| Upgrade all nodes | `deploy/launch.sh` |
| A protocol upgrade (a new protocol version) | A `ScheduleUpgrade` proposal the council or token holders pass (OPERATIONS.md "Upgrades"), then `deploy/launch.sh` with a release that supports it, before the activation height. A validator on an older binary stops at the height (exit 11) and stays down until it's redeployed |
| Start a brand-new testnet | a new `CHAIN_ID` with `RESET=1 deploy/launch.sh` (then the relaunch steps above) |
| Coordinated stop at a height | `HALT_HEIGHT=<h> deploy/launch.sh`; to resume, run it again without `HALT_HEIGHT` |
| Resume a network that halted by itself | Once you've checked every validator is stopped at the same height: `NETWORK_HALTED_AT=<h> deploy/launch.sh`; then `deploy/launch.sh` without it once blocks finalize |
| A validator jailed for downtime | It leaves the set at the next boundary (the bootstrap delegation moves off it). Once `/api/validators` shows its jail over: top up its self-bond if the slash took it under 10,000 FANG (`blockula stake delegate <validator> 20 --key ~/.config/blockula/$CHAIN_ID/owner-N.json --rpc https://<rpc app>.fly.dev`), then `blockula validator unjail <validator> --key …/owner-N.json --rpc …`. It rejoins at the next boundary |
| Rebuild the public node | `fly machine destroy <id> -a blockula-testnet --force` and `fly volumes destroy <volume> -a blockula-testnet` (`fly machines list` / `fly volumes list` show the ids), then `deploy/launch.sh`: it creates a fresh volume (`RPC_VOLUME_GB`) and machine, which joins with a checkpoint its validators agree on, however old the chain is ([Sync trust](#sync-trust)). Never do this to a validator |
| Logs | `fly logs -a blockula-v0` |
| Status | `curl https://<rpc app>.fly.dev/api/status` |
| Give validators a GitHub token (contribution claims, link checks) | `pbpaste \| deploy/set-github-token.sh` (fine-grained, public-read-only token; restarts apps one at a time, each through the [participation gate](#restarting-validators)) |
| Founding jurors | Each juror account takes the faucet, then `blockula contrib join-jury --key ~/.config/blockula/$CHAIN_ID/juror-N.json --rpc https://<rpc app>.fly.dev` (a 10 FANG bond) before the Séance that should seat it |
| Add one of *our* validators later | `fly apps create`, a volume (`--scheduled-snapshots=false`) and a dedicated IPv4, then the normal "Become a validator" flow (register with a self-bond; it joins by stake at an epoch boundary). No new genesis needed |

## Caveats

- Upgrades redeploy validators in parallel, so block production pauses until they've restarted, relinked over p2p and seen the network standing still (slashing protection's ~20 s).
- Each validator app must stay at exactly **one machine** (`--ha=false`). Never `fly scale count`, clone a validator machine, or restore a volume snapshot: two copies of a validator key double-sign. Validator volumes are created with scheduled snapshots off (and launch.sh turns them off on older volumes); the entrypoint and node guard against the common cases, but don't rely on that.
- **Deliberate stops stay down.** A validator that exits with 10 (`--halt-height`), 11 (the chain needs a newer binary) or 12 (slashing protection saw its key sign elsewhere) isn't restarted: the entrypoint logs why and idles, and the p2p service doesn't auto-start machines. Crashes (any other exit) restart under the `on-failure` policy. Deploying a new image or `fly machine restart` starts the node again once you've acted. Exit 12 also holds across those: the node records it in `/data/home/double-sign-halt.json` and exits 12 again on every start, so a redeploy, a restart or a host move can't bring it back next to the other instance. Find the other instance first (OPERATIONS.md), then `fly ssh console -a <app> -C "rm /data/home/double-sign-halt.json"` and `fly machine restart`.
- If a validator's volume is lost, its key is gone from Fly by design. Re-seed it deliberately from your local backup (`printf 'VALIDATOR_KEY_B64=%s\n' "$(base64 < ~/.config/blockula/blockula-testnet-2/vN/validator.key | tr -d '\n')" | fly secrets import -a blockula-vN`), then re-run launch.sh, which deletes the secret again once it's on the volume.

## Monitoring and operations

- [`monitoring/`](monitoring/README.md): the reference Prometheus, Alertmanager and Grafana stack every operator runs, with alert rules and a dashboard.
- [docs/OPERATIONS.md](../docs/OPERATIONS.md): hardware, ports, time, sentries, keys and restores, upgrades, incident response, runbooks and releases. Validators that independent operators run follow it rather than this testnet setup (one org, keys generated on one laptop).

### External watch

`blockula-testnet-2` had a GitHub-scheduled watch (`testnet-watch.yml`) that checked its public node every few minutes and opened an alert issue; it was removed with the testnet. GitHub's scheduler delays and drops scheduled runs, so it was a safety net at best: for a chain people depend on, run a hosted uptime check on `/api/health`, outside both GitHub and Fly, and the reference Prometheus/Alertmanager stack with a paging receiver and an external heartbeat ([monitoring/](monitoring/README.md), [OPERATIONS.md "Monitoring"](../docs/OPERATIONS.md#monitoring)).
