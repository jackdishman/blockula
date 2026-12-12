"use client";

// The donation service's HTTP API (services/donations/README.md), from the browser. Its origin is
// the build's NEXT_PUBLIC_DONATIONS_API, or in the wallet a node serves, the one that node names
// (`/api/status` `donations`: its `--donations` setting): the only origin besides the nodes that
// the CSP lets the page reach. Every answer is a stranger's JSON: lib/donations.ts reads it field
// by field.
import { useCallback, useEffect, useState } from "react";
import { DONATIONS_API, SERVED } from "./config";
import { servedDonationsApi } from "./donations-config.ts";
import { readStatus, refusalText, type DonationStatus } from "./donations.ts";
import { nodeGet } from "./explorer/node";

/** The served wallet's service, once its node said: an origin, or `undefined` for none. */
let served: { api: string | undefined } | null = null;
let asking: Promise<string | undefined> | null = null;

/**
 * The service's origin, or `undefined` when donations aren't set up here. A build knows its own;
 * the wallet a node serves asks that node once (same origin) and checks the answer
 * (`servedDonationsApi`). A node that didn't answer is asked again next time.
 */
export function loadDonationsApi(): Promise<string | undefined> {
  if (!SERVED) return Promise.resolve(DONATIONS_API);
  if (served) return Promise.resolve(served.api);
  return (asking ??= nodeGet<{ donations?: unknown }>("/status")
    .then(
      (s) => (served = { api: servedDonationsApi(s?.donations, window.location.hostname) }).api,
      () => undefined,
    )
    .finally(() => (asking = null)));
}

/**
 * The service's origin for a component: `loading` until the served wallet's node has said (never
 * in a build that names its own), then `api`, or `undefined` for none.
 */
export function useDonationsApi(): { api: string | undefined; loading: boolean } {
  // The served export's pages are prerendered: the first render says "loading" there too.
  const [state, setState] = useState<{ api: string | undefined; loading: boolean }>(SERVED ? { api: undefined, loading: true } : { api: DONATIONS_API, loading: false });
  useEffect(() => {
    if (!SERVED) return;
    let stop = false;
    void loadDonationsApi().then((api) => !stop && setState({ api, loading: false }));
    return () => void (stop = true);
  }, []);
  return state;
}

/** A request the service refused, with its code word (`already_linked`, `nonce_expired`, …). */
export class DonationsError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "DonationsError";
  }
}

/** GET `path`, or POST `body` to it as JSON. Throws `DonationsError` with words for the person. */
export async function donations(path: string, body?: unknown): Promise<unknown> {
  const api = await loadDonationsApi();
  if (!api) throw new DonationsError(0, "not_set_up", "Donations aren't set up here.");
  let res: Response;
  try {
    res = await fetch(`${api}${path}`, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new DonationsError(0, "unreachable", "The donation service isn't answering. Try again in a minute.");
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const code = json !== null && typeof json === "object" && typeof (json as { error?: unknown }).error === "string" ? (json as { error: string }).error : "error";
    throw new DonationsError(res.status, code.slice(0, 40), refusalText(json, res.status));
  }
  return json;
}

/** The service's `/status`, read once and again on `reload`. */
export function useDonationStatus(): { status: DonationStatus | null; error: string | null; reload: () => void } {
  const [state, setState] = useState<{ status: DonationStatus | null; error: string | null }>({ status: null, error: null });
  const [n, setN] = useState(0);
  const { api } = useDonationsApi();
  useEffect(() => {
    if (!api) return;
    let stop = false;
    donations("/status").then(
      (raw) => !stop && setState({ status: readStatus(raw), error: null }),
      (e: Error) => !stop && setState((s) => ({ status: s.status, error: e.message })),
    );
    return () => void (stop = true);
  }, [n, api]);
  return { ...state, reload: useCallback(() => setN((x) => x + 1), []) };
}
