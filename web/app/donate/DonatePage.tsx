"use client";

import "@/app/explorer.css";
import "@/app/donations.css";
import type { Tx } from "@blockula/sdk";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Checking, NotSetUp } from "@/components/donations/NotSetUp";
import { Ext } from "@/components/explorer/kit";
import { useXChain } from "@/components/explorer/XLink";
import { RequireWallet } from "@/components/Gate";
import { Copy, ErrorNote, Spinner, Tip } from "@/components/ui";
import { connect, discoverWallets, signMessage, type BaseWallet } from "@/lib/base-wallet";
import { BASE_PATH } from "@/lib/config";
import { BASE_CHAIN_ID, TREASURY, X_STARTER_FANG, amountText, basescanAddress, checksumAddress, linkMemo, linkMessage, pauseText, readAccount, readNonce, unlinkMemo, type DonorAccount } from "@/lib/donations";
import { DonationsError, donations, useDonationStatus, useDonationsApi } from "@/lib/donations-api";
import { friendly } from "@/lib/errors";
import { formatDrops } from "@/lib/explorer/ledger";
import { nodeGet, submitTx } from "@/lib/explorer/node";
import { to } from "@/lib/explorer/routes";
import type { TxDetail } from "@/lib/explorer/types";
import { chainUnit } from "@/lib/format";
import { PasskeyCheckError } from "@/lib/keys";
import { previewer, unsignedOf, useSpendCheck } from "@/lib/spend";
import { useUnlocked } from "@/lib/wallet";

export default function DonatePage() {
  const { api, loading } = useDonationsApi();
  if (loading) return <Checking title="Donate" />;
  if (!api) return <NotSetUp title="Donate" />;
  return (
    <RequireWallet>
      <Donate />
    </RequireWallet>
  );
}

/** A link attempt under way: what the Base wallet signed, and the account's record once it's sent. Holds no secret. */
interface Attempt {
  address: string;
  message: string;
  signature: string;
  /** When the message (and its nonce) stop being good, ms. */
  expiresAt: number;
  /** The account's record, once submitted. */
  tx?: string;
}

const attemptKey = (account: string) => `blockula.donate.${account}`;

function loadAttempt(account: string): Attempt | null {
  try {
    const a = JSON.parse(sessionStorage.getItem(attemptKey(account)) ?? "null") as Attempt | null;
    return a && typeof a.message === "string" && typeof a.signature === "string" && typeof a.address === "string" && a.expiresAt > Date.now() ? a : null;
  } catch {
    return null;
  }
}

function saveAttempt(account: string, a: Attempt | null) {
  try {
    if (a) sessionStorage.setItem(attemptKey(account), JSON.stringify(a));
    else sessionStorage.removeItem(attemptKey(account));
  } catch {
    /* storage unavailable: the attempt lives in this page only */
  }
}

