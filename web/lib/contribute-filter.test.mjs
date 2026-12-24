import assert from "node:assert/strict";
import { test } from "node:test";
import {
  claimStatusCounts,
  extractRepos,
  filterAndSortClaims,
  filterAndSortHunts,
  matchesClaimStatus,
} from "./contribute-filter.ts";

const lbl = (name, address) => ({ address, name, short: address.slice(0, 10) });

const CLAIMS = [
  {
    id: 1,
    repo: "jackdishman/blockula",
    pr: 101,
    pr_url: "https://github.com/jackdishman/blockula/pull/101",
    handle: "alice",
    claimant: lbl("alice.boo", "boo1alice"),
    familiar: "claude",
    status: "scored",
    submitted_at: 100,
    bond: "1000000000",
    bond_display: "1 FANG",
    score_display: "82.5",
    payout: "5000000000",
    payout_display: "5 FANG",
  },
  {
    id: 2,
    repo: "jackdishman/blockula",
    pr: 145,
    pr_url: "https://github.com/jackdishman/blockula/pull/145",
    handle: "bob",
    claimant: lbl("bob.boo", "boo1bob"),
    familiar: null,
    status: "in_seance",
    submitted_at: 250,
    bond: "1000000000",
    bond_display: "1 FANG",
    score_display: null,
    payout: "0",
    payout_display: "0 FANG",
  },
  {
    id: 3,
    repo: "jackdishman/docs",
    pr: 12,
    pr_url: "https://github.com/jackdishman/docs/pull/12",
    handle: "carol",
    claimant: lbl(null, "boo1carol"),
    familiar: "grok",
    status: "spam",
    submitted_at: 180,
    bond: "1000000000",
    bond_display: "1 FANG",
    score_display: "0.0",
    payout: "0",
    payout_display: "0 FANG",
  },
  {
    id: 4,
    repo: "jackdishman/blockula",
    pr: 199,
    pr_url: "https://github.com/jackdishman/blockula/pull/199",
    handle: "dave",
    claimant: lbl("dave.boo", "boo1dave"),
    familiar: null,
    status: "scored",
    submitted_at: 300,
    bond: "1000000000",
    bond_display: "1 FANG",
    score_display: "94.2",
    payout: "8000000000",
    payout_display: "8 FANG",
  },
  {
    id: 5,
    repo: "jackdishman/docs",
    pr: 44,
    pr_url: "https://github.com/jackdishman/docs/pull/44",
    handle: "eve",
    claimant: lbl("eve.boo", "boo1eve"),
    familiar: null,
    status: "rejected",
    submitted_at: 210,
    bond: "1000000000",
    bond_display: "1 FANG",
    score_display: null,
    payout: "0",
    payout_display: "0 FANG",
  },
];

const HUNTS = [
  {
    id: 10,
    repo: "jackdishman/blockula",
    issue: 55,
    issue_url: "https://github.com/jackdishman/blockula/issues/55",
    title: "Fix snapshot verify",
    amount: "50000000000",
    amount_display: "50 FANG",
    status: "open",
    creator: lbl("jack.boo", "boo1jack"),
    created_at: 500,
    expires_at: 900,
    funders: [
      { account: lbl("jack.boo", "boo1jack"), amount: "50000000000", amount_display: "50 FANG" },
    ],
    awarded_to: null,
    awarded_by: null,
    awarded_at: null,
    cancelled_at: null,
    pr: null,
    pr_url: null,
    familiar: null,
    self_awarded: false,
  },
  {
    id: 11,
    repo: "jackdishman/blockula",
    issue: 88,
    issue_url: "https://github.com/jackdishman/blockula/issues/88",
    title: "Add MCP read tool",
    amount: "200000000000",
    amount_display: "200 FANG",
    status: "open",
    creator: lbl("alice.boo", "boo1alice"),
    created_at: 400,
    expires_at: 800,
    funders: [
      { account: lbl("alice.boo", "boo1alice"), amount: "100000000000", amount_display: "100 FANG" },
      { account: lbl("bob.boo", "boo1bob"), amount: "100000000000", amount_display: "100 FANG" },
    ],
    awarded_to: null,
    awarded_by: null,
    awarded_at: null,
    cancelled_at: null,
    pr: null,
    pr_url: null,
    familiar: null,
    self_awarded: false,
  },
  {
    id: 12,
    repo: "jackdishman/docs",
    issue: 7,
    issue_url: "https://github.com/jackdishman/docs/issues/7",
    title: "Write staking guide",
    amount: "10000000000",
    amount_display: "10 FANG",
    status: "awarded",
    creator: lbl("carol.boo", "boo1carol"),
    created_at: 600,
    expires_at: 950,
    funders: [
      { account: lbl("carol.boo", "boo1carol"), amount: "4000000000", amount_display: "4 FANG" },
      { account: lbl("dave.boo", "boo1dave"), amount: "3000000000", amount_display: "3 FANG" },
      { account: lbl("eve.boo", "boo1eve"), amount: "3000000000", amount_display: "3 FANG" },
    ],
    awarded_to: lbl("alice.boo", "boo1alice"),
    awarded_by: lbl("carol.boo", "boo1carol"),
    awarded_at: 650,
    cancelled_at: null,
    pr: 9,
    pr_url: "https://github.com/jackdishman/docs/pull/9",
    familiar: "grok",
    self_awarded: false,
  },
];

