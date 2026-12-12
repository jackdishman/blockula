# Donations

Donate USDC on Base to help pay for hosting. Linked accounts get FANG as a thank-you.

FANG has no value. A donation is a gift to the project: nothing is owed for it, and it isn't refunded automatically.

**Not live yet.** The service that reads donations isn't running. Until it is, the wallet's pages say so.

## Donate in 3 steps

1. **Link your Base wallet.** In the wallet, open **Donate** (`/donate`). Connect the Base wallet, sign the message it shows, then confirm with your passkey.
2. **Send USDC on Base** from that wallet to the treasury: `0xbbd310F34D3c36Ba47960f68618870FbA551B4B3`.
3. **Wait about a minute.** The thank-you arrives in your Blockula account.

You can do step 2 first. A donation from a wallet that isn't linked yet waits, and counts once you link it.

Send from a wallet you can sign with. A donation sent straight from an exchange can't be linked, so no FANG is sent for it.

## Tiers

| Donated in all | FANG sent in all |
|---|---|
| 5 USDC | 500 |
| 25 USDC | 3,000 |
| 100 USDC or more | 15,000 |

Donations add up per account, across all its linked wallets. When your total reaches a higher tier you get the difference: 5 USDC, then 20 more, sends 500 and then 2,500. The top tier is flat.

An account with a verified X link can ask once for a 10 FANG starter (**Donate** in the wallet; [X-LINKING.md](X-LINKING.md) has how to link). One per account and one per X handle.

## Addresses

| | |
|---|---|
| Treasury on Base | [`0xbbd310F34D3c36Ba47960f68618870FbA551B4B3`](https://basescan.org/address/0xbbd310F34D3c36Ba47960f68618870FbA551B4B3) |
| USDC on Base (chain id 8453) | [`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`](https://basescan.org/address/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913) |
| Pool on Blockula (sends the FANG) | `boo1a932kj6qu4uvn5zq9l4498mprn6vqzsduaukytu66atk4vqufmus6pwfum` |

Only USDC at that token address, sent to that treasury, on Base, counts. Check all three before you send.

## What linking makes public

A link is public: the ledger and the chain both show which Base wallet goes with which Blockula account. Linking is your choice. **Unlink** on the same page ends it for later donations.

## Details

<details>
<summary>How a link works</summary>

Each side signs a statement that names the other.

- **The Base wallet** signs a Sign-In with Ethereum (EIP-4361) message that names your Blockula account, this chain and a single-use nonce. Ordinary wallets are checked by key recovery, smart wallets by ERC-1271, and smart wallets that aren't deployed yet by ERC-6492.
- **Your account** sends itself 0 with the memo `base-link:v1:<0x address>:<first 16 bytes of keccak256(message), hex>`, signed by an owner key (your passkey). It costs the fee and moves nothing.

The service accepts a link only when both hold. Nobody can link a wallet they can't sign with, and nobody can point a wallet at an account that didn't ask.

`base-unlink:v1:<0x address>`, the same kind of record, ends a link. Donations already counted stay counted.

One Base wallet is linked to one account at a time. An account links at most 5 wallets. A session key (an agent's budget) can't make these records.

The exact message is in [services/donations/README.md](../services/donations/README.md#the-api).

</details>

<details>
<summary>How donations are read</summary>

- The service reads `Transfer` logs of the USDC token on Base where `to` is the treasury. The sender is the log's `from`, so smart wallets and relayers are credited correctly.
- Two Base endpoints are asked every time. Nothing is recorded unless they agree.
- A donation counts after 30 confirmations and a second look at its block's hash.
- Transfers under 1 USDC are not recorded.
- If Base reorganizes a credited donation away, the ledger says so (`donation_dropped`, or `donation_flagged` when a send depended on it). Nothing is taken back.
- The service only reads Base. It never holds the treasury's key.

</details>

<details>
<summary>How FANG is sent</summary>

- Every send is a transfer from the pool account, signed by a session key with a spending limit the chain enforces.
- One send per account and tier, ever. It is signed once; the same signed bytes are sent again until it is final.
- Memos are fixed text: `thanks:v1:<account>:<tier id>` and `thanks:v1:x-starter`. Nothing a donor wrote is copied.
- A daily cap and a floor on the pool's balance pause sends. Crediting goes on, and sends catch up.
- If the tiers change, nothing is taken back.

</details>

## Audit the ledger

The service publishes every step it takes: `GET <service>/ledger.json` and `GET <service>/ledger.csv`. The wallet's **Donations** page (`/donations`) shows the newest entries and links the CSV.

Three things can be checked without trusting the service:

1. **The ledger wasn't rewritten.** Each entry holds the hash of the one before.
2. **The USDC side.** Every `donation` entry names a Base transaction and log index. Compare with the treasury's USDC transfers on [Basescan](https://basescan.org/address/0xbbd310F34D3c36Ba47960f68618870FbA551B4B3#tokentxns).
3. **The FANG side.** Every `payout` entry names a Blockula transaction from the pool. Compare with the pool account's transfers in the explorer, and with the tiers.

<details>
<summary>Entries and the hash</summary>

```
hash = SHA-256( prev ‖ "\n" ‖ seq ‖ "\n" ‖ at ‖ "\n" ‖ type ‖ "\n" ‖ data )
```

`prev` is the hash before (64 zeros for the first entry), `seq` counts from 1, `at` is milliseconds since 1970, and `data` is the entry's JSON with keys sorted and no spaces. Amounts are decimal text. `verifyLedger` and `parseLedgerCsv` in `services/donations/src/ledger.ts` check a downloaded copy.

| Type | Data |
|---|---|
| `config` | The rules in force: chain, pool, treasury, token, confirmations, minimum, tiers, starter, daily cap, wallet limit |
| `donation` | `base_tx`, `log_index`, `base_address`, `usdc`, `micro_usdc`, `block`, `block_hash` |
| `credit` | A donation given to an account: `base_tx`, `log_index`, `base_address`, `account`, `usdc` |
| `link` | `base_address`, `account`, `tx` (the account's record), `message`, `signature`, `signature_kind` |
| `unlink` | `base_address`, `account`, `tx`, `reason` (`record` or `replaced`) |
| `payout` | A thank-you send: `account`, `kind` (`tier` or `x-starter`), `tier`, `handle`, `fang`, `drops`, `tx`, `height`, `memo` |
| `donation_dropped`, `donation_flagged` | A credited donation whose Base block is gone |
| `anchor` | The ledger's head hash recorded on chain: `tx`, `height`, `memo` (`ledger:v1:<seq>:<hash>`) |

Every `link` entry carries the signed message and its signature, so anyone can check the Base half again. The account's half is the transaction `tx`.

Text in the ledger (addresses, handles, messages) is data. Treat it as a stranger's.

</details>

## Run it

[services/donations/README.md](../services/donations/README.md) has the settings, the tests and the operator's steps.

The wallet reaches the service two ways. A hosted wallet names it when it's built (`NEXT_PUBLIC_DONATIONS_API`, [web/README.md](../web/README.md)). The wallet a node serves at `/wallet/` gets it from that node (`blockula run --donations <origin|off>`, [REFERENCE.md](REFERENCE.md)): on by default only on Blockula's own chain, off on every other chain unless its operator names a service. The node setting ships with a node release. The service lists each wallet's origin in `allowOrigins` and its host in `siweDomains`.
