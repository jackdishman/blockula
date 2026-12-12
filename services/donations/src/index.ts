/**
 * `@blockula/donations`: the donation service (README.md, docs/DONATIONS.md). The pure parts
 * (the tier engine, the ledger's hash chain, the link message and memos) are exported for
 * whoever checks the service's work or builds the wallet's side of a link.
 */
export * from "./tiers.js";
export * from "./ledger.js";
export { BASE_CHAIN_ID, LinkError, linkMemo, linkMessage, linkResources, linkStatement, messageDigest, parseBaseMemo, readLinkMessage, unlinkMemo, viemVerifier, type LinkChainId, type LinkTerms, type SignatureKind, type SignatureVerifier } from "./siwe.js";
export { Links, selfRecord, type LinkChain, type LinksOptions, type RecordTx } from "./links.js";
export { Store, X_STARTER_SLOT, type Donation, type DonationLog, type Link, type Payout } from "./db.js";
export { TRANSFER_TOPIC, httpRpc, transfers, type BaseRpc } from "./base.js";
export { DisagreeError, Watcher, type WatcherOptions } from "./watcher.js";
export { Payouts, RefusedError, STARTER_MEMO, anchorMemo, tierMemo, type Pause, type PayoutChain, type PayoutOptions, type SignedSend, type TxState } from "./payouts.js";
export { keyRole, requireSessionKey, sdkLinkChain, sdkPayoutChain, sdkXChain, type XChain } from "./chain.js";
export { DEFAULT_TIERS, POOL, TREASURY, USDC, loadConfig, parseTiers, publicConfig, type DonationsConfig } from "./config.js";
export { Service, type ServiceParts } from "./service.js";
export { apiServer } from "./server.js";
export { build, type Built } from "./run.js";