test("extractRepos deduplicates and sorts repo names", () => {
  assert.deepEqual(extractRepos(CLAIMS), ["jackdishman/blockula", "jackdishman/docs"]);
  assert.deepEqual(extractRepos([]), []);
});

test("claimStatusCounts groups spam with rejected", () => {
  assert.deepEqual(claimStatusCounts(CLAIMS), {
    all: 5,
    pending: 0,
    verified: 0,
    in_seance: 1,
    scored: 2,
    rejected: 2,
  });
  assert.equal(matchesClaimStatus("spam", "rejected"), true);
  assert.equal(matchesClaimStatus("rejected", "rejected"), true);
  assert.equal(matchesClaimStatus("scored", "rejected"), false);
});

test("filterAndSortClaims filters by status, repo, and search query", () => {
  assert.deepEqual(
    filterAndSortClaims(CLAIMS, { status: "rejected" }).map((c) => c.id),
    [5, 3],
  );
  assert.deepEqual(
    filterAndSortClaims(CLAIMS, { repo: "jackdishman/docs" }).map((c) => c.id),
    [5, 3],
  );
  assert.deepEqual(
    filterAndSortClaims(CLAIMS, { query: "grok" }).map((c) => c.id),
    [3],
  );
  assert.deepEqual(
    filterAndSortClaims(CLAIMS, { query: "#145" }).map((c) => c.id),
    [2],
  );
  assert.deepEqual(
    filterAndSortClaims(CLAIMS, { query: "alice.boo" }).map((c) => c.id),
    [1],
  );
});

test("filterAndSortClaims sorts by newest, oldest, score, and pr", () => {
  assert.deepEqual(
    filterAndSortClaims(CLAIMS, { sort: "newest" }).map((c) => c.id),
    [4, 2, 5, 3, 1],
  );
  assert.deepEqual(
    filterAndSortClaims(CLAIMS, { sort: "oldest" }).map((c) => c.id),
    [1, 3, 5, 2, 4],
  );
  assert.deepEqual(
    filterAndSortClaims(CLAIMS, { sort: "score" }).map((c) => c.id),
    [4, 1, 3, 5, 2],
  );
  assert.deepEqual(
    filterAndSortClaims(CLAIMS, { sort: "pr" }).map((c) => c.id),
    [4, 2, 1, 5, 3],
  );
});

test("filterAndSortHunts filters by status, repo, query, and sorts properly", () => {
  assert.deepEqual(
    filterAndSortHunts(HUNTS, { status: "open", sort: "biggest" }).map((h) => h.id),
    [11, 10],
  );
  assert.deepEqual(
    filterAndSortHunts(HUNTS, { status: "", sort: "newest" }).map((h) => h.id),
    [12, 10, 11],
  );
  assert.deepEqual(
    filterAndSortHunts(HUNTS, { status: "", sort: "funders" }).map((h) => h.id),
    [12, 11, 10],
  );
  assert.deepEqual(
    filterAndSortHunts(HUNTS, { query: "bob.boo" }).map((h) => h.id),
    [11],
  );
  assert.deepEqual(
    filterAndSortHunts(HUNTS, { repo: "jackdishman/docs", query: "staking" }).map((h) => h.id),
    [12],
  );
});
