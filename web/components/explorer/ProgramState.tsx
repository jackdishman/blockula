"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import {
  claimStatusCounts,
  extractRepos,
  filterAndSortClaims,
  filterAndSortHunts,
  type ClaimSort,
  type ClaimStatusFilter,
  type HuntSort,
} from "@/lib/contribute-filter";
import { compactDrops, parseDrops } from "@/lib/explorer/ledger";
import { useNode } from "@/lib/explorer/node";
import { to } from "@/lib/explorer/routes";
import type { ChainStatus, ClaimView, ContributionsView, HuntsView, NameDetail, SoulRow, ValidatorRow, ValidatorsDetail } from "@/lib/explorer/types";
import { isKeyId, chainUnit } from "@/lib/format";
import { Bars, Meter } from "./charts";
import { Fang, plural, Section, Stat, StatusPill, Term, useMe, Who } from "./kit";

/** Live state for one program, as its page shows it. */
/** `brief` leaves out the pool's "How it pays" list, for a page that shows the flow as a diagram (app/contribute). */
export function ProgramState({ id, brief }: { id: string; brief?: boolean }) {
  if (id === "hunts") return <HuntsState />;
  if (id === "pool") return <PoolState brief={brief} />;
  if (id === "validators") return <ValidatorsState />;
  if (id === "names") return <NamesState />;
  return <AccountsState />;
}

function HuntsState() {
  const me = useMe();
  const [status, setStatus] = useState<"open" | "awarded" | "cancelled" | "expired" | "">("open");
  const [repo, setRepo] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<HuntSort>("biggest");
  const all = useNode<HuntsView>("/hunts", { every: 15_000 });
  const hunts = all.data?.hunts ?? [];
  const repos = useMemo(() => extractRepos(hunts), [hunts]);
  const list = useMemo(() => filterAndSortHunts(hunts, { status, repo, query, sort }), [hunts, status, repo, query, sort]);
  const open = hunts.filter((h) => h.status === "open");
  const escrow = open.reduce((s, h) => s + parseDrops(h.amount), 0n);
  const sortLabel = sort === "newest" ? "newest first" : sort === "funders" ? "most funded first" : "biggest first";
  const hasFilters = Boolean(repo || query.trim() || sort !== "biggest");
  return (
    <>
      <div className="figures">
        <Stat v={<>{compactDrops(escrow)}<small>{chainUnit()}</small></>} k={<Term k="escrow">in escrow</Term>} />
        <Stat v={open.length} k="open hunts" />
        <Stat v={hunts.filter((h) => h.status === "awarded").length} k="awarded" />
        <Stat v={new Set(open.flatMap((h) => h.funders.map((f) => f.account.address))).size} k="funders" />
      </div>
      <Section id="hunts" title="Hunts" aside={<span className="dim small">{sortLabel}</span>}>
        <div className="filters" role="group" aria-label="Filter hunts">
          {(["open", "awarded", "cancelled", "expired", ""] as const).map((s) => (
            <button key={s || "all"} className="filter" aria-pressed={status === s} onClick={() => setStatus(s)}>
              {s || "all"}
            </button>
          ))}
        </div>
        <div className="filters" role="search">
          <input
            type="search"
            aria-label="Search"
            placeholder="Search title, repo, #issue, creator…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ flex: "1 1 200px", minWidth: 0 }}
          />
          {repos.length > 1 && (
            <select aria-label="Repo" value={repo} onChange={(e) => setRepo(e.target.value)}>
              <option value="">All repos</option>
              {repos.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          )}
          <select aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value as HuntSort)}>
            <option value="biggest">Biggest</option>
            <option value="newest">Newest</option>
            <option value="funders">Most funded</option>
          </select>
          {hasFilters && (
            <button type="button" className="filter" onClick={() => { setRepo(""); setQuery(""); setSort("biggest"); }}>
              Reset
            </button>
          )}
        </div>
        {list.length ? (
          <Bars
            rows={list.map((h) => ({
              key: String(h.id),
              label: (
                <Link href={to.hunt(h.id)}>
                  {h.title} <span className="dim small">{h.repo}#{h.issue}</span>
                </Link>
              ),
              value: Number(parseDrops(h.amount) / 1_000_000n) / 1000,
              note: `${h.amount_display} from ${plural(h.funders.length, "funder")}`,
            }))}
            format={(v) => `${v.toLocaleString("en-US")} ${chainUnit()}`}
          />
        ) : (
          <p className="ledger-empty">No matching {status} hunts.</p>
        )}
        {me && open.some((h) => h.creator.address === me.address) && <p className="card-note">You can award or cancel the hunts you put up from each hunt&apos;s page.</p>}
      </Section>
    </>
  );
}

