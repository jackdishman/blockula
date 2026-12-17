# How Blockula compares

This table used to sit on blockula.app's home page. It asks the same six questions of Blockula,
three Layer 1 chains and six Ethereum Layer 2s. Times are typical figures as of November 2026 and
change with upgrades; each row lists where its answers come from, so check them before you rely
on one.

Bitcoin, Ethereum and Solana make their own blocks. Base, Arbitrum One, Optimism, Robinhood Chain,
ZKsync Era and Starknet are Layer 2s: a sequencer puts their transactions in order, which makes them
quick and cheap, and Ethereum settles them later.

## The table

| Chain | Signatures | When a payment is final | Who makes blocks | To run a node | Making a wallet | How its token was first distributed |
|---|---|---|---|---|---|---|
| **Blockula** | ML-DSA-65 (NIST FIPS 204), designed to resist quantum computers | About 2 seconds on Blockula's public chain; a chain made with `blockula create` defaults to 5 second blocks | Validators, voting on each block (simplex BFT) | A laptop, a Mac mini or a small server, which can also make blocks | A passkey (Face ID, Touch ID or a password manager) | No sale. FANG comes from faucets and thank-yous |
| **Bitcoin** | Elliptic curves (ECDSA, Schnorr); a large enough quantum computer could forge them | About an hour (6 blocks) by common practice | Miners, by proof of work | A full node runs on a home computer; mining needs specialised hardware and cheap power | A seed phrase of 12 to 24 words | Mined from the first block; no sale |
| **Ethereum** | Elliptic curves (ECDSA for accounts, BLS for validators) | About 13 minutes (two epochs) | Validators with 32 ETH staked each | 32 ETH to validate, and a dedicated machine with a 2 TB or larger disk | A seed phrase of 12 to 24 words | A 2014 presale |
| **Solana** | Elliptic curves (Ed25519) | Under a second since its Alpenglow upgrade | Validators, weighted by the SOL staked with them | A data-center class server (many cores, hundreds of GB of memory) and vote fees | A seed phrase of 12 to 24 words | Private rounds with funds, then a 2020 public auction |
| **Base** (Coinbase) | Ethereum's elliptic curves (passkey wallets also use an elliptic curve) | Shown in under a second; final on Ethereum after about 15 to 30 minutes; 7 days to withdraw to Ethereum | One sequencer, run by Coinbase | Anyone can follow it (an Ethereum node plus Base's, terabytes of disk); only Coinbase makes its blocks | A seed phrase, or a passkey in Coinbase's Base app | No token of its own; fees are paid in ETH |
| **Arbitrum One** (Offchain Labs) | Ethereum's elliptic curves | Shown in under a second; final on Ethereum after about 15 to 30 minutes; about a week to withdraw | One sequencer, run by Offchain Labs; anyone can challenge what it posts | Anyone can follow it; only the sequencer makes its blocks | A seed phrase of 12 to 24 words | ARB (2023): an airdrop to early users, with a large share kept for its team and backers |
| **Optimism** (OP Labs) | Ethereum's elliptic curves | Shown in about 2 seconds; final on Ethereum after about 15 to 30 minutes; 7 days to withdraw | One sequencer, run by OP Labs; anyone can challenge what it posts | Anyone can follow it; only the sequencer makes its blocks | A seed phrase of 12 to 24 words | OP (2022): an airdrop to early users, with a large share kept for its team and backers |
| **Robinhood Chain** (Robinhood, built on Arbitrum) | Ethereum's elliptic curves | Shown in about a tenth of a second; final on Ethereum after about 15 to 30 minutes; about a week to withdraw | One sequencer, run by Robinhood | Anyone can follow it; only Robinhood makes its blocks | A seed phrase of 12 to 24 words (Robinhood Wallet's included) | No token of its own; fees are paid in ETH |
| **ZKsync Era** (Matter Labs) | Ethereum's elliptic curves | Shown in about a second; final on Ethereum once a validity proof is checked there, a few hours later | One sequencer, run by Matter Labs | Anyone can follow it; only the sequencer makes its blocks | A seed phrase of 12 to 24 words | ZK (2024): an airdrop to early users, with a large share kept for its team and backers |
| **Starknet** (StarkWare) | Its proofs use hash functions, which quantum computers aren't known to break; accounts still sign with an elliptic curve | Shown in seconds; final on Ethereum once a validity proof is checked there, a few hours later | Sequencers run by StarkWare | Anyone can follow it; only the sequencers make its blocks | A seed phrase of 12 to 24 words | STRK (2024): an airdrop to early users, with a large share kept for its team and backers |

## What the table leaves out

These chains are secured by thousands of nodes and years of heavy use. A company that wants a
Layer 2 of its own can build one from Arbitrum's or Optimism's stack, as Robinhood did, with
Ethereum behind it. Blockula is experimental: its post-quantum libraries have not had a
third-party security audit (the project's own review is [AUDIT-2026-10.md](AUDIT-2026-10.md)), and
it is built for small chains, agents and the people who run them.

## Sources

- **Blockula:** [PQ-TRANSPORT.md](PQ-TRANSPORT.md) (signatures and transport), [ONE_PAGER.md](ONE_PAGER.md)
  (consensus and finality), [CREATE.md](CREATE.md) (the default block time of a new chain),
  [../mcp/README.md](../mcp/README.md) (agents). The public chain's own figures are on its node:
  `/api/status` (`block_time_ms`, `version`) and `/api/validators`.
- **Bitcoin:** the developer guide on confirmations, <https://developer.bitcoin.org/devguide/block_chain.html>;
  BIP 340 (Schnorr signatures), <https://github.com/bitcoin/bips/blob/master/bip-0340.mediawiki>.
- **Ethereum:** proof of stake and finality, <https://ethereum.org/en/developers/docs/consensus-mechanisms/pos/>;
  staking, <https://ethereum.org/en/staking/>; node hardware, <https://ethereum.org/en/developers/docs/nodes-and-clients/run-a-node/>;
  history (the 2014 presale), <https://ethereum.org/en/history/>.
- **Solana:** Alpenglow, <https://www.anza.xyz/blog/alpenglow-a-new-consensus-for-solana>; validator
  requirements, <https://docs.anza.xyz/operations/requirements>.
- **Layer 2s:** each project's page on L2BEAT (sequencer, proof system, withdrawal times),
  <https://l2beat.com/scaling/summary>, and their own docs: <https://docs.base.org>,
  <https://docs.arbitrum.io>, <https://docs.optimism.io>, <https://docs.zksync.io>,
  <https://docs.starknet.io>, and Robinhood's announcement of Robinhood Chain.
