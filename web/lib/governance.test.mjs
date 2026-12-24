// Unit tests for web/lib/governance.ts: filtering, searching, sorting, and BigInt tally progress.
import assert from "node:assert/strict";
import { test } from "node:test";
import { filterAndSortProposals, isProposalOpen, tallyProgress } from "./governance.ts";

const F = 10n ** 9n;
const prop = (id, opts = {}) => ({
  id,
  title: opts.title ?? `Proposal ${id}`,
  does: opts.does ?? "Change a parameter",
  status: opts.status ?? "voting",
  proposer: opts.proposer ?? "boo1proposer",
  proposer_name: opts.proposer_name ?? null,
  aye: (BigInt(opts.aye ?? 0) * F).toString(),
  nay: (BigInt(opts.nay ?? 0) * F).toString(),
  turnout: (BigInt(opts.turnout ?? 0) * F).toString(),
  quorum: opts.quorum !== undefined ? (BigInt(opts.quorum) * F).toString() : undefined,
  quorum_reached: opts.quorum_reached ?? false,
  voting_ends_at: opts.voting_ends_at ?? 1000,
  council: { ayes: 0, nays: 0 },
  supermajority: false,
  url: "",
  kind: {},
});

test("isProposalOpen checks status and voting_ends_at against chain height", () => {
  assert.equal(isProposalOpen({ status: "voting", voting_ends_at: 500 }, 500), true);
  assert.equal(isProposalOpen({ status: "voting", voting_ends_at: 499 }, 500), false);
  assert.equal(isProposalOpen({ status: "executed", voting_ends_at: 999 }, 500), false);
});

test("filterAndSortProposals filters by status, searches by id/title/proposer, and sorts", () => {
  const list = [
    prop(1, { title: "Raise min bond", status: "executed", turnout: 500, voting_ends_at: 200, proposer_name: "alice.boo" }),
    prop(2, { title: "Fund guestbook", status: "voting", turnout: 100, voting_ends_at: 900, proposer_name: "bob.boo" }),
    prop(3, { title: "Lower fee floor", status: "voting", turnout: 800, voting_ends_at: 700, proposer_name: "carol.boo" }),
    prop(4, { title: "Bad spend", status: "rejected", turnout: 50, voting_ends_at: 300 }),
    prop(5, { title: "Queued upgrade", status: "queued", turnout: 900, voting_ends_at: 400 }),
  ];

  // Default: all, newest first
  assert.deepEqual(filterAndSortProposals(list, { height: 500 }).map((p) => p.id), [5, 4, 3, 2, 1]);

  // Open only, ending soonest
  assert.deepEqual(filterAndSortProposals(list, { status: "open", sort: "ending_soon", height: 500 }).map((p) => p.id), [3, 2]);

  // Passed includes executed & queued; queued only matches queued; rejected matches rejected
  assert.deepEqual(filterAndSortProposals(list, { status: "passed", height: 500 }).map((p) => p.id), [5, 1]);
  assert.deepEqual(filterAndSortProposals(list, { status: "queued", height: 500 }).map((p) => p.id), [5]);
  assert.deepEqual(filterAndSortProposals(list, { status: "rejected", height: 500 }).map((p) => p.id), [4]);

  // Highest turnout sort
  assert.deepEqual(filterAndSortProposals(list, { sort: "highest_turnout", height: 500 }).map((p) => p.id), [5, 3, 1, 2, 4]);

  // Search by #id, title, proposer
  assert.deepEqual(filterAndSortProposals(list, { query: "#2", height: 500 }).map((p) => p.id), [2]);
  assert.deepEqual(filterAndSortProposals(list, { query: "alice.boo", height: 500 }).map((p) => p.id), [1]);
  assert.deepEqual(filterAndSortProposals(list, { query: "fee", height: 500 }).map((p) => p.id), [3]);
});

test("tallyProgress computes exact BigInt vote share and quorum progress", () => {
  const half = tallyProgress(prop(1, { aye: 30, nay: 10, turnout: 40, quorum: 100, quorum_reached: false }));
  assert.equal(half.ayePct, 75);
  assert.equal(half.quorumPct, 40);
  assert.equal(half.quorumRemaining, 60n * F);

  const reached = tallyProgress(prop(2, { aye: 120, nay: 0, turnout: 120, quorum: 100, quorum_reached: true }));
  assert.equal(reached.ayePct, 100);
  assert.equal(reached.quorumPct, 100);
  assert.equal(reached.quorumRemaining, 0n);

  const noQuorum = tallyProgress(prop(3, { aye: 0, nay: 0, turnout: 0 }));
  assert.equal(noQuorum.ayePct, 0);
  assert.equal(noQuorum.quorumPct, null);
  assert.equal(noQuorum.quorumRemaining, null);
});