const phaseText = (s: { phase: string; commit_until: number; reveal_until: number }) =>
  s.phase === "sealing" ? `sealing votes until block #${s.commit_until}` : s.phase === "revealing" ? `revealing until block #${s.reveal_until}` : `closed at block #${s.reveal_until}`;

export function claimPill(c: ClaimView) {
  return <StatusPill status={["rejected", "spam"].includes(c.status) ? "failed" : c.status === "scored" ? "finalized" : "pending"}>{c.status.replace(/_/g, " ")}</StatusPill>;
}

const CLAIM_STATUS_OPTIONS: ReadonlyArray<{ key: ClaimStatusFilter; label: string }> = [
  { key: "all", label: "All" },
  { key: "scored", label: "Scored" },
  { key: "in_seance", label: "In Séance" },
  { key: "verified", label: "Verified" },
  { key: "pending", label: "Pending" },
  { key: "rejected", label: "Rejected" },
];

function PoolState({ brief }: { brief?: boolean }) {
  const me = useMe();
  const c = useNode<ContributionsView>("/contributions", { every: 10_000 });
  const claims = useNode<{ claims: ClaimView[] }>("/claims?limit=100", { every: 10_000 });
  const souls = useNode<{ souls: SoulRow[] }>("/souls?limit=8", { every: 30_000 });
  const [claimStatus, setClaimStatus] = useState<ClaimStatusFilter>("all");
  const [claimRepo, setClaimRepo] = useState("");
  const [claimQuery, setClaimQuery] = useState("");
  const [claimSort, setClaimSort] = useState<ClaimSort>("newest");

  const allClaims = claims.data?.claims ?? [];
  const claimRepos = useMemo(() => extractRepos(allClaims), [allClaims]);
  const counts = useMemo(() => claimStatusCounts(allClaims), [allClaims]);
  const visibleClaims = useMemo(
    () => filterAndSortClaims(allClaims, { status: claimStatus, repo: claimRepo, query: claimQuery, sort: claimSort }),
    [allClaims, claimStatus, claimRepo, claimQuery, claimSort],
  );
  const claimsFiltered = claimStatus !== "all" || Boolean(claimRepo || claimQuery.trim() || claimSort !== "newest");

  const d = c.data;
  if (!d) return <p className="dim">Reading the pool…</p>;
  const s = d.open_seance;
  return (
    <>
      <div className="figures">
        <Stat v={<Fang display={d.pool.balance_display} short />} k={<Term k="pool">in the pool</Term>} />
        <Stat v={<Fang display={d.pool.next_budget_display} />} k={<>next <Term k="seance">Séance</Term> pays up to</>} />
        <Stat v={d.repos.length} k="repos" />
        <Stat v={d.jurors.active} k="jurors" />
      </div>
      <Section id="seance" title={s ? <>Séance #{s.id} · {phaseText(s)}</> : "No Séance open"} aside={s ? <Link className="small" href={to.seance(s.id)}>Open →</Link> : null}>
        {s ? (
          <>
            <p>
              {plural(s.claims.length, "claim")} · {plural(s.jurors.length, "juror")} · budget {s.budget_display}
            </p>
            <div className="row-gap">
              {s.jurors.map((j) => (
                <span key={j.juror.address} className={`chip ${j.revealed ? "" : "agent"}`}>
                  {j.juror.name ?? j.juror.short} · {j.revealed ? "revealed" : j.committed ? "sealed" : "waiting"}
                </span>
              ))}
            </div>
          </>
        ) : (
          <p className="dim">The next one can open from block #{d.next_seance_at} once at least 2 verified claims have matured and {String(d.rules.min_jury)} jurors are available.</p>
        )}
      </Section>
      <Section
        title={<Term k="claim">Recent claims</Term>}
        aside={allClaims.length ? <span className="dim small">{visibleClaims.length === allClaims.length ? plural(allClaims.length, "claim") : `${visibleClaims.length} of ${allClaims.length}`}</span> : null}
      >
        {allClaims.length > 0 && (
          <>
            <div className="filters" role="group" aria-label="Show">
              {CLAIM_STATUS_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className="filter"
                  aria-pressed={claimStatus === opt.key}
                  onClick={() => setClaimStatus(opt.key)}
                >
                  {opt.label} ({counts[opt.key]})
                </button>
              ))}
            </div>
            <div className="filters" role="search">
              <input
                type="search"
                aria-label="Search"
                placeholder="Search repo, #PR, claimant, familiar…"
                value={claimQuery}
                onChange={(e) => setClaimQuery(e.target.value)}
                style={{ flex: "1 1 200px", minWidth: 0 }}
              />
              {claimRepos.length > 1 && (
                <select aria-label="Repo" value={claimRepo} onChange={(e) => setClaimRepo(e.target.value)}>
                  <option value="">All repos</option>
                  {claimRepos.map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
              )}
              <select aria-label="Sort by" value={claimSort} onChange={(e) => setClaimSort(e.target.value as ClaimSort)}>
                <option value="newest">Newest</option>
                <option value="oldest">Oldest</option>
                <option value="score">Highest score</option>
                <option value="pr">PR #</option>
              </select>
              {claimsFiltered && (
                <button
                  type="button"
                  className="filter"
                  onClick={() => { setClaimStatus("all"); setClaimRepo(""); setClaimQuery(""); setClaimSort("newest"); }}
                >
                  Reset
                </button>
              )}
            </div>
          </>
        )}
        {visibleClaims.length ? (
          <ul className="ledger">
            {visibleClaims.map((cl) => (
              <li key={cl.id}>
                <Link className="ledger-row two" href={to.claim(cl.id)}>
                  <span className="ledger-main">
                    <span className="ledger-summary">
                      {cl.repo}#{cl.pr}
                    </span>
                    <span className="ledger-meta">
                      by {cl.claimant.name ?? cl.claimant.short}
                      {cl.familiar ? ` via ${cl.familiar}` : ""}
                      {cl.score_display ? ` · score ${cl.score_display}` : ""}
                    </span>
                  </span>
                  {claimPill(cl)}
                </Link>
              </li>
            ))}
          </ul>
        ) : allClaims.length ? (
          <p className="ledger-empty">No claims match those filters.</p>
        ) : (
          <p className="ledger-empty">No claims yet. Be the first.</p>
        )}
      </Section>
      {!!souls.data?.souls.length && (
        <Section title={<Term k="soul">Souls</Term>}>
          <Bars rows={souls.data.souls.map((x) => ({ key: x.account.address, label: <Who who={x.account} me={me?.address} />, value: Number(x.soul.display) || x.soul.points / 1000 }))} />
        </Section>
      )}
      {!brief && (
        <Section title="How it pays">
          <ol className="steps">
            <li>Link GitHub and get a PR merged into a pool repo{d.repos.length ? ` (${d.repos.map((r) => r.repo).join(", ")})` : ""}.</li>
            <li>Claim it with a refundable bond ({String(d.rules.claim_bond_display)}). Validators check GitHub that it&apos;s merged and yours.</li>
            <li>A Séance of up to {String(d.rules.jury_size)} human jurors compares claims in pairs, sealing then revealing their votes.</li>
            <li>Each Séance pays up to {String(d.rules.pool_share_per_seance)} of the pool, square-rooted per boo, vesting over {Number(d.rules.vesting_blocks).toLocaleString("en-US")} blocks.</li>
          </ol>
        </Section>
      )}
    </>
  );
}

