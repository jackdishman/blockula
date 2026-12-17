"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { Bars, Cadence, Ribbon } from "@/components/explorer/charts";
import { Fang, Section, Stat, Term, useMe, useNow, Who, whoText, plural } from "@/components/explorer/kit";
import { Ledger } from "@/components/explorer/Ledger";
import { WatchingList } from "@/components/explorer/Watch";
import { NETWORK } from "@/lib/config";
import { type NodeError, useNode } from "@/lib/explorer/node";
import { usePulse, useRecentTxs } from "@/lib/explorer/pulse";
import { to } from "@/lib/explorer/routes";
import type { AccountDetail, ChainStatus, HuntsView, MempoolView, ValidatorsDetail } from "@/lib/explorer/types";

const WINDOW = 120;

/** How long `blocks` blocks take, roughly: "2 days", "5 hours". */
function heldFor(blocks: number, blockMs: number): string {
  const hours = (blocks * blockMs) / 3_600_000;
  return hours >= 48 ? plural(Math.round(hours / 24), "day") : hours >= 1.5 ? plural(Math.round(hours), "hour") : plural(Math.max(1, Math.round(hours * 60)), "minute");
}

export default function ExplorePage() {
  const now = useNow(1000);
  const me = useMe();
  const status = useNode<ChainStatus>("/status", { every: 2000 });
  const health = useNode<{ ok: boolean; reason?: string }>("/health", { every: 5000 });
  const validators = useNode<ValidatorsDetail>("/validators", { every: 15_000 });
  const mempool = useNode<MempoolView>("/mempool?limit=25", { every: 2000 });
  const hunts = useNode<HuntsView>("/hunts?status=open", { every: 30_000 });
  const { blocks, born, error } = usePulse(WINDOW);
  const recent = useRecentTxs(blocks);
  // A quiet window: look back once on our own, so the list isn't empty on a sleepy chain.
  const lookedBack = useRef(false);
  const quiet = blocks.length > 0 && !blocks.some((b) => b.tx_count > 0);
  useEffect(() => {
    if (!quiet || lookedBack.current) return;
    lookedBack.current = true;
    recent.further(1000);
  }, [quiet, recent]);
  const s = status.data;
  // /api/health answers 503 with a reason when the head is stale or the node is syncing.
  const healthErr = health.error as NodeError | null;
  const healthy = healthErr ? false : health.data?.ok;
  const unhealthyBecause = String(healthErr?.body?.reason ?? health.data?.reason ?? healthErr?.message ?? "unknown");
  const head = blocks[blocks.length - 1];
  const blockMs = s?.block_time_ms ?? 1000;
  // Accounts active this week, as people (not validators, programs, system accounts or bots). A
  // pruning node holds less than a week: then it's over the days it holds.
  const week = s?.pulse?.windows?.find((w) => w.window === "7d");
  const pulse = s && week && Number.isFinite(week.active) ? { active: week.active, when: week.complete ? "this week" : `in the last ${heldFor(Math.max(1, s.height - week.from + 1), blockMs)}` } : null;

  // Your transactions light up their blocks in the pulse (read from the chain, so it works locked too).
  const mineAcct = useNode<AccountDetail>(me ? `/account/${me.address}` : null, { every: 5000 });
  const mine = new Set((mineAcct.data?.recent_txs ?? []).map((t) => t.height).filter((h): h is number => h != null));
  const avg = blocks.length > 1 ? (blocks[blocks.length - 1].timestamp_ms - blocks[0].timestamp_ms) / (blocks.length - 1) / 1000 : null;
  const age = head ? Math.max(0, now - head.timestamp_ms) : null;

  // Who proposed the blocks in the window: round-robin health.
  const proposers = new Map<string, { who: (typeof blocks)[number]["proposer"]; n: number }>();
  for (const b of blocks) {
    const p = proposers.get(b.proposer.address) ?? { who: b.proposer, n: 0 };
    p.n++;
    proposers.set(b.proposer.address, p);
  }

  if (!s && (status.error || error)) {
    return (
      <main className="wide stack-lg">
        <section className="card">
          <span className="eyebrow">The node is silent</span>
          <h1>Can&apos;t reach the node</h1>
          <p className="dim">
            {(status.error ?? error)?.message}.{" "}
            {/* `blockula dev` only helps a local node; anywhere else the node or the network is down. */}
            {NETWORK.key === "served" ? "The node that serves this wallet isn&apos;t answering. Check it&apos;s still running, then reload." : NETWORK.key === "local" ? <>Start a local node with <code>blockula dev</code>, or pick another network at the top.</> : "Try again in a minute, or pick another node at the top."}
          </p>
        </section>
      </main>
    );
  }

  return (
    <main className="wide stack-lg">
      <div className="page-head">
        <span className="eyebrow">The pulse</span>
        <h1>{s ? (s.name ?? s.chain_id) : "…"}, live</h1>
        <span className="sub">
          A new block about every {(blockMs / 1000).toLocaleString("en-US")}s, final the moment it&apos;s sealed. Click any block, name or transaction to dig in, or press <span className="kbd">⌘K</span> to search.
        </span>
      </div>

      <section>
        <div className="figures">
          <Stat
            v={
              <>
                <span className="live-dot" aria-hidden />#{(head?.height ?? s?.height ?? 0).toLocaleString("en-US")}
              </>
            }
            k={
              <>
                <Term k="height">latest block</Term>
                {s?.syncing ? ` · syncing ${Math.floor((s.sync_progress ?? 0) * 100)}%` : ""}
              </>
            }
          />
          <Stat v={age == null ? "·" : `${(age / 1000).toFixed(1)}s`} k="since the last block" />
          <Stat v={avg == null ? "·" : `${avg.toFixed(2)}s`} k={`average over ${blocks.length} blocks`} />
          <Stat v={s?.active_validators ?? "·"} k={<><Link href={to.program("validators")}>validators</Link> in <Term k="epoch" /> {s?.epoch ?? "…"}</>} />
        </div>
        <div className="figures">
          <Stat v={<Fang display={s?.supply_display} short />} k="total supply" />
          <Stat v={<Fang display={s?.burned_display} />} k={<Term k="burned" />} />
          <Stat v={s?.accounts?.toLocaleString("en-US") ?? "·"} k={<Link href={to.boos()} data-testid="pulse-people">accounts</Link>} />
          <Stat v={s?.names?.toLocaleString("en-US") ?? "·"} k={<Link href={to.boos()}>.boo names</Link>} />
          <Stat v={mempool.data?.count ?? s?.mempool ?? 0} k={<Term k="mempool">waiting</Term>} />
        </div>
        <div className="row-between small dim pad-row">
          <span className={`m0 ${healthy ? "ok" : healthy === false ? "error" : "dim"}`}>
            ● {healthy ? "The network is healthy" : healthy === false ? `Unhealthy: ${unhealthyBecause}` : "Checking health…"}
          </span>
          {pulse && <span data-testid="pulse-active" title={`Accounts with a transaction ${pulse.when}, not counting validators, programs, system accounts or house bots`}>{plural(pulse.active, "boo")} active {pulse.when}</span>}
          {validators.data?.blocks_until_next_epoch != null && <span>{plural(validators.data.blocks_until_next_epoch, "block")} until epoch {validators.data.epoch + 1}</span>}
          <Link href={to.ghost()} data-testid="to-ghost">👻 Private pool</Link>
        </div>
      </section>

      <Section
        title="The latest blocks"
        aside={
          <span className="legend">
            <span><span className="sw ink" />has transactions</span>
            <span><span className="sw empty" />empty</span>
            {me && <span><span className="sw mine" />yours</span>}
          </span>
        }
      >
        {blocks.length ? (
          <>
            <Ribbon
              blocks={blocks}
              mine={mine}
              born={born}
              now={now}
              caption={(shown) => {
                const n = shown.reduce((sum, b) => sum + b.tx_count, 0);
                return n ? `${plural(n, "transaction")} in ${plural(shown.length, "block")}` : `a quiet stretch: ${plural(shown.length, "empty block")}`;
              }}
            />
          </>
        ) : (
          <p className="dim">Waiting for blocks…</p>
        )}
      </Section>

      <div className="cols">
        <div className="stack-lg">
          {!!mempool.data?.txs.length && (
            <Section title={<Term k="mempool">Waiting for a block</Term>} aside={<span className="dim small">{mempool.data.count} pending</span>}>
              <Ledger txs={mempool.data.txs} side={me?.address} me={me} />
            </Section>
          )}
          <Section title="Latest transactions">
            <Ledger txs={recent.txs} side={me?.address} me={me} head={head?.height} blockMs={blockMs} empty={`No transactions in the last ${plural(blocks.length + recent.searchedBack, "block")}.`} />
            {recent.txs.length < 12 && !recent.exhausted && blocks.length > 0 && (
              <button className="link small mt-8" disabled={recent.scanning} onClick={() => recent.further()}>
                {recent.scanning ? "Searching further back…" : recent.searchedBack ? "Search further back" : "Search earlier blocks"}
              </button>
            )}
          </Section>
        </div>
        <div className="stack-lg">
          <WatchingList />
          <Section title="Block cadence" aside={<span className="dim small">seconds between blocks</span>}>
            <Cadence blocks={blocks} targetMs={blockMs} />
            <p className="card-note">The target is {(blockMs / 1000).toLocaleString("en-US")}s. Spikes mean a round needed a new leader or a validator was slow to vote.</p>
          </Section>
          <Section title={<Term k="proposer">Who proposed</Term>} aside={<span className="dim small">last {blocks.length}</span>}>
            <Bars rows={[...proposers.values()].sort((a, b) => b.n - a.n).map((p) => ({ key: p.who.address, label: <Who who={p.who} me={me?.address} />, value: p.n, note: whoText(p.who) }))} />
            <p className="card-note">Validators take turns. An even split means every one of them is online and leading its rounds.</p>
          </Section>
          {!!hunts.data?.hunts.length && (
            <Section title={<Term k="hunt">Open hunts</Term>} aside={<Link className="small" href={to.program("hunts")}>All →</Link>}>
              <ul className="ledger">
                {hunts.data.hunts.slice(0, 4).map((h) => (
                  <li key={h.id}>
                    <Link href={to.hunt(h.id)} className="ledger-row two">
                      <span className="ledger-main">
                        <span className="ledger-summary">{h.title}</span>
                        <span className="ledger-meta">{h.repo}#{h.issue} · {plural(h.funders.length, "funder")}</span>
                      </span>
                      <span className="amt">
                        <Fang display={h.amount_display} />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </div>
      </div>
    </main>
  );
}
