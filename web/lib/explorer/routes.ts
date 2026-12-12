/** In-app explorer paths. The node's own explorer stays at `{rpc}/#/…` (see `nodeExplorer`). */
export const to = {
  explore: () => "/explore",
  /** The directory of accounts and names. */
  boos: () => "/boos",
  /** A boo's profile, by its name (`vlad.boo` or `vlad`): the short link people share. */
  boo: (name: string) => `/boo/${encodeURIComponent(name.toLowerCase().replace(/\.boo$/, ""))}`,
  /** The guestbook: signatures paid to guestbook.boo (lib/explorer/guestbook.ts). */
  guestbook: () => "/guestbook",
  /** The leaderboards: guestbook signers, trick or treat players, Soul (lib/explorer/leaderboard.ts). */
  leaderboard: () => "/leaderboard",
  /** Link, change or remove this wallet's X account (docs/X-LINKING.md). */
  x: () => "/x",
  /** Link a Base wallet to this account for donations (docs/DONATIONS.md). */
  donate: () => "/donate",
  /** Donations: totals, tiers, addresses and the public ledger. */
  donations: () => "/donations",
  block: (height: number | string) => `/block/${encodeURIComponent(String(height))}`,
  tx: (id: string) => `/tx/${encodeURIComponent(id)}`,
  account: (nameOrAddress: string) => `/account/${encodeURIComponent(nameOrAddress)}`,
  /** The money graph around an account; `follow` lists accounts already followed (addresses). */
  trace: (nameOrAddress: string, follow?: string) => `/trace/${encodeURIComponent(nameOrAddress)}${follow ? `?follow=${encodeURIComponent(follow)}` : ""}`,
  name: (name: string) => `/name/${encodeURIComponent(name.replace(/\.boo$/, ""))}`,
  /** The contribution pool from the wallet's side: joining and leaving the Séance juror pool (app/contribute). */
  contribute: () => "/contribute",
  programs: () => "/programs",
  program: (id: string) => `/programs/${id}`,
  /** A program anyone deployed, by its address (or a stored code, by its hash). */
  deployed: (address: string) => `/program/${encodeURIComponent(address)}`,
  /** The blackjack table (app/blackjack): the build's, or the one `table` names. */
  blackjack: (table?: string) => `/blackjack${table ? `?table=${encodeURIComponent(table)}` : ""}`,
  /** Ghost Mode's pool: on or off, its totals and fees (app/ghost). */
  ghost: () => "/ghost",
  hunt: (id: number | string) => `/hunt/${encodeURIComponent(String(id))}`,
  claim: (id: number | string) => `/claim/${encodeURIComponent(String(id))}`,
  seance: (id: number | string) => `/seance/${encodeURIComponent(String(id))}`,
};

/** Where a `/api/search` hit lives in the app. */
export const searchHref = (hit: { type: string; id: string }) =>
  hit.type === "block" ? to.block(hit.id) : hit.type === "tx" ? to.tx(hit.id) : hit.type === "account" ? to.account(hit.id) : hit.type === "program" || hit.type === "code" ? to.deployed(hit.id) : to.name(hit.id);

/** Explorer pages are wide (charts, tables); the wallet's own pages are a narrow column. */
export function isExplorerPath(path: string) {
  return /^\/(explore|boos?|guestbook|leaderboard|block|tx|account|trace|programs?|contribute|hunt|claim|seance|blackjack|ghost)(\/|$)/.test(path) || /^\/name\/[^/]+/.test(path);
}
