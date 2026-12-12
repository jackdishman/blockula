# The donation service

People donate USDC on Base to the treasury to help pay for hosting. This service watches those donations, links Base wallets to Blockula accounts, and sends FANG from a pool account as a thank-you. [docs/DONATIONS.md](../../docs/DONATIONS.md) is the page for donors and auditors.

FANG has no value. It is a thank-you to donors, nothing more.

**Not deployed.** Nothing here runs anywhere yet. "Hosting on Fly" below is for later.

| | |
|---|---|
| Treasury (Base) | `0xbbd310F34D3c36Ba47960f68618870FbA551B4B3` |
| USDC (Base, chain id 8453) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Pool (Blockula) | `boo1a932kj6qu4uvn5zq9l4498mprn6vqzsduaukytu66atk4vqufmus6pwfum` |

It reads Base and never holds the treasury's key. On Blockula it holds one session key of the pool: it can only send transfers, within the limit the pool's owner gave it.

## Run it

Node 22.13 or newer. From the repository's root:

```bash
npm install
npm run build -w @blockula/sdk && npm run build -w @blockula/donations

# 1. The settings: copy the sample, then edit rpc, startBlock, dir, allowOrigins.
cp services/donations/donations.example.json my-donations.json

# 2. The session key (mode 0600). Prints a grant code for the pool's owner.
node services/donations/dist/cli.js key --config my-donations.json

# 3. The rules these settings give (tiers, caps, addresses). Signs nothing.
node services/donations/dist/cli.js check --config my-donations.json

# 4. Watch Base, serve the API, send.
node services/donations/dist/cli.js run --config my-donations.json
```

Run one copy, never two. The database file is locked by the copy that runs.

Until the pool's owner adds the key ("The session key", below), donations are credited and nothing is sent.

## Settings

A JSON file (`--config FILE`, or `DONATIONS_CONFIG`), then the environment over it, then the defaults. An unknown setting stops the service. [donations.example.json](donations.example.json) is a sample.

| Setting | Environment | Default | |
|---|---|---|---|
| `rpc` | `DONATIONS_RPC` | none | The Blockula node. https, or http on this machine |
| `chainId`, `genesisHash` | `DONATIONS_CHAIN_ID`, `DONATIONS_GENESIS_HASH` | none | The chain the node must report. Needed for a node on another machine |
| `pool` | `DONATIONS_POOL` | the pool above | The account every send is from. An address, never a name |
| `dir` | `DONATIONS_DIR` | `~/.blockula-donations` | Where the key file and the database live |
| `keyFile` | `DONATIONS_KEY_FILE` | `<dir>/session-key.json` | The session key. Mode 0600 |
| `db` | `DONATIONS_DB` | `<dir>/donations.sqlite` | The SQLite database |
| `baseRpcs` | | none | Two different Base endpoints. Each one's answers are checked against the other's |
| `baseRpcFile` | `DONATIONS_BASE_RPC_FILE` | none | A file (mode 0600) of endpoint URLs that hold API keys: a JSON list, or one a line |
| `treasury`, `usdc` | | the addresses above | |
| `startBlock` | `DONATIONS_START_BLOCK` | none | The first Base block to read. Needed by `run` |
| `confirmations` | | 30 | Blocks under the head before a donation is read |
| `pollMs` | | 30000 | Time between rounds |
| `window` | | 2000 | Most blocks in one `eth_getLogs` |
| `reorgWatchBlocks` | | 1800 | How deep a credited donation is before it stops being rechecked |
| `minUsdc` | | `"1"` | Transfers under this are not recorded |
| `tiers` | | 5: 500, 25: 3,000, 100: 15,000 | `[{ "id", "minUsdc", "fang" }]`. Totals, not increments. Both columns must not fall |
| `xStarterFang` | | `"10"` | The one-time starter for an account with a verified X link. `"0"`: off |
| `dailyCapFang` | | `"50000"` | Most FANG signed per UTC day |
| `floorFang` | | `"100"` | FANG the pool always keeps |
| `maxWallets` | | 5 | Base wallets an account may link |
| `siweDomains` | | `["blockula.app"]` | Hosts whose pages may ask for a link: the message's domain, which the wallet writes as its page's host (`demo.blockula.app`, with the port if it has one). No scheme, no path |
| `nonceTtlMs` | | 600000 | How long a link nonce lasts |
| `listen` | `DONATIONS_LISTEN` | `127.0.0.1:8787` | host:port of the API |
| `allowOrigins` | | none | Origins a browser may call the API from, each exactly as a browser's `Origin` header gives it: `https://host[:port]`, no path, no slash at the end. Anything else is refused at startup |
| `clientIpHeader` | | none | The header a trusted proxy puts the client's IP in (`fly-client-ip`) |
| `payouts` | `DONATIONS_PAYOUTS` | true | `false`: credit donations, send nothing |
| `anchor` | `DONATIONS_ANCHOR` | false | Once a day, record the ledger's head hash in a memo from the pool |
| `txValidBlocks` | | 120 | Blocks a signed send stays valid |
| `feeHeadroom` | | 2 | The max fee signed, as a multiple of the base fee |