/** Waits for a transaction this page just sent to be final. Throws if it failed or never showed. */
async function finalized(id: string): Promise<void> {
  for (let i = 0; i < 90; i++) {
    const t = await nodeGet<TxDetail>(`/tx/${id}`).catch(() => null);
    if (t?.status === "finalized") return;
    if (t?.status === "failed") throw new Error(t.dropped ? "The record was dropped before it ran. Nothing was charged. Try again." : "The record failed in its block. Try again.");
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("The record isn't final yet. Wait a moment, then finish from here.");
}

/**
 * Link a Base wallet to this account (docs/DONATIONS.md). Each side signs a statement naming the
 * other: the Base wallet signs a message that names this account, and this account records the
 * wallet with an owner key (a transfer of 0 to itself, as an X link is). The donation service
 * takes the link only when both hold, and counts that wallet's USDC donations for this account.
 */
function Donate() {
  const { wallet, account } = useUnlocked();
  const chain = useXChain();
  const { status, error: statusError } = useDonationStatus();
  const [mine, setMine] = useState<DonorAccount | null>(null);
  const [found, setFound] = useState<BaseWallet[]>([]);
  const [base, setBase] = useState<{ wallet: BaseWallet; address: string } | null>(null);
  const [attempt, setAttemptState] = useState<Attempt | null>(null);
  const [linked, setLinked] = useState<string | null>(null);
  const [unlinking, setUnlinking] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const me = wallet.account;
  const agentKey = account?.keys.find((k) => k.key_id === wallet.keyId)?.role.type === "session";
  const otherChain = !!chain && !!status?.chainId && (status.chainId !== chain.chainId || status.genesisHash !== chain.genesisHash);
  const treasury = status?.treasury ? checksumAddress(status.treasury) : TREASURY;

  const setAttempt = useCallback(
    (a: Attempt | null) => {
      saveAttempt(me, a);
      setAttemptState(a);
    },
    [me],
  );
  const reload = useCallback(() => {
    donations(`/account/${me}`).then(
      (raw) => setMine(readAccount(raw, me)),
      () => undefined,
    );
  }, [me]);

  useEffect(() => discoverWallets(setFound), []);
  useEffect(() => {
    setAttemptState(loadAttempt(me));
    reload();
  }, [me, reload]);

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof DonationsError ? e.message : friendly(e));
    } finally {
      setBusy(null);
    }
  };

  const doConnect = (w: BaseWallet) =>
    run("connect", async () => {
      setLinked(null);
      setBase({ wallet: w, address: checksumAddress(await connect(w)) });
    });

  // Step 2: a nonce from the service, the message built here, and the Base wallet's signature over it.
  const doSign = () =>
    run("sign", async () => {
      if (!base || !chain) return;
      const domain = window.location.host;
      const nonce = readNonce(await donations("/link/nonce", { account: me }), { account: me, chain, domain }, Date.now());
      const message = linkMessage({ domain, uri: `${window.location.origin}${BASE_PATH}/donate`, address: base.address, account: me, chain, nonce: nonce.nonce, issuedAt: new Date(), expirationTime: nonce.expiresAt });
      const signature = await signMessage(base.wallet, base.address, message);
      setAttempt({ address: base.address, message, signature, expiresAt: nonce.expiresAt.getTime() });
    });

  // Step 4: once the account's record is final, hand both halves to the service.
  const finish = (a: Attempt & { tx: string }) =>
    run("finish", async () => {
      await finalized(a.tx);
      try {
        await donations("/link", { message: a.message, signature: a.signature, tx: a.tx });
      } catch (e) {
        if (!(e instanceof DonationsError) || e.code !== "already_linked") throw e;
      }
      setAttempt(null);
      setBase(null);
      setLinked(a.address);
      reload();
    });

  const recorded = (tx: string) => {
    if (!attempt) return;
    const a = { ...attempt, tx };
    setAttempt(a);
    void finish(a);
  };

  const unlinked = (address: string, tx: string) =>
    run("unlink", async () => {
      await finalized(tx);
      await donations("/unlink", { tx });
      setUnlinking(null);
      if (linked === address) setLinked(null);
      reload();
    });

  const startOver = () => {
    setAttempt(null);
    setError(null);
  };

  const already = !!base && !!mine?.wallets.some((w) => w.baseAddress === base.address.toLowerCase());
  const step = attempt?.tx ? 4 : attempt ? 3 : base ? 2 : 1;
  const stepClass = (n: number) => (n < step ? "done" : n === step ? "now" : undefined);

  return (
    <main className="narrow stack-lg">
      <Link href="/" className="back">← Home</Link>
      <h1>Donate</h1>
      <p className="m0">Donate USDC on Base to help pay for hosting. Linked accounts get {chainUnit()} as a thank-you. {chainUnit()} has no value.</p>

      {statusError && !status && <p className="warn m0" data-testid="donate-unreachable">{statusError}</p>}
      {otherChain && <p className="warn m0" data-testid="donate-other-chain">The donation service is for another chain than this wallet&apos;s, so nothing can be linked from here.</p>}

      {linked && (
        <section className="card stack" data-testid="donate-linked">
          <span className="eyebrow">Linked</span>
          <span>
            Now send USDC on Base from <span className="mono">{short(linked)}</span> to the treasury:
          </span>
          <Address value={treasury} testid="donate-treasury" />
          <span className="dim small">It counts after about a minute. Only USDC, only on Base, only from a wallet you linked. A donation is a gift: nothing is owed for it.</span>
        </section>
      )}

      {!otherChain && (
        <section className="card stack" data-testid="donate-link">
          <span className="eyebrow">Link a Base wallet</span>
          <ol className="don-steps small">
            <li className={stepClass(1)}>Connect your Base wallet.</li>
            <li className={stepClass(2)}>Sign a message with it. It costs nothing.</li>
            <li className={stepClass(3)}>Confirm with your passkey. It costs only the fee.</li>
          </ol>

          {agentKey ? (
            <span className="warn small">This device signs with an agent key, and only an owner key can link a wallet. Use an owner device.</span>
          ) : attempt?.tx ? (
            <div className="row-gap">
              {busy === "finish" ? (
                <Spinner>Linking…</Spinner>
              ) : (
                <>
                  <button className="btn primary" onClick={() => finish(attempt as Attempt & { tx: string })} data-testid="donate-finish">
                    Finish linking
                  </button>
                  <button className="btn ghost" onClick={startOver}>Start over</button>
                </>
              )}
            </div>
          ) : attempt ? (
            <Record memo={linkMemo(attempt.address, attempt.message)} cta="Confirm with your passkey" onSent={recorded} onCancel={startOver} />
          ) : base ? (
            <>
              <span>
                Connected: <span className="mono break" data-testid="donate-address">{base.address}</span>
              </span>
              {already ? (
                <span className="dim small" data-testid="donate-already">This wallet is already linked to your account.</span>
              ) : (
                <div className="row-gap">
                  <button className="btn primary" disabled={!!busy || !chain || !status} onClick={doSign} data-testid="donate-sign">
                    {busy === "sign" ? <Spinner>Waiting for your Base wallet…</Spinner> : "Sign with your Base wallet"}
                  </button>
                  <button className="btn ghost" disabled={!!busy} onClick={() => setBase(null)}>Use another wallet</button>
                </div>
              )}
            </>
          ) : found.length ? (
            <div className="row-gap">
              {found.map((w, i) => (
                <button key={w.id} className={`btn ${i === 0 ? "primary" : ""}`} disabled={!!busy} onClick={() => doConnect(w)} data-testid="donate-connect">
                  {busy === "connect" ? <Spinner>Waiting for your Base wallet…</Spinner> : found.length > 1 ? `Connect ${w.name}` : "Connect your Base wallet"}
                </button>
              ))}
            </div>
          ) : (
            <span className="dim small" data-testid="donate-no-wallet">No Base wallet found in this browser. Open this page where your wallet is: a browser with its extension, or the wallet app&apos;s own browser.</span>
          )}
          <ErrorNote error={error} />
        </section>
      )}

      {mine && (mine.wallets.length > 0 || mine.sends.length > 0) && (
        <section className="card stack" data-testid="donate-mine">
          <span className="eyebrow">Your account</span>
          <span>
            Donated so far: <b>{mine.usdc} USDC</b>
            {mine.tier ? ` · tier ${mine.tier}` : ""}
          </span>
          {mine.wallets.length > 0 && (
            <ul className="don-list" data-testid="donate-wallets">
              {mine.wallets.map((w) => (
                <li key={w.baseAddress}>
                  <span className="row-gap">
                    <Ext href={basescanAddress(w.baseAddress)} className="mono">{short(w.baseAddress)}</Ext>
                    {w.tx && <Link className="small" href={to.tx(w.tx)}>its record →</Link>}
                  </span>
                  {!agentKey && unlinking !== w.baseAddress && (
                    <button className="btn small ghost" disabled={!!busy} onClick={() => setUnlinking(w.baseAddress)} data-testid="donate-unlink">
                      Unlink
                    </button>
                  )}
                  {unlinking === w.baseAddress && (
                    <Record memo={unlinkMemo(w.baseAddress)} cta="Unlink with your passkey" onSent={(tx) => unlinked(w.baseAddress, tx)} onCancel={() => setUnlinking(null)} />
                  )}
                </li>
              ))}
            </ul>
          )}
          {mine.sends.length > 0 && (
            <ul className="don-list small" data-testid="donate-sends">
              {mine.sends.map((p, i) => (
                <li key={i}>
                  <span>
                    {p.fang} {chainUnit()} · {p.kind === "x-starter" ? "X starter" : `tier ${p.tier ?? "?"}`}
                  </span>
                  {p.sent && p.tx ? <Link href={to.tx(p.tx)}>sent →</Link> : <span className="dim">on its way</span>}
                </li>
              ))}
            </ul>
          )}
          {pauseText(status?.paused ?? null) && <span className="dim small">{pauseText(status?.paused ?? null)}</span>}
        </section>
      )}

      {!otherChain && status?.xStarterFang !== "0" && <Starter account={me} fang={status?.xStarterFang ?? X_STARTER_FANG} onDone={reload} />}

      <div className="row-gap">
        <Link className="btn small ghost" href={to.donations()} data-testid="to-donations">Tiers, totals and the ledger</Link>
      </div>

      <details className="how" data-testid="donate-details">
        <summary>Technical details</summary>
        <p className="small">
          A link is two signed statements that name each other. Your Base wallet signs a Sign-In with Ethereum (EIP-4361) message for chain {BASE_CHAIN_ID} that names this account, this chain and a single-use nonce. Your account then sends itself 0 with the memo{" "}
          <span className="mono break">base-link:v1:&lt;0x address&gt;:&lt;first 16 bytes of keccak256(message), hex&gt;</span>, signed by an owner key.
        </p>
        <p className="small">
          The donation service checks both: the Base signature by key recovery, or on Base through ERC-1271 for a smart wallet (ERC-6492 before it is deployed), and the record as a finalized transfer from this account to itself by one of its owner keys. <span className="mono">base-unlink:v1:&lt;0x address&gt;</span> ends a link.
        </p>
        {attempt && (
          <>
            <p className="small">The message your Base wallet signed:</p>
            <pre className="snippet" data-testid="donate-message">{attempt.message}</pre>
            <p className="small">
              The memo: <span className="mono break" data-testid="donate-memo">{linkMemo(attempt.address, attempt.message)}</span>
            </p>
          </>
        )}
      </details>

      <Tip>A link is public. The chain and the donation ledger both show which Base wallet goes with which account. Unlink here and later donations from that wallet stop counting.</Tip>
    </main>
  );
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** An address in full, with a copy button and its Basescan page. */
function Address({ value, testid }: { value: string; testid?: string }) {
  return (
    <span className="row-gap">
      <span className="mono break" data-testid={testid}>{value}</span>
      <Copy text={value} />
      <Ext href={basescanAddress(value)} className="small">Basescan ↗</Ext>
    </span>
  );
}

