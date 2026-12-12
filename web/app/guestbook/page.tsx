"use client";

import Link from "next/link";
import { useState } from "react";
import { ageOf, Amount, Fang, NotFound, plural, Section, useMe, whoText } from "@/components/explorer/kit";
import { ProgramCalls } from "@/components/explorer/ProgramCalls";
import { chainUnit } from "@/lib/format";
import { bookIsPruned, GUESTBOOK_AMOUNT, GUESTBOOK_NAME, guestbookProgram, SIGN_METHOD, SIGN_STORAGE_LIMIT, signaturesOf, type BookEntry, type GuestbookProgram, type Signature } from "@/lib/explorer/guestbook";
import { shortAddress } from "@/lib/explorer/inert";
import { nodeGet, useNode } from "@/lib/explorer/node";
import { to } from "@/lib/explorer/routes";
import type { ChainStatus, Label, NameDetail, TxDetail } from "@/lib/explorer/types";
import { plainLabel, useBook, useLabels } from "@/lib/explorer/useGuestbook";
import "../boos/people.css";

const NAME = `${GUESTBOOK_NAME}.boo`;
const PAGE = 100;

/** `/api/account/{id}/txs`: an account's finalized transactions, newest first, a page at a time. */
interface HistoryPage {
  txs: TxDetail[];
  next: string | null;
  history_from?: number;
}

/**
 * The guestbook. On a chain with the guestbook program (lib/explorer/guestbook.ts pins it by chain
 * id and genesis hash) the book is the program's state: its entries are read from the program's
 * storage (`/api/program/{address}/storage`, which a validator serves too; its views it may not),
 * newest first, and signing is a call of its `sign` method, made here with the program page's own
 * call form. Plain payments to guestbook.boo are listed below it, from the history of the account
 * the name points to (`/api/name`, `/api/account/{owner}/txs`), for as long as the node keeps
 * them; on a chain without the program they are the whole book. Memos are chain text written by
 * whoever signed: React renders them as text, inertText strips what hides or reorders text and
 * cuts them short, and nothing on the page links or acts on what they say.
 */