function ValidatorsState() {
  const me = useMe();
  const v = useNode<ValidatorsDetail>("/validators", { every: 10_000 });
  const d = v.data;
  if (!d) return <p className="dim">Reading the validator set…</p>;
  const list = (k: keyof ValidatorsDetail) => (Array.isArray(d[k]) ? (d[k] as ValidatorRow[]) : []);
  const leavingSoon = new Set(list("leaving").map((x) => x.validator.address));
  const row = (x: ValidatorRow) => (
    <li key={x.validator.address} className="pad-row-11">
      <div className="row-between">
        <Who who={x.validator} me={me?.address} />
        <StatusPill status={x.tombstoned_at != null || x.jailed ? "failed" : x.status === "active" ? "finalized" : "pending"}>{x.tombstoned_at != null ? "tombstoned" : x.jailed ? "jailed" : leavingSoon.has(x.validator.address) ? "leaving" : x.status}</StatusPill>
      </div>
      <span className="dim small">
        {[
          x.genesis ? "genesis" : null,
          x.stake_display ? `stake ${x.stake_display}` : null,
          x.bond_display && x.bond !== "0" ? `bond ${x.bond_display}` : null,
          x.commission_display ? `commission ${x.commission_display}` : null,
          x.liveness?.recorded ? `missed ${x.liveness.missed} of ${x.liveness.recorded} turns` : null,
          x.p2p_addr ?? null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </li>
  );
  // Protocol v1 picks the set by stake at each boundary: newcomers join, the rest leave; jailed
  // and tombstoned (slashed out for good) pools sit apart. Dev chains' admins may still pin one.
  const v1 = Array.isArray(d.leaving) || Array.isArray(d.tombstoned);
  const groups: [string, ValidatorRow[], string][] = v1
    ? [
        ["Active this epoch", list("active"), ""],
        ["Joining at the next epoch", list("joining"), ""],
        ["Leaving at the next epoch", list("leaving"), ""],
        ["Candidates, by stake", list("candidates").filter((x) => !list("active").some((a) => a.validator.address === x.validator.address)), "No candidates outside the set. Run `blockula validator init` to register one."],
        ["Jailed", list("jailed"), ""],
        ["Tombstoned", list("tombstoned"), ""],
        ["Removed", list("removed"), ""],
      ]
    : [
        ["Active this epoch", list("active"), ""],
        ["Waiting for approval", [...list("pending"), ...list("candidates")], "Nobody is waiting. Run `blockula validator init` to become one."],
        ["Joining at the next epoch", [...list("approved"), ...list("joining")], ""],
        ["Jailed", list("jailed"), ""],
        ["Removed", list("removed"), ""],
      ];
  const epochBlocks = d.epoch_blocks ?? 0;
  const left = d.blocks_until_next_epoch ?? 0;
  return (
    <>
      <div className="figures">
        <Stat v={d.epoch} k={<>current <Term k="epoch" /></>} />
        <Stat v={list("active").length} k="active" />
        <Stat v={left.toLocaleString("en-US")} k="blocks to the next epoch" />
        <Stat v={d.min_bond_display ? <Fang display={d.min_bond_display} /> : "·"} k={<>minimum <Term k="bond" /></>} />
      </div>
      {epochBlocks > 0 && (
        <div className="stack gap-6">
          <Meter used={BigInt(epochBlocks - left)} limit={BigInt(epochBlocks)} label={`Epoch ${d.epoch} is ${Math.round(((epochBlocks - left) / epochBlocks) * 100)}% through`} />
          <span className="dim small">
            Epoch {d.epoch} is {Math.round(((epochBlocks - left) / epochBlocks) * 100)}% through its {epochBlocks.toLocaleString("en-US")} blocks. The set only changes at the boundary.
          </span>
        </div>
      )}
      {groups
        .filter(([, xs, empty]) => xs.length || empty)
        .map(([title, xs, empty]) => (
          <Section key={title} title={`${title} (${xs.length})`}>
            {xs.length ? <ul className="ledger">{xs.map(row)}</ul> : <p className="ledger-empty">{empty}</p>}
          </Section>
        ))}
      {d.admission && (
        <p className="card-note" data-testid="admission">
          The set carries over {plural(d.admission.members.length, "member")}, so a newcomer would be needed for every quorum: it joins only once {d.admission.quorum} of them admit it this epoch and its node shows it&apos;s running (from block #{d.admission.ready_from.toLocaleString("en-US")}).
        </p>
      )}
      {!!d.admins?.length && (
        <p className="dim small">
          Admins of this test chain (they may pin or remove validators): {d.admins.map((a, i) => (
            <span key={a.address}>
              {i ? ", " : ""}
              <Who who={a} me={me?.address} />
            </span>
          ))}
        </p>
      )}
    </>
  );
}

function NamesState() {
  const status = useNode<ChainStatus>("/status", { every: 10_000 });
  const [q, setQ] = useState("");
  const name = q.trim().toLowerCase().replace(/\.boo$/, "");
  const ok = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/.test(name);
  const look = useNode<NameDetail>(ok ? `/name/${encodeURIComponent(name)}` : null);
  return (
    <>
      <div className="figures">
        <Stat v={status.data?.names?.toLocaleString("en-US") ?? "·"} k="names registered" />
        <Stat v={status.data?.accounts?.toLocaleString("en-US") ?? "·"} k="accounts" />
      </div>
      <Section title="Look up a name">
        <label className="field">
          <span>Name</span>
          <div className="suffix-input">
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ghoul" autoCapitalize="none" spellCheck={false} />
            <span className="suffix">.boo</span>
          </div>
        </label>
        <div className="name-status mt-8" aria-live="polite">
          {name && !ok && <span className="warn">3 to 32 of a to z, 0 to 9 and dashes.</span>}
          {ok && look.data && (look.data.available ? (
            <span className="ok">
              {look.data.name} is free for {look.data.price_display}. <Link href={to.name(name)}>Claim it →</Link>
            </span>
          ) : look.data.status === "reserved" ? (
            <span>
              {look.data.name} is reserved at genesis: nobody can register it.
            </span>
          ) : look.data.status === "grace" ? (
            <span className="warn">
              {look.data.name} expired at block #{look.data.expires_at?.toLocaleString("en-US")}: only <Who who={look.data.owner} /> can renew it, until block #{look.data.grace_until?.toLocaleString("en-US")}. <Link href={to.name(name)}>Details →</Link>
            </span>
          ) : (
            <span>
              {look.data.name} belongs to <Who who={look.data.owner} />
              {look.data.offered_to ? <> (offered to <Who who={look.data.offered_to} />)</> : null}. <Link href={to.name(name)}>Details →</Link>
            </span>
          ))}
        </div>
        <p className="card-note">Names are registered for a year at a time and renewed by their owner. Three-letter names are scarcest and cost the most; five letters and up are cheapest. The cost goes to the treasury.</p>
      </Section>
    </>
  );
}

function AccountsState() {
  const status = useNode<ChainStatus>("/status", { every: 10_000 });
  const [q, setQ] = useState("");
  const key = q.trim().toLowerCase();
  const look = useNode<{ key_id: string; accounts: { account: { address: string; name: string | null; short: string }; role: { type: string }; label: string }[] }>(isKeyId(key) ? `/key/${key}` : null);
  return (
    <>
      <div className="figures">
        <Stat v={status.data?.accounts?.toLocaleString("en-US") ?? "·"} k="accounts" />
        <Stat v={<Fang display={status.data?.supply_display} short />} k="total supply" />
        <Stat v={<Fang display={status.data?.burned_display} />} k={<Term k="burned" />} />
      </div>
      <Section title="Which accounts can this key sign for?">
        <label className="field">
          <span>Key id</span>
          <input className="mono" value={q} onChange={(e) => setQ(e.target.value)} placeholder="64 hex characters" autoCapitalize="none" spellCheck={false} />
        </label>
        {look.data && (
          <ul className="ledger mt-12">
            {look.data.accounts.map((a) => (
              <li key={a.account.address} className="row-between pad-row">
                <Who who={a.account} />
                <span className="chip">
                  {a.role.type === "session" ? "agent" : "owner"} · {a.label}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="card-note">Accounts hold many keys: an owner key per passkey device, recovery keys, and spend-limited agent keys. Every transaction names the account it acts for; the signing key must be on it.</p>
      </Section>
    </>
  );
}