/**
 * The account's own record: a transfer of 0 to itself with `memo`, signed by this device's owner
 * key right after a fresh passkey check (the wallet's usual path for anything it signs). Shows
 * the memo and the most it costs first; `onSent` gets the transaction's id once the node took it.
 */
function Record({ memo, cta, onSent, onCancel }: { memo: string; cta: string; onSent: (tx: string) => void; onCancel: () => void }) {
  const { wallet, refresh } = useUnlocked();
  const check = useSpendCheck();
  const [preview, setPreview] = useState<Tx | null>(null);
  const [busy, setBusy] = useState<"check" | "send" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(0);

  useEffect(() => {
    let stop = false;
    setPreview(null);
    // Built unsigned: it's signed on the button, right after the passkey check.
    previewer(wallet)
      .build({ type: "transfer", to: wallet.account, amount: "0" }, memo)
      .then(
        (tx) => !stop && setPreview(tx),
        (e) => !stop && setError(friendly(e)),
      );
    return () => void (stop = true);
  }, [wallet, memo, again]);

  const send = async () => {
    if (!preview) return;
    setError(null);
    try {
      setBusy("check");
      const signer = await check();
      setBusy("send");
      const id = await submitTx(signer.sign(unsignedOf(preview)));
      void refresh();
      onSent(id);
    } catch (e) {
      setError(friendly(e));
      // Nothing was signed: the same preview stands. Anything else: build a fresh one.
      if (!(e instanceof PasskeyCheckError)) setAgain((n) => n + 1);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="stack grow" data-testid="donate-record">
      <dl className="kv">
        <dt>Signs</dt>
        <dd>A transfer of 0 to yourself. Nothing moves.</dd>
        <dt>Memo</dt>
        <dd>
          <span className="mono break" data-testid="donate-record-memo">{memo}</span> <span className="dim small">(public)</span>
        </dd>
        <dt>Max fee</dt>
        <dd>{preview ? formatDrops(BigInt(preview.fee)) : "…"}</dd>
      </dl>
      <div className="row-gap">
        <button className="btn primary" disabled={!preview || !!busy} onClick={send} data-testid="donate-record-send">
          {busy === "check" ? <Spinner>Waiting for your passkey…</Spinner> : busy === "send" ? <Spinner>Sending…</Spinner> : cta}
        </button>
        <button className="btn ghost" disabled={!!busy} onClick={onCancel}>Cancel</button>
      </div>
      <ErrorNote error={error} />
    </div>
  );
}

/** The one-time starter for an account with a verified X link: asked for here, sent by the service. */
function Starter({ account, fang, onDone }: { account: string; fang: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ask = async () => {
    setBusy(true);
    setError(null);
    try {
      const a = (await donations("/x-starter", { account })) as { status?: unknown } | null;
      setSaid(a?.status === "account_has_one" ? "This account already had its starter." : "On its way. It arrives within a few minutes.");
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card stack" data-testid="donate-starter">
      <span className="eyebrow">X starter</span>
      <span>
        Linked your X account? Get {amountText(fang)} {chainUnit()}, once. No donation needed.
      </span>
      {said ? (
        <span className="dim small" data-testid="donate-starter-said">{said}</span>
      ) : (
        <div className="row-gap">
          <button className="btn small" disabled={busy} onClick={ask} data-testid="donate-starter-ask">
            {busy ? <Spinner>Checking your X link…</Spinner> : "Ask for the starter"}
          </button>
          <Link className="small" href={to.x()}>Link X first →</Link>
        </div>
      )}
      <ErrorNote error={error} />
    </section>
  );
}