No secret is a setting. The session key and endpoint URLs with API keys are read only from files of mode 0600, and never logged.

## The API

| | | |
|---|---|---|
| GET | `/status` | The Base cursor, the pause in force, caps, rules, totals, the ledger's head |
| GET | `/ledger.json?after=N` | `{ head: { seq, hash }, entries }`: ledger entries after `N` |
| GET | `/ledger.csv` | The whole ledger as CSV |
| GET | `/account/{boo1…}` | An account's total, tier, wallets and sends |
| GET | `/wallet/{0x…}` | A Base wallet's account, and what it gave that waits for a link |
| POST | `/link/nonce` `{account}` | `{ nonce, expires_at, account, chain_id, statement, resources, domains }` |
| POST | `/link` `{message, signature, tx}` | `{ linked: true, base_address, account, tx }` |
| POST | `/unlink` `{tx}` | `{ linked: false, base_address, account }` |
| POST | `/x-starter` `{account}` | `{ status: "planned" \| "account_has_one", handle }` |

A refused request answers `{ "error": code, "message": text }`. POSTs are limited to 20 a minute per client IP. Bodies are JSON of at most 32 KiB.

<details>
<summary>The link message and the record</summary>

The Base wallet signs this text (EIP-4361), built by `linkMessage` in `src/siwe.ts`. The service accepts it only when rebuilding it from its own fields gives the same text, byte for byte.

```
<domain> wants you to sign in with your Ethereum account:
<0x address, EIP-55>

Link this Base wallet to Blockula account <boo1…> for FANG thank-you sends. FANG has no value.

URI: https://<domain>/…
Version: 1
Chain ID: 8453
Nonce: <from POST /link/nonce>
Issued At: <ISO 8601>
Expiration Time: <ISO 8601>
Resources:
- urn:blockula:chain:<chain id>:genesis:<genesis hash>
- urn:blockula:account:<boo1…>
```

`Expiration Time` is optional. The signature is checked by key recovery, by ERC-1271 for a smart wallet, and by ERC-6492 for a smart wallet that isn't deployed yet.

The account then sends itself 0 with the memo `base-link:v1:<0x address, lowercase>:<first 16 bytes of keccak256(message), hex>`, signed by an owner key. `base-unlink:v1:<0x address, lowercase>` ends a link. The rules for which transactions count are those of [docs/X-LINKING.md](../../docs/X-LINKING.md): finalized, from the account to itself, signed by an owner key that is still on the account.

</details>

## Tests

```bash
npm test -w @blockula/donations        # typecheck, then every unit test. No network, no chain
npm run test:dev -w @blockula/donations  # opt-in: the whole service on a throwaway local chain
```

`test:dev` needs a node binary (`node/target/release/blockula`, or `BIN=…`). It starts `blockula dev` with its own home directory on `127.0.0.1:17171` (`PORT=…`), stands in for Base inside the test, and stops the node at the end. It refuses ports 7070, 30300 and 3000 and never touches `~/.blockula`.

## The session key

The maintainer does these steps by hand. The service never holds an owner key: started with one, it stops.

1. On the machine that runs the service: `blockula-donations key`. It makes the key file once and prints the key id and a **grant code**. The grant code holds no secret. On Fly the entrypoint runs this at every start, so the code is in `fly logs`.
2. As the pool's owner, in the wallet on the same chain: **Devices & agents → Give an agent a budget**. Paste the grant code. Set a limit per period and an expiry. Or with the SDK: `wallet.addSessionKey(grantCode, "donations", { limit, periodBlocks, expiresInBlocks })`.
3. Nothing to restart. The service reads its key's role every round. `/status` shows it under `sends.key`: `role: "session"`, the limit, what was spent this period, the expiry.
4. Before the expiry, add the key again with a new one. An expired key pauses sends (`key`); crediting goes on.
5. To revoke: remove the key from the pool in the wallet. To rotate: stop the service, delete the key file, run `key` again, add the new grant code. Never copy a key file to another machine.

The chain enforces the limit. Size it with the daily cap: a send over the key's limit is refused by the node.

## Operations

**Pause.** Set `DONATIONS_PAYOUTS=false` (or `"payouts": false`) and restart. Donations are still read and credited; nothing is signed. Sends already signed are still settled with their stored bytes. Set it back to resume. To stop everything, stop the process: it finishes the round it is in.