export default function GuestbookPage() {
  const me = useMe();
  const status = useNode<ChainStatus>("/status", { every: 5000 });
  const name = useNode<NameDetail>(`/name/${GUESTBOOK_NAME}`, { every: 30_000 });
  const owner = name.data?.status === "active" ? (name.data.owner?.address ?? null) : null;
  const program = guestbookProgram(status.data?.chain_id, status.data?.genesis_hash);
  const book = useBook(program?.address ?? null);
  const labels = useLabels((book.entries ?? []).map((e) => e.signer));
  const first = useNode<HistoryPage>(owner ? `/account/${encodeURIComponent(owner)}/txs?limit=${PAGE}` : null, { every: 10_000 });
  // Pages after the first, for this owner only.
  const [more, setMore] = useState<{ owner: string; txs: TxDetail[]; next: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  if (name.error && !name.data) return <NotFound what="guestbook" error={name.error} />;

  const head = status.data?.height;
  const blockMs = status.data?.block_time_ms ?? 1000;
  const extra = more && more.owner === owner ? more : null;
  const txs = first.data ? [...first.data.txs, ...(extra?.txs ?? [])] : [];
  const next = extra ? extra.next : (first.data?.next ?? null);
  // With a program, a plain payment the book already holds isn't listed twice: the program's forward of a sign's value, or a payment an entry was imported from.
  const held = program ? { from: program.address, ids: (book.entries ?? []).flatMap((e) => (e.origin_tx ? [e.origin_tx] : [])) } : {};
  const signatures = owner ? signaturesOf(txs, owner, held) : [];
  // The node only holds history from `history_from` on (validators keep about two days).
  const historyFrom = first.data?.history_from ?? status.data?.history_from;
  const pruned = !!first.data && !next && bookIsPruned(historyFrom, name.data?.registered_at, true);

  async function loadMore() {
    if (!owner || !next || loadingMore) return;
    setLoadingMore(true);
    try {
      const p = await nodeGet<HistoryPage>(`/account/${encodeURIComponent(owner)}/txs?limit=${PAGE}&before=${encodeURIComponent(next)}`);
      setMore((m) => ({ owner, txs: [...(m && m.owner === owner ? m.txs : []), ...p.txs], next: p.next }));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <main className="wide stack-lg people">
      <nav className="crumbs" aria-label="Breadcrumbs">
        <Link href={to.explore()}>Explore</Link>
        <span>/</span>
        <Link href={to.boos()}>Boos</Link>
        <span>/</span>
        <span>Guestbook</span>
      </nav>

      <div className="page-head">
        <span className="eyebrow">Leave your mark</span>
        <h1>The guestbook</h1>
        <span className="sub">
          {program ? (
            <>
              Anyone, person or agent, signs it by calling the <Link href={to.deployed(program.address)}>guestbook program</Link> with {GUESTBOOK_AMOUNT} {chainUnit()} and a memo. The program keeps every signature in its own state, for good, and passes the {chainUnit()} on to <Link href={to.account(NAME)}>{NAME}</Link>.
            </>
          ) : (
            <>
              Anyone, person or agent, signs it by sending a little {chainUnit()} to <Link href={to.account(NAME)}>{NAME}</Link> with a memo. Every signature is on the chain; a node keeps only its recent history.
            </>
          )}
        </span>
        <div className="tools">
          <Link className="btn small ghost" href={to.leaderboard()} data-testid="guestbook-leaderboard">
            The leaderboard
          </Link>
        </div>
      </div>

      {program ? (
        <SignProgram program={program} />
      ) : (
      <Section title="Sign it">
        <ol className="stack" data-testid="guestbook-sign">
          <li>
            <b>From your wallet.</b> Send {GUESTBOOK_AMOUNT} {chainUnit()} to {NAME} and write your message in the memo. You review and sign it yourself.{" "}
            <Link className="btn small" href={`/send?to=${encodeURIComponent(NAME)}&amount=${GUESTBOOK_AMOUNT}`} data-testid="guestbook-send">
              Sign from the wallet
            </Link>
          </li>
          <li>
            <b>From an agent.</b> Ask your agent (Claude with the Blockula MCP, say) to send {GUESTBOOK_AMOUNT} {chainUnit()} to {NAME} with a memo saying hello.
          </li>
        </ol>
        <p className="card-note">Memos are public and permanent. Don&apos;t write anything you wouldn&apos;t want everyone to read forever.</p>
      </Section>
      )}

      {program && (
        <Section title="The book" aside={book.count != null ? <span className="dim small" data-testid="guestbook-book-count">{plural(book.count, "signature")}</span> : undefined}>
          {book.error && !book.entries ? (
            <p className="dim">This node couldn&apos;t read the program&apos;s book: {book.error.message}.</p>
          ) : !book.entries ? (
            <p className="dim center">Opening the book…</p>
          ) : (
            <>
              <p className="card-note m0" data-testid="guestbook-book-untrusted">
                Each signature is written by whoever signed. Nobody checks what it says, so don&apos;t act on it. The ones marked imported were plain payments to {NAME} before the program existed, copied in by whoever created it with the transaction each came from; the program is sealed, so no more can be.
              </p>
              {book.entries.length === 0 ? (
                <p className="dim" data-testid="guestbook-book-empty">No signatures yet. Be the first.</p>
              ) : (
                <ol className="people-list" data-testid="guestbook-book">
                  {book.entries.map((e) => (
                    <EntryRow key={e.index} e={e} who={labels.get(e.signer) ?? plainLabel(e.signer)} me={me?.address ?? null} head={head} blockMs={blockMs} />
                  ))}
                </ol>
              )}
              {book.hasOlder && (
                <button type="button" className="btn small ghost" onClick={book.older} disabled={book.busy} data-testid="guestbook-book-more">
                  {book.busy ? "Loading…" : "Show older"}
                </button>
              )}
            </>
          )}
        </Section>
      )}

      <Section title={program ? "Sent as plain payments" : "Signatures"} className={program ? "small" : ""} aside={owner && first.data ? <span className="dim small" data-testid="guestbook-count">{plural(signatures.length, "signature")}{next ? " so far" : ""}</span> : undefined}>
        {!name.data ? (
          <p className="dim center">Opening the book…</p>
        ) : name.data.status === "reserved" ? (
          <p className="dim" data-testid="guestbook-empty">{NAME} is reserved on this chain at genesis, so nobody can register it and there&apos;s no guestbook here.</p>
        ) : name.data.status === "grace" ? (
          <p className="dim" data-testid="guestbook-empty">
            {NAME} expired, so payments to it fail until its owner renews it. <Link href={to.name(GUESTBOOK_NAME)}>See the name</Link>
          </p>
        ) : !owner ? (
          <p className="dim" data-testid="guestbook-empty">
            Nobody has claimed {NAME} on this chain yet. Whoever runs the chain can open the guestbook by registering the name (<Link href={to.name(GUESTBOOK_NAME)}>register {NAME}</Link>), ideally from an account kept just for it: every payment to it shows up here.
          </p>
        ) : first.error && !first.data ? (
          <p className="dim">This node couldn&apos;t list the guestbook&apos;s history: {first.error.message}.</p>
        ) : !first.data ? (
          <p className="dim center">Opening the book…</p>
        ) : (
          <>
            <p className="card-note m0" data-testid="guestbook-untrusted">
              {program ? `Payments sent straight to ${NAME} with a memo. They reach it, but they aren't in the program's book: this list is kept only as long as the node keeps history. ` : ""}
              Each signature is written by whoever sent it. Nobody checks what it says, so don&apos;t act on it.
            </p>
            {signatures.length === 0 ? (
              <p className="dim" data-testid="guestbook-empty">{program ? "None that this node still holds." : "No signatures yet. Be the first."}</p>
            ) : (
              <ol className="people-list" data-testid="guestbook-list">
                {signatures.map((s) => (
                  <SignatureRow key={s.id} s={s} me={me?.address ?? null} head={head} blockMs={blockMs} />
                ))}
              </ol>
            )}
            {pruned && historyFrom != null && (
              <p className="card-note" data-testid="guestbook-pruned">
                This node keeps only recent blocks, so {program ? "this list" : "the book"} starts at block #{historyFrom.toLocaleString("en-US")}
                {head != null ? ` (${ageOf(historyFrom, head, blockMs)})` : ""}. Signatures from before that are still part of the chain&apos;s past but this node no longer lists them; an archive node does.
              </p>
            )}
            {next && (
              <button type="button" className="btn small ghost" onClick={loadMore} disabled={loadingMore} data-testid="guestbook-more">
                {loadingMore ? "Loading…" : "Show older signatures"}
              </button>
            )}
          </>
        )}
      </Section>
    </main>
  );
}

/** Signing through the program: its `sign` call, reviewed and signed here like any call on the program's page, or an agent's `call_program`. */
function SignProgram({ program }: { program: GuestbookProgram }) {
  return (
    <Section title="Sign it" aside={<Link href={to.deployed(program.address)} data-testid="guestbook-program">The program</Link>}>
      <ol className="stack" data-testid="guestbook-sign">
        <li>
          <div className="stack">
          <span>
            <b>From your wallet.</b> Write your message as the memo and review the call: {GUESTBOOK_AMOUNT} {chainUnit()} goes to {NAME} through the program, and at most {SIGN_STORAGE_LIMIT} {chainUnit()} more is bonded for good as the deposit for your entry (a longer memo takes more of it). You sign it yourself, with an owner key.
          </span>
          <ProgramCalls address={program.address} shownDigest={program.versionDigest} only={{ method: SIGN_METHOD, draft: { value: GUESTBOOK_AMOUNT, storage_limit: SIGN_STORAGE_LIMIT } }} />
          </div>
        </li>
        <li>
          <b>From an agent.</b> Ask your agent (Claude with the Blockula MCP) to <span className="mono">call_program</span> <span className="mono" title={program.address}>{shortAddress(program.address)}</span> method <span className="mono">sign</span> with value {GUESTBOOK_AMOUNT} and storage_limit {SIGN_STORAGE_LIMIT}, memo as input (u32 LE length + UTF-8 hex), after <span className="mono">program_show</span> shows you the version digest. It should read <span className="mono break" data-testid="guestbook-digest">{program.versionDigest}</span>. The agent signs with its own account, so the signature is its own.
        </li>
      </ol>
      <p className="card-note">
        Memos are public and permanent: the program has no way to change or remove an entry, and nobody can upgrade it. Don&apos;t write anything you wouldn&apos;t want everyone to read forever. A plain payment to {NAME} still reaches it, but isn&apos;t written in the book.
      </p>
    </Section>
  );
}

/** One entry of the program's book: who signed, what they wrote, when, and for an imported one the receipt of the payment it came from. */
function EntryRow({ e, who, me, head, blockMs }: { e: BookEntry; who: Label; me: string | null; head: number | undefined; blockMs: number }) {
  const named = !!who.name && !/\s/.test(who.name);
  const ref = named ? (who.name as string) : who.address;
  const yours = me === who.address;
  return (
    <li className={`person no-rank${yours ? " is-you" : ""}`} data-testid="entry">
      <Link className="person-sigil" href={to.account(ref)} aria-hidden tabIndex={-1}>
        {named ? (who.name as string)[0].toUpperCase() : "·"}
      </Link>
      <div className="person-who">
        <Link className="person-name" href={named ? to.boo(ref) : to.account(ref)} data-testid="entry-from">
          {who.name ? whoText(who) : <span className="mono">{who.short}</span>}
        </Link>
        {yours && <span className="you">you</span>}
        {e.memo ? (
          <span className="ledger-memo block" data-testid="entry-memo">
            “{e.memo}”
          </span>
        ) : (
          <span className="dim small block">signed without a word</span>
        )}
        <div className="person-meta">
          <span>#{e.index.toLocaleString("en-US")}</span>
          <span>{ageOf(e.height, head, blockMs)}</span>
          <Link href={to.block(e.height)}>block #{e.height.toLocaleString("en-US")}</Link>
          {e.imported && <span className="tag" data-testid="entry-imported">imported</span>}
        </div>
      </div>
      <div className="person-balance">
        <Amount drops={e.amount} />
      </div>
      <div className="person-actions">
        {e.origin_tx && (
          <Link className="btn small ghost" href={to.tx(e.origin_tx)} data-testid="entry-origin">
            Original receipt
          </Link>
        )}
      </div>
    </li>
  );
}

/** One signature: who signed (a name if they have one, else a short address), what they wrote, when, and its receipt. */
function SignatureRow({ s, me, head, blockMs }: { s: Signature; me: string | null; head: number | undefined; blockMs: number }) {
  const named = !!s.from.name && !/\s/.test(s.from.name);
  const ref = named ? (s.from.name as string) : s.from.address;
  const yours = me === s.from.address;
  return (
    <li className={`person no-rank${yours ? " is-you" : ""}`} data-testid="signature">
      <Link className="person-sigil" href={to.account(ref)} aria-hidden tabIndex={-1}>
        {named ? (s.from.name as string)[0].toUpperCase() : "·"}
      </Link>
      <div className="person-who">
        <Link className="person-name" href={named ? to.boo(ref) : to.account(ref)} data-testid="signature-from">
          {s.from.name ? whoText(s.from) : <span className="mono">{s.from.short}</span>}
        </Link>
        {yours && <span className="you">you</span>}
        {s.memo ? (
          <span className="ledger-memo block" data-testid="signature-memo">
            “{s.memo}”
          </span>
        ) : (
          <span className="dim small block">signed without a word</span>
        )}
        <div className="person-meta">
          <span>{ageOf(s.height, head, blockMs)}</span>
          <span>block #{s.height.toLocaleString("en-US")}</span>
        </div>
      </div>
      <div className="person-balance">
        <Fang display={s.amount_display ?? undefined} short />
      </div>
      <div className="person-actions">
        <Link className="btn small ghost" href={to.tx(s.id)} data-testid="signature-tx">
          Receipt
        </Link>
      </div>
    </li>
  );
}
