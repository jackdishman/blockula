"use client";

import "@/app/explorer.css";
import "@/app/donations.css";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Checking, NotSetUp } from "@/components/donations/NotSetUp";
import { Ext, Stat } from "@/components/explorer/kit";
import { useXChain } from "@/components/explorer/XLink";
import { Copy } from "@/components/ui";
import { POOL, TIERS, TREASURY, USDC, X_STARTER_FANG, amountText, basescanAddress, checksumAddress, ledgerHolds, ledgerRow, pauseText, readLedger, type LedgerEntry } from "@/lib/donations";
import { donations, useDonationStatus, useDonationsApi } from "@/lib/donations-api";
import { to } from "@/lib/explorer/routes";
import { chainUnit } from "@/lib/format";

/** How many of the newest ledger entries the page shows. */
const SHOWN = 25;

/**
 * Donations, for donors and auditors: what came in, what went out, the rules, the addresses and
 * the newest entries of the service's public ledger. Everything the service answers is read
 * field by field (lib/donations.ts) and shown as text; links are built here from checked ids.
 */
export default function DonationsPage() {
  const chain = useXChain();
  const { api, loading } = useDonationsApi();
  const { status, error } = useDonationStatus();
  const [ledger, setLedger] = useState<{ entries: LedgerEntry[] | null } | null>(null);

  const seq = status?.ledgerSeq;
  useEffect(() => {
    if (seq === undefined) return;
    let stop = false;
    donations(`/ledger.json?after=${Math.max(0, seq - SHOWN)}`).then(
      (raw) => !stop && setLedger({ entries: readLedger(raw, SHOWN) }),
      () => !stop && setLedger({ entries: null }),
    );
    return () => void (stop = true);
  }, [seq]);

  if (loading) return <Checking title="Donations" />;
  if (!api) return <NotSetUp title="Donations" />;

  // Explorer links only when the service is for the chain this wallet shows.
  const sameChain = !!chain && !!status && status.chainId === chain.chainId && status.genesisHash === chain.genesisHash;
  const treasury = checksumAddress(status?.treasury ?? TREASURY);
  const usdc = checksumAddress(status?.usdc ?? USDC);
  const pool = status?.pool ?? POOL;
  const tiers = status?.tiers ?? TIERS;
  const starter = status?.xStarterFang ?? X_STARTER_FANG;
  const rows = ledger?.entries ? [...ledger.entries].reverse() : null;

  return (
    <main className="narrow stack-lg">
      <Link href="/" className="back">← Home</Link>
      <h1>Donations</h1>
      <p className="m0">Donate USDC on Base to help pay for hosting. Linked accounts get {chainUnit()} as a thank-you. {chainUnit()} has no value.</p>
      <div className="row-gap">
        <Link className="btn primary" href={to.donate()} data-testid="donations-donate">Donate</Link>
      </div>

      {error && !status && <p className="warn m0" data-testid="donations-unreachable">{error}</p>}

      {status && (
        <div className="figures" data-testid="donations-totals">
          <Stat v={<>{status.totals.usdc}<small>USDC</small></>} k="donated" />
          <Stat v={<>{status.totals.fang}<small>{chainUnit()}</small></>} k="sent as thanks" />
          <Stat v={status.totals.donations?.toLocaleString("en-US") ?? "?"} k="donations" />
          <Stat v={status.totals.links?.toLocaleString("en-US") ?? "?"} k="linked wallets" />
        </div>
      )}
      {status && pauseText(status.paused) && <p className="dim small m0" data-testid="donations-paused">{pauseText(status.paused)}</p>}

      <section className="card stack" data-testid="donations-tiers">
        <span className="eyebrow">Thank-you tiers</span>
        <table className="don-table">
          <thead>
            <tr>
              <th>Donated in all</th>
              <th className="num">{chainUnit()} sent in all</th>
            </tr>
          </thead>
          <tbody>
            {tiers.map((t, i) => (
              <tr key={t.id}>
                <td>
                  {amountText(t.minUsdc)} USDC{i === tiers.length - 1 ? " or more" : ""}
                </td>
                <td className="num">{amountText(t.fang)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <span className="dim small">
          Donations add up per account, across its linked wallets. Reaching a higher tier sends the difference.
          {starter !== "0" ? ` An account with a verified X link can also ask once for ${amountText(starter)} ${chainUnit()}.` : ""}
        </span>
      </section>

      <section className="card stack" data-testid="donations-addresses">
        <span className="eyebrow">Addresses</span>
        <dl className="kv">
          <dt>Treasury</dt>
          <dd>
            <span className="mono break" data-testid="donations-treasury">{treasury}</span>
            <span className="row-gap small">
              <Copy text={treasury} />
              <Ext href={basescanAddress(treasury)}>Basescan ↗</Ext>
              <span className="dim">on Base</span>
            </span>
          </dd>
          <dt>USDC</dt>
          <dd>
            <span className="mono break">{usdc}</span>
            <span className="row-gap small">
              <Ext href={basescanAddress(usdc)}>Basescan ↗</Ext>
              <span className="dim">the only token that counts</span>
            </span>
          </dd>
          <dt>Pool</dt>
          <dd>
            <span className="mono break" data-testid="donations-pool">{pool}</span>
            <span className="row-gap small">
              {sameChain && <Link href={to.account(pool)}>Explorer →</Link>}
              <span className="dim">sends the {chainUnit()}</span>
            </span>
          </dd>
        </dl>
      </section>

      <section className="card stack" data-testid="donations-ledger">
        <span className="eyebrow">Latest ledger entries</span>
        {!status ? (
          <span className="dim small">{error ? "The ledger can't be read right now." : "Reading the ledger…"}</span>
        ) : !ledger ? (
          <span className="dim small">Reading the ledger…</span>
        ) : !rows ? (
          <span className="warn small" data-testid="donations-ledger-bad">The service&apos;s answer wasn&apos;t a ledger.</span>
        ) : rows.length === 0 ? (
          <span className="dim small" data-testid="donations-ledger-empty">Nothing yet.</span>
        ) : (
          <>
            <table className="don-table small">
              <tbody>
                {rows.map((e) => {
                  const r = ledgerRow(e, chainUnit());
                  return (
                    <tr key={e.seq} data-testid="donations-entry">
                      <td className="dim nowrap" title={r.time}>#{r.seq}</td>
                      <td>
                        <b>{r.what}</b> · {r.text}
                      </td>
                      <td className="num">
                        {r.baseTx ? <Ext href={r.baseTx}>Basescan ↗</Ext> : r.tx && sameChain ? <Link href={to.tx(r.tx)}>tx →</Link> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {ledgerHolds(ledger.entries ?? []) ? (
              <span className="dim small" data-testid="donations-ledger-ok">These {rows.length} entries chain: each holds the hash of the one before, recomputed here.</span>
            ) : (
              <span className="warn small" data-testid="donations-ledger-broken">These entries don&apos;t chain: a hash doesn&apos;t match. Don&apos;t rely on this copy.</span>
            )}
          </>
        )}
        <div className="row-gap small">
          <Ext href={`${api}/ledger.csv`}>ledger.csv ↗</Ext>
          <Ext href={`${api}/ledger.json`}>ledger.json ↗</Ext>
        </div>
      </section>

      <details className="how" data-testid="donations-details">
        <summary>How to check it</summary>
        <p className="small">The ledger is append-only. Each entry holds the SHA-256 of the one before, so a published copy can&apos;t be rewritten without every later hash changing.</p>
        <p className="small">Every Donation entry names a Base transaction: compare with the treasury&apos;s USDC transfers on Basescan. Every Thank-you entry names a transaction from the pool: compare with the pool&apos;s account in the explorer.</p>
        <p className="small">Text in the ledger is written by the service from what strangers sent. This page shows it as text and follows none of it.</p>
      </details>
    </main>
  );
}