**Pauses the service sets itself.** `/status` shows the one in force under `sends.paused` (`reason`, `since`, `until`, `detail`). Crediting never pauses.

| Reason | Why | Lifts |
|---|---|---|
| `disabled` | `payouts` is false | When it is true again |
| `daily_cap` | The next send would pass `dailyCapFang` for this UTC day | At 00:00 UTC |
| `floor` | The next send would leave the pool under `floorFang` | When the pool is topped up |
| `failures` | Three sends in a row could never run | After an hour. The log says why |
| `unsettled` | A signed send is neither final nor void yet | When it settles |
| `node` | The node isn't healthy | When it is |
| `key` | The key isn't a session key of the pool (not added, expired, removed) | When the owner adds it |

**Caps.** Three, each independent: the session key's limit (the chain's), `dailyCapFang` (the service's, per UTC day) and `floorFang` (what the pool keeps). The service never asks for more FANG. The pool is topped up by hand.

**Rebroadcast.** A send is signed once and its signed bytes are stored before they leave the machine. After that the service only ever sends those same bytes again, every round, until the transaction is final. It signs a new one for the same account and tier only when the stored one can never run: it failed in a block, or the chain is past its `valid_until` with its nonce unused. Nothing to do by hand.

**An unclear send.** If the pool's nonce is used but the node can't show the transaction, the send is marked unclear, every send waits (`unsettled`), and the log has `send_unclear` with the send's id and tx. Look the tx up on a node that keeps every block. Then, with the service stopped:

```bash
blockula-donations resolve <send id> paid <block height>   # it ran
blockula-donations resolve <send id> void                  # another transaction took its nonce
```

**Tier changes.** Edit `tiers` and restart. The ledger gets a `config` entry. Nothing is taken back. Changing a tier's amount sends no difference to accounts that already got that tier; give a new tier a new `id`, and never reuse an id.

**Backups.** The database is the record of what was sent. Copy `donations.sqlite` with the service stopped, or use the volume's snapshots. The key file is never backed up: make a new key instead.

**Rebuild from the ledger.** The public ledger holds what a rebuild needs: every `donation` (also on Base), every `link` with its message and signature (checkable again), every `payout` (also on the pool's account). There is no command for it yet. Until there is:

1. Restore the newest copy of `donations.sqlite` and start. The watcher goes back to its cursor; signed sends are rebroadcast from their stored bytes.
2. With no copy, start a new database with `DONATIONS_PAYOUTS=false` and the original `startBlock`. Donations are read again from Base. Links are not: accounts would have to link again.
3. **Never switch sends on over a new database.** It doesn't know what was sent, and would send every tier again. Sends stay off until the `payout` entries of the saved ledger are back in the database.

Keep a copy of `/ledger.json` off the machine for this.

## Hosting on Fly

For later. Not deployed. One machine, a 1 GB volume at `/data`, served on its fly.dev name. The files are in [deploy/donations](../../deploy/donations).

1. `fly apps create blockula-donations`, then `fly volumes create data --size 1 --region iad -a blockula-donations`.
2. In `deploy/donations/fly.toml`, set `DONATIONS_START_BLOCK` under `[env]`: a Base block just before the first donation that should count. The machine refuses to start without it. For a first look, set `DONATIONS_PAYOUTS = "false"` too.
3. `deploy/donations/donations.json` names the wallet in `allowOrigins` (its origin) and `siweDomains` (its host): `https://demo.blockula.app` and `demo.blockula.app`, the wallet the demo chain's node serves at `/wallet/`. blockula.app is the project site and has no wallet. A wallet on another host needs both entries added. That node reaches this service once it runs a release with `--donations` (on by default on `blockula-demo-2`, at `https://blockula-donations.fly.dev`: this app's name).
4. Only if the Base endpoints carry API keys: `fly secrets set BASE_RPCS_JSON='["https://…","https://…"]' -a blockula-donations`.
5. Deploy, from the repository's root. One machine, never two:

   ```bash
   fly deploy . -c deploy/donations/fly.toml \
     --dockerfile deploy/donations/Dockerfile \
     --ignorefile deploy/donations/Dockerfile.dockerignore --ha=false
   fly scale count 1 -a blockula-donations
   ```

6. `fly logs -a blockula-donations` shows the grant code. Do "The session key" above.
7. Check `https://blockula-donations.fly.dev/status`: the Base cursor moves, `sends.key.role` is `session`, `sends.paused` is `null`.
8. Build the wallet with `NEXT_PUBLIC_DONATIONS_API=https://blockula-donations.fly.dev` ([web/README.md](../../web/README.md)).

Stop: `fly machine stop -a blockula-donations`. Start: `fly machine start -a blockula-donations`.
