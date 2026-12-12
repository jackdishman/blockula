"use client";

import { useEffect, useRef, useState } from "react";
import { bookCount, bookCountPath, bookEntries, bookRangePath, type BookEntry, type StoragePage } from "./guestbook";
import { shortAddress } from "./inert";
import { nodeGet, useNode } from "./node";
import type { AccountDetail, Label } from "./types";

/** How many entries the guestbook page reads at a time. */
export const BOOK_PAGE = 25;
/** The most storage records asked for in one read. */
const READ = 100;

/** Entries `from` up to (not including) `to` of a guestbook program, read from its storage (`/api/program/{address}/storage`). */
async function readBook(program: string, from: number, to: number): Promise<BookEntry[]> {
  const out: BookEntry[] = [];
  for (let at = from; at < to; ) {
    const end = Math.min(to, at + READ);
    const page = await nodeGet<StoragePage>(bookRangePath(program, at, end));
    const got = bookEntries(page.entries, program).filter((e) => e.index >= at && e.index < end);
    if (!got.length) break;
    out.push(...got);
    at = got[got.length - 1].index + 1;
  }
  return out;
}

/**
 * A guestbook program's book, newest first, read from its storage rather than its views (a
 * validator serves the first, not always the second). The count is read every 10 seconds; the
 * newest `window` entries are read first, new ones as the count grows, older ones on `older()`.
 * Entries never change, so what was read stays.
 */
export function useBook(program: string | null, window = BOOK_PAGE) {
  const counted = useNode<StoragePage>(program ? bookCountPath(program) : null, { every: 10_000 });
  const count = counted.data ? bookCount(counted.data.entries) : null;
  const [state, setState] = useState<{ program: string; entries: Map<number, BookEntry> } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  // The range read so far for this program: [low, high).
  const range = useRef<{ program: string; low: number; high: number } | null>(null);
  const reading = useRef(false);

  const read = async (program: string, from: number, to: number) => {
    if (reading.current || from >= to) return;
    reading.current = true;
    setBusy(true);
    try {
      const got = await readBook(program, from, to);
      const r = range.current && range.current.program === program ? range.current : null;
      range.current = { program, low: Math.min(r?.low ?? from, from), high: Math.max(r?.high ?? to, to) };
      setState((s) => {
        const entries = new Map(s && s.program === program ? s.entries : []);
        for (const e of got) entries.set(e.index, e);
        return { program, entries };
      });
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      reading.current = false;
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!program || count == null) return;
    const r = range.current && range.current.program === program ? range.current : null;
    void read(program, r ? r.high : Math.max(0, count - window), count);
    // `read` only touches refs and setters.
  }, [program, count, window]);

  const mine = state && state.program === program ? state : null;
  const entries = mine ? [...mine.entries.values()].sort((a, b) => b.index - a.index) : null;
  const low = range.current && range.current.program === program ? range.current.low : null;
  return {
    /** How many entries the program says it holds, or null until it's read. */
    count,
    /** The entries read so far, newest first; null until the first read. */
    entries: count === 0 ? [] : entries,
    error: error ?? (counted.data ? null : counted.error),
    busy,
    hasOlder: low != null && low > 0,
    older: () => {
      if (program && low != null && low > 0) void read(program, Math.max(0, low - window), low);
    },
  };
}

/** How the page names a signer before (or without) the node's label for it. */
export const plainLabel = (address: string): Label => ({ address, name: null, short: shortAddress(address) });

/** The node's labels (a `.boo` name, when it has one) for up to `max` of these addresses, as they arrive (`/api/account/{address}`). */
export function useLabels(addresses: readonly string[], max = 50): Map<string, Label> {
  const [labels, setLabels] = useState<Map<string, Label>>(new Map());
  const asked = useRef(new Set<string>());
  const key = [...new Set(addresses)].slice(0, max).join(",");
  useEffect(() => {
    for (const address of key ? key.split(",") : []) {
      if (asked.current.has(address)) continue;
      asked.current.add(address);
      nodeGet<AccountDetail>(`/account/${encodeURIComponent(address)}`).then(
        (a) => a.account?.address === address && setLabels((m) => new Map(m).set(address, a.account)),
        () => asked.current.delete(address),
      );
    }
  }, [key]);
  return labels;
}
